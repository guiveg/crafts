// Rutas de usuarios: /users
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const nodemailer = require('nodemailer');

const config = require('../config');
const logger = require('../logger');
const util = require('../util');
const userStore = require('../userStore');
const secretStore = require('../secretStore');
const apiRegistry = require('../apiRegistry');
const { HttpError, route } = require('../http/errors');
const { requireRoot, requireSelfOrRoot } = require('../http/access');

const router = express.Router();

// LISTADO (sólo root, sin contraseñas)
router.get('/users', requireRoot, route('Users error', (req, res) => {
	const salida = {};
	for (const login of userStore.logins())
		salida[login] = userStore.publicUser(userStore.get(login));
	res.json(salida);
}));

function checkPassword(password) {
	if (password.length < 6)
		throw new HttpError(400, 'Password too short (min. 6 characters)');
}

// ALTA (pendiente de activación por correo)
router.post('/users', route('User creation error', async (req, res) => {
	const userInfo = req.body;
	if (userStore.get(userInfo.login) != null)
		throw new HttpError(400, 'Login already exists');
	if (userInfo.login.length < 4)
		throw new HttpError(400, 'Login too short (min. 4 characters)');
	if (userInfo.login.length > 12)
		throw new HttpError(400, 'Login too long (max. 12 characters)');
	if (!/^[A-Za-z0-9_.-]+$/.test(userInfo.login))
		throw new HttpError(400, "Invalid login: use only letters, digits, '.', '-' and '_'");
	checkPassword(userInfo.password);

	userInfo.created = new Date().toISOString();
	userInfo.apis = Object.create(null);
	userInfo.activationKey = uuidv4();
	// dic-26 (fase 1): sólo se guarda el hash de la contraseña
	userInfo.password = await util.hashPassword(userInfo.password);

	const loc = config.prepath + '/' + config.userPath + '/' + userInfo.login;
	const url = config.scheme + '://' + config.authority + loc;

	// correo de activación
	const link = url + '/' + userInfo.activationKey;
	const transporter = nodemailer.createTransport(config.smtpServer);
	await transporter.sendMail({
		from: '"CRAFTS" <' + config.smtpServer.auth.user + '>',
		to: userInfo.email,
		subject: 'Activate your CRAFTS account',
		html: 'Welcome to this CRAFTS service. In order to activate your account, please click on <a href="' + link + '">this link</a>'
	});

	userStore.add(userInfo);
	await userStore.save();
	logger.info(`User "${userInfo.login}" has been created`, { event: 'users' });

	res.location(loc);
	res.loc = loc;
	res.status(201).json({
		status: 201,
		message: 'User created. We have sent you an email with the activation instructions',
		location: loc,
		url
	});
}));

// ACTIVACIÓN
router.get('/users/:login/:actKey', route('User activation error', async (req, res) => {
	const { login, actKey } = req.params;
	const user = userStore.get(login);
	if (user == null)
		throw new HttpError(404, 'User not found');
	if (user.activationKey == null)
		throw new HttpError(400, 'Invalid request. User already activated');
	if (user.activationKey !== actKey)
		throw new HttpError(403, 'Forbidden');
	delete user.activationKey;
	user.activated = new Date().toISOString();
	await userStore.save();
	logger.info(`User "${login}" has been activated`, { event: 'users' });
	res.status(200).json({ status: 200, message: 'User activated' });
}));

// CONSULTA
router.get('/users/:login', requireSelfOrRoot, route('User error', (req, res) => {
	const user = userStore.get(req.params.login);
	if (user == null)
		throw new HttpError(404, 'User not found');
	res.status(200).json(userStore.publicUser(user));
}));

// MODIFICACIÓN
router.put('/users/:login', requireSelfOrRoot, route('User update error', async (req, res) => {
	const login = req.params.login;
	const userInfo = req.body;
	const user = userStore.get(login);
	if (user == null)
		throw new HttpError(404, 'User not found');
	if (userInfo.login !== login)
		throw new HttpError(400, 'Bad request. The login in the path is not the same as the one in the body request');
	checkPassword(userInfo.password);
	await userStore.setPassword(login, userInfo.password);
	user.firstName = userInfo.firstName;
	user.lastName = userInfo.lastName;
	user.email = userInfo.email;
	await userStore.save();
	logger.info(`User "${login}" has been updated`, { event: 'users' });
	res.status(200).json({ status: 200, message: 'User updated' });
}));

// BAJA (root no se puede borrar)
router.delete('/users/:login', route('User deletion error', async (req, res) => {
	const login = req.params.login;
	if (login === 'root' || (req.login !== 'root' && req.login !== login))
		throw new HttpError(403, 'Forbidden');
	if (userStore.get(login) == null)
		throw new HttpError(404, 'User not found');
	// dic-26 (fase 3): sus secretos no pueden estar en uso por APIs de otros usuarios
	const ownApis = new Set(userStore.apisOf(login));
	const usedByOthers = secretStore.listOf(login).flatMap(secret => apiRegistry.usingSecret(login, secret.name)
		.filter(apiId => !ownApis.has(apiId)).map(apiId => `${secret.name} (${apiId})`));
	if (usedByOthers.length > 0)
		throw new HttpError(409, `Secrets of "${login}" are used by APIs of other users: ${usedByOthers.join(', ')}`);
	// borro sus APIs; una que no llegó a cargarse sólo se quita del usuario
	for (const apiId of userStore.apisOf(login)) {
		const api = apiRegistry.get(apiId);
		if (api != null)
			await apiRegistry.remove(api, login);
		else
			userStore.unregisterApi(login, apiId);
	}
	userStore.remove(login);
	await userStore.save();
	// y sus secretos (también deja de estar en los sharedWith de los de otros)
	if (secretStore.removeUser(login))
		await secretStore.save();
	logger.info(`User "${login}" has been deleted`, { event: 'users' });
	res.status(200).json({ status: 200, message: 'User deleted' });
}));

// CUOTAS (sólo root, y no para root)
router.patch('/users/:login/quotas', route('Quotas update error', async (req, res) => {
	const login = req.params.login;
	if (req.login !== 'root' || login === 'root')
		throw new HttpError(403, 'Forbidden');
	if (userStore.get(login) == null)
		throw new HttpError(404, 'User not found');
	userStore.setQuotas(login, req.body);
	await userStore.save();
	// las nuevas cuotas de DuckDB se aplican reabriendo los endpoints de ficheros del usuario
	await apiRegistry.reconfigureFilesEndpoints(login);
	logger.info(`Quotas of user "${login}" have been updated`, { event: 'users' });
	res.status(200).json({ status: 200, message: 'Quotas updated', quotas: userStore.getQuotas(login) });
}));

module.exports = router;
