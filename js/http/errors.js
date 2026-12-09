// Errores HTTP de CRAFTS y respuesta de error común
// dic-26 (fase 1): los 5xx no muestran detalles internos al cliente; van al log con una referencia
const logger = require('../logger');
const duckdbManager = require('../duckdbManager');

// error que se devuelve tal cual al cliente (status y mensaje pensados para él)
class HttpError extends Error {
	constructor(status, message, code) {
		super(message);
		this.name = 'HttpError';
		this.status = status;
		if (code != null)
			this.code = code;
	}
}

// código HTTP de un error de las capas inferiores
function errorStatus(error) {
	if (error instanceof duckdbManager.FileQueryError)
		return error.status;
	if (error?.upstream)
		return error.code === 429 ? 429 : 502;
	if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600)
		return error.status;
	if ([403, 429, 502, 504].includes(error?.code))
		return error.code;
	return 500;
}

// respuesta de error; los HttpError van sin prefijo, el resto con el de la operación
function sendError(req, res, error, prefix) {
	const status = errorStatus(error);
	const body = { status };
	if (typeof error?.code === 'string')
		body.code = error.code;
	// dic-26 (fase 3): los errores de composición (otra API, cadenas demasiado largas) se explican
	if (status >= 500 && status !== 502 && status !== 504 && !(error instanceof HttpError) && error?.name !== 'CompositionError') {
		logger.error('Internal error', { event: 'error', reqId: req.quuid, apiId: req.params?.apiId, error: error?.message, stack: error?.stack });
		body.message = `${prefix ?? 'Error'}: internal error (reference ${req.quuid})`;
	}
	else if (error instanceof HttpError || prefix == null)
		body.message = error.message;
	else
		body.message = `${prefix}: ${error.message}`;
	res.errorMessage = body.message;
	return res.status(status).json(body);
}

// manejador de ruta asíncrono: cualquier excepción acaba en sendError con el prefijo de la operación
function route(prefix, handler) {
	return async (req, res, next) => {
		try {
			await handler(req, res, next);
		} catch (error) {
			if (res.headersSent) {
				logger.error('error after the response was sent', { event: 'error', reqId: req.quuid, error: error?.message, stack: error?.stack });
				return;
			}
			sendError(req, res, error, prefix);
		}
	};
}

// middleware síncrono (comprobaciones de acceso): lanza HttpError o deja pasar
function check(fn) {
	return (req, res, next) => {
		try {
			fn(req, res);
		} catch (error) {
			return sendError(req, res, error);
		}
		next();
	};
}

module.exports = { HttpError, errorStatus, sendError, route, check };
