// Límites por IP del registro, la activación y las autenticaciones fallidas
// dic-26 (fase 1): las consultas no tienen límite; sólo se frena el abuso de las rutas de cuentas
const { rateLimit } = require('express-rate-limit');
const { LRUCache } = require('lru-cache');

const config = require('../config');
const logger = require('../logger');
const { HttpError } = require('./errors');

const passThrough = (req, res, next) => next();

function limiter(name, message) {
	const settings = config.rateLimits[name];
	if (settings == null)
		return passThrough;
	return rateLimit({
		windowMs: settings.windowMs,
		limit: settings.limit,
		standardHeaders: 'draft-7',
		legacyHeaders: false,
		// el aviso de X-Forwarded-For sin trustProxy ya lo da requestLog.js
		validate: { xForwardedForHeader: false },
		handler: (req, res) => {
			res.errorMessage = message;
			logger.warn(`rate limit "${name}" reached`, { event: 'security', ip: req.ip, url: req.originalUrl });
			res.status(429).json({ status: 429, message });
		}
	});
}

const registration = limiter('registration', 'Too many registrations from this address. Please try again later');
const activation = limiter('activation', 'Too many activation attempts from this address. Please try again later');
const geometries = limiter('geometries', 'Too many geometries from this address. Please try again later');

// autenticaciones Basic fallidas por IP (los aciertos no cuentan)
const failedAuthSettings = config.rateLimits.failedAuth;
const failures = failedAuthSettings == null ? null
	: new LRUCache({ max: 50000, ttl: failedAuthSettings.windowMs });

function checkNotBlocked(ip) {
	if (failures != null && (failures.get(ip) ?? 0) >= failedAuthSettings.limit)
		throw new HttpError(429, 'Too many failed authentications from this address. Please try again later');
}
function recordFailure(ip) {
	if (failures == null)
		return;
	const count = (failures.get(ip) ?? 0) + 1;
	// la ventana se cuenta desde el primer fallo
	failures.set(ip, count, { noUpdateTTL: count > 1 });
	if (count === failedAuthSettings.limit)
		logger.warn('too many failed authentications; address blocked for a while', { event: 'security', ip });
}

module.exports = { registration, activation, geometries, checkNotBlocked, recordFailure };
