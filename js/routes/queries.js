// Rutas de consultas parametrizadas: /apis/{apiId}/query
const express = require('express');

const dataManager = require('../dataManager');
const modelValidator = require('../modelValidator');
const { HttpError, route } = require('../http/errors');
const { requireReadToken, loadApi } = require('../http/access');

const router = express.Router();

router.get('/apis/:apiId/query', requireReadToken, loadApi, route('Query error', async (req, res) => {
	const api = res.locals.api;
	const qtemp = api.qtempsById[req.query.id];
	if (qtemp == null)
		throw new HttpError(400, 'Invalid request: the "id" does not exist in the API queryTemplates');
	// parámetros de la plantilla presentes en la petición
	const aux = {};
	for (const par of qtemp.parameters) {
		if (req.query[par.label] != null)
			aux[par.label] = req.query[par.label];
	}
	// validación, conversión y escapado según el tipo de endpoint de la plantilla
	try {
		const target = api.endpointsById[qtemp.endpoint]?.type === 'files' ? 'files' : 'sparql';
		modelValidator.validateQuery(qtemp, aux, target);
	} catch (err) {
		throw new HttpError(400, 'Invalid request: ' + err.message);
	}
	const datos = await dataManager.answerQuery(api, qtemp, aux, { quuid: req.quuid, apiId: req.params.apiId });
	if (datos == null)
		throw new HttpError(502, 'There was a problem with the endpoint. The response was empty. Please try again');
	res.cached = datos.cached;
	res.type('json');
	res.send(datos.data);
}));

module.exports = router;
