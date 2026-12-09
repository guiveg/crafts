// Usuarios de CRAFTS: fichero de usuarios, credenciales, tokens de las APIs y cuotas
// dic-26 (fase 1): extraído de apiManager.js
const crypto = require('node:crypto');
const { v4: uuidv4 } = require('uuid');
const { LRUCache } = require('lru-cache');

const config = require('./config');
const logger = require('./logger');
const util = require('./util');

const usersFilePath = './' + config.dataPath + '/' + config.usersFile;

// usuarios por login, siempre sin prototipo ("toString" no es un usuario)
let users = Object.create(null);
// índice apiId -> login del dueño (antes se recorrían todos los usuarios en cada petición)
const apiOwners = new Map();

function rebuildOwners() {
	apiOwners.clear();
	for (const login in users) {
		users[login].apis ??= Object.create(null);
		for (const apiId in users[login].apis)
			apiOwners.set(apiId, login);
	}
}

// CARGA (o creación con el usuario root si no existe el fichero)
async function load() {
	if (await util.checkFile(usersFilePath)) {
		logger.info('There is a users file', { event: 'users' });
		users = util.toNullProto(await util.loadFile(usersFilePath));
		rebuildOwners();
		logger.info('Users loaded', { event: 'users' });
		// dic-26 (fase 1): las contraseñas en claro pasan a hashes scrypt
		let migrated = 0;
		for (const login in users) {
			const user = users[login];
			if (typeof user.password === 'string' && !util.isPasswordHash(user.password)) {
				user.password = await util.hashPassword(user.password);
				migrated++;
			}
		}
		if (migrated > 0) {
			await save();
			logger.info(`Passwords of ${migrated} users migrated to scrypt hashes`, { event: 'users' });
		}
		return;
	}
	logger.warn('There is NO users file', { event: 'users' });
	users = Object.create(null);
	users.root = {
		login: 'root',
		password: await util.hashPassword(config.root),
		email: config.rootEmail,
		created: new Date().toISOString(),
		apis: Object.create(null)
	};
	rebuildOwners();
	await save();
}

async function save() {
	await util.saveFile(usersFilePath, users);
}

// CONSULTA
function get(login) {
	return typeof login === 'string' && Object.hasOwn(users, login) ? users[login] : undefined;
}
function logins() {
	return Object.keys(users);
}
// usuario sin contraseña para las respuestas
function publicUser(user) {
	const { password, ...rest } = user;
	return rest;
}

// ALTA Y BAJA
function add(userInfo) {
	userInfo.apis ??= Object.create(null);
	users[userInfo.login] = userInfo;
}
function remove(login) {
	for (const apiId in users[login]?.apis ?? {})
		apiOwners.delete(apiId);
	delete users[login];
}

// AUTENTICACIÓN BASIC
// la contraseña puede contener ":" y es obligatoria; la cuenta tiene que estar activada
// dic-26 (fase 1): scrypt tarda unos 40 ms por diseño, así que se guardan en memoria las credenciales
// ya verificadas; la clave es un HMAC (con clave aleatoria en memoria) de login, contraseña y hash
// guardado, así que si cambia la contraseña la entrada anterior deja de servir. Los fallos no se
// guardan: probar contraseñas sigue costando lo mismo
const credentialsKey = crypto.randomBytes(32);
const verifiedCredentials = new LRUCache({ max: 1000, ttl: 15 * 60 * 1000 });

function parseBasic(authorization) {
	const [scheme, encoded] = String(authorization ?? '').split(' ');
	if (!/^basic$/i.test(scheme ?? '') || !encoded)
		return null;
	const decoded = Buffer.from(encoded, 'base64').toString();
	const sep = decoded.indexOf(':');
	if (sep <= 0)
		return null;
	return { login: decoded.slice(0, sep), password: decoded.slice(sep + 1) };
}
async function checkCredentials(login, password) {
	const user = get(login);
	if (user == null || user.activationKey != null || typeof password !== 'string' || password.length === 0)
		return false;
	const key = crypto.createHmac('sha256', credentialsKey)
		.update(`${login}\0${password}\0${user.password}`).digest('base64');
	if (verifiedCredentials.has(key))
		return true;
	const valid = await util.verifyPassword(password, user.password);
	if (valid)
		verifiedCredentials.set(key, true);
	return valid;
}
// devuelve el login autenticado o null
async function authenticateBasic(authorization) {
	const credentials = parseBasic(authorization);
	if (credentials == null)
		return null;
	return await checkCredentials(credentials.login, credentials.password) ? credentials.login : null;
}
// cambio de contraseña (se guarda el hash)
async function setPassword(login, password) {
	get(login).password = await util.hashPassword(password);
}

// CUOTAS (root no tiene)
function getQuotas(login) {
	if (login === 'root')
		return null;
	return { ...config.defaultQuotas, ...(get(login)?.quotas ?? {}) };
}
function setQuotas(login, quotas) {
	const user = get(login);
	user.quotas = { ...(user.quotas ?? {}), ...quotas };
}
function getDuckdbLimits(login) {
	const source = login === 'root' ? config.rootLimits : getQuotas(login);
	return {
		duckdbMemoryMB: source.duckdbMemoryMB,
		duckdbThreads: source.duckdbThreads,
		queryTimeoutMs: source.queryTimeoutMs,
		maxQueryRows: source.maxQueryRows
	};
}

// APIS DE CADA USUARIO Y SUS TOKENS
function ownerOf(apiId) {
	return apiOwners.get(apiId) ?? null;
}
function apisOf(login) {
	return Object.keys(get(login)?.apis ?? {});
}
// registra una API nueva (con tokens) o anota su modificación
function registerApi(owner, apiId) {
	const user = get(owner);
	if (user == null)
		throw new Error(`User "${owner}" does not exist`);
	if (Object.hasOwn(user.apis, apiId))
		user.apis[apiId].modified = new Date().toISOString();
	else {
		user.apis[apiId] = {
			created: new Date().toISOString(),
			readToken: uuidv4(),
			writeToken: uuidv4()
		};
		apiOwners.set(apiId, owner);
	}
}
function unregisterApi(owner, apiId) {
	const user = get(owner);
	if (user != null)
		delete user.apis[apiId];
	if (apiOwners.get(apiId) === owner)
		apiOwners.delete(apiId);
}
function regenerateTokens(apiId) {
	const info = get(ownerOf(apiId))?.apis[apiId];
	if (info == null)
		throw new Error(`API "${apiId}" has no owner`);
	info.readToken = uuidv4();
	info.writeToken = uuidv4();
}
// el token de escritura vale también para lectura
function validateToken(token, apiId, write) {
	const info = get(ownerOf(apiId))?.apis[apiId];
	if (info == null || typeof token !== 'string')
		return false;
	if (util.safeEqual(token, info.writeToken))
		return true;
	return !write && util.safeEqual(token, info.readToken);
}

module.exports = {
	load,
	save,
	get,
	logins,
	publicUser,
	add,
	remove,
	authenticateBasic,
	setPassword,
	getQuotas,
	setQuotas,
	getDuckdbLimits,
	ownerOf,
	apisOf,
	registerApi,
	unregisterApi,
	regenerateTokens,
	validateToken
};
