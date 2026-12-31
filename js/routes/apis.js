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
const sparqlClient = require('../sparqlClient');
const apiVersions = require('../apiVersions');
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

// COMPROBACIONES DE UNA CONFIGURACIÓN (las mismas para publicarla con PUT y para validarla en seco)
// dic-26: devuelve la configuración preparada, su dueño y los avisos; lanza un HttpError como el PUT
// (body: la configuración, la de la petición si no se da; la vuelta a una versión pasa la guardada)
async function checkConfig(req, { dryRun = false, body = req.body } = {}) {
	const apiId = req.params.apiId;
	// si la API no existe, su dueño será quien la publica
	const owner = userStore.ownerOf(apiId) ?? req.login;
	if (!util.isSafeId(apiId))
		throw new HttpError(400, 'Invalid API identifier');
	if (req.login !== 'root' && owner !== req.login)
		throw new HttpError(403, 'Forbidden');
	if (body?.apiId == null || body.apiId !== apiId)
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
		({ config: apiconf } = await apiRegistry.prepareConfig(body, owner, { dryRun }));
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
	return { apiId, owner, apiconf, warnings };
}

// CREACIÓN O ACTUALIZACIÓN
// dic-26: publicación de una configuración ya comprobada, con su versión (la del PUT o la de una versión anterior)
async function publish(req, res, { apiId, owner, apiconf, warnings }, extra = {}) {
	const previous = apiRegistry.get(apiId)?.config ?? null;
	const api = apiRegistry.create(apiconf, false, owner);
	await apiRegistry.save(apiconf, owner);
	const version = await apiVersions.record(apiconf, req.login, previous);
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
		url: apiUrl(apiId),
		...extra
	};
	if (version != null)
		body.version = version;
	// dic-26: avisos de la publicación (las etiquetas que el JSON-LD de los recursos deja fuera)
	if (warnings.length > 0)
		body.warnings = warnings;
	res.location(body.location);
	res.loc = body.location;
	res.status(body.status).json(body);
}
router.put('/apis/:apiId', route('API error', async (req, res) => {
	await publish(req, res, await checkConfig(req));
}));

// VERSIONES (dic-26): las configuraciones publicadas de una API, para volver a una anterior (su dueño y root)
router.get('/apis/:apiId/versions', requireApiAdmin, loadApi, route('API versions error', async (req, res) => {
	res.json(await apiVersions.list(req.params.apiId, res.locals.api.config));
}));
router.get('/apis/:apiId/versions/:version', requireApiAdmin, loadApi, route('API version error', async (req, res) => {
	const entry = await apiVersions.get(req.params.apiId, req.params.version);
	if (entry == null)
		throw new HttpError(404, `Version "${req.params.version}" of API "${req.params.apiId}" not found`);
	res.json(entry);
}));
// vuelve a publicar una versión: las mismas comprobaciones que un PUT (y una versión nueva, la última)
router.post('/apis/:apiId/versions/:version/restore', requireApiAdmin, loadApi, route('API restore error', async (req, res) => {
	const entry = await apiVersions.get(req.params.apiId, req.params.version);
	if (entry == null)
		throw new HttpError(404, `Version "${req.params.version}" of API "${req.params.apiId}" not found`);
	await publish(req, res, await checkConfig(req, { body: entry.config }), { restoredFrom: entry.version });
}));

// VALIDACIÓN EN SECO
// dic-26: las mismas comprobaciones que el PUT (esquema, secretos, prueba de los endpoints, modelo, composición), sin
// guardar ni desplegar nada; responde como lo haría el PUT (400 o 403 con el mismo mensaje) o, si la publicaría, con
// lo que cambiaría respecto de la publicada: elementos, plantillas y endpoints añadidos, quitados y cambiados, los
// endpoints de ficheros que se borrarían y las APIs que la usan
const byId = list => new Map((list ?? []).map(x => [x.id, x]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function diffById(previous, next) {
	const before = byId(previous);
	const after = byId(next);
	return {
		added: [...after.keys()].filter(id => !before.has(id)),
		removed: [...before.keys()].filter(id => !after.has(id)),
		changed: [...after.keys()].filter(id => before.has(id) && !same(before.get(id), after.get(id)))
	};
}
// referencias de una configuración a elementos o plantillas de otra API (por sus endpoints "crafts" a ella)
function referencesTo(conf, apiId) {
	const eps = new Set((conf.endpoints ?? []).filter(ep => ep.type === 'crafts' && ep.api === apiId).map(ep => ep.id));
	const refs = { elements: new Set(), queries: new Set() };
	const walk = node => {
		if (Array.isArray(node))
			return node.forEach(walk);
		if (node == null || typeof node !== 'object')
			return;
		if (eps.has(node.endpoint)) {
			if (typeof node.element === 'string')
				refs.elements.add(node.element);
			if (typeof node.query === 'string')
				refs.queries.add(node.query);
		}
		Object.values(node).forEach(walk);
	};
	walk(conf.model);
	walk(conf.queryTemplates);
	return refs;
}
function changesFrom(current, next) {
	const prev = current.config;
	const changes = {
		endpoints: diffById(prev.endpoints, next.endpoints),
		model: diffById(prev.model, next.model),
		queryTemplates: diffById(prev.queryTemplates, next.queryTemplates)
	};
	const other = [...new Set([...Object.keys(prev), ...Object.keys(next)])]
		.filter(k => !['endpoints', 'model', 'queryTemplates'].includes(k) && !same(prev[k], next[k]));
	if (other.length > 0)
		changes.other = other;
	return changes;
}

router.post('/apis/:apiId/validate', route('API validation error', async (req, res) => {
	const apiId = req.params.apiId;
	try {
		const { apiconf, warnings } = await checkConfig(req, { dryRun: true });
		const current = apiRegistry.get(apiId);
		const body = {
			status: 200,
			message: current == null ? `The configuration is valid: PUT would create API "${apiId}"`
				: `The configuration is valid: PUT would update API "${apiId}"`,
			created: current == null
		};
		const notes = [...warnings];
		if (current != null) {
			body.changes = changesFrom(current, apiconf);
			// endpoints de ficheros que el PUT quitaría (o que cambian de dataset): se borran sus ficheros y filas
			const removed = apiRegistry.getFilesEndpointChanges(current, { config: apiconf }).removed.map(ep => ep.id);
			for (const id of removed)
				notes.push(`files endpoint "${id}" would be removed or change its dataset: its files and written rows would be deleted`);
			// APIs que la usan: lo que quitaría y ellas piden
			const usedBy = composition.dependentsOf(apiId);
			if (usedBy.length > 0)
				body.usedBy = usedBy;
			const gone = { elements: new Set(body.changes.model.removed), queries: new Set(body.changes.queryTemplates.removed) };
			for (const id of usedBy) {
				const refs = referencesTo(apiRegistry.get(id).config, apiId);
				for (const el of refs.elements)
					if (gone.elements.has(el))
						notes.push(`the API "${id}" uses the element "${el}", which this configuration removes`);
				for (const q of refs.queries)
					if (gone.queries.has(q))
						notes.push(`the API "${id}" uses the query "${q}", which this configuration removes`);
			}
		}
		if (notes.length > 0)
			body.warnings = notes;
		res.json(body);
	} finally {
		// la API de prueba no se despliega: fuera su caché y sus limitadores (el PUT lo hace al desplegar)
		dataManager.cleanAPICache(`${apiId}_testing`);
		sparqlClient.removeLimiters(`${apiId}_testing`);
	}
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
	await apiVersions.removeAll(apiId);
	lastModified.invalidate(apiId);
	res.json({ status: 200, message: `API "${apiId}" has been deleted` });
}));

module.exports = router;
