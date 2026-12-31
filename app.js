#!/usr/bin/env node

// CRAFTS App: Configurable REST APIs over Files, Triplestores and Services

// librerías externas
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');
const bodyParser = require('body-parser');
const swaggerUi = require('swagger-ui-express');
const openApiValidator = require('express-openapi-validator');
const analytics = require('./js/http/analytics');
const cors = require('cors');
const compression = require('compression');
const onHeaders = require('on-headers');

// librerías propias
const config = require('./js/config');
const logger = require('./js/logger');
const userStore = require('./js/userStore');
const apiRegistry = require('./js/apiRegistry');
const secretStore = require('./js/secretStore');
const duckdbManager = require('./js/duckdbManager');
const metrics = require('./js/metrics');
const apiOpenapi = require('./js/apiOpenapi');
const { loadSpec } = require('./js/openapi');
const requestLog = require('./js/http/requestLog');
const jwtVerifier = require('./js/jwtVerifier');
const rateLimits = require('./js/http/rateLimits');
const { HttpError, sendError } = require('./js/http/errors');

// el servidor HTTP se asignará cuando se ejecute app.listen()
let server;
let shuttingDown = false;

// PUT /apis/{apiId}/{endpoint}/files/{alias}
function isFileUpload(req) {
	return req.method === 'PUT' && /^\/apis\/[^/]+\/[^/]+\/files\/[^/]+\/?$/.test(req.path);
}

// autenticación Basic con límite de fallos por IP (lanza un HttpError 429 si la IP está bloqueada)
async function basicLogin(req) {
	rateLimits.checkNotBlocked(req.clientIp);
	const login = await userStore.authenticateBasic(req.headers.authorization);
	if (login == null)
		rateLimits.recordFailure(req.clientIp);
	return login;
}

function createApp() {
	const app = express();
	app.use(cors()); // habilito cors en todas las rutas
	// dic-26: sólo me fío de X-Forwarded-For si viene del proxy inverso configurado (IP, lista o false)
	app.set('trust proxy', config.trustProxy ?? false);
	// dic-26 (fase 1): las respuestas JSON (sobre todo las de /query) comprimen muy bien
	app.use(compression());

	// cuerpos de las peticiones; las subidas de ficheros no pasan por aquí (se reciben en flujo a disco)
	app.use(bodyParser.urlencoded({ extended: true, limit: '1mb', type: req => !isFileUpload(req) && Boolean(req.is('application/x-www-form-urlencoded')) }));
	app.use(bodyParser.json({ limit: '10mb', type: req => !isFileUpload(req) && Boolean(req.is(['application/json', 'application/json-patch+json', 'application/*+json'])) }));

	// dic-26 (fase 2): /apis/{apiId}/query/{queryId} y /resource(s)/{elementId} -> ?id=
	app.use(apiOpenapi.rewriteAliases);

	// documentación (sin logging)
	// dic-26: con serveFiles, que guarda la especificación en su propio swagger-ui-init.js; con
	// swaggerUi.serve el fichero es global y la documentación de cada API lo sobrescribía
	const craftsSpec = loadSpec();
	// dic-26: sin resaltado de sintaxis en las respuestas: con una de unos MB (10 000 filas de una consulta)
	// el resaltado de swagger-ui bloquea el navegador; la respuesta se ve igual, en texto plano. Van en serveFiles,
	// que es quien escribe swagger-ui-init.js
	const SWAGGER_OPTIONS = { syntaxHighlight: false };
	app.use('/docs/', swaggerUi.serveFiles(apiOpenapi.swaggerSafe(craftsSpec), { swaggerOptions: SWAGGER_OPTIONS }), swaggerUi.setup(apiOpenapi.swaggerSafe(craftsSpec), {
		customSiteTitle: 'CRAFTS Service',
		customCss: '.topbar { display: none }'
	}));
	// dic-26: documentación de cada API, como la de CRAFTS, con la especificación de GET /apis/{apiId}/openapi.json;
	// cuelga de la API (/apis/{apiId}/docs/), una ruta que no usa ninguna otra operación
	app.use('/apis/:apiId/docs', (req, res, next) => {
		const api = apiRegistry.get(req.params.apiId);
		if (api == null)
			return res.status(404).json({ status: 404, message: `API not found: "${req.params.apiId}"` });
		req.swaggerDoc = apiOpenapi.swaggerSafe(apiOpenapi.buildSpec(api));
		next();
	}, swaggerUi.serveFiles(undefined, { swaggerOptions: SWAGGER_OPTIONS }), swaggerUi.setup(null, {
		customSiteTitle: 'CRAFTS API',
		customCss: '.topbar { display: none }'
	}));

	// dic-26: estado del servicio para monitores (público, sin registro: no llena los logs)
	app.get('/health', require('./js/routes/health').publicHealth);

	// registro de peticiones y analíticas
	app.use(requestLog.middleware);

	// página de índice (antes del validador)
	app.get('/', (req, res) => {
		res.type('html');
		fs.createReadStream('./index.html').pipe(res);
	});

	// límites por IP del registro y la activación de cuentas
	app.post('/users', rateLimits.registration);
	app.get('/users/:login/:actKey', rateLimits.activation);
	// IPs bloqueadas por autenticaciones fallidas (antes del validador, que daría 500 con un 429)
	app.use((req, res, next) => {
		if (!/^basic\s/i.test(req.headers.authorization ?? ''))
			return next();
		try {
			rateLimits.checkNotBlocked(req.clientIp);
		} catch (error) {
			return sendError(req, res, error);
		}
		next();
	});
	// una subida rechazada antes de leer todo el cuerpo cierra la conexión al responder
	app.use((req, res, next) => {
		if (isFileUpload(req))
			onHeaders(res, () => {
				if (res.statusCode >= 400 && !req.complete)
					res.setHeader('Connection', 'close');
			});
		next();
	});

	// logs, sólo para root (misma autenticación que el resto de la API)
	app.use('/logs', async (req, res, next) => {
		try {
			const login = await basicLogin(req);
			if (login === 'root') {
				req.login = login;
				return next();
			}
			next(new HttpError(login != null ? 403 : 401, login != null ? 'Forbidden' : 'Unauthorized'));
		} catch (error) {
			next(error);
		}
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
		// dic-26 (fase 1): sólo fuera de producción salvo que se configure (cuesta en respuestas grandes)
		validateResponses: config.validateResponses,
		// sólo se comprueban las credenciales; los permisos, en las rutas
		validateSecurity: {
			handlers: {
				BasicAuth: async req => {
					const login = await basicLogin(req);
					if (login == null)
						return false;
					req.login = login;
					return true;
				},
				BearerAuth: req => {
					// el token se valida en las rutas
					// dic-26 (fase 5, paso 2): un JWT es la identidad de un usuario final (req.jwt), no un token de la API
					const value = (req.headers.authorization || '').split(' ')[1] || '';
					if (jwtVerifier.looksLikeJwt(value))
						req.jwt = value;
					else
						req.token = value;
					return true;
				},
				// dic-26 (fase 5, paso 2): el token de la API en X-Crafts-Token, para que un proxy lo ponga sin
				// pisar el JWT del usuario en Authorization
				CraftsToken: req => req.get('x-crafts-token') != null
			}
		}
	}));
	// el token de X-Crafts-Token manda sobre el de Authorization
	app.use((req, res, next) => {
		const header = req.get('x-crafts-token');
		if (header != null)
			req.token = header;
		next();
	});

	// rutas por área
	// (dic-26: los secretos antes que los usuarios, para que /users/{login}/secrets no se tome por
	// /users/{login}/{actKey})
	app.use(require('./js/routes/secrets'));
	app.use(require('./js/routes/users'));
	app.use(require('./js/routes/apis'));
	app.use(require('./js/routes/files'));
	app.use(require('./js/routes/resources'));
	app.use(require('./js/routes/queries'));
	app.use(require('./js/routes/health'));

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
			logger.error('Unhandled error', { event: 'error', reqId: req.quuid, url: req.originalUrl, error: err.message, stack: err.stack });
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
	server = http.createServer({ maxHeaderSize: config.maxHeaderSize }, app).listen(config.port, () => {
		logger.info('CRAFTS server started on port ' + config.port, { event: 'startup' });
	});
}

async function start() {
	// dic-26: las cifras de /health guardadas (antes de las APIs, para que las primeras peticiones ya sumen)
	const saved = metrics.load();
	if (saved.loaded)
		logger.info(`Metrics loaded: since ${saved.since}, restart ${saved.restarts}`, { event: 'startup' });
	// usuarios y APIs
	await userStore.load();
	await secretStore.load();
	await apiRegistry.loadAll();
	startServer(createApp());
	metrics.startSaving();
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
	logger.info(`${signal} received. Shutting down CRAFTS...`, { event: 'shutdown' });
	try {
		// primero dejo de aceptar conexiones y espero a las peticiones en curso;
		// después cierro las instancias DuckDB
		await closeServer();
		// dic-26: las cifras de /health, después de las últimas peticiones
		await metrics.stopSaving();
		await duckdbManager.closeAll();
		// las analíticas pendientes
		await analytics.flush();
		logger.info('CRAFTS stopped', { event: 'shutdown' });
	} catch (error) {
		logger.error('Error while shutting down CRAFTS', { event: 'shutdown', error: error.message, stack: error.stack });
		process.exitCode = 1;
	}
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));

start().catch(error => {
	logger.error('Could not start CRAFTS', { event: 'startup', error: error.message, stack: error.stack });
	process.exitCode = 1;
});
