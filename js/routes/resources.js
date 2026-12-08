// Rutas de recursos: /apis/{apiId}/resource y /apis/{apiId}/resources
const express = require('express');

const config = require('../config');
const util = require('../util');
const dataManager = require('../dataManager');
const composition = require('../composition');
const resourceUpdater = require('../resourceUpdater');
const modelValidator = require('../modelValidator');
const { HttpError, route } = require('../http/errors');
const access = require('../http/access');

const router = express.Router();

// información de consultas y triplas para el log
function noteStats(res, datos) {
	res.numberOfQueries = datos.numberOfQueries;
	if (datos.allQueries != null)
		res.allQueries = datos.allQueries;
	if (datos.deletedTriples != null)
		res.deletedTriples = datos.deletedTriples;
	if (datos.insertedTriples != null)
		res.insertedTriples = datos.insertedTriples;
}
// dic-26 (fase 3): depth viene de otro CRAFTS que compone esta API (cabecera X-Crafts-Depth)
const qinfo = req => ({ quuid: req.quuid, apiId: req.params.apiId, depth: composition.depthOf(req) });

// dic-26 (fase 2): elementos del modelo de sólo lectura (writable: false, o delegados en otra API)
const requireWritable = (req, res, next) => {
	if (res.locals.mel.writable === false || dataManager.getExtendedMel(res.locals.api, res.locals.mel).source != null) {
		res.errorMessage = `The model element "${res.locals.mel.id}" is read-only`;
		return res.status(405).json({ status: 405, message: res.errorMessage });
	}
	next();
};
const writeInfo = req => ({ ...qinfo(req), nocache: true });

// UN RECURSO
router.get('/apis/:apiId/resource', access.requireReadToken, access.loadApi, access.loadModelElement,
	access.requireValidIri, route('Extraction error', async (req, res) => {
		const datos = await dataManager.getData({ api: res.locals.api, id: req.query.id, iris: [req.query.iri] }, qinfo(req));
		noteStats(res, datos);
		if (datos.data != null && datos.data.length === 1)
			return res.json(datos.data[0]);
		throw new HttpError(400, 'Invalid request: include the "id" of an existing model element and the "iri" of the resource to retrieve');
	}));

// VARIOS RECURSOS
router.get('/apis/:apiId/resources', access.requireReadToken, access.loadApi, access.loadModelElement,
	route('Extraction error', async (req, res) => {
		let iris = req.query.iris;
		// espacio de nombres opcional: nspref:local -> ns + local
		const { ns, nspref } = req.query;
		if (ns != null && nspref != null) {
			const nsprefplus = nspref + ':';
			iris = iris.map(iri => iri.startsWith(nsprefplus) ? iri.replace(nsprefplus, ns) : iri);
		}
		// dic-26 (fase 1): número máximo de IRIs distintas por llamada
		const unique = [...new Set(iris)];
		// dic-26 (fase 2): cada API puede bajar el máximo (options.maxIris)
		const maxIris = Math.min(config.maxIrisPerRequest, res.locals.api.config.options?.maxIris ?? Infinity);
		if (unique.length > maxIris)
			throw new HttpError(400, `Invalid request: too many "iris" (${unique.length}, max. ${maxIris})`);
		if (!unique.every(iri => util.isValidIri(iri, config.maxIriLength)))
			throw new HttpError(400, 'Invalid request: some of the "iris" are not well-formatted. Invalid IRI');
		const datos = await dataManager.getData({ api: res.locals.api, id: req.query.id, iris: unique }, qinfo(req));
		noteStats(res, datos);
		if (datos.data != null)
			return res.json(datos.data);
		throw new HttpError(400, 'Invalid request: include the "id" of an existing model element, a list of "iris" of the resource to retrieve, and optionally a namespace "ns" with prefix "nspref"');
	}));

// CREACIÓN O REEMPLAZO
router.put('/apis/:apiId/resource', access.requireWriteAccess, access.loadApi, access.loadModelElement, requireWritable,
	route('Resource create or replace error', async (req, res) => {
		const { iri } = req.query;
		const { api, mel } = res.locals;
		try {
			modelValidator.validateResource(iri, req.body, mel, api, 'root');
		} catch (error) {
			throw new HttpError(400, 'Invalid request: ' + error.message);
		}
		const datos = await resourceUpdater.putResource(iri, req.body, mel, api, writeInfo(req));
		noteStats(res, datos);
		// dic-26: la localización incluye el prefijo del despliegue (antes, sólo req.url)
		const loc = config.prepath + req.url;
		res.location(loc);
		res.loc = loc;
		const created = datos.deletedTriples === 0;
		res.status(created ? 201 : 200).json({
			status: created ? 201 : 200,
			message: created
				? `Resource created. #queries: ${datos.numberOfQueries}. #inserted triples: ${datos.insertedTriples}`
				: `Resource replaced. #queries: ${datos.numberOfQueries}. #deleted triples: ${datos.deletedTriples}. #inserted triples: ${datos.insertedTriples}`,
			location: loc,
			url: config.scheme + '://' + config.authority + loc
		});
	}));

// ACTUALIZACIÓN PARCIAL (JSON Patch)
router.patch('/apis/:apiId/resource', access.requireWriteAccess, access.loadApi, access.loadModelElement, requireWritable,
	access.requireValidIri, route('Resource update error', async (req, res) => {
		const { api, mel } = res.locals;
		try {
			modelValidator.validatePatch(req.body, mel, api);
		} catch (error) {
			throw new HttpError(400, 'Invalid request: ' + error.message);
		}
		const datos = await resourceUpdater.patchResource(req.query.iri, req.body, mel, api, writeInfo(req));
		noteStats(res, datos);
		res.status(200).json({
			status: 200,
			message: `Resource updated. #queries: ${datos.numberOfQueries}. #deleted triples: ${datos.deletedTriples}. #inserted triples: ${datos.insertedTriples}`
		});
	}));

// BORRADO
router.delete('/apis/:apiId/resource', access.requireWriteAccess, access.loadApi, access.loadModelElement, requireWritable,
	access.requireValidIri, route('Resource delete error', async (req, res) => {
		const { api, mel } = res.locals;
		const datos = await resourceUpdater.deleteResource(req.query.iri, mel, api, writeInfo(req));
		noteStats(res, datos);
		res.status(200).json({
			status: 200,
			message: `Resource deleted. #queries: ${datos.numberOfQueries}. #deleted triples: ${datos.deletedTriples}`
		});
	}));

module.exports = router;
