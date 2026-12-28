// dic-26: almacén público de geometrías (js/geometryStore.js)
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const geometryStore = require('../js/geometryStore');

const cuadrado = { type: 'Polygon', coordinates: [[[-4.8, 41.6], [-4.6, 41.6], [-4.6, 41.7], [-4.8, 41.7], [-4.8, 41.6]]] };

test('forma canónica: redondeo a 1e-6, anillos cerrados y Feature', () => {
	const abierto = { type: 'Feature', properties: { nombre: 'x' }, geometry: { type: 'Polygon',
		coordinates: [[[-4.8000001, 41.6], [-4.6, 41.6], [-4.6, 41.7], [-4.8, 41.7]]] } };
	const a = geometryStore.canonicalize(cuadrado);
	const b = geometryStore.canonicalize(abierto);
	assert.strictEqual(a.json, b.json);
	assert.strictEqual(geometryStore.geometryId(a.json), geometryStore.geometryId(b.json));
	assert.match(geometryStore.geometryId(a.json), geometryStore.ID_PATTERN);
});

test('rechaza lo que no es un polígono válido o no cumple los límites', () => {
	const mal = [
		null, { type: 'Point', coordinates: [ -4, 41 ] }, { type: 'Polygon', coordinates: [] },
		{ type: 'Polygon', coordinates: [[[-4, 41], [-4.1, 41], [-4, 41]]] },
		{ type: 'Polygon', coordinates: [[[-4, 41], ['x', 41], [-4.1, 41.1], [-4, 41]]] },
		{ type: 'Polygon', coordinates: [[[10, 50], [11, 50], [11, 51], [10, 50]]] }
	];
	for (const g of mal)
		assert.throws(() => geometryStore.canonicalize(g), geometryStore.GeometryError);
	const muchos = { type: 'Polygon', coordinates: [ Array.from({ length: 6001 }, (_, i) => [ -4 + i * 1e-5, 41 ]).concat([[ -4, 41 ]]) ] };
	assert.throws(() => geometryStore.canonicalize(muchos), /vertices/);
	assert.throws(() => geometryStore.canonicalize(cuadrado, { maxBytes: 20 }), /too large/);
});

test('guardar dos veces la misma geometría da el mismo id; se lee tal cual', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'geom-'));
	const r1 = await geometryStore.store(dir, 'zonas', cuadrado);
	const r2 = await geometryStore.store(dir, 'zonas', { type: 'Feature', geometry: cuadrado });
	assert.strictEqual(r1.created, true);
	assert.strictEqual(r2.created, false);
	assert.strictEqual(r1.id, r2.id);
	assert.deepStrictEqual(JSON.parse(await geometryStore.load(dir, 'zonas', r1.id)), cuadrado);
	assert.strictEqual(await geometryStore.load(dir, 'zonas', 'AAAAAAAAAAAAAAAAAAAAAA'), null);
	assert.strictEqual(await geometryStore.load(dir, 'zonas', '../../etc/passwd'), null);
	await assert.rejects(geometryStore.store(dir, 'llena', cuadrado, { maxStored: 0 }), /full/);
});
