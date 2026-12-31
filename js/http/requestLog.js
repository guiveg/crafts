// Registro de cada petición y su evento de analíticas (dic-26: esquema común con SCRAPI)
// - una línea "request" por petición, plana: qué se pidió, a quién, cómo acabó, cuántas llamadas
//   hizo a cada fuente (con su tiempo sumado) y cuántas búsquedas en la caché acertaron
// - un evento "api_call" para GA4 con los mismos datos, sin los tiempos parciales ni lo personal
// - el token no se guarda (sólo un hash corto), la IP sale de req.ip (respeta trustProxy) y el id
//   anónimo de analíticas usa HMAC con clave diaria
const responseTime = require('response-time');

const logger = require('../logger');
const util = require('../util');
const telemetry = require('../telemetry');
const analytics = require('./analytics');
const metrics = require('../metrics');

let warnedForwarded = false;

// tipo de petición, por la ruta de Express (no por la URL); null si no se registra en analíticas
const KINDS = {
	'/users': 'users',
	'/users/:login/:actKey': 'activation',
	'/users/:login': 'user',
	'/users/:login/quotas': 'user',
	'/secrets': 'secrets',
	'/users/:login/secrets': 'secrets',
	'/users/:login/secrets/:name': 'secrets',
	'/apis': 'apis',
	'/apis/:apiId': 'api',
	'/apis/:apiId/validate': 'validate',
	'/apis/:apiId/versions': 'versions',
	'/apis/:apiId/versions/:version': 'versions',
	'/apis/:apiId/versions/:version/restore': 'versions',
	'/apis/:apiId/openapi.json': 'openapi',
	'/apis/:apiId/tokens': 'tokens',
	'/apis/:apiId/cache': 'cache',
	'/apis/:apiId/cleanCache': 'cache',
	'/apis/:apiId/resource': 'resource',
	'/apis/:apiId/resources': 'resources',
	'/apis/:apiId/query': 'query',
	'/apis/:apiId/health': 'health',
	'/health/details': 'health'
};
function kindOf(req) {
	const routePath = req.route?.path;
	if (routePath != null)
		return KINDS[routePath] ?? (routePath.includes('/files') ? 'files' : null);
	if (req.path === '/')
		return 'index';
	// documentación: sólo la página, no sus ficheros
	if (/^(\/apis\/[^/]+)?\/docs\/?$/.test(req.path))
		return 'docs';
	return null;
}

// la IP se toma al llegar la petición: al responder, el socket puede estar ya cerrado
function captureIp(req, res, next) {
	if (!warnedForwarded && !req.app.get('trust proxy') && req.headers['x-forwarded-for'] != null) {
		warnedForwarded = true;
		logger.warn('Requests arrive with X-Forwarded-For but "trustProxy" is not configured: the client IP will be the proxy\'s',
			{ event: 'startup' });
	}
	try {
		req.clientIp = req.ip?.replace(/^::ffff:/, '');
	} catch {
		req.clientIp = undefined;
	}
	next();
}

// el registro nunca debe romper una respuesta
const logResponse = responseTime((req, res, time) => {
	try {
		logRequest(req, res, time);
	} catch (error) {
		try {
			logger.error('Could not log a request', { event: 'error', error: error.message });
		} catch { /* nada más que hacer */ }
	}
});

const middleware = [telemetry.middleware, captureIp, logResponse];

// número de IRIs pedidas
function irisOf(req, kind) {
	if (kind === 'resource')
		return req.query?.iri != null ? 1 : undefined;
	if (kind === 'resources' && req.query?.iris != null)
		return Array.isArray(req.query.iris) ? req.query.iris.length : 1;
	return undefined;
}

// línea del registro (los contadores a cero no se escriben)
function requestEntry(req, res, time, kind) {
	const entry = {
		event: 'request',
		method: req.method,
		url: req.originalUrl,
		status: res.statusCode
	};
	if (req.quuid != null)
		entry.reqId = req.quuid;
	if (req.login != null)
		entry.user = req.login;
	if (req.token != null)
		entry.token = util.shortHash(req.token);
	// dic-26 (fase 5, paso 2): el usuario final, por un hash corto de su seudónimo
	if (req.subject != null)
		entry.subject = util.shortHash(req.subject);
	if (req.clientIp != null)
		entry.clientIP = req.clientIp;
	if (req.params?.apiId != null)
		entry.apiId = req.params.apiId;
	if (kind != null)
		entry.kind = kind;
	if (req.query?.id != null && typeof req.query.id === 'string')
		entry.target = req.query.id;
	const iris = irisOf(req, kind);
	if (iris != null)
		entry.iris = iris;
	const depth = telemetry.depthOf(req);
	if (depth > 0)
		entry.depth = depth;
	if (res.errorMessage != null)
		entry.error = res.errorMessage;
	if (res.loc != null)
		entry.location = res.loc;
	const stats = req.stats;
	if (stats != null) {
		for (const source of telemetry.SOURCES) {
			if (stats[source] > 0) {
				entry[source] = stats[source];
				entry[`${source}Ms`] = Math.round(stats[`${source}Ms`]);
			}
		}
		if (stats.local > 0)
			entry.local = stats.local;
		if (stats.cacheHits + stats.cacheMisses > 0) {
			entry.cacheHits = stats.cacheHits;
			entry.cacheMisses = stats.cacheMisses;
		}
	}
	const triples = res.locals?.triples;
	if (triples?.inserted != null)
		entry.insertedTriples = triples.inserted;
	if (triples?.deleted != null)
		entry.deletedTriples = triples.deleted;
	entry.timeMilliseconds = Number(time.toFixed(2));
	return entry;
}

// evento de GA4 (nombres de parámetros en snake_case; dimensiones: kind, method, api_id, target,
// status_code; el resto son métricas)
function analyticsParams(entry) {
	const params = { kind: entry.kind, method: entry.method, status_code: entry.status, duration_ms: Math.round(entry.timeMilliseconds) };
	if (entry.apiId != null)
		params.api_id = entry.apiId;
	if (entry.target != null)
		params.target = entry.target.slice(0, 100);
	const metrics = {
		num_iris: entry.iris,
		cache_hits: entry.cacheHits,
		cache_misses: entry.cacheMisses,
		sparql_queries: entry.sparql,
		file_queries: entry.files,
		remote_calls: entry.remote,
		http_calls: entry.http,
		local_calls: entry.local,
		inserted_triples: entry.insertedTriples,
		deleted_triples: entry.deletedTriples
	};
	for (const [name, value] of Object.entries(metrics)) {
		if (value != null)
			params[name] = value;
	}
	return params;
}

function logRequest(req, res, time) {
	if (req.path === '/favicon.ico')
		return;
	const kind = kindOf(req);
	const entry = requestEntry(req, res, time, kind);
	const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
	logger.log({ level, ...entry });
	// dic-26: métricas del servicio (/health)
	metrics.request(entry.apiId, kind, res.statusCode, time);

	// analíticas: no las peticiones que vienen de otro CRAFTS (las cuenta el que llama)
	if (kind == null || entry.depth != null || !analytics.enabled())
		return;
	// id anónimo: usuario, token + IP o IP; con HMAC de clave diaria, no reversible
	const clientId = req.login != null ? util.anonId(req.login)
		: req.token != null ? util.anonId(req.token + req.clientIp)
		: util.anonId(req.clientIp);
	analytics.track(clientId, analyticsParams(entry));
}

module.exports = { middleware, kindOf, requestEntry, analyticsParams };
