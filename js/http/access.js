// Comprobaciones de acceso y carga de la API como middleware
// dic-26 (fase 1): antes se repetían en cada manejador de apiManager.js; el orden se mantiene
// (credenciales -> 401/403, después existencia -> 404)
const config = require('../config');
const util = require('../util');
const userStore = require('../userStore');
const apiRegistry = require('../apiRegistry');
const { HttpError, check } = require('./errors');

const isRoot = req => req.login === 'root';
const isOwner = req => req.login != null && userStore.ownerOf(req.params.apiId) === req.login;

function invalidToken() {
	return new HttpError(401, 'Unauthorized. Your token is not valid');
}
function forbidden() {
	return new HttpError(403, 'Forbidden');
}

// USUARIOS
const requireRoot = check(req => {
	if (!isRoot(req))
		throw forbidden();
});
const requireSelfOrRoot = check(req => {
	if (!isRoot(req) && req.login !== req.params.login)
		throw forbidden();
});

// APIS
// lectura: con un token de la API, o su dueño o root con su usuario
// dic-26 (revisión): antes valía cualquier usuario registrado (y el registro es abierto)
const requireReadToken = check(req => {
	if (req.token != null && !userStore.validateToken(req.token, req.params.apiId, false))
		throw invalidToken();
	if (req.token == null && req.login != null && !isRoot(req) && !isOwner(req))
		throw forbidden();
	// dic-26 (fase 5, paso 2): el JWT de un usuario no basta para leer: hace falta el token de la API
	if (req.token == null && req.login == null && req.jwt != null)
		throw invalidToken();
});
// acceso del dueño, de root o con token (de escritura si write)
function ownerOrToken(write) {
	return check(req => {
		if (req.token != null) {
			if (!userStore.validateToken(req.token, req.params.apiId, write))
				throw invalidToken();
		}
		else if (!isRoot(req) && !isOwner(req))
			throw forbidden();
	});
}
const requireReadAccess = ownerOrToken(false);
const requireWriteAccess = ownerOrToken(true);
// dic-26 (fase 5, paso 2): escritura de recursos. La seguridad de estas operaciones es opcional en la especificación
// (para "anyone"), así que aquí se exigen las credenciales: sin reglas en el elemento, el dueño, root o el token de
// escritura, como antes; con reglas (write.rules), quién escribe se decide en la ruta (writeAuth)
const requireResourceWriteAccess = check((req, res) => {
	const credentials = req.login != null || req.token != null || req.jwt != null;
	if (req.headers.authorization != null && !credentials)
		throw new HttpError(401, 'Unauthorized: the credentials are not valid');
	const mel = apiRegistry.get(req.params.apiId)?.modelById?.[req.query.id];
	if (mel?.write?.rules != null)
		return;
	if (!credentials)
		throw new HttpError(401, 'Unauthorized: Authorization header required');
	if (req.token == null && req.login == null)
		throw new HttpError(401, 'Unauthorized: this element does not accept user tokens');
	if (req.token != null) {
		if (!userStore.validateToken(req.token, req.params.apiId, true))
			throw invalidToken();
	}
	else if (!isRoot(req) && !isOwner(req))
		throw forbidden();
});
// administración de una API existente (tokens, caché, borrado): dueño o root
const requireApiAdmin = check(req => {
	const owner = userStore.ownerOf(req.params.apiId);
	if (!isRoot(req) && owner != null && owner !== req.login)
		throw forbidden();
});

// la API tiene que estar desplegada
const loadApi = check((req, res) => {
	const api = apiRegistry.get(req.params.apiId);
	if (api == null)
		throw new HttpError(404, `API not found: "${req.params.apiId}" is not registered`);
	res.locals.api = api;
});
// el endpoint tiene que ser de tipo files
const loadFilesEndpoint = check((req, res) => {
	const ep = res.locals.api.endpointsById[req.params.endpoint];
	if (ep == null || ep.type !== 'files')
		throw new HttpError(404, `Files endpoint not found: "${req.params.endpoint}"`);
});
// el id tiene que ser un elemento del modelo
const loadModelElement = check((req, res) => {
	const mel = res.locals.api.modelById[req.query.id];
	if (mel == null)
		throw new HttpError(400, 'Invalid request: the "id" does not exist in the API model');
	res.locals.mel = mel;
});
// la IRI de la consulta tiene que ser válida
const requireValidIri = check(req => {
	if (!util.isValidIri(req.query.iri, config.maxIriLength))
		throw new HttpError(400, 'Invalid request: the "iri" is not well-formatted. Invalid IRI');
});

module.exports = {
	HttpError,
	requireRoot,
	requireSelfOrRoot,
	requireReadToken,
	requireReadAccess,
	requireWriteAccess,
	requireResourceWriteAccess,
	requireApiAdmin,
	loadApi,
	loadFilesEndpoint,
	loadModelElement,
	requireValidIri
};
