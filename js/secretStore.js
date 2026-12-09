// Secretos: credenciales de los endpoints, fuera de las configuraciones de las APIs
// dic-26 (fase 2): data/secrets.json (fuera de git), gestionado por root con /secrets
// dic-26 (fase 3): secretos con dueño y destino
// - Cada secreto es de un usuario (owner), que lo gestiona con /users/{login}/secrets/{name}; el
//   nombre es único para cada dueño. root ve todos con GET /secrets.
// - urls: prefijos de URL a los que se puede mandar (obligatorio). CRAFTS no lo usa con un endpoint
//   cuya URL no empiece por uno de ellos, ni sigue una redirección fuera de ellos.
// - Credenciales según el tipo: { type: "bearer", token } o { type: "basic" | "digest", user, password }
// - sharedWith: otros usuarios que pueden nombrarlo en sus APIs. root puede usar todos.
// - Una API lo nombra con "auth": {"secret": nombre, "owner": login}; sin owner, se busca primero
//   entre los del dueño de la API y después entre los de root (los compartidos de siempre).
// Las respuestas nunca incluyen la contraseña ni el token.
// Fichero: { "<owner>/<name>": { owner, name, type, user?, password?, token?, urls, sharedWith } }.
// El formato anterior ({ name: { user, password, type, users } }) se migra al arrancar: los secretos
// pasan a ser de root, users pasa a sharedWith y las urls se toman de las APIs que los usan.
const config = require('./config');
const logger = require('./logger');
const util = require('./util');

const secretsFilePath = './' + config.dataPath + '/' + (config.secretsFile ?? 'secrets.json');
const SECRET_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const TYPES = Object.freeze(['bearer', 'basic', 'digest']);

class SecretError extends Error {}

let secrets = Object.create(null);
// migración del formato anterior: secretos que esperan las urls de las APIs que los usan
let legacy = null;

const keyOf = (owner, name) => `${owner}/${name}`;

async function load() {
	if (!await util.checkFile(secretsFilePath))
		return;
	const data = util.toNullProto(await util.loadFile(secretsFilePath));
	const keys = Object.keys(data);
	if (keys.length > 0 && keys.every(key => !key.includes('/'))) {
		// formato anterior: todos pasan a root
		legacy = { original: data, names: new Set() };
		for (const [name, old] of Object.entries(data)) {
			const type = old.type ?? 'digest';
			const secret = { owner: 'root', name, type, urls: [], sharedWith: [...new Set(old.users ?? [])] };
			if (type === 'bearer')
				secret.token = old.password;
			else {
				secret.user = old.user;
				secret.password = old.password;
			}
			secrets[keyOf('root', name)] = secret;
			legacy.names.add(name);
		}
		logger.info(`Secrets loaded (${keys.length}, previous format: they will be migrated)`, { event: 'secrets' });
		return;
	}
	secrets = data;
	logger.info(`Secrets loaded (${keys.length})`, { event: 'secrets' });
}
async function save() {
	await util.saveFile(secretsFilePath, secrets);
}

// migración del formato anterior: urls que salen de las APIs que usan cada secreto
function legacyPending() {
	return legacy != null;
}
function adoptLegacyUrl(name, url) {
	const secret = legacy?.names.has(name) ? secrets[keyOf('root', name)] : null;
	if (secret != null && url != null && !secret.urls.includes(url))
		secret.urls.push(url);
}
async function finishLegacyMigration() {
	if (legacy == null)
		return;
	await util.saveFile(`${secretsFilePath}.v1.bak`, legacy.original);
	for (const name of legacy.names) {
		const secret = secrets[keyOf('root', name)];
		if (secret.urls.length === 0)
			logger.warn(`Secret "${name}" migrated without urls: no API uses it, so it cannot be used until its urls are set (PUT /users/root/secrets/${name})`, { event: 'secrets' });
	}
	await save();
	logger.warn(`Secrets migrated to owners and destinations (${legacy.names.size}); previous file kept as ${secretsFilePath}.v1.bak`, { event: 'secrets' });
	legacy = null;
}

function isValidName(name) {
	return typeof name === 'string' && SECRET_NAME.test(name);
}
function get(owner, name) {
	const key = keyOf(owner, name);
	return isValidName(name) && typeof owner === 'string' && Object.hasOwn(secrets, key) ? secrets[key] : undefined;
}
// secreto que nombra un endpoint ({ secret, owner? }) de una API de apiOwner
function resolve(auth, apiOwner) {
	if (auth?.secret == null)
		return undefined;
	if (auth.owner != null)
		return get(auth.owner, auth.secret);
	return get(apiOwner, auth.secret) ?? get('root', auth.secret);
}
function canUse(secret, login) {
	return secret != null && (login === 'root' || secret.owner === login || secret.sharedWith.includes(login));
}

// una URL está permitida si empieza por uno de los prefijos: mismo esquema, servidor y puerto, y
// la ruta igual o por debajo de la del prefijo (cortando en "/": .../worldclim no vale para .../worldclim2)
function urlAllowed(urls, url) {
	let u;
	try {
		u = new URL(url);
	} catch {
		return false;
	}
	return (urls ?? []).some(prefix => {
		let p;
		try {
			p = new URL(prefix);
		} catch {
			return false;
		}
		if (p.origin !== u.origin)
			return false;
		if (p.search !== '' && p.search !== u.search)
			return false;
		const base = p.pathname;
		return u.pathname === base || u.pathname.startsWith(base.endsWith('/') ? base : base + '/');
	});
}

// credenciales para los clientes (SPARQL y APIs remotas), con las urls para comprobar cada petición
function credentials(secret) {
	if (secret == null)
		return null;
	return Object.freeze({ type: secret.type, user: secret.user, password: secret.password, token: secret.token,
		urls: Object.freeze([...secret.urls]) });
}
function publicView(secret) {
	const { password, token, ...rest } = secret;
	return rest;
}
function listOf(owner) {
	return Object.values(secrets).filter(secret => secret.owner === owner)
		.sort((a, b) => a.name.localeCompare(b.name)).map(publicView);
}
function listAll() {
	return Object.values(secrets).sort((a, b) => a.owner.localeCompare(b.owner) || a.name.localeCompare(b.name)).map(publicView);
}
function countOf(owner) {
	return Object.values(secrets).filter(secret => secret.owner === owner).length;
}

// secreto validado a partir del cuerpo de PUT /users/{login}/secrets/{name}; si ya existía y es del
// mismo tipo, se puede omitir la credencial (contraseña o token) para conservar la anterior
function build(owner, name, body, existing) {
	if (!isValidName(name))
		throw new SecretError('Invalid secret name');
	const type = body.type;
	if (!TYPES.includes(type))
		throw new SecretError(`"type" must be one of: ${TYPES.join(', ')}`);
	const urls = body.urls;
	if (!Array.isArray(urls) || urls.length === 0)
		throw new SecretError('"urls" must list the URL prefixes the secret can be sent to');
	for (const url of urls) {
		let u;
		try {
			u = new URL(url);
		} catch {
			throw new SecretError(`Invalid URL in "urls": ${url}`);
		}
		if (u.protocol !== 'http:' && u.protocol !== 'https:')
			throw new SecretError(`Only http and https URLs are allowed in "urls": ${url}`);
		if (u.username !== '' || u.password !== '' || u.hash !== '')
			throw new SecretError(`URLs in "urls" cannot have credentials or a fragment: ${url}`);
	}
	const keep = existing != null && existing.type === type ? existing : null;
	const secret = { owner, name, type, urls: [...new Set(urls)], sharedWith: [...new Set(body.sharedWith ?? [])].filter(login => login !== owner) };
	if (type === 'bearer') {
		if (body.user != null || body.password != null)
			throw new SecretError('A bearer secret has a "token", not "user" and "password"');
		secret.token = body.token ?? keep?.token;
		if (typeof secret.token !== 'string' || secret.token === '')
			throw new SecretError('Missing "token"');
	} else {
		if (body.token != null)
			throw new SecretError(`A ${type} secret has "user" and "password", not "token"`);
		secret.user = body.user;
		secret.password = body.password ?? keep?.password;
		if (typeof secret.user !== 'string' || secret.user === '' || typeof secret.password !== 'string' || secret.password === '')
			throw new SecretError('Missing "user" or "password"');
	}
	return secret;
}
function set(secret) {
	secrets[keyOf(secret.owner, secret.name)] = secret;
}
function remove(owner, name) {
	delete secrets[keyOf(owner, name)];
}
// baja de un usuario: se borran sus secretos y sale de los sharedWith; devuelve si cambió algo
function removeUser(login) {
	let changed = false;
	for (const [key, secret] of Object.entries(secrets)) {
		if (secret.owner === login) {
			delete secrets[key];
			changed = true;
		} else if (secret.sharedWith.includes(login)) {
			secret.sharedWith = secret.sharedWith.filter(user => user !== login);
			changed = true;
		}
	}
	return changed;
}

// secretos que salen de migrar una configuración ({ name, user, password, type, urls }): se guardan
// a nombre del dueño de la API. Si ya tiene uno con ese nombre y otras credenciales, se usa otro
// nombre; devuelve el nombre final de cada secreto
function storeMigrated(found, owner) {
	const names = {};
	const sameCredentials = (a, b) => a.type === b.type && (a.type === 'bearer'
		? a.token === b.password : a.user === b.user && a.password === b.password);
	for (const secret of found) {
		const type = secret.type ?? 'digest';
		let name = secret.name;
		for (let n = 2; ; n++) {
			const existing = get(owner, name);
			if (existing == null || sameCredentials(existing, { ...secret, type }))
				break;
			name = `${secret.name}-${n}`;
		}
		const existing = get(owner, name);
		const stored = existing ?? { owner, name, type, urls: [], sharedWith: [] };
		if (existing == null) {
			if (type === 'bearer')
				stored.token = secret.password;
			else {
				stored.user = secret.user;
				stored.password = secret.password;
			}
		}
		for (const url of secret.urls ?? [])
			if (!stored.urls.includes(url))
				stored.urls.push(url);
		set(stored);
		names[secret.name] = name;
	}
	return names;
}

module.exports = {
	SecretError,
	load,
	save,
	legacyPending,
	adoptLegacyUrl,
	finishLegacyMigration,
	isValidName,
	get,
	resolve,
	canUse,
	urlAllowed,
	credentials,
	publicView,
	listOf,
	listAll,
	countOf,
	build,
	set,
	remove,
	removeUser,
	storeMigrated
};
