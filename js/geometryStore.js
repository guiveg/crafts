// Almacén público de geometrías de una API (dic-26, para las zonas de Forest Explorer)
// Una API con options.geometries guarda polígonos que cualquiera puede subir (POST /apis/{apiId}/geometries) y leer
// (GET /apis/{apiId}/geometries/{geometryId}). El identificador lo calcula el servidor a partir del contenido: SHA-256 de la
// geometría en forma canónica (coordenadas redondeadas a 1e-6 grados), en base64url y recortado a 22 caracteres (132 bits).
// Así la misma geometría siempre tiene el mismo identificador, no se duplica y nadie puede sobrescribir la de otro.
// Sólo se aceptan Polygon y MultiPolygon (o un Feature con una de ellas), con un máximo de vértices y de bytes, dentro de
// una caja (por defecto, la de España y Portugal con Canarias)
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULTS = Object.freeze({
	maxVertices: 5000,			// vértices de la geometría (sumando todos los anillos)
	maxBytes: 300 * 1024,		// tamaño de la geometría canónica en JSON
	bbox: [ -20, 25, 5, 47 ],	// [oeste, sur, este, norte]
	maxStored: 200000			// geometrías guardadas en la API
});
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const PRECISION = 1e6;

class GeometryError extends Error {}

function settings(options) {
	return { ...DEFAULTS, ...(options ?? {}) };
}

// geometría canónica: { type, coordinates } con las coordenadas redondeadas y los anillos cerrados; lanza GeometryError
// si no es un polígono válido o no cumple los límites
function canonicalize(input, options) {
	const opts = settings(options);
	let g = input;
	if (g != null && g.type === 'Feature')
		g = g.geometry;
	if (g == null || typeof g !== 'object' || (g.type !== 'Polygon' && g.type !== 'MultiPolygon'))
		throw new GeometryError('The geometry must be a GeoJSON Polygon or MultiPolygon (or a Feature with one)');
	const polygons = g.type === 'Polygon'? [ g.coordinates ] : g.coordinates;
	if (!Array.isArray(polygons) || polygons.length === 0)
		throw new GeometryError('The geometry has no polygons');
	const [ west, south, east, north ] = opts.bbox;
	let vertices = 0;
	const round = (v) => Math.round(v * PRECISION) / PRECISION;
	const out = polygons.map(rings => {
		if (!Array.isArray(rings) || rings.length === 0)
			throw new GeometryError('Each polygon needs at least one ring');
		return rings.map(ring => {
			if (!Array.isArray(ring) || ring.length < 4)
				throw new GeometryError('Each ring needs at least 4 positions');
			vertices += ring.length;
			if (vertices > opts.maxVertices)
				throw new GeometryError(`Too many vertices (max. ${opts.maxVertices})`);
			const r = ring.map(p => {
				if (!Array.isArray(p) || p.length < 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]))
					throw new GeometryError('Each position must be a pair of numbers [longitude, latitude]');
				const x = round(p[0]), y = round(p[1]);
				if (x < west || x > east || y < south || y > north)
					throw new GeometryError(`The geometry falls outside the allowed area [${opts.bbox.join(', ')}]`);
				return [ x, y ];
			});
			const [ a, b ] = [ r[0], r[r.length - 1] ];
			if (a[0] !== b[0] || a[1] !== b[1])
				r.push([ a[0], a[1] ]);
			return r;
		});
	});
	const canonical = out.length === 1? { type: 'Polygon', coordinates: out[0] } : { type: 'MultiPolygon', coordinates: out };
	const json = JSON.stringify(canonical);
	if (Buffer.byteLength(json) > opts.maxBytes)
		throw new GeometryError(`The geometry is too large (max. ${opts.maxBytes} bytes)`);
	return { geometry: canonical, json };
}

function geometryId(json) {
	return crypto.createHash('sha256').update(json).digest('base64url').slice(0, 22);
}

// fichero de una geometría: <dir>/<apiId>/<2 primeros caracteres>/<id>.json
function geometryPath(dir, apiId, id) {
	return path.join(dir, apiId, id.slice(0, 2), id + '.json');
}

// número de geometrías guardadas por API (se cuenta al primer uso y luego se lleva la cuenta)
const counts = new Map();
async function countStored(dir, apiId) {
	if (!counts.has(apiId)) {
		let n = 0;
		const base = path.join(dir, apiId);
		const subdirs = await fsp.readdir(base, { withFileTypes: true }).catch(() => []);
		for (const d of subdirs)
			if (d.isDirectory())
				n += (await fsp.readdir(path.join(base, d.name)).catch(() => [])).filter(f => f.endsWith('.json')).length;
		counts.set(apiId, n);
	}
	return counts.get(apiId);
}

// guarda una geometría: { id, created } (created es false si ya estaba)
async function store(dir, apiId, input, options) {
	const opts = settings(options);
	const { json } = canonicalize(input, opts);
	const id = geometryId(json);
	const file = geometryPath(dir, apiId, id);
	if (fs.existsSync(file))
		return { id, created: false };
	if (await countStored(dir, apiId) >= opts.maxStored)
		throw Object.assign(new GeometryError('The geometry store of this API is full'), { status: 507 });
	await fsp.mkdir(path.dirname(file), { recursive: true });
	const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
	await fsp.writeFile(tmp, json, { flag: 'wx' });
	try {
		// si otra petición la ha guardado entre tanto, es la misma geometría
		await fsp.link(tmp, file).catch(error => {
			if (error.code !== 'EEXIST')
				throw error;
		});
	} finally {
		await fsp.unlink(tmp).catch(() => {});
	}
	counts.set(apiId, (counts.get(apiId) ?? 0) + 1);
	return { id, created: true };
}

// lee una geometría (el JSON tal cual se guardó) o null si no existe
async function load(dir, apiId, id) {
	if (!ID_PATTERN.test(id))
		return null;
	return fsp.readFile(geometryPath(dir, apiId, id), 'utf8').catch(error => {
		if (error.code === 'ENOENT')
			return null;
		throw error;
	});
}

module.exports = { DEFAULTS, ID_PATTERN, GeometryError, canonicalize, geometryId, store, load };
