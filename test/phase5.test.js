// Pruebas de la fase 5, paso 1: escritura en ficheros declarados (dic-26)
// - ficheros "writable": tabla creada al publicar, filas por PATCH .../files/{alias}, valores del servidor
// - elementos con "write": POST, PUT, PATCH y DELETE de /resource sobre una correspondencia invertible
// - el caso de las geometrías de las zonas de Forest Explorer: clave hash del GeoJSON canónico
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startCrafts, request, qs, USERS } = require('./helpers');
const fileWriter = require('../js/fileWriter');

const ROOT = 'root:changeme';
const ALICE = 'alice:a:b:c';
const GEOM_IRI = 'https://crafts.gsic.uva.es/apis/zonas/geometry/';

let server;

// API de las zonas: una tabla de geometrías con clave hash y otra de notas con clave uuid
const ZONAS = {
	schemaVersion: 3, apiId: 'zonas', versionCode: 1,
	endpoints: [{ id: 'f', type: 'files', files: [
		{ alias: 'geometrias', format: 'json', writable: true,
			columns: { id: 'VARCHAR', geometry: 'JSON', created: 'TIMESTAMP' }, primaryKey: ['id'],
			generated: { id: { hash: ['geometry'] }, created: 'createdAt' },
			checks: { geometry: { geojson: { types: ['Polygon', 'MultiPolygon'], maxVertices: 50, bbox: [-10, 35, 5, 44], precision: 6 } } },
			limits: { maxRows: 6, maxRowBytes: 4000 } },
		{ alias: 'notas', format: 'json', writable: true,
			columns: { id: 'VARCHAR', texto: 'VARCHAR', etiquetas: 'VARCHAR[]', creada: 'TIMESTAMP', cambiada: 'TIMESTAMP' }, primaryKey: ['id'],
			generated: { id: 'uuid', creada: 'createdAt', cambiada: 'modifiedAt' } },
		{ alias: 'parcelas', format: 'json', writable: true,
			columns: { prov: 'VARCHAR', num: 'INTEGER', area: 'DOUBLE' }, primaryKey: ['prov', 'num'] }
	] }],
	model: [
		{ id: 'Geometry', notest: true,
			write: { operations: ['create', 'delete'], rateLimit: { windowMs: 60000, max: 5 }, maxBodyBytes: 3000 },
			extractors: [{
				match: { iriRegex: '^https://crafts\\.gsic\\.uva\\.es/apis/zonas/geometry/(?<id>[A-Za-z0-9_-]{22})$',
					iriTemplate: GEOM_IRI + '{{id}}' },
				source: { endpoint: 'f', file: 'geometrias', join: [{ input: 'id', column: 'id' }] },
				labels: ['geometry', 'created'],
				output: [{ column: 'geometry', label: 'geometry', datatype: 'json' }, { column: 'created', label: 'created' }] }] },
		{ id: 'Note', notest: true, write: {},
			extractors: [{
				match: { iriRegex: '^http://ex\\.org/note/(?<id>[0-9a-f-]{36})$', iriTemplate: 'http://ex.org/note/{{id}}' },
				source: { endpoint: 'f', file: 'notas', join: [{ input: 'id', column: 'id' }] },
				labels: ['text', 'tags', 'created', 'modified'],
				output: [{ column: 'texto', label: 'text' }, { column: 'etiquetas', label: 'tags' },
					{ column: 'creada', label: 'created' }, { column: 'cambiada', label: 'modified' }] }] },
		{ id: 'Plot', notest: true, write: { operations: ['create', 'replace', 'update', 'delete'] },
			extractors: [{
				match: { iriRegex: '^http://ex\\.org/plot/(?<prov>\\d{2})-(?<num>\\d+)$', groups: { num: 'integer' },
					iriTemplate: 'http://ex.org/plot/{{prov}}-{{num}}' },
				source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'prov', column: 'prov' }, { input: 'num', column: 'num' }] },
				labels: ['area'], output: [{ column: 'area', label: 'area' }] }] }
	],
	queryTemplates: [
		{ id: 'cuantas', endpoint: 'f', parameters: [], variables: [{ label: 'n', type: 'integer' }],
			template: 'SELECT count(*) AS n FROM geometrias' },
		{ id: 'area', endpoint: 'f', parameters: [], variables: [{ label: 'total', type: 'number' }],
			template: 'SELECT coalesce(sum(area), 0) AS total FROM parcelas' }
	]
};

const square = (x, y, d = 0.1) => ({ type: 'Polygon',
	coordinates: [[[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]]] });
const resource = (id, iri) => '/apis/zonas/resource?' + qs(iri == null ? { id } : { id, iri });

before(async () => {
	server = await startCrafts({ users: structuredClone(USERS) });
	const r = await request(server, 'PUT', '/apis/zonas', { auth: ROOT, json: ZONAS });
	assert.equal(r.status, 201, JSON.stringify(r.data));
});
after(async () => {
	await server?.cleanup();
});

describe('fileWriter', () => {
	test('JSON canónico (RFC 8785): claves ordenadas, números y cadenas normalizados', () => {
		assert.equal(fileWriter.canonicalJson({ b: [1, 2.50, 'ñ'], a: { d: null, c: true } }), '{"a":{"c":true,"d":null},"b":[1,2.5,"ñ"]}');
		assert.equal(fileWriter.canonicalJson(1e21), '1e+21');
		assert.equal(fileWriter.hashOf({ a: 1 }).length, 22);
		assert.match(fileWriter.hashOf({ a: 1 }), /^[A-Za-z0-9_-]{22}$/);
		assert.equal(fileWriter.hashOf({ a: 1, b: 2 }), fileWriter.hashOf({ b: 2, a: 1 }));
	});
	test('declaraciones escribibles erróneas', () => {
		assert.deepEqual(fileWriter.declarationProblems(ZONAS.endpoints[0].files[0]), []);
		const problems = fileWriter.declarationProblems({ alias: 'x', writable: true, columns: { a: 'VARCHAR', n: 'INTEGER', g: 'INTEGER[]' },
			primaryKey: ['b'], generated: { n: { hash: ['a'] }, a: 'createdAt', z: 'uuid' }, checks: { g: { geojson: {} } } });
		for (const pattern of [/primary key column "b"/, /hash column "n" must be VARCHAR/, /"a" \(createdAt\) must be TIMESTAMP/,
			/generated column "z"/, /GeoJSON column "g"/])
			assert.ok(problems.some(p => pattern.test(p)), `${pattern} en ${problems.join(' | ')}`);
	});
	test('GeoJSON: forma canónica (2D, precisión, anillos cerrados, Feature desenvuelto) y límites', () => {
		const opts = { types: ['Polygon'], maxVertices: 10, bbox: [-10, 35, 5, 44], precision: 3 };
		const g = fileWriter.checkGeojson({ type: 'Feature', properties: { nombre: 'x' },
			geometry: { type: 'Polygon', coordinates: [[[-4.12345, 41.5, 700], [-4, 41.5], [-4, 41.6]]] } }, opts, 'g');
		assert.deepEqual(g, { type: 'Polygon', coordinates: [[[-4.123, 41.5], [-4, 41.5], [-4, 41.6], [-4.123, 41.5]]] });
		assert.throws(() => fileWriter.checkGeojson({ type: 'Point', coordinates: [-4, 41] }, opts, 'g'), /type/i);
		assert.throws(() => fileWriter.checkGeojson(square(20, 41), opts, 'g'), /outside|bbox/i);
		const big = { type: 'Polygon', coordinates: [Array.from({ length: 12 }, (_, i) => [-4 + i / 100, 41 + (i % 2) / 100]).concat([[-4, 41]])] };
		assert.throws(() => fileWriter.checkGeojson(big, opts, 'g'), /vertices/i);
	});
});

describe('publicación', () => {
	test('las tablas escribibles existen vacías, con su clave primaria, nada más publicar', async () => {
		const q = await request(server, 'GET', '/apis/zonas/query?id=cuantas', { auth: ROOT });
		assert.equal(q.status, 200, JSON.stringify(q.data));
		assert.equal(q.data.results.bindings[0].n.value, '0');
		const files = await request(server, 'GET', '/apis/zonas/f/files', { auth: ROOT });
		assert.equal(files.status, 200);
		assert.deepEqual(files.data.map(f => f.alias).sort(), ['geometrias', 'notas', 'parcelas']);
	});
	test('un elemento con "write" sin correspondencia invertible no se publica', async () => {
		const bad = structuredClone(ZONAS);
		bad.apiId = 'zonasmal';
		delete bad.model[0].extractors[0].match.iriTemplate;
		let r = await request(server, 'PUT', '/apis/zonasmal', { auth: ROOT, json: bad });
		assert.equal(r.status, 400);
		assert.match(r.data.message, /iriTemplate/);
		const bad2 = structuredClone(ZONAS);
		bad2.apiId = 'zonasmal';
		bad2.model[2].extractors[0].source.join.pop();
		r = await request(server, 'PUT', '/apis/zonasmal', { auth: ROOT, json: bad2 });
		assert.equal(r.status, 400);
		assert.match(r.data.message, /primary key|named group/);
		const bad3 = structuredClone(ZONAS);
		bad3.apiId = 'zonasmal';
		bad3.endpoints[0].files[2].writable = false;
		r = await request(server, 'PUT', '/apis/zonasmal', { auth: ROOT, json: bad3 });
		assert.equal(r.status, 400);
		assert.match(r.data.message, /not declared as "writable"/);
	});
	test('la OpenAPI de la API documenta las operaciones de escritura admitidas y el PATCH de filas', async () => {
		const spec = await request(server, 'GET', '/apis/zonas/openapi.json', { auth: ROOT });
		assert.equal(spec.status, 200, JSON.stringify(spec.data));
		const geo = spec.data.paths['/resource/Geometry'];
		assert.deepEqual(Object.keys(geo).sort(), ['delete', 'get', 'post']);
		assert.ok(geo.post.responses['429'] && geo.post.responses['413']);
		assert.deepEqual(Object.keys(spec.data.paths['/resource/Plot']).sort(), ['delete', 'get', 'patch', 'put']);
		assert.deepEqual(Object.keys(spec.data.paths['/resource/Note']).sort(), ['delete', 'get', 'patch', 'post', 'put']);
		assert.ok(spec.data.paths['/f/files/{alias}'].patch);
	});
});

describe('geometrías (clave hash)', () => {
	let iri;
	test('POST guarda una geometría y devuelve su IRI; repetirla devuelve la misma IRI con 200', async () => {
		const g = square(-4.5, 41.6);
		const r = await request(server, 'POST', resource('Geometry'), { auth: ROOT, json: { geometry: g } });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		iri = r.data.iri;
		assert.ok(iri.startsWith(GEOM_IRI));
		assert.equal(r.headers.get('location'), r.data.location);
		const again = await request(server, 'POST', resource('Geometry'), { auth: ROOT, json: { geometry: g } });
		assert.equal(again.status, 200, JSON.stringify(again.data));
		assert.equal(again.data.iri, iri);
		// la misma geometría escrita de otra forma (Feature, más decimales, 3D) tiene la misma IRI
		const feature = { type: 'Feature', properties: { a: 1 }, geometry: { type: 'Polygon',
			coordinates: [g.coordinates[0].map(([x, y]) => [x + 1e-9, y, 800])] } };
		const same = await request(server, 'POST', resource('Geometry'), { auth: ROOT, json: { geometry: feature } });
		assert.equal(same.status, 200, JSON.stringify(same.data));
		assert.equal(same.data.iri, iri);
		// y el id es el hash del GeoJSON canónico
		assert.equal(iri.slice(GEOM_IRI.length), fileWriter.hashOf({ geometry: g }));
	});
	test('GET devuelve la geometría guardada y su fecha', async () => {
		const r = await request(server, 'GET', resource('Geometry', iri), { auth: ROOT });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data.iri, iri);
		assert.deepEqual(r.data.geometry, square(-4.5, 41.6));
		assert.match(r.data.created, /^\d{4}-\d\d-\d\dT/);
	});
	test('valores que pone el servidor, etiquetas desconocidas y geometrías no válidas: 400', async () => {
		for (const body of [{ geometry: square(-4, 41), created: '2020-01-01T00:00:00Z' }, { geometry: square(-4, 41), otra: 1 },
			{ geometry: { type: 'Point', coordinates: [-4, 41] } }, { geometry: square(30, 41) }, [square(-4, 41)]]) {
			const r = await request(server, 'POST', resource('Geometry'), { auth: ROOT, json: body });
			assert.equal(r.status, 400, JSON.stringify([body, r.data]));
		}
	});
	test('operaciones no admitidas (PUT, PATCH): 405; DELETE sí', async () => {
		const put = await request(server, 'PUT', resource('Geometry', iri), { auth: ROOT, json: { geometry: square(-4.5, 41.6) } });
		assert.equal(put.status, 405, JSON.stringify(put.data));
		const patch = await request(server, 'PATCH', resource('Geometry', iri), { auth: ROOT,
			json: [{ op: 'replace', path: '/geometry', value: square(-4, 41) }] });
		assert.equal(patch.status, 405, JSON.stringify(patch.data));
		const r = await request(server, 'POST', resource('Geometry'), { auth: ROOT, json: { geometry: square(-3, 40) } });
		assert.equal(r.status, 201);
		const del = await request(server, 'DELETE', resource('Geometry', r.data.iri), { auth: ROOT });
		assert.equal(del.status, 200, JSON.stringify(del.data));
		assert.deepEqual((await request(server, 'GET', resource('Geometry', r.data.iri), { auth: ROOT })).data, { iri: r.data.iri });
		assert.equal((await request(server, 'DELETE', resource('Geometry', r.data.iri), { auth: ROOT })).status, 404);
	});
	test('permisos: el token de lectura no escribe (401); el de escritura sí; otro usuario no', async () => {
		const tokens = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis.zonas;
		const body = { geometry: square(-2, 39) };
		// (un token que no vale para escribir es un token no válido: 401, como en el resto de escrituras)
		assert.equal((await request(server, 'POST', resource('Geometry'), { token: tokens.readToken, json: body })).status, 401);
		assert.equal((await request(server, 'POST', resource('Geometry'), { auth: ALICE, json: body })).status, 403);
		assert.equal((await request(server, 'POST', resource('Geometry'), { json: body })).status, 401);
		const ok = await request(server, 'POST', resource('Geometry'), { token: tokens.writeToken, json: body });
		assert.equal(ok.status, 201, JSON.stringify(ok.data));
		// el de lectura sí lee
		assert.equal((await request(server, 'GET', resource('Geometry', ok.data.iri), { token: tokens.readToken })).status, 200);
	});
	test('cuerpo demasiado grande: 413', async () => {
		const many = { type: 'Polygon', coordinates: [Array.from({ length: 200 }, (_, i) => [-4 + i / 1000, 41.123456 + (i % 2) / 1000])] };
		const r = await request(server, 'POST', resource('Geometry'), { auth: ROOT, json: { geometry: many } });
		assert.equal(r.status, 413, JSON.stringify(r.data));
	});
	test('límite de filas del fichero: 507', async () => {
		// hay 2 (las de arriba); maxRows es 6
		const statuses = [];
		for (let i = 0; i < 5; i++)
			statuses.push((await request(server, 'POST', resource('Geometry'), { auth: ROOT, json: { geometry: square(-8 + i, 36) } })).status);
		assert.ok(statuses.includes(507), statuses.join(','));
		const q = await request(server, 'GET', '/apis/zonas/query?id=cuantas', { auth: ROOT });
		assert.equal(q.data.results.bindings[0].n.value, '6');
	});
});

describe('límite de escrituras por dirección', () => {
	test('más de "write.rateLimit.max" escrituras en la ventana: 429 con Retry-After', async () => {
		// cuenta las escrituras con token del elemento Geometry desde esta dirección (el dueño y root no tienen límite);
		// la prueba de permisos ya gastó una, así que se reinicia el servidor (los contadores están en memoria)
		await server.restart();
		const { writeToken } = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis.zonas;
		const statuses = [];
		let last;
		for (let i = 0; i < 7; i++) {
			last = await request(server, 'POST', resource('Geometry'), { token: writeToken, json: { geometry: square(-4.5, 41.6) } });
			statuses.push(last.status);
		}
		assert.deepEqual(statuses.slice(0, 5), [200, 200, 200, 200, 200]);
		assert.equal(last.status, 429, statuses.join(','));
		assert.ok(Number(last.headers.get('retry-after')) > 0);
		// el dueño no tiene límite, ni los otros elementos
		assert.equal((await request(server, 'POST', resource('Geometry'), { auth: ROOT, json: { geometry: square(-4.5, 41.6) } })).status, 200);
		const n = await request(server, 'POST', resource('Note'), { token: writeToken, json: { text: 'hola' } });
		assert.equal(n.status, 201, JSON.stringify(n.data));
	});
});

describe('notas (clave uuid) y parcelas (clave de la IRI)', () => {
	let note;
	test('POST con clave uuid; las fechas las pone el servidor; createdAt se mantiene al cambiar', async () => {
		const r = await request(server, 'POST', resource('Note'), { auth: ROOT, json: { text: 'primera', tags: ['a', 'b'] } });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		note = r.data.iri;
		assert.match(note, /^http:\/\/ex\.org\/note\/[0-9a-f-]{36}$/);
		const first = (await request(server, 'GET', resource('Note', note), { auth: ROOT })).data;
		assert.equal(first.text, 'primera');
		assert.deepEqual(first.tags, ['a', 'b']);
		await new Promise(resolve => setTimeout(resolve, 20));
		const p = await request(server, 'PATCH', resource('Note', note), { auth: ROOT,
			json: [{ op: 'replace', path: '/text', value: 'cambiada' }, { op: 'remove', path: '/tags' }] });
		assert.equal(p.status, 200, JSON.stringify(p.data));
		const second = (await request(server, 'GET', resource('Note', note), { auth: ROOT })).data;
		assert.equal(second.text, 'cambiada');
		assert.equal(second.tags, undefined);
		assert.equal(second.created, first.created);
		assert.ok(second.modified > first.modified, `${second.modified} > ${first.modified}`);
		const bad = await request(server, 'PATCH', resource('Note', note), { auth: ROOT, json: [{ op: 'replace', path: '/created', value: 'x' }] });
		assert.equal(bad.status, 400);
	});
	test('PUT sobre una nota que existe la reemplaza entera; If-None-Match: * da 412', async () => {
		const r = await request(server, 'PUT', resource('Note', note), { auth: ROOT, json: { text: 'otra' } });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		const r2 = await request(server, 'PUT', resource('Note', note), { auth: ROOT, json: { text: 'x' }, headers: { 'If-None-Match': '*' } });
		assert.equal(r2.status, 412, JSON.stringify(r2.data));
	});
	test('Plot: PUT crea (201) y reemplaza (200); PATCH, DELETE; GET y consultas ven los cambios', async () => {
		const plot = 'http://ex.org/plot/47-12';
		const area = async () => Number((await request(server, 'GET', '/apis/zonas/query?id=area', { auth: ROOT })).data.results.bindings[0].total.value);
		assert.equal(await area(), 0);
		const c = await request(server, 'PUT', resource('Plot', plot), { auth: ROOT, json: { area: 2.5 } });
		assert.equal(c.status, 201, JSON.stringify(c.data));
		assert.deepEqual((await request(server, 'GET', resource('Plot', plot), { auth: ROOT })).data, { iri: plot, area: 2.5 });
		assert.equal(await area(), 2.5);
		assert.equal((await request(server, 'PUT', resource('Plot', plot), { auth: ROOT, json: { area: 3 } })).status, 200);
		assert.equal((await request(server, 'PATCH', resource('Plot', plot), { auth: ROOT, json: [{ op: 'replace', path: '/area', value: 4 }] })).status, 200);
		assert.deepEqual((await request(server, 'GET', resource('Plot', plot), { auth: ROOT })).data, { iri: plot, area: 4 });
		assert.equal(await area(), 4);
		// la clave sale de la IRI: un tipo erróneo o una IRI que no encaja, 400
		assert.equal((await request(server, 'PUT', resource('Plot', plot), { auth: ROOT, json: { area: 'mucha' } })).status, 400);
		assert.equal((await request(server, 'PUT', resource('Plot', 'http://ex.org/plot/4-12'), { auth: ROOT, json: { area: 1 } })).status, 400);
		// POST no: la clave no la pone el servidor
		assert.equal((await request(server, 'POST', resource('Plot'), { auth: ROOT, json: { area: 1 } })).status, 405);
		assert.equal((await request(server, 'DELETE', resource('Plot', plot), { auth: ROOT })).status, 200);
		assert.equal(await area(), 0);
		assert.equal((await request(server, 'PATCH', resource('Plot', plot), { auth: ROOT, json: [{ op: 'replace', path: '/area', value: 4 }] })).status, 404);
	});
});

describe('filas de un fichero escribible (PATCH .../files/{alias})', () => {
	const rows = p => request(server, 'PATCH', '/apis/zonas/f/files/parcelas', { auth: ROOT, ...p });
	test('upsert y delete en una transacción, con ETag e If-Match', async () => {
		const r = await rows({ json: { upsert: [{ prov: '01', num: 1, area: 1 }, { prov: '01', num: 2, area: 2 }] } });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data.inserted, 2);
		const etag = r.headers.get('etag');
		assert.ok(etag);
		const r2 = await rows({ json: { upsert: [{ prov: '01', num: 2, area: 5 }], delete: [{ prov: '01', num: 1 }] }, headers: { 'If-Match': etag } });
		assert.equal(r2.status, 200, JSON.stringify(r2.data));
		assert.equal(r2.data.updated, 1);
		assert.equal(r2.data.deleted, 1);
		// con el ETag de antes, 412, y no se aplica nada
		const r3 = await rows({ json: { upsert: [{ prov: '01', num: 3, area: 1 }] }, headers: { 'If-Match': etag } });
		assert.equal(r3.status, 412, JSON.stringify(r3.data));
		assert.deepEqual((await request(server, 'GET', resource('Plot', 'http://ex.org/plot/01-2'), { auth: ROOT })).data, { iri: 'http://ex.org/plot/01-2', area: 5 });
		assert.deepEqual((await request(server, 'GET', resource('Plot', 'http://ex.org/plot/01-3'), { auth: ROOT })).data, { iri: 'http://ex.org/plot/01-3' });
	});
	test('una fila mala anula toda la petición', async () => {
		const r = await rows({ json: { upsert: [{ prov: '01', num: 7, area: 1 }, { prov: '01', num: 'siete' }] } });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.deepEqual((await request(server, 'GET', resource('Plot', 'http://ex.org/plot/01-7'), { auth: ROOT })).data, { iri: 'http://ex.org/plot/01-7' });
		const unknown = await rows({ json: { upsert: [{ prov: '01', num: 7, otra: 1 }] } });
		assert.equal(unknown.status, 400);
		assert.equal((await rows({ json: { delete: [{ prov: '01' }] } })).status, 400);
	});
	test('los valores del servidor no se pueden mandar; un hash que no encaja da 409', async () => {
		const notes = await request(server, 'PATCH', '/apis/zonas/f/files/notas', { auth: ROOT, json: { upsert: [{ texto: 'x', creada: '2020-01-01T00:00:00Z' }] } });
		assert.equal(notes.status, 400, JSON.stringify(notes.data));
		const geo = await request(server, 'PATCH', '/apis/zonas/f/files/geometrias', { auth: ROOT,
			json: { upsert: [{ id: 'AAAAAAAAAAAAAAAAAAAAAA', geometry: square(-4, 41) }] } });
		assert.equal(geo.status, 409, JSON.stringify(geo.data));
	});
	test('un fichero no escribible no admite PATCH (405)', async () => {
		const api = { schemaVersion: 3, apiId: 'solo', versionCode: 1,
			endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'datos', format: 'json', columns: { a: 'VARCHAR' }, primaryKey: ['a'] }] }],
			model: [], queryTemplates: [] };
		assert.equal((await request(server, 'PUT', '/apis/solo', { auth: ROOT, json: api })).status, 201);
		const r = await request(server, 'PATCH', '/apis/solo/f/files/datos', { auth: ROOT, json: { upsert: [{ a: 'x' }] } });
		assert.equal(r.status, 405, JSON.stringify(r.data));
	});
	test('sólo escribe el dueño o el token de escritura', async () => {
		assert.equal((await rows({ auth: ALICE, json: { upsert: [{ prov: '01', num: 9, area: 1 }] } })).status, 403);
	});
});

describe('subidas y borrado de un fichero escribible', () => {
	test('PUT de un fichero entero respeta la clave y guarda una copia Parquet de lo anterior', async () => {
		const body = JSON.stringify([{ prov: '02', num: 1, area: 7 }, { prov: '02', num: 2, area: 8 }]);
		const r = await request(server, 'PUT', '/apis/zonas/f/files/parcelas', { auth: ROOT, body, contentType: 'application/json' });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual((await request(server, 'GET', resource('Plot', 'http://ex.org/plot/02-2'), { auth: ROOT })).data, { iri: 'http://ex.org/plot/02-2', area: 8 });
		assert.deepEqual((await request(server, 'GET', resource('Plot', 'http://ex.org/plot/01-2'), { auth: ROOT })).data, { iri: 'http://ex.org/plot/01-2' });
		// la tabla sigue siendo escribible por filas
		assert.equal((await request(server, 'PUT', resource('Plot', 'http://ex.org/plot/02-3'), { auth: ROOT, json: { area: 1 } })).status, 201);
		const snapshots = [];
		const walk = dir => {
			for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
				const p = path.join(dir, e.name);
				if (e.isDirectory())
					walk(p);
				else if (p.includes('.snapshots') && p.endsWith('.parquet'))
					snapshots.push(p);
			}
		};
		walk(server.dir);
		assert.ok(snapshots.some(p => p.includes('parcelas')), snapshots.join('\n') || 'sin copias');
		// una clave repetida en la subida: 422
		const dup = JSON.stringify([{ prov: '02', num: 1, area: 7 }, { prov: '02', num: 1, area: 8 }]);
		assert.equal((await request(server, 'PUT', '/apis/zonas/f/files/parcelas', { auth: ROOT, body: dup, contentType: 'application/json' })).status, 422);
	});
	test('DELETE del fichero lo deja vacío y escribible', async () => {
		const d = await request(server, 'DELETE', '/apis/zonas/f/files/parcelas', { auth: ROOT });
		assert.equal(d.status, 200, JSON.stringify(d.data));
		assert.equal(Number((await request(server, 'GET', '/apis/zonas/query?id=area', { auth: ROOT })).data.results.bindings[0].total.value), 0);
		assert.equal((await request(server, 'PUT', resource('Plot', 'http://ex.org/plot/03-1'), { auth: ROOT, json: { area: 1 } })).status, 201);
	});
	test('los datos escritos siguen ahí tras reiniciar el servidor', async () => {
		await server.restart();
		assert.deepEqual((await request(server, 'GET', resource('Plot', 'http://ex.org/plot/03-1'), { auth: ROOT })).data, { iri: 'http://ex.org/plot/03-1', area: 1 });
	});
});

describe('conversión al publicar', () => {
	test('un fichero con datos que pasa a ser escribible conserva sus filas (con la columna nueva a NULL)', async () => {
		const api = { schemaVersion: 3, apiId: 'conv', versionCode: 1,
			endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'datos', format: 'csv', columns: { a: 'VARCHAR', n: 'VARCHAR' }, primaryKey: ['a'] }] }],
			model: [], queryTemplates: [{ id: 'todo', endpoint: 'f', parameters: [],
				variables: [{ label: 'a', type: 'string' }, { label: 'n', type: 'integer' }], template: 'SELECT a, n FROM datos ORDER BY a' }] };
		assert.equal((await request(server, 'PUT', '/apis/conv', { auth: ROOT, json: api })).status, 201);
		assert.equal((await request(server, 'PUT', '/apis/conv/f/files/datos', { auth: ROOT, body: 'a,n\nx,1\ny,2\n', contentType: 'text/csv' })).status, 201);
		const next = structuredClone(api);
		next.versionCode = 2;
		Object.assign(next.endpoints[0].files[0], { writable: true, columns: { a: 'VARCHAR', n: 'INTEGER', t: 'TIMESTAMP' }, generated: { t: 'modifiedAt' } });
		next.queryTemplates[0].template = 'SELECT a, n, t IS NULL AS sin FROM datos ORDER BY a';
		next.queryTemplates[0].variables.push({ label: 'sin', type: 'boolean' });
		const r = await request(server, 'PUT', '/apis/conv', { auth: ROOT, json: next });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		const q = await request(server, 'GET', '/apis/conv/query?id=todo', { auth: ROOT });
		assert.equal(q.status, 200, JSON.stringify(q.data));
		assert.deepEqual(q.data.results.bindings.map(b => [b.a.value, b.n.value, b.sin.value]), [['x', '1', 'true'], ['y', '2', 'true']]);
		const w = await request(server, 'PATCH', '/apis/conv/f/files/datos', { auth: ROOT, json: { upsert: [{ a: 'x', n: 5 }] } });
		assert.equal(w.status, 200, JSON.stringify(w.data));
		const q2 = await request(server, 'GET', '/apis/conv/query?id=todo', { auth: ROOT });
		assert.deepEqual(q2.data.results.bindings.map(b => [b.a.value, b.n.value, b.sin.value]), [['x', '5', 'false'], ['y', '2', 'true']]);
	});
	test('si las filas no caben en la declaración nueva, la publicación falla y la API sigue como estaba', async () => {
		const bad = { schemaVersion: 3, apiId: 'conv', versionCode: 3,
			endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'datos', format: 'csv', writable: true,
				columns: { a: 'INTEGER', n: 'INTEGER' }, primaryKey: ['a'] }] }],
			model: [], queryTemplates: [] };
		const r = await request(server, 'PUT', '/apis/conv', { auth: ROOT, json: bad });
		assert.ok(r.status >= 400, `${r.status} ${JSON.stringify(r.data)}`);
		const q = await request(server, 'GET', '/apis/conv/query?id=todo', { auth: ROOT });
		assert.equal(q.status, 200, JSON.stringify(q.data));
		assert.equal(q.data.results.bindings.length, 2);
		assert.equal((await request(server, 'GET', '/apis/conv', { auth: ROOT })).data.versionCode, 2);
	});
});

describe('cachés', () => {
	test('una escritura invalida la caché de recursos y Last-Modified', async () => {
		const plot = 'http://ex.org/plot/04-1';
		const g1 = await request(server, 'GET', resource('Plot', plot), { auth: ROOT });
		assert.deepEqual(g1.data, { iri: plot });
		const lm1 = g1.headers.get('last-modified');
		await new Promise(resolve => setTimeout(resolve, 1100));
		assert.equal((await request(server, 'PUT', resource('Plot', plot), { auth: ROOT, json: { area: 9 } })).status, 201);
		const g2 = await request(server, 'GET', resource('Plot', plot), { auth: ROOT });
		assert.deepEqual(g2.data, { iri: plot, area: 9 });
		const lm2 = g2.headers.get('last-modified');
		if (lm1 && lm2)
			assert.ok(new Date(lm2) > new Date(lm1), `${lm2} > ${lm1}`);
	});
});

describe('almacén de geometrías anterior', () => {
	test('ya no existe: options.geometries no es válido y /geometries no responde', async () => {
		const api = { schemaVersion: 3, apiId: 'viejo', versionCode: 1, options: { geometries: {} },
			endpoints: [{ id: 'f', type: 'files' }], model: [], queryTemplates: [] };
		const r = await request(server, 'PUT', '/apis/viejo', { auth: ROOT, json: api });
		assert.equal(r.status, 400);
		const g = await request(server, 'POST', '/apis/zonas/geometries', { json: square(-4, 41) });
		assert.ok([404, 405].includes(g.status), String(g.status));
	});
});
