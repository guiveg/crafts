// Rutas de gestión de APIs: /apis, /apis/{apiId}, tokens y caché
const express = require('express');

const config = require('../config');
const logger = require('../logger');
const util = require('../util');
const userStore = require('../userStore');
const apiRegistry = require('../apiRegistry');
const dataManager = require('../dataManager');
const modelValidator = require('../modelValidator');
const { HttpError, route } = require('../http/errors');
const { requireReadToken, requireApiAdmin, loadApi } = require('../http/access');

const router = express.Router();

const apiPath = apiId => config.prepath + '/' + config.apisPath + '/' + apiId;
const apiUrl = apiId => config.scheme + '://' + config.authority + apiPath(apiId);

// LISTADO
router.get('/apis', route('APIs error', (req, res) => {
	res.json(apiRegistry.ids().map(apiId => ({ apiId, url: apiUrl(apiId) })));
}));

// CONFIGURACIÓN DE UNA API
// las credenciales de los endpoints sólo se muestran al dueño y a root (sin token)
router.get('/apis/:apiId', requireReadToken, loadApi, route('API error', (req, res) => {
	const apiId = req.params.apiId;
	const apiConfig = res.locals.api.config;
	if (req.token == null && (req.login === 'root' || userStore.ownerOf(apiId) === req.login))
		return res.json(apiConfig);
	res.json({
		...apiConfig,
		endpoints: apiConfig.endpoints.map(endpoint => {
			const { authInfo, ...ep } = endpoint;
			if (ep.sparqlUpdate) {
				const { authInfo, ...sparqlUpdate } = ep.sparqlUpdate;
				ep.sparqlUpdate = sparqlUpdate;
			}
			return ep;
		})
	});
}));

// CREACIÓN O ACTUALIZACIÓN
router.put('/apis/:apiId', route('API error', async (req, res) => {
	const apiId = req.params.apiId;
	const apiconf = req.body;
	// si la API no existe, su dueño será quien la publica
	const owner = userStore.ownerOf(apiId) ?? req.login;
	if (!util.isSafeId(apiId))
		throw new HttpError(400, 'Invalid API identifier');
	if (req.login !== 'root' && owner !== req.login)
		throw new HttpError(403, 'Forbidden');
	if (apiconf.apiId == null || apiconf.apiId !== apiId)
		throw new HttpError(400, 'Invalid API configuration: the configuration has a wrong apiId');

	// cuota de APIs del usuario (sólo al crear una API nueva)
	const quotas = userStore.getQuotas(owner);
	if (quotas != null && apiRegistry.get(apiId) == null) {
		if (userStore.apisOf(owner).length >= quotas.maxApis)
			throw new HttpError(403, `Quota exceeded: user "${owner}" can publish at most ${quotas.maxApis} APIs`);
	}

	// valido una API de prueba creada con la configuración
	const apitest = apiRegistry.create(apiconf, true, owner);
	try {
		await modelValidator.validateApi(apitest, { quuid: req.quuid, apiId: apitest.config.apiId });
	} catch (err) {
		throw new HttpError(400, `Invalid API configuration: ${err.message}`);
	}

	const api = apiRegistry.create(apiconf, false, owner);
	await apiRegistry.save(apiconf, owner);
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
	res.location(body.location);
	res.loc = body.location;
	res.status(body.status).json(body);
}));

// NUEVOS TOKENS DE ACCESO
router.post('/apis/:apiId/tokens', requireApiAdmin, loadApi, route('Regenerate API tokens error', async (req, res) => {
	userStore.regenerateTokens(req.params.apiId);
	await userStore.save();
	logger.info(`Access tokens of API "${req.params.apiId}" has been regenerated`);
	res.status(200).json({ status: 200, message: 'API tokens regenerated' });
}));

// LIMPIEZA DE LA CACHÉ
router.post('/apis/:apiId/cleanCache', requireApiAdmin, loadApi, route('Clean cache error', (req, res) => {
	dataManager.cleanAPICache(req.params.apiId);
	const body = { status: 200, message: `The cache of API "${req.params.apiId}" has been cleaned` };
	logger.info(body.message);
	res.json(body);
}));

// BORRADO
router.delete('/apis/:apiId', requireApiAdmin, loadApi, route('API deletion error', async (req, res) => {
	const apiId = req.params.apiId;
	await apiRegistry.remove(res.locals.api, userStore.ownerOf(apiId));
	res.json({ status: 200, message: `API "${apiId}" has been deleted` });
}));

module.exports = router;
