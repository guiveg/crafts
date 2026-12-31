// Rutas de consultas parametrizadas: /apis/{apiId}/query
// dic-26: en otros formatos con ?format= (o Accept): csv, ndjson y parquet. Una plantilla sobre un endpoint de
// ficheros la escribe DuckDB en un fichero temporal que se envía en flujo, sin pasar las filas por JavaScript ni
// por la caché (y sin el máximo de filas de las consultas en JSON); las demás (SPARQL, REST y "calls") convierten sus
// resultados en CSV (como el formato CSV de resultados SPARQL) o NDJSON, y no tienen Parquet. Si la plantilla tiene
// un parámetro "format", ?format= es suyo y el formato sólo se elige con Accept
const path = require('node:path');
const express = require('express');

const dataManager = require('../dataManager');
const duckdbManager = require('../duckdbManager');
const logger = require('../logger');
const telemetry = require('../telemetry');
const modelValidator = require('../modelValidator');
const { HttpError, route, sendError } = require('../http/errors');
const { requireReadToken, loadApi } = require('../http/access');

const router = express.Router();
const SPARQL_RESULTS = 'application/sparql-results+json';
const FORMATS = ['json', 'csv', 'ndjson', 'parquet'];
const BY_TYPE = { 'text/csv': 'csv', 'application/x-ndjson': 'ndjson', 'application/vnd.apache.parquet': 'parquet' };

function outputFormat(req, qtemp) {
	const ownFormat = (qtemp.parameters ?? []).some(par => par.label === 'format');
	if (!ownFormat && req.query.format != null) {
		if (!FORMATS.includes(req.query.format))
			throw new HttpError(400, `Invalid request: "format" must be one of ${FORMATS.join(', ')}`);
		return req.query.format;
	}
	return BY_TYPE[req.accepts(['application/json', SPARQL_RESULTS, ...Object.keys(BY_TYPE)])] ?? 'json';
}

// resultados SPARQL JSON como CSV (W3C, SPARQL 1.1 Query Results CSV: sólo los valores, CRLF) o NDJSON (un objeto por
// fila con todas las variables: los literales numéricos y booleanos como números y booleanos, lo demás como texto)
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const NUMERIC = new Set(['integer', 'decimal', 'double', 'float', 'int', 'long', 'short', 'byte', 'nonNegativeInteger',
	'positiveInteger', 'negativeInteger', 'nonPositiveInteger', 'unsignedInt', 'unsignedLong', 'unsignedShort', 'unsignedByte'].map(t => XSD + t));
function plainValue(term) {
	if (term == null)
		return null;
	if (term.type === 'literal' && NUMERIC.has(term.datatype)) {
		const n = Number(term.value);
		if (Number.isFinite(n) && (Number.isSafeInteger(n) || !/^[+-]?\d+$/.test(term.value)))
			return n;
	}
	if (term.type === 'literal' && term.datatype === XSD + 'boolean' && /^(true|false)$/.test(term.value))
		return term.value === 'true';
	return term.type === 'bnode' ? `_:${term.value}` : term.value;
}
const csvField = v => v == null ? '' : /[",\r\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v);
function fromBindings(data, format) {
	const vars = data.head.vars ?? [];
	const rows = data.results.bindings ?? [];
	if (format === 'csv')
		return [vars.map(csvField).join(','), ...rows.map(b => vars.map(v => csvField(b[v] == null ? null : b[v].type === 'bnode' ? `_:${b[v].value}` : b[v].value)).join(','))]
			.map(line => line + '\r\n').join('');
	return rows.map(b => JSON.stringify(Object.fromEntries(vars.map(v => [v, plainValue(b[v])]))) + '\n').join('');
}

// fichero temporal de una consulta sobre ficheros, en flujo; se borra al terminar la respuesta, vaya como vaya
function sendExport(req, res, file, name) {
	let cleaned = false;
	const cleanup = () => {
		if (cleaned)
			return;
		cleaned = true;
		file.cleanup().catch(error => logger.warn('Could not remove the temporary file of a query', { event: 'files', error: error.message }));
	};
	res.once('finish', cleanup);
	res.once('close', cleanup);
	res.status(200);
	res.type(file.mediaType);
	if (file.extension === 'parquet')
		res.setHeader('Content-Disposition', `attachment; filename="${name}.parquet"`);
	res.setHeader('Content-Length', file.size);
	res.sendFile(path.resolve(file.path), { headers: { 'Content-Type': file.mediaType } }, error => {
		if (error) {
			cleanup();
			if (!res.headersSent)
				sendError(req, res, error, 'Query error');
		}
	});
}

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
	res.vary('Accept');
	const format = outputFormat(req, qtemp);
	const qinfo = telemetry.qinfoOf(req);

	// dic-26: plantilla sobre ficheros en otro formato: el fichero que escribe DuckDB
	const endpoint = qtemp.calls == null ? api.endpointsById[qtemp.endpoint] : null;
	if (format !== 'json' && endpoint?.type === 'files') {
		const file = await duckdbManager.exportQuery(qtemp, aux, qinfo, format);
		sendExport(req, res, file, qtemp.id);
		return;
	}
	if (format === 'parquet')
		throw new HttpError(400, 'Invalid request: format "parquet" is only available for query templates over files endpoints');

	const datos = await dataManager.answerQuery(api, qtemp, aux, qinfo);
	if (datos == null)
		throw new HttpError(502, 'There was a problem with the endpoint. The response was empty. Please try again');
	const rows = datos.data?.head != null && datos.data?.results != null;
	if (format !== 'json') {
		if (!rows)
			throw new HttpError(400, `Invalid request: the query template "${qtemp.id}" does not return rows (variables), so it has no ${format}`);
		res.type(format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8');
		res.send(fromBindings(datos.data, format));
		return;
	}
	// dic-26: application/sparql-results+json a quien lo pida; si no, application/json como siempre
	const sparqlResults = rows && req.accepts(['application/json', SPARQL_RESULTS]) === SPARQL_RESULTS;
	res.type(sparqlResults ? SPARQL_RESULTS : 'json');
	res.send(datos.data);
}));

module.exports = router;
