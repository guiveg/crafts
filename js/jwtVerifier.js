// dic-26 (fase 5, paso 2): verificación de JWT de los emisores que declara root en data/config.js (issuers) y
// seudónimos de los usuarios finales
//
// issuers: { nombre: { issuer, jwksUri, algorithms?, clockToleranceS? } }
// - issuer: el "iss" que se admite (texto, o lista: Google usa "https://accounts.google.com" y "accounts.google.com")
// - jwksUri: las claves públicas del emisor (JWKS); se guardan lo que diga su Cache-Control (entre 1 minuto y 1 día) y
//   se vuelven a pedir si llega un "kid" desconocido, como mucho una vez por minuto
// - algorithms: RS256 por defecto; se admiten RS256, RS384, RS512, PS256, ES256 y ES384 (nunca "none" ni HS*)
// - clockToleranceS: margen para exp, nbf e iat (60 s por defecto)
// - jwksMinRefreshS: tiempo mínimo entre dos peticiones de las claves (60 s por defecto; un kid desconocido no puede
//   hacer que CRAFTS pida las claves al emisor una y otra vez)
// Sólo se verifica con node:crypto, sin dependencias. Las APIs citan los emisores por su nombre: una API no puede
// hacer que CRAFTS pida claves a una URL cualquiera.
//
// El seudónimo de un usuario es HMAC-SHA256(clave del servidor, emisor + " " + sub + " " + ámbito), en base64url de 22
// caracteres (el emisor por su nombre en data/config.js). La clave se crea en data/pseudonym.key (fuera de git) la
// primera vez que hace falta, con el primer JWT que se comprueba, y no se debe cambiar: con otra, los seudónimos
// guardados ya no corresponden a nadie. No se guarda ni el sub, ni el correo, ni el nombre.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');

class AuthError extends Error {
	constructor(message, status = 401) {
		super(message);
		this.status = status;
	}
}

const ALGORITHMS = {
	RS256: { hash: 'sha256', kty: 'RSA' },
	RS384: { hash: 'sha384', kty: 'RSA' },
	RS512: { hash: 'sha512', kty: 'RSA' },
	PS256: { hash: 'sha256', kty: 'RSA', padding: crypto.constants.RSA_PKCS1_PSS_PADDING },
	ES256: { hash: 'sha256', kty: 'EC', dsaEncoding: 'ieee-p1363' },
	ES384: { hash: 'sha384', kty: 'EC', dsaEncoding: 'ieee-p1363' }
};
const MAX_TOKEN_LENGTH = 8192;
const JWKS_MIN_TTL_MS = 60 * 1000;
const JWKS_MAX_TTL_MS = 24 * 3600 * 1000;
const JWKS_DEFAULT_TTL_MS = 3600 * 1000;
const JWKS_REFRESH_MS = 60 * 1000;
const JWKS_TIMEOUT_MS = 5000;

// ¿parece un JWT? (tres partes en base64url separadas por puntos; los tokens de CRAFTS no tienen puntos)
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const looksLikeJwt = token => typeof token === 'string' && token.length <= MAX_TOKEN_LENGTH && JWT_SHAPE.test(token);

function issuerConfig(name) {
	const issuer = config.issuers?.[name];
	return issuer == null ? null : issuer;
}

// CLAVES (JWKS) por emisor: { keys: Map(kid -> KeyObject), expires, fetchedAt, pending }
const jwksCache = new Map();
async function fetchJwks(name, issuer) {
	const response = await fetch(issuer.jwksUri, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS), redirect: 'error',
		headers: { Accept: 'application/json' } });
	if (!response.ok)
		throw new Error(`HTTP ${response.status}`);
	const body = await response.json();
	const keys = new Map();
	for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
		if (jwk.use != null && jwk.use !== 'sig')
			continue;
		try {
			keys.set(jwk.kid ?? '', { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), kty: jwk.kty, alg: jwk.alg });
		} catch {
			// una clave que no se entiende se ignora
		}
	}
	const maxAge = /max-age=(\d+)/i.exec(response.headers.get('cache-control') ?? '')?.[1];
	const ttl = maxAge == null ? JWKS_DEFAULT_TTL_MS : Math.min(JWKS_MAX_TTL_MS, Math.max(JWKS_MIN_TTL_MS, Number(maxAge) * 1000));
	const entry = { keys, expires: Date.now() + ttl, fetchedAt: Date.now() };
	jwksCache.set(name, entry);
	return entry;
}
const pendingJwks = new Map();
async function keysOf(name, issuer, { refresh = false } = {}) {
	const entry = jwksCache.get(name);
	const now = Date.now();
	const needed = entry == null || entry.expires <= now || refresh;
	const allowed = entry == null || now - entry.fetchedAt >= (issuer.jwksMinRefreshS ?? JWKS_REFRESH_MS / 1000) * 1000;
	if (!needed || !allowed)
		return entry?.keys ?? new Map();
	// una sola petición a la vez por emisor
	if (!pendingJwks.has(name))
		pendingJwks.set(name, fetchJwks(name, issuer).finally(() => pendingJwks.delete(name)));
	try {
		return (await pendingJwks.get(name)).keys;
	} catch (error) {
		// si falla, se siguen usando las que había (y no se vuelve a pedir hasta dentro de un minuto)
		if (entry != null) {
			entry.fetchedAt = now;
			return entry.keys;
		}
		throw error;
	}
}

function decodePart(part) {
	try {
		return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
	} catch {
		throw new AuthError('Unauthorized: the token is not a valid JWT');
	}
}

// claims de un JWT válido de ese emisor y para esa audiencia; si no, AuthError (401)
async function verify(token, { issuer: name, audience }) {
	const issuer = issuerConfig(name);
	if (issuer == null)
		throw new AuthError(`The issuer "${name}" is not configured in this server`, 500);
	if (!looksLikeJwt(token))
		throw new AuthError('Unauthorized: the token is not a valid JWT');
	const [ h, p, s ] = token.split('.');
	const header = decodePart(h);
	const claims = decodePart(p);
	const allowed = issuer.algorithms ?? [ 'RS256' ];
	const alg = ALGORITHMS[header?.alg];
	if (alg == null || !allowed.includes(header.alg))
		throw new AuthError('Unauthorized: the algorithm of the token is not accepted');
	let keys = await keysOf(name, issuer).catch(() => {
		throw new AuthError(`The keys of the issuer "${name}" could not be fetched`, 503);
	});
	let entry = keys.get(header.kid ?? '');
	if (entry == null) {
		// clave nueva del emisor (rotación)
		keys = await keysOf(name, issuer, { refresh: true }).catch(() => keys);
		entry = keys.get(header.kid ?? '');
	}
	if (entry == null || entry.kty !== alg.kty || (entry.alg != null && entry.alg !== header.alg))
		throw new AuthError('Unauthorized: the token is not signed by a key of the issuer');
	const signature = Buffer.from(s, 'base64url');
	const keyOptions = { key: entry.key, ...(alg.dsaEncoding ? { dsaEncoding: alg.dsaEncoding } : {}),
		...(alg.padding ? { padding: alg.padding, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST } : {}) };
	let valid = false;
	try {
		valid = crypto.verify(alg.hash, Buffer.from(`${h}.${p}`), keyOptions, signature);
	} catch {
		valid = false;
	}
	if (!valid)
		throw new AuthError('Unauthorized: the signature of the token is not valid');
	// claims
	const now = Date.now() / 1000;
	const tolerance = issuer.clockToleranceS ?? 60;
	const issuers = Array.isArray(issuer.issuer) ? issuer.issuer : [ issuer.issuer ];
	if (!issuers.includes(claims?.iss))
		throw new AuthError('Unauthorized: the token is not from the expected issuer');
	const audiences = Array.isArray(claims.aud) ? claims.aud : [ claims.aud ];
	if (audience == null || !audiences.includes(audience))
		throw new AuthError('Unauthorized: the token is not for this application');
	if (typeof claims.exp !== 'number' || claims.exp + tolerance < now)
		throw new AuthError('Unauthorized: the token has expired');
	if (typeof claims.nbf === 'number' && claims.nbf - tolerance > now)
		throw new AuthError('Unauthorized: the token is not valid yet');
	if (typeof claims.iat === 'number' && claims.iat - tolerance > now)
		throw new AuthError('Unauthorized: the token was issued in the future');
	if (typeof claims.sub !== 'string' || claims.sub === '')
		throw new AuthError('Unauthorized: the token has no subject');
	return claims;
}

// SEUDÓNIMOS
let pseudonymKey = null;
function keyFile() {
	return config.pseudonymKeyFile ?? path.join(config.dataPath ?? 'data', 'pseudonym.key');
}
function loadPseudonymKey() {
	if (pseudonymKey != null)
		return pseudonymKey;
	const file = keyFile();
	try {
		pseudonymKey = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
	} catch (error) {
		if (error.code !== 'ENOENT')
			throw error;
		const key = crypto.randomBytes(32);
		fs.writeFileSync(file, key.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
		pseudonymKey = key;
	}
	if (pseudonymKey.length < 32)
		throw new Error(`The pseudonym key in ${file} is too short`);
	return pseudonymKey;
}
// dic-26 (revisión): con el nombre del emisor en el servidor, no con el "iss" del token: Google firma unos tokens con
// "https://accounts.google.com" y otros con "accounts.google.com", y el mismo usuario tenía dos seudónimos
function pseudonym(issuerName, sub, scope) {
	return crypto.createHmac('sha256', loadPseudonymKey())
		.update(`${issuerName} ${sub} ${scope}`)
		.digest('base64url')
		.slice(0, 22);
}

module.exports = { AuthError, verify, pseudonym, looksLikeJwt, loadPseudonymKey, ALGORITHMS };
