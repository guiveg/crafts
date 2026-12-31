// APIs desplegadas: carga al arrancar, creación, guardado, despliegue y borrado
// dic-26 (fase 1): extraído de apiManager.js
const config = require('./config');
const logger = require('./logger');
const util = require('./util');
const userStore = require('./userStore');
const dataManager = require('./dataManager');
const duckdbManager = require('./duckdbManager');
const sparqlClient = require('./sparqlClient');
const configMigrator = require('./configMigrator');
const configSchema = require('./configSchema');
const secretStore = require('./secretStore');

const dirApiPath = './' + config.apisPath + '/';

// APIs desplegadas por apiId (sin prototipo)
const apis = Object.create(null);

function get(apiId) {
	return typeof apiId === 'string' ? apis[apiId] : undefined;
}
function ids() {
	return Object.keys(apis);
}
function apiFilePath(apiId) {
	if (!util.isSafeId(apiId))
		throw new Error('Invalid API identifier');
	return dirApiPath + apiId + '.json';
}

// CARGA DE LAS APIS DE TODOS LOS USUARIOS (si falla una, se registra y se sigue)
// dic-26 (fase 3): en dos pasadas: primero se leen (y migran) las configuraciones, para que los secretos
// del formato anterior tomen sus urls de las APIs que los usan, y después se despliegan
async function loadAll() {
	const loaded = [];
	for (const login of userStore.logins()) {
		for (const apiId of userStore.apisOf(login)) {
			try {
				const path = apiFilePath(apiId);
				if (!await util.checkFile(path))
					throw new Error('No configuration file');
				let apiConfig = await util.loadFile(path);
				if (apiConfig.apiId == null || apiConfig.apiId !== apiId)
					throw new Error('The configuration has a wrong apiId');
				// dic-26: migración de configuraciones antiguas (v2 y anteriores al esquema 3)
				const migration = configMigrator.migrate(apiConfig);
				if (migration.changed) {
					await storeMigratedSecrets(migration, login);
					await util.saveFile(await backupPath(path, migration.fromVersion), apiConfig);
					await util.saveFile(path, migration.config);
					logger.warn(`API configuration migrated to schema ${configMigrator.CURRENT_VERSION}; previous version kept as backup`, { event: 'api', apiId, notes: migration.notes });
					apiConfig = migration.config;
				}
				loaded.push({ apiId, login, apiConfig });
			} catch (err) {
				logger.error('The initialization of the API "' + apiId + '" has failed: ' + err.message, { event: 'api' });
			}
		}
	}
	// secretos del formato anterior: sus urls son las de los endpoints que los usan
	if (secretStore.legacyPending()) {
		for (const { apiConfig } of loaded) {
			for (const { auth, url } of authTargets(apiConfig))
				if (auth.owner == null)
					secretStore.adoptLegacyUrl(auth.secret, url);
		}
		await secretStore.finishLegacyMigration();
	}
	for (const { apiId, login, apiConfig } of loaded) {
		try {
			// no se vuelve a validar el modelo: se validó al publicarlo
			await deploy(create(apiConfig, false, login));
		} catch (err) {
			logger.error('The initialization of the API "' + apiId + '" has failed: ' + err.message, { event: 'api' });
		}
	}
	// dic-26 (revisión): las APIs que usan otras sin permiso de su dueño (composableBy) fallarán en esas partes
	for (const apiId of ids()) {
		const api = get(apiId);
		for (const ep of api.config.endpoints.filter(e => e.type === 'crafts' && e.api != null)) {
			if (get(ep.api) != null && !require('./composition').mayCompose(api.owner, get(ep.api)))
				logger.warn(`The API "${apiId}" uses "${ep.api}", whose owner does not let it (add "${api.owner}" to its composableBy)`, { event: 'api', apiId });
		}
	}
	logger.info('The initialization of the APIs has finished', { event: 'api' });
}

// endpoints de una configuración que usan un secreto: { ep, where, auth, url }, con la URL a la que
// se mandan las credenciales (sparqlUpdate hereda auth y sparqlURI del endpoint si no los tiene)
function authTargets(apiConfig) {
	const out = [];
	for (const ep of apiConfig.endpoints ?? []) {
		if (ep.auth?.secret != null)
			out.push({ ep, where: `endpoint "${ep.id}"`, auth: ep.auth, url: ep.type === 'crafts' || ep.type === 'rest' ? ep.baseURL : ep.sparqlURI });
		const update = ep.sparqlUpdate;
		const updateAuth = update?.auth ?? (update != null ? ep.auth : null);
		if (updateAuth?.secret != null)
			out.push({ ep, where: `endpoint "${ep.id}" (sparqlUpdate)`, auth: updateAuth, url: update.sparqlURI ?? ep.sparqlURI });
	}
	return out.filter(target => target.url != null);
}

// el secreto de un endpoint de una API de owner: el secreto, o un error que dice por qué no vale
function checkSecret(target, owner) {
	const { auth, url, where } = target;
	const secret = secretStore.resolve(auth, owner);
	const label = auth.owner != null ? `"${auth.owner}/${auth.secret}"` : `"${auth.secret}"`;
	if (secret == null)
		return { error: `${where}: secret ${label} does not exist` };
	if (!secretStore.canUse(secret, owner))
		return { error: `${where}: secret ${label} cannot be used by "${owner}"` };
	if (!secretStore.urlAllowed(secret.urls, url))
		return { error: `${where}: secret ${label} cannot be sent to ${url} (it is not in the urls of the secret)` };
	return { secret };
}

// copia de seguridad sin pisar otra anterior (p.ej. la de la migración de la fase 0)
async function backupPath(path, fromVersion) {
	const base = `${path}.v${fromVersion}`;
	if (!await util.checkFile(`${base}.bak`))
		return `${base}.bak`;
	return `${base}-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
}

// guarda los secretos que salen de una migración y actualiza sus nombres en la configuración
async function storeMigratedSecrets(migration, owner) {
	if (migration.secrets.length === 0)
		return [];
	const names = secretStore.storeMigrated(migration.secrets, owner);
	for (const ep of migration.config.endpoints) {
		for (const target of [ep, ep.sparqlUpdate]) {
			if (target?.auth?.secret != null && names[target.auth.secret] != null)
				target.auth.secret = names[target.auth.secret];
		}
	}
	await secretStore.save();
	return Object.values(names);
}

// PREPARACIÓN DE UNA CONFIGURACIÓN PUBLICADA (PUT): migración, esquema y secretos
// devuelve la configuración en el esquema actual; lanza un error si no es válida
// dic-26: con dryRun (POST /apis/{apiId}/validate) no se guarda nada, así que una configuración con credenciales
// dentro (authInfo de la v2) no se puede validar: sus secretos aún no existen
async function prepareConfig(body, owner, { dryRun = false } = {}) {
	const migration = configMigrator.migrate(body);
	configSchema.validateConfig(migration.config);
	if (dryRun && migration.secrets.length > 0)
		throw new Error(`it has credentials inside (authInfo of ${migration.secrets.length} endpoint(s)), which a validation `
			+ 'does not store: create the secrets first (PUT /users/{login}/secrets/{name}) and refer to them with "auth", '
			+ 'or publish it with PUT, which moves them to secrets');
	if (!dryRun)
		await storeMigratedSecrets(migration, owner);
	// los secretos referenciados tienen que existir, el dueño poder usarlos y la URL del endpoint
	// estar entre las de cada secreto (dic-26, fase 3)
	for (const target of authTargets(migration.config)) {
		const { error } = checkSecret(target, owner);
		if (error != null)
			throw new Error(error);
	}
	return { config: migration.config, notes: migration.notes };
}

// CREACIÓN DE UNA API CONFIGURADA (producción o test)
function create(apiConf, test, owner) {
	// copia profunda de la configuración
	const apiConfig = structuredClone(apiConf);
	if (test) {
		// en modo test cambio el id y desactivo la compactación de consultas
		apiConfig.apiId = `${apiConfig.apiId}_testing`;
		apiConfig.options ??= {};
		apiConfig.options.compactQueries = false;
	}
	const api = {
		config: Object.freeze(apiConfig),
		owner
	};
	// dic-26: las APIs que no son de root pasan por la guardia de red (S7)
	const netGuard = owner !== 'root';
	api.modelById = Object.create(null);
	for (const el of api.config.model)
		api.modelById[el.id] = el;
	api.qtempsById = Object.create(null);
	for (const qt of api.config.queryTemplates)
		api.qtempsById[qt.id] = qt;
	api.endpointsById = Object.create(null);
	// credenciales de un secreto; no enumerables, así que no aparecen en hashes ni en logs
	// (dic-26, fase 3: sólo si el dueño puede usarlo y la URL está entre las del secreto)
	const withAuth = (runtimeEp, auth, url) => {
		if (auth?.secret == null)
			return;
		const { secret, error } = checkSecret({ auth, url, where: `endpoint "${runtimeEp.id}"` }, owner);
		if (error != null)
			logger.error('Endpoint initialization failed', { event: 'api', apiId: apiConfig.apiId, endpoint: runtimeEp.id, error: error?.message ?? String(error) });
		else
			Object.defineProperty(runtimeEp, 'authInfo', { value: secretStore.credentials(secret) });
	};
	for (const ep of api.config.endpoints) {
		// copia de ejecución; _netGuard no es enumerable, así que no cambia los hashes de caché
		const { sparqlUpdate, auth, ...rest } = ep;
		const runtimeEp = { ...rest };
		if (sparqlUpdate != null)
			runtimeEp.sparqlUpdate = sparqlUpdate;
		Object.defineProperty(runtimeEp, '_netGuard', { value: netGuard && ep.type !== 'files' });
		withAuth(runtimeEp, auth, ep.type === 'crafts' || ep.type === 'rest' ? ep.baseURL : ep.sparqlURI);
		// dic-26 (fase 4): dónde va el token de un endpoint REST con apiKey (no enumerable, como auth)
		if (ep.type === 'rest' && auth?.apiKey != null)
			Object.defineProperty(runtimeEp, 'apiKey', { value: auth.apiKey });
		api.endpointsById[ep.id] = runtimeEp;
		// endpoint de actualización normalizado, con type "sparql"
		if (sparqlUpdate) {
			const { auth: updateAuth, ...updateRest } = sparqlUpdate;
			const epu = {
				...updateRest,
				id: ep.id + '_update',
				type: 'sparql'
			};
			Object.defineProperty(epu, '_netGuard', { value: netGuard });
			// replico info del endpoint contenedor si no estuviera incluida
			epu.sparqlURI ??= ep.sparqlURI;
			epu.graphURI ??= ep.graphURI;
			epu.httpMethod ??= ep.httpMethod;
			withAuth(epu, updateAuth ?? auth, epu.sparqlURI);
			api.endpointsById[epu.id] = epu;
		}
	}
	return api;
}

// GUARDADO DE LA CONFIGURACIÓN (y alta en el usuario, con tokens si es nueva)
async function save(apiconf, owner) {
	const path = apiFilePath(apiconf.apiId);
	userStore.registerApi(owner, apiconf.apiId);
	try {
		await userStore.save();
	} catch (err) {
		throw new Error(`Error updating the users file: ${err.message}`);
	}
	try {
		await util.saveFile(path, apiconf);
	} catch (err) {
		throw new Error(`Error saving the API file: ${err.message}`);
	}
	logger.info(`API "${apiconf.apiId}" has been saved`, { event: 'api' });
}

// DESPLIEGUE
async function deploy(api) {
	const apiId = api.config.apiId;
	// borro la caché y los limitadores de la API de test y de la versión previa
	dataManager.cleanAPICache(`${apiId}_testing`);
	sparqlClient.removeLimiters(`${apiId}_testing`);
	if (apis[apiId] != null) {
		dataManager.cleanAPICache(apiId);
		sparqlClient.removeLimiters(apiId);
	}
	// endpoints de ficheros eliminados y nuevos (con los límites de su propietario)
	// dic-26 (fase 2): un endpoint que cambia de dataset cuenta como eliminado y nuevo
	const changes = getFilesEndpointChanges(apis[apiId], api);
	for (const ep of changes.removed)
		await duckdbManager.removeEndpoint(apiId, ep.id);
	const limits = userStore.getDuckdbLimits(api.owner);
	for (const ep of changes.added)
		await duckdbManager.initializeEndpoint(apiId, ep.id, limits, { dataset: ep.dataset, owner: api.owner });
	// dic-26 (fase 5): tablas de los ficheros escribibles (creadas vacías, o convertidas a su declaración)
	for (const ep of api.config.endpoints.filter(e => e.type === 'files'))
		for (const decl of (ep.files ?? []).filter(f => f.writable === true))
			await duckdbManager.ensureWritableTable(apiId, ep.id, decl);
	apis[apiId] = api;
	logger.info(`API "${apiId}" has been deployed`, { event: 'api' });
}

// BORRADO
async function remove(api, owner) {
	const apiId = api.config.apiId;
	try {
		await util.deleteFile(apiFilePath(apiId));
	} catch (err) {
		throw new Error(`Error deleting the API file: ${err.message}`);
	}
	if (owner != null) {
		userStore.unregisterApi(owner, apiId);
		await userStore.save();
	}
	dataManager.cleanAPICache(apiId);
	sparqlClient.removeLimiters(apiId);
	const changes = getFilesEndpointChanges(api, null);
	await duckdbManager.deleteAPI(apiId, changes.removed.map(ep => ep.id));
	delete apis[apiId];
	logger.info(`API "${apiId}" has been deleted`, { event: 'api' });
}

function getFilesEndpointChanges(previousApi, nextApi) {
	const filesEps = api => new Map((api?.config?.endpoints ?? [])
		.filter(ep => ep.type === 'files')
		.map(ep => [`${ep.id}|${ep.dataset ?? ''}`, ep]));
	const previous = filesEps(previousApi);
	const next = filesEps(nextApi);
	return {
		added: [...next].filter(([key]) => !previous.has(key)).map(([, ep]) => ep),
		removed: [...previous].filter(([key]) => !next.has(key)).map(([, ep]) => ep),
		unchanged: [...next].filter(([key]) => previous.has(key)).map(([, ep]) => ep)
	};
}

// ENDPOINTS DE FICHEROS DE UN USUARIO (uno por almacenamiento: un dataset cuenta una vez)
function filesEndpointsOf(owner) {
	const result = [];
	const seen = new Set();
	for (const apiId of userStore.apisOf(owner)) {
		for (const ep of apis[apiId]?.config.endpoints ?? []) {
			if (ep.type !== 'files')
				continue;
			const storage = duckdbManager.storageKeyOf(apiId, ep.id);
			if (storage == null || seen.has(storage))
				continue;
			seen.add(storage);
			result.push({ apiId, endpoint: ep.id, storage });
		}
	}
	return result;
}
// espacio ocupado por los ficheros de un usuario (sin contar el fichero que se va a reemplazar)
async function usedBytes(owner, replacing) {
	const replacingStorage = replacing ? duckdbManager.storageKeyOf(replacing.apiId, replacing.endpoint) : null;
	let total = 0;
	for (const { apiId, endpoint, storage } of filesEndpointsOf(owner)) {
		for (const file of await duckdbManager.listFiles(apiId, endpoint)) {
			if (storage === replacingStorage && file.alias === replacing.alias)
				continue;
			total += Number(file.uploadedSize);
		}
	}
	return total;
}
// aplica los límites de DuckDB actuales del usuario a sus endpoints de ficheros
async function reconfigureFilesEndpoints(owner) {
	const limits = userStore.getDuckdbLimits(owner);
	for (const { apiId, endpoint } of filesEndpointsOf(owner))
		await duckdbManager.reconfigureEndpoint(apiId, endpoint, limits);
}

// APIs que usan un secreto
// APIs que usan un secreto (el de owner con ese nombre), según la resolución de cada una
function usingSecret(owner, name) {
	const secret = secretStore.get(owner, name);
	if (secret == null)
		return [];
	return ids().filter(apiId => authTargets(apis[apiId].config)
		.some(target => secretStore.resolve(target.auth, apis[apiId].owner) === secret));
}

module.exports = {
	get,
	ids,
	loadAll,
	prepareConfig,
	usingSecret,
	authTargets,
	checkSecret,
	create,
	save,
	deploy,
	remove,
	usedBytes,
	reconfigureFilesEndpoints,
	getFilesEndpointChanges,
	apiFilePath
};
