// Rutas de secretos: /users/{login}/secrets (cada usuario, los suyos) y /secrets (root, todos)
// dic-26 (fase 2): credenciales de los endpoints guardadas en el servidor; nunca se devuelve la contraseña
// dic-26 (fase 3): cada secreto tiene dueño, urls a las que se puede mandar y usuarios con los que se
// comparte (ver secretStore.js)
const express = require('express');

const config = require('../config');
const logger = require('../logger');
const secretStore = require('../secretStore');
const apiRegistry = require('../apiRegistry');
const userStore = require('../userStore');
const { HttpError, route } = require('../http/errors');
const { requireRoot, requireSelfOrRoot } = require('../http/access');

const router = express.Router();

const withUsage = secret => ({ ...secret, usedBy: apiRegistry.usingSecret(secret.owner, secret.name) });

function requireUser(login) {
	if (userStore.get(login) == null)
		throw new HttpError(404, `User not found: "${login}"`);
}
function requireSecret(login, name) {
	const secret = secretStore.get(login, name);
	if (secret == null)
		throw new HttpError(404, `Secret not found: "${login}/${name}"`);
	return secret;
}

// todos los secretos (root)
router.get('/secrets', requireRoot, route('Secrets error', (req, res) => {
	res.json(secretStore.listAll().map(withUsage));
}));

// los secretos de un usuario
router.get('/users/:login/secrets', requireSelfOrRoot, route('Secrets error', (req, res) => {
	requireUser(req.params.login);
	res.json(secretStore.listOf(req.params.login).map(withUsage));
}));

router.get('/users/:login/secrets/:name', requireSelfOrRoot, route('Secret error', (req, res) => {
	requireUser(req.params.login);
	res.json(withUsage(secretStore.publicView(requireSecret(req.params.login, req.params.name))));
}));

router.put('/users/:login/secrets/:name', requireSelfOrRoot, route('Secret error', async (req, res) => {
	const { login, name } = req.params;
	requireUser(login);
	const unknown = (req.body.sharedWith ?? []).filter(user => userStore.get(user) == null);
	if (unknown.length > 0)
		throw new HttpError(400, `Unknown users in "sharedWith": ${unknown.join(', ')}`);
	const existing = secretStore.get(login, name);
	// cuota de secretos (root no tiene)
	if (existing == null && login !== 'root') {
		const max = userStore.getQuotas(login).maxSecrets;
		if (max != null && secretStore.countOf(login) >= max)
			throw new HttpError(403, `Quota exceeded: at most ${max} secrets per user`);
	}
	let secret;
	try {
		secret = secretStore.build(login, name, req.body, existing);
	} catch (err) {
		if (err instanceof secretStore.SecretError)
			throw new HttpError(400, `Invalid secret: ${err.message}`);
		throw err;
	}
	// las APIs que ya lo usan tienen que poder seguir usándolo (dueño y urls)
	const using = existing == null ? [] : apiRegistry.usingSecret(login, name);
	const broken = [];
	for (const apiId of using) {
		const api = apiRegistry.get(apiId);
		for (const target of apiRegistry.authTargets(api.config)) {
			if (secretStore.resolve(target.auth, api.owner) !== existing)
				continue;
			if (!secretStore.canUse(secret, api.owner))
				broken.push(`${apiId} (${target.where}: its owner "${api.owner}" would no longer be allowed)`);
			else if (!secretStore.urlAllowed(secret.urls, target.url))
				broken.push(`${apiId} (${target.where}: ${target.url} would not be in the urls)`);
		}
	}
	if (broken.length > 0)
		throw new HttpError(409, `The secret is used by APIs that would stop working: ${broken.join('; ')}`);
	secretStore.set(secret);
	await secretStore.save();
	// las APIs que lo usan se redespliegan para tomar las credenciales nuevas
	for (const apiId of using) {
		const api = apiRegistry.get(apiId);
		await apiRegistry.deploy(apiRegistry.create(api.config, false, api.owner));
	}
	const created = existing == null;
	logger.info(`Secret "${login}/${name}" has been ${created ? 'created' : 'updated'}`, { event: 'secrets' });
	res.status(created ? 201 : 200).json({ status: created ? 201 : 200, message: `Secret "${login}/${name}" has been ${created ? 'created' : 'updated'}` });
}));

router.delete('/users/:login/secrets/:name', requireSelfOrRoot, route('Secret deletion error', async (req, res) => {
	const { login, name } = req.params;
	requireUser(login);
	requireSecret(login, name);
	const users = apiRegistry.usingSecret(login, name);
	if (users.length > 0)
		throw new HttpError(409, `Secret "${login}/${name}" is used by: ${users.join(', ')}`);
	secretStore.remove(login, name);
	await secretStore.save();
	logger.info(`Secret "${login}/${name}" has been deleted`, { event: 'secrets' });
	res.json({ status: 200, message: `Secret "${login}/${name}" has been deleted` });
}));

module.exports = router;
