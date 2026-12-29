// Telemetría de cada petición (dic-26): contadores por fuente y de la caché, registro con su reqId
// y su apiId, y avisos de las llamadas lentas. Los contadores van en qinfo.stats, que comparten las
// APIs anidadas de la misma petición; sólo los tocan las hojas (cliente SPARQL, DuckDB, llamadas a
// otras APIs y la caché), así que el resto del código no tiene que arrastrarlos
const { performance } = require('node:perf_hooks');
const { randomUUID } = require('node:crypto');

const config = require('./config');
const logger = require('./logger');
const metrics = require('./metrics');

// fuentes de datos: llamadas y tiempo sumado (las locales sólo se cuentan: su tiempo es el de la
// otra API, que ya cuenta sus propias fuentes)
const SOURCES = ['sparql', 'files', 'remote', 'http']; // dic-26 (fase 4): http, endpoints REST

function newStats() {
	return {
		sparql: 0, sparqlMs: 0,
		files: 0, filesMs: 0,
		remote: 0, remoteMs: 0,
		http: 0, httpMs: 0,
		local: 0,
		cacheHits: 0, cacheMisses: 0
	};
}

// middleware: identificador y contadores de la petición
function middleware(req, res, next) {
	req.quuid = randomUUID();
	req.stats = newStats();
	next();
}

// qinfo de una petición: lo que necesitan las capas de datos
function qinfoOf(req, extra = {}) {
	return { quuid: req.quuid, apiId: req.params?.apiId, depth: depthOf(req), stats: req.stats, ...extra };
}

// profundidad que trae una petición de otro CRAFTS (cabecera X-Crafts-Depth)
const DEPTH_HEADER = 'X-Crafts-Depth';
function depthOf(req) {
	const depth = Number.parseInt(req.get?.(DEPTH_HEADER) ?? '', 10);
	return Number.isInteger(depth) && depth > 0 && depth <= 100 ? depth : 0;
}

// registro con reqId y apiId (uno por qinfo; las APIs anidadas tienen el suyo)
function log(qinfo) {
	if (qinfo == null || qinfo.quuid == null)
		return logger;
	if (qinfo.log == null || qinfo.log.apiId !== qinfo.apiId) {
		const child = logger.child({ reqId: qinfo.quuid, ...(qinfo.apiId != null ? { apiId: qinfo.apiId } : {}) });
		child.apiId = qinfo.apiId;
		qinfo.log = child;
	}
	return qinfo.log;
}

// mide una llamada a una fuente: la cuenta, suma su tiempo y avisa si tarda más de slowMs;
// detail (endpoint, consulta…) acompaña al aviso y se puede completar durante la llamada
// dic-26: y la apunta en las métricas del servicio (/health), con su error si lo hubo
async function measure(qinfo, source, detail, fn) {
	const start = performance.now();
	let failure = null;
	try {
		return await fn();
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		const ms = performance.now() - start;
		metrics.endpointCall(qinfo?.apiId, source, detail?.endpoint, ms, failure);
		const stats = qinfo?.stats;
		if (stats != null) {
			stats[source]++;
			stats[`${source}Ms`] += ms;
		}
		if (ms > slowMs())
			log(qinfo).warn({ event: 'slow', source, ms: Math.round(ms), ...detail });
	}
}
function slowMs() {
	return config.slowCallMs ?? 5000;
}

// llamada en proceso a otra API del servidor
function countLocal(qinfo) {
	if (qinfo?.stats != null)
		qinfo.stats.local++;
}
// dic-26: llamada en proceso a otra API del servidor por un endpoint "crafts", que se cuenta en las estadísticas de la
// petición (sin tiempo: el de sus fuentes ya se suma) y se mide en las métricas del endpoint de la API que llama
async function measureLocal(qinfo, endpointId, fn) {
	countLocal(qinfo);
	const start = performance.now();
	let failure = null;
	try {
		return await fn();
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		metrics.endpointCall(qinfo?.apiId, 'local', endpointId, performance.now() - start, failure);
	}
}

// búsqueda en la caché (recursos y resultados de consultas)
function cacheLookup(qinfo, hit) {
	metrics.cacheLookup(qinfo?.apiId, hit);
	if (qinfo?.stats == null)
		return;
	if (hit)
		qinfo.stats.cacheHits++;
	else
		qinfo.stats.cacheMisses++;
}

module.exports = {
	SOURCES,
	DEPTH_HEADER,
	newStats,
	middleware,
	qinfoOf,
	depthOf,
	log,
	measure,
	countLocal,
	measureLocal,
	cacheLookup
};
