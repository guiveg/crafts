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
async function loadAll() {
	for (const login of userStore.logins()) {
		for (const apiId of userStore.apisOf(login)) {
			try {
				const path = apiFilePath(apiId);
				if (!await util.checkFile(path))
					throw new Error('No configuration file');
				let apiConfig = await util.loadFile(path);
				if (apiConfig.apiId == null || apiConfig.apiId !== apiId)
					throw new Error('The configuration has a wrong apiId');
				// dic-26: migración de configuraciones antiguas (v2) al esquema actual
				const migration = configMigrator.migrate(apiConfig);
				if (migration.changed) {
					await util.saveFile(`${path}.v${migration.fromVersion}.bak`, apiConfig);
					await util.saveFile(path, migration.config);
					logger.warn({ apiId, notes: migration.notes,
						info: `API configuration migrated from v${migration.fromVersion}; previous version kept as backup` });
					apiConfig = migration.config;
				}
				// no se vuelve a validar el modelo: se validó al publicarlo
				await deploy(create(apiConfig, false, login));
			} catch (err) {
				logger.error('The initialization of the API "' + apiId + '" has failed: ' + err.message);
			}
		}
	}
	logger.info('The initialization of the APIs has finished');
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
	for (const ep of api.config.endpoints) {
		// copia de ejecución; _netGuard no es enumerable, así que no cambia los hashes de caché
		const runtimeEp = { ...ep };
		Object.defineProperty(runtimeEp, '_netGuard', { value: netGuard && ep.type !== 'files' });
		api.endpointsById[ep.id] = runtimeEp;
		// endpoint de actualización normalizado, con type "sparql"
		if (ep.sparqlUpdate) {
			const epu = {
				...ep.sparqlUpdate,
				id: ep.id + '_update',
				type: 'sparql'
			};
			Object.defineProperty(epu, '_netGuard', { value: netGuard });
			// replico info del endpoint contenedor si no estuviera incluida
			epu.sparqlURI ??= ep.sparqlURI;
			epu.graphURI ??= ep.graphURI;
			epu.httpMethod ??= ep.httpMethod;
			epu.authInfo ??= ep.authInfo;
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
	logger.info(`API "${apiconf.apiId}" has been saved`);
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
	// endpoints de ficheros nuevos (con los límites de su propietario) y eliminados
	const changes = getFilesEndpointChanges(apis[apiId], api);
	const limits = userStore.getDuckdbLimits(api.owner);
	for (const epid of changes.added)
		await duckdbManager.initializeEndpoint(apiId, epid, limits);
	for (const epid of changes.removed)
		await duckdbManager.removeEndpoint(apiId, epid);
	apis[apiId] = api;
	logger.info(`API "${apiId}" has been deployed`);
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
	await duckdbManager.deleteAPI(apiId, changes.removed);
	delete apis[apiId];
	logger.info(`API "${apiId}" has been deleted`);
}

function getFilesEndpointChanges(previousApi, nextApi) {
	const filesIds = api => new Set((api?.config?.endpoints ?? [])
		.filter(ep => ep.type === 'files').map(ep => ep.id));
	const previous = filesIds(previousApi);
	const next = filesIds(nextApi);
	return {
		added: [...next].filter(epid => !previous.has(epid)),
		removed: [...previous].filter(epid => !next.has(epid)),
		unchanged: [...next].filter(epid => previous.has(epid))
	};
}

// ENDPOINTS DE FICHEROS DE UN USUARIO
function filesEndpointsOf(owner) {
	const result = [];
	for (const apiId of userStore.apisOf(owner)) {
		for (const ep of apis[apiId]?.config.endpoints ?? []) {
			if (ep.type === 'files')
				result.push({ apiId, endpoint: ep.id });
		}
	}
	return result;
}
// espacio ocupado por los ficheros de un usuario (sin contar el fichero que se va a reemplazar)
async function usedBytes(owner, replacing) {
	let total = 0;
	for (const { apiId, endpoint } of filesEndpointsOf(owner)) {
		for (const file of await duckdbManager.listFiles(apiId, endpoint)) {
			if (replacing && apiId === replacing.apiId && endpoint === replacing.endpoint && file.alias === replacing.alias)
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

module.exports = {
	get,
	ids,
	loadAll,
	create,
	save,
	deploy,
	remove,
	usedBytes,
	reconfigureFilesEndpoints
};
