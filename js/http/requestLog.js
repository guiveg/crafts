// Registro de cada petición y envío opcional de analíticas (GA4, Measurement Protocol)
// dic-26 (fase 1): extraído de app.js; el token no se guarda (sólo un hash corto),
// la IP sale de req.ip (respeta trustProxy) y el id anónimo de analíticas usa HMAC con clave diaria
const responseTime = require('response-time');

const config = require('../config');
const logger = require('../logger');
const util = require('../util');

let warnedForwarded = false;

// categoría de la llamada para las analíticas (por la ruta de Express, no por la URL)
function analyticsCategory(req) {
	const routePath = req.route?.path;
	switch (routePath) {
		case undefined:
			return req.path === '/' ? 'index' : null;
		case '/users': return 'users';
		case '/users/:login/:actKey': return 'actKey';
		case '/users/:login':
		case '/users/:login/quotas': return 'user';
		case '/apis': return 'apis';
		case '/apis/:apiId': return 'api';
		case '/apis/:apiId/tokens': return 'apiTokens';
		case '/apis/:apiId/resource': return 'resource';
		case '/apis/:apiId/resources': return 'resources';
		case '/apis/:apiId/query': return 'query';
		default: return routePath.includes('/files') ? 'file' : null;
	}
}

function sendAnalytics(clientId, params) {
	const url = `${config.gaURLbase}?measurement_id=${config.gaMeasurementId}&api_secret=${config.gaApiSecret}`;
	fetch(url, {
		signal: AbortSignal.timeout(1000),
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ client_id: clientId, events: [{ name: 'api_call', params }] })
	}).catch(() => {
		// las analíticas nunca afectan al servicio
	});
}

// la IP se toma al llegar la petición: al responder, el socket puede estar ya cerrado
function captureIp(req, res, next) {
	if (!warnedForwarded && !req.app.get('trust proxy') && req.headers['x-forwarded-for'] != null) {
		warnedForwarded = true;
		logger.warn('Requests arrive with X-Forwarded-For but "trustProxy" is not configured: the client IP will be the proxy\'s');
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
			logger.error({ error: error.message, info: 'Could not log a request' });
		} catch { /* nada más que hacer */ }
	}
});

const middleware = [captureIp, logResponse];

function logRequest(req, res, time) {
	if (req.path === '/favicon.ico')
		return;
	const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';

	const logmess = {
		method: req.method,
		url: req.originalUrl,
		status: res.statusCode
	};
	if (req.quuid != null)
		logmess.reqId = req.quuid;
	if (req.login != null)
		logmess.user = req.login;
	if (req.token != null)
		logmess.token = util.shortHash(req.token);
	const ip = req.clientIp;
	if (ip != null)
		logmess.clientIP = ip;
	if (res.errorMessage != null)
		logmess.error = res.errorMessage;
	if (res.loc != null)
		logmess.location = res.loc;
	if (req.params?.apiId != null)
		logmess.apiId = req.params.apiId;
	// consultas
	if (res.cached != null)
		logmess.cached = res.cached;
	if (res.numberOfQueries != null)
		logmess.numberOfQueries = res.numberOfQueries;
	if (res.allQueries != null)
		logmess.allQueries = res.allQueries;
	if (res.numberOfQueries != null && res.allQueries != null && res.allQueries > 0)
		logmess.percCacheHit = Number((100 * (res.allQueries - res.numberOfQueries) / res.allQueries).toFixed(2));
	// actualizaciones
	if (res.deletedTriples != null)
		logmess.deletedTriples = res.deletedTriples;
	if (res.insertedTriples != null)
		logmess.insertedTriples = res.insertedTriples;
	logmess.timeMilliseconds = Number(time.toFixed(2));

	logger.log({ level, message: logmess });

	if (config.gaMeasurementId == null)
		return;
	const cat = analyticsCategory(req);
	if (cat == null)
		return;
	// id anónimo: usuario, token + IP o IP; con HMAC de clave diaria, no reversible
	const ida = req.login != null ? util.anonId(req.login)
		: req.token != null ? util.anonId(req.token + ip)
		: util.anonId(ip);
	const evdata = { cat, method: req.method, status_code: res.statusCode, duration_ms: Number(time.toFixed(0)) };
	if (logmess.apiId != null)
		evdata.api_id = logmess.apiId;
	if (req.query?.id != null)
		evdata.id = req.query.id;
	if (cat === 'resources' && req.query?.iris != null)
		evdata.num_resources = Array.isArray(req.query.iris) ? req.query.iris.length : 1;
	if (logmess.cached != null)
		evdata.cached = logmess.cached;
	if (logmess.numberOfQueries != null)
		evdata.sent_queries = logmess.numberOfQueries;
	if (logmess.percCacheHit != null)
		evdata.cache_hit_pct = logmess.percCacheHit;
	if (logmess.insertedTriples != null)
		evdata.inserted_triples = logmess.insertedTriples;
	if (logmess.deletedTriples != null)
		evdata.deleted_triples = logmess.deletedTriples;
	sendAnalytics(ida, evdata);
}

module.exports = { middleware };
