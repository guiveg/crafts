// Almacén público de geometrías de una API (dic-26): ver js/geometryStore.js
// POST /apis/{apiId}/geometries          guarda un polígono (sin autenticación, con límite por IP) y devuelve su id
// GET  /apis/{apiId}/geometries/{geometryId}  devuelve el polígono
// Sólo en las APIs con options.geometries
const express = require('express');
const config = require('../config');
const apiRegistry = require('../apiRegistry');
const geometryStore = require('../geometryStore');
const { HttpError, route } = require('../http/errors');

const router = express.Router();

// la API, si tiene almacén de geometrías
function geometryApi(apiId) {
	const api = apiRegistry.get(apiId);
	const options = api && api.config.options && api.config.options.geometries;
	if (options == null)
		throw new HttpError(404, `Geometry store not found: API "${apiId}" does not have one`);
	return { api, options };
}

router.post('/apis/:apiId/geometries', route('Geometry store error', async (req, res) => {
	const { options } = geometryApi(req.params.apiId);
	let result;
	try {
		result = await geometryStore.store(config.geometriesDir, req.params.apiId, req.body, options);
	} catch (error) {
		if (error instanceof geometryStore.GeometryError)
			throw new HttpError(error.status ?? 400, 'Invalid request: ' + error.message);
		throw error;
	}
	const loc = config.prepath + '/apis/' + req.params.apiId + '/geometries/' + result.id;
	res.location(loc);
	res.loc = loc;
	res.status(result.created? 201 : 200).json({
		status: result.created? 201 : 200,
		message: result.created? 'Geometry stored' : 'Geometry already stored',
		id: result.id,
		location: loc,
		url: config.scheme + '://' + config.authority + loc
	});
}));

router.get('/apis/:apiId/geometries/:geometryId', route('Geometry retrieval error', async (req, res) => {
	geometryApi(req.params.apiId);
	const json = await geometryStore.load(config.geometriesDir, req.params.apiId, req.params.geometryId);
	if (json == null)
		throw new HttpError(404, `Geometry not found: "${req.params.geometryId}"`);
	// el contenido de un id no cambia nunca
	res.set('Cache-Control', 'public, max-age=31536000, immutable');
	res.type('application/json').send(json);
}));

module.exports = router;
