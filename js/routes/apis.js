// Rutas de gestión de APIs: /apis, /apis/{apiId}, tokens y caché
const express = require('express');

const config = require('../config');
const logger = require('../logger');
const telemetry = require('../telemetry');
const util = require('../util');
const userStore = require('../userStore');
const apiRegistry = require('../apiRegistry');
const composition = require('../composition');
const dataManager = require('../dataManager');
const modelValidator = require('../modelValidator');
const lastModified = require('../lastModified');
const { HttpError, route } = require('../http/errors');
const { requireReadToken, requireApiAdmin, loadApi } = require('../http/access');

const apiOpenapi = require('../apiOpenapi');
const router = express.Router();

const apiPath = apiId => config.prepath + '/' + config.apisPath + '/' + apiId;
const apiUrl = apiId => config.scheme + '://' + config.authority + apiPath(apiId);

// LISTADO
// dic-26 (revisión): root ve todas; cada usuario, las suyas
router.get('/apis', route('APIs error', (req, res) => {
	const ids = apiRegistry.ids().filter(apiId => req.login === 'root' || userStore.ownerOf(apiId) === req.login);
	res.json(ids.map(apiId => ({ apiId, url: apiUrl(apiId) })));
}));

// CONFIGURACIÓN DE UNA API
// dic-26 (fase 2): las credenciales ya no están en la configuración (sólo el nombre del secreto)
// dic-26: con la fecha de la última modificación de sus datos (configuración, ficheros y APIs que compone) en
// Last-Modified, y no-cache para que el navegador no sirva una configuración vieja de su caché HTTP
router.get('/apis/:apiId', requireReadToken, loadApi, route('API error', async (req, res) => {
	const fecha = await lastModified.of(req.params.apiId);
	if (fecha > 0)
		res.set('Last-Modified', new Date(fecha).toUTCString());
	res.set('Cache-Control', 'no-cache');
	res.json(res.locals.api.config);
}));

// CREACIÓN O ACTUALIZACIÓN
router.put('/apis/:apiId', route('API error', async (req, res) => {
	const apiId = req.params.apiId;
	// si la API no existe, su dueño será quien la publica
	const owner = userStore.ownerOf(apiId) ?? req.login;
	if (!util.isSafeId(apiId))
		throw new HttpError(400, 'Invalid API identifier');
	if (req.login !== 'root' && owner !== req.login)
		throw new HttpError(403, 'Forbidden');
	if (req.body.apiId == null || req.body.apiId !== apiId)
		throw new HttpError(400, 'Invalid API configuration: the configuration has a wrong apiId');

	// cuota de APIs del usuario (sólo al crear una API nueva)
	const quotas = userStore.getQuotas(owner);
	if (quotas != null && apiRegistry.get(apiId) == null) {
		if (userStore.apisOf(owner).length >= quotas.maxApis)
			throw new HttpError(403, `Quota exceeded: user "${owner}" can publish at most ${quotas.maxApis} APIs`);
	}

	// dic-26 (fase 2): migración al esquema actual, validación del esquema y secretos
	let apiconf;
	try {
		({ config: apiconf } = await apiRegistry.prepareConfig(req.body, owner));
	} catch (err) {
		throw new HttpError(400, `Invalid API configuration: ${err.message}`);
	}

	// valido una API de prueba creada con la configuración
	const apitest = apiRegistry.create(apiconf, true, owner);
	let warnings = [];
	try {
		({ warnings } = await modelValidator.validateApi(apitest, telemetry.qinfoOf(req, { apiId: apitest.config.apiId })));
	} catch (err) {
		throw new HttpError(400, `Invalid API configuration: ${err.message}`);
	}

	const api = apiRegistry.create(apiconf, false, owner);
	await apiRegistry.save(apiconf, owner);
	lastModified.invalidate(apiId);
	const nueva = apiRegistry.get(apiId) == null;
	try {
		await apiRegistry.deploy(api);
	} catch (err) {
		err.message = `Error deploying the API: ${err.message}`;
		throw err;
	}

	const body = {
		status: nueva ? 201 : 200,
		message: nueva ? `API "${apiId}" has been created` : `API "${apiId}" has been updated`,
		location: apiPath(apiId),
		url: apiUrl(apiId)
	};
	// dic-26: avisos de la publicación (las etiquetas que el JSON-LD de los recursos deja fuera)
	if (warnings.length > 0)
		body.warnings = warnings;
	res.location(body.location);
	res.loc = body.location;
	res.status(body.status).json(body);
}));

// NUEVOS TOKENS DE ACCESO
// dic-26 (fase 2): especificación OpenAPI de la API, generada desde su configuración
router.get('/apis/:apiId/openapi.json', requireReadToken, loadApi, route('API error', (req, res) => {
	res.json(apiOpenapi.buildSpec(res.locals.api));
}));

router.post('/apis/:apiId/tokens', requireApiAdmin, loadApi, route('Regenerate API tokens error', async (req, res) => {
	userStore.regenerateTokens(req.params.apiId);
	await userStore.save();
	logger.info(`Access tokens of API "${req.params.apiId}" has been regenerated`, { event: 'api' });
	res.status(200).json({ status: 200, message: 'API tokens regenerated' });
}));

// USO DE LA CACHÉ
router.get('/apis/:apiId/cache', requireApiAdmin, loadApi, route('Cache usage error', (req, res) => {
	res.json(dataManager.cacheUsage(req.params.apiId));
}));

// LIMPIEZA DE LA CACHÉ
router.post('/apis/:apiId/cleanCache', requireApiAdmin, loadApi, route('Clean cache error', (req, res) => {
	dataManager.cleanAPICache(req.params.apiId);
	const body = { status: 200, message: `The cache of API "${req.params.apiId}" has been cleaned` };
	logger.info(body.message, { event: 'api' });
	res.json(body);
}));

// BORRADO
router.delete('/apis/:apiId', requireApiAdmin, loadApi, route('API deletion error', async (req, res) => {
	const apiId = req.params.apiId;
	// dic-26 (fase 3): no se borra una API que usan otras (endpoints "crafts")
	// dic-26 (revisión): sólo bloquean las APIs de su mismo dueño; las de otros usuarios no pueden impedir que la borre
	// (lo que venía de ella deja de llegarles, y queda en el registro)
	const owner = userStore.ownerOf(apiId);
	const users = apiRegistry.ids().filter(id => composition.dependenciesOf(apiRegistry.get(id).config).has(apiId));
	const own = users.filter(id => userStore.ownerOf(id) === owner);
	if (own.length > 0)
		throw new HttpError(409, `The API "${apiId}" is used by ${own.map(id => `"${id}"`).join(', ')}; change or delete them first`);
	if (users.length > 0)
		logger.warn(`API "${apiId}" deleted while other users' APIs use it: ${users.join(', ')}`, { event: 'api', apiId });
	await apiRegistry.remove(res.locals.api, owner);
	lastModified.invalidate(apiId);
	res.json({ status: 200, message: `API "${apiId}" has been deleted` });
}));

module.exports = router;
