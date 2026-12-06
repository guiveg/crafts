// Rutas de secretos (sólo root): /secrets
// dic-26 (fase 2): credenciales de los endpoints guardadas en el servidor; nunca se devuelve la contraseña
const express = require('express');

const logger = require('../logger');
const secretStore = require('../secretStore');
const apiRegistry = require('../apiRegistry');
const userStore = require('../userStore');
const { HttpError, route } = require('../http/errors');
const { requireRoot } = require('../http/access');

const router = express.Router();

router.get('/secrets', requireRoot, route('Secrets error', (req, res) => {
	res.json(secretStore.list().map(secret => ({ ...secret, usedBy: apiRegistry.usingSecret(secret.name) })));
}));

router.put('/secrets/:name', requireRoot, route('Secret error', async (req, res) => {
	const name = req.params.name;
	const unknown = (req.body.users ?? []).filter(login => userStore.get(login) == null);
	if (unknown.length > 0)
		throw new HttpError(400, `Unknown users: ${unknown.join(', ')}`);
	const created = secretStore.get(name) == null;
	secretStore.set(name, req.body);
	await secretStore.save();
	// las APIs que lo usan se redespliegan para tomar las credenciales nuevas
	for (const apiId of apiRegistry.usingSecret(name)) {
		const api = apiRegistry.get(apiId);
		await apiRegistry.deploy(apiRegistry.create(api.config, false, api.owner));
	}
	logger.info(`Secret "${name}" has been ${created ? 'created' : 'updated'}`);
	res.status(created ? 201 : 200).json({ status: created ? 201 : 200, message: `Secret "${name}" has been ${created ? 'created' : 'updated'}` });
}));

router.delete('/secrets/:name', requireRoot, route('Secret deletion error', async (req, res) => {
	const name = req.params.name;
	if (secretStore.get(name) == null)
		throw new HttpError(404, `Secret not found: "${name}"`);
	const users = apiRegistry.usingSecret(name);
	if (users.length > 0)
		throw new HttpError(409, `Secret "${name}" is used by: ${users.join(', ')}`);
	secretStore.remove(name);
	await secretStore.save();
	logger.info(`Secret "${name}" has been deleted`);
	res.json({ status: 200, message: `Secret "${name}" has been deleted` });
}));

module.exports = router;
