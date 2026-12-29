// Rutas de consultas parametrizadas: /apis/{apiId}/query
const express = require('express');

const dataManager = require('../dataManager');
const telemetry = require('../telemetry');
const modelValidator = require('../modelValidator');
const { HttpError, route } = require('../http/errors');
const { requireReadToken, loadApi } = require('../http/access');

const router = express.Router();
const SPARQL_RESULTS = 'application/sparql-results+json';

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
	// validación y conversión de los valores (el escapado depende del hueco: ver queryTemplate.js)
	try {
		modelValidator.validateQuery(qtemp, aux);
	} catch (err) {
		throw new HttpError(400, 'Invalid request: ' + err.message);
	}
	const datos = await dataManager.answerQuery(api, qtemp, aux, telemetry.qinfoOf(req));
	if (datos == null)
		throw new HttpError(502, 'There was a problem with the endpoint. The response was empty. Please try again');
	// dic-26: application/sparql-results+json a quien lo pida; si no, application/json como siempre
	res.vary('Accept');
	const sparqlResults = datos.data?.head != null && datos.data?.results != null
		&& req.accepts(['application/json', SPARQL_RESULTS]) === SPARQL_RESULTS;
	res.type(sparqlResults ? SPARQL_RESULTS : 'json');
	res.send(datos.data);
}));

module.exports = router;
