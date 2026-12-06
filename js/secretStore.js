// Secretos del servidor: credenciales de los endpoints, fuera de las configuraciones de las APIs
// dic-26 (fase 2): data/secrets.json (fuera de git), gestionado por root con /secrets
// Cada secreto: { user, password, type: "digest" | "basic", users: [logins que pueden usarlo] }
// root puede usar todos; las respuestas nunca incluyen la contraseña
const config = require('./config');
const logger = require('./logger');
const util = require('./util');

const secretsFilePath = './' + config.dataPath + '/' + (config.secretsFile ?? 'secrets.json');
const SECRET_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

let secrets = Object.create(null);

async function load() {
	if (await util.checkFile(secretsFilePath)) {
		secrets = util.toNullProto(await util.loadFile(secretsFilePath));
		logger.info(`Secrets loaded (${Object.keys(secrets).length})`);
	}
}
async function save() {
	await util.saveFile(secretsFilePath, secrets);
}

function isValidName(name) {
	return typeof name === 'string' && SECRET_NAME.test(name);
}
function get(name) {
	return isValidName(name) && Object.hasOwn(secrets, name) ? secrets[name] : undefined;
}
function canUse(name, login) {
	const secret = get(name);
	return secret != null && (login === 'root' || (secret.users ?? []).includes(login));
}
// credenciales para el cliente SPARQL
function credentials(name) {
	const secret = get(name);
	return secret == null ? null : { user: secret.user, password: secret.password, type: secret.type ?? 'digest' };
}
function publicView(name) {
	const { password, ...rest } = get(name);
	return { name, ...rest };
}
function list() {
	return Object.keys(secrets).sort().map(publicView);
}
function set(name, { user, password, type, users }) {
	if (!isValidName(name))
		throw new Error('Invalid secret name');
	secrets[name] = { user, password, type: type ?? 'digest', users: [...new Set(users ?? [])] };
}
function remove(name) {
	delete secrets[name];
}

// secretos que salen de migrar una configuración: se guardan para el dueño de la API.
// Si ya hay uno con ese nombre y otras credenciales, se usa otro nombre; devuelve el
// nombre final de cada secreto
function storeMigrated(found, owner) {
	const names = {};
	for (const secret of found) {
		let name = secret.name;
		for (let n = 2; ; n++) {
			const existing = get(name);
			if (existing == null)
				break;
			if (existing.user === secret.user && existing.password === secret.password && existing.type === secret.type)
				break;
			name = `${secret.name}-${n}`;
		}
		const existing = get(name);
		set(name, { ...secret, users: [...(existing?.users ?? []), ...(owner === 'root' ? [] : [owner])] });
		names[secret.name] = name;
	}
	return names;
}

module.exports = { load, save, get, canUse, credentials, list, set, remove, storeMigrated, isValidName };
