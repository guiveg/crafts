#!/usr/bin/env node

// CRAFTS App: Configurable RESTful APIs For Triple Stores

// librerías externas
const fs = require('node:fs');
const express = require('express');
const bodyParser = require('body-parser');
const swaggerUi = require('swagger-ui-express');
const openApiValidator = require('express-openapi-validator');
const { v4: uuidv4 } = require('uuid');
const cors = require('cors');

// librerías propias
const config = require('./js/config');
const logger = require('./js/logger');
const userStore = require('./js/userStore');
const apiRegistry = require('./js/apiRegistry');
const duckdbManager = require('./js/duckdbManager');
const { loadSpec } = require('./js/openapi');
const requestLog = require('./js/http/requestLog');
const { HttpError, sendError } = require('./js/http/errors');

// el servidor HTTP se asignará cuando se ejecute app.listen()
let server;
let shuttingDown = false;

function createApp() {
	const app = express();
	app.use(cors()); // habilito cors en todas las rutas
	// dic-26: sólo me fío de X-Forwarded-For si viene del proxy inverso configurado (IP, lista o false)
	app.set('trust proxy', config.trustProxy ?? false);

	// cuerpos de las peticiones
	app.use(bodyParser.urlencoded({ extended: true }));
	app.use(bodyParser.json({ limit: '200mb' }));
	app.use(bodyParser.raw({ type: ['text/csv', 'application/vnd.apache.parquet'], limit: '200mb' }));

	// documentación (sin logging)
	app.use('/docs/', swaggerUi.serve, swaggerUi.setup(loadSpec(), {
		customSiteTitle: 'CRAFTS Service',
		customCss: '.topbar { display: none }'
	}));

	// registro de peticiones y analíticas
	app.use(requestLog.middleware);

	// página de índice (antes del validador)
	app.get('/', (req, res) => {
		res.type('html');
		fs.createReadStream('./index.html').pipe(res);
	});

	// logs, sólo para root (misma autenticación que el resto de la API)
	app.use('/logs', async (req, res, next) => {
		const login = await userStore.authenticateBasic(req.headers.authorization);
		if (login === 'root') {
			req.login = login;
			return next();
		}
		next(new HttpError(login != null ? 403 : 401, login != null ? 'Forbidden' : 'Unauthorized'));
	});
	app.use('/logs', express.static('logs'));

	// validación de peticiones y respuestas con la especificación OpenAPI
	const validatorSpec = loadSpec();
	validatorSpec.servers = [{ url: '' }];
	app.use(openApiValidator.middleware({
		apiSpec: validatorSpec,
		validateRequests: {
			// parámetros de las plantillas en GET /apis/{apiId}/query
			allowUnknownQueryParameters: true
		},
		validateResponses: true,
		// sólo se comprueban las credenciales; los permisos, en las rutas
		validateSecurity: {
			handlers: {
				BasicAuth: async req => {
					const login = await userStore.authenticateBasic(req.headers.authorization);
					if (login == null)
						return false;
					req.login = login;
					return true;
				},
				BearerAuth: req => {
					// el token se valida en las rutas
					req.token = (req.headers.authorization || '').split(' ')[1] || '';
					return true;
				}
			}
		}
	}));

	// identificador de petición para trazar las consultas en el log
	app.use((req, res, next) => {
		req.quuid = uuidv4();
		next();
	});

	// rutas por área
	app.use(require('./js/routes/users'));
	app.use(require('./js/routes/apis'));
	app.use(require('./js/routes/files'));
	app.use(require('./js/routes/resources'));
	app.use(require('./js/routes/queries'));

	// manejador de errores (validador OpenAPI, /logs y errores no capturados)
	app.use((err, req, res, next) => {
		if (res.headersSent)
			return next(err);
		if (err.status === 401)
			res.set('WWW-Authenticate', 'Basic realm="Access to CRAFTS"');
		if (err instanceof HttpError)
			return sendError(req, res, err);
		const status = err.status || 500;
		let message;
		if (status >= 500) {
			logger.error({ reqId: req.quuid, url: req.originalUrl, error: err.message, stack: err.stack });
			message = 'Internal Server Error' + (req.quuid ? ` (reference ${req.quuid})` : '');
		}
		else
			message = err.name + ': ' + err.message;
		res.errorMessage = message;
		res.status(status).json({ status, message });
	});

	return app;
}

function startServer(app) {
	server = app.listen(config.port, () => {
		logger.info('CRAFTS server started on port ' + config.port);
	});
}

async function start() {
	// usuarios y APIs
	await userStore.load();
	await apiRegistry.loadAll();
	startServer(createApp());
}

function closeServer() {
	if (server == null)
		return Promise.resolve();
	return new Promise((resolve, reject) => {
		server.close(error => error ? reject(error) : resolve());
	});
}

async function shutdown(signal) {
	if (shuttingDown)
		return;
	shuttingDown = true;
	logger.info(`${signal} received. Shutting down CRAFTS...`);
	try {
		// primero dejo de aceptar conexiones y espero a las peticiones en curso;
		// después cierro las instancias DuckDB
		await closeServer();
		await duckdbManager.closeAll();
		logger.info('CRAFTS stopped');
	} catch (error) {
		logger.error({ error: error.message, stack: error.stack, info: 'Error while shutting down CRAFTS' });
		process.exitCode = 1;
	}
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));

start().catch(error => {
	logger.error({ error: error.message, stack: error.stack, info: 'Could not start CRAFTS' });
	process.exitCode = 1;
});
