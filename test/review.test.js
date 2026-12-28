// Pruebas de la revisión del 28 de diciembre (dic-26): prototipos en las filas, ETag, escrituras a la vez en un
// recurso de ficheros, guardia de red y seudónimos
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.CRAFTS_CONFIG ??= path.join(__dirname, '..', 'data', 'config.example.js');
const fileWriter = require('../js/fileWriter');
const netGuard = require('../js/netGuard');
const util = require('../js/util');
const { startCrafts, request, qs, USERS } = require('./helpers');

const ROOT = 'root:changeme';

describe('revisión: filas, red y bloqueos', () => {
	test('una clave "__proto__" en una fila no da valores a otras columnas', () => {
		const decl = { columns: { id: 'VARCHAR', autor: 'VARCHAR', texto: 'VARCHAR' }, primaryKey: [ 'id' ],
			generated: { id: 'uuid', autor: 'subject' } };
		const row = JSON.parse('{"texto": "hola", "__proto__": {"id": "elegido", "autor": "otro"}}');
		assert.throws(() => fileWriter.prepareRow(decl, row, { subject: 'yo' }), /Unknown column "__proto__"/);
		const plain = fileWriter.prepareRow(decl, { texto: 'hola' }, { subject: 'yo' });
		assert.equal(plain.values.autor, 'yo');
		assert.match(plain.values.id, /^[0-9a-f-]{36}$/);
		assert.throws(() => fileWriter.prepareRow(decl, { constructor: 'x' }), /Unknown column "constructor"/);
	});

	test('la guardia de red bloquea las IPv4 metidas en IPv6 y las redes de documentación', () => {
		for (const address of [ '2002:7f00:1::1', '::127.0.0.1', '::ffff:0:7f00:1', '::ffff:7f00:1', '64:ff9b:1::a00:1', '192.0.2.1', '203.0.113.5', '2001:db8::1' ])
			assert.equal(netGuard.isBlockedAddress(address), true, address);
		for (const address of [ '8.8.8.8', '2a00:1450:4003:80e::200e' ])
			assert.equal(netGuard.isBlockedAddress(address), false, address);
	});

	test('util.withLock hace las operaciones de una clave de una en una', async () => {
		const order = [];
		const step = (name, ms) => () => new Promise(resolve => setTimeout(() => { order.push(name); resolve(name); }, ms));
		const results = await Promise.all([ util.withLock('k', step('a', 30)), util.withLock('k', step('b', 1)), util.withLock('j', step('c', 5)) ]);
		assert.deepEqual(results, [ 'a', 'b', 'c' ]);
		assert.deepEqual(order, [ 'c', 'a', 'b' ]);
		// un fallo no bloquea las siguientes
		await assert.rejects(util.withLock('k', async () => { throw new Error('x'); }));
		assert.equal(await util.withLock('k', async () => 'ok'), 'ok');
	});
});

describe('revisión: escrituras en ficheros', () => {
	let server;
	const api = {
		schemaVersion: 3, apiId: 'notas', versionCode: 1,
		endpoints: [{ id: 'f', type: 'files', files: [
			{ alias: 'notas', format: 'json', writable: true,
				columns: { id: 'VARCHAR', texto: 'VARCHAR', etiquetas: 'VARCHAR[]' }, primaryKey: [ 'id' ] } ] }],
		model: [{ id: 'Note', notest: true, write: {},
			extractors: [{
				match: { iriRegex: '^http://ex\\.org/note/(?<id>[a-z0-9]+)$', iriTemplate: 'http://ex.org/note/{{id}}' },
				source: { endpoint: 'f', file: 'notas', join: [{ input: 'id', column: 'id' }] },
				labels: [ 'text', 'tags' ], output: [{ column: 'texto', label: 'text' }, { column: 'etiquetas', label: 'tags' }] }] }],
		queryTemplates: []
	};
	before(async () => {
		server = await startCrafts({ users: structuredClone(USERS) });
		const r = await request(server, 'PUT', '/apis/notas', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
	});
	after(() => server?.cleanup());

	test('dos PATCH a la vez sobre el mismo recurso no se pierden', async () => {
		const iri = 'http://ex.org/note/a1';
		const url = '/apis/notas/resource?' + qs({ id: 'Note', iri });
		assert.equal((await request(server, 'PUT', url, { auth: ROOT, json: { iri, text: 'x', tags: [] } })).status, 201);
		// cada PATCH cambia una etiqueta distinta (texto y lista): con la fila leída fuera del bloqueo, uno pisaba al otro
		const results = await Promise.all([
			...[ 1, 2, 3 ].map(n => request(server, 'PATCH', url, { auth: ROOT, json: [{ op: 'replace', path: '/text', value: `t${n}` }] })),
			request(server, 'PATCH', url, { auth: ROOT, json: [{ op: 'replace', path: '/tags', value: [ 'a', 'b' ] }] })
		]);
		assert.ok(results.every(r => r.status === 200), results.map(r => r.status).join(','));
		const note = (await request(server, 'GET', url, { auth: ROOT })).data;
		assert.deepEqual(note.tags, [ 'a', 'b' ]);
		assert.match(note.text, /^t[123]$/);
	});

	test('la ETag cambia en cada escritura, aunque no cambie el número de filas', async () => {
		const files = '/apis/notas/f/files/notas';
		const etags = new Set();
		for (let i = 0; i < 5; i++) {
			const r = await request(server, 'PATCH', files, { auth: ROOT, json: { upsert: [{ id: 'e1', texto: `v${i}`, etiquetas: [] }] } });
			assert.equal(r.status, 200, JSON.stringify(r.data));
			etags.add(r.data.etag);
		}
		assert.equal(etags.size, 5);
		const stale = [...etags][3];
		const r = await request(server, 'PATCH', files, { auth: ROOT, headers: { 'If-Match': stale }, json: { upsert: [{ id: 'e1', texto: 'tarde', etiquetas: [] }] } });
		assert.equal(r.status, 412, JSON.stringify(r.data));
	});
});

describe('revisión: lectura y composición entre usuarios', () => {
	let server;
	const ALICE = 'alice:a:b:c', BOB = 'bob:secreto';
	const filesApi = (apiId, extra = {}) => ({
		schemaVersion: 3, apiId, versionCode: 1, ...extra,
		endpoints: [{ id: 'f', type: 'files', files: [
			{ alias: 'items', format: 'json', writable: true, columns: { id: 'VARCHAR', name: 'VARCHAR' }, primaryKey: [ 'id' ] } ] }],
		model: [{ id: 'Item', notest: true, extractors: [{
			match: { iriRegex: '^http://ex\\.org/item/(?<id>[a-z0-9]+)$' },
			source: { endpoint: 'f', file: 'items', join: [{ input: 'id', column: 'id' }] },
			labels: [ 'name' ], output: [{ column: 'name', label: 'name' }] }] }],
		queryTemplates: []
	});
	const composer = (apiId, used) => ({
		schemaVersion: 3, apiId, versionCode: 1,
		endpoints: [{ id: 'base', type: 'crafts', api: used }],
		model: [{ id: 'Item', notest: true, source: { endpoint: 'base', element: 'Item' } }],
		queryTemplates: []
	});
	before(async () => {
		server = await startCrafts({ users: structuredClone(USERS) });
		assert.equal((await request(server, 'PUT', '/apis/deAlice', { auth: ALICE, json: filesApi('deAlice') })).status, 201);
		const tokens = (await request(server, 'GET', '/users/alice', { auth: ALICE })).data.apis.deAlice;
		const w = await request(server, 'PATCH', '/apis/deAlice/f/files/items', { token: tokens.writeToken, json: { upsert: [{ id: 'a1', name: 'uno' }] } });
		assert.equal(w.status, 200, JSON.stringify(w.data));
	});
	after(() => server?.cleanup());
	const read = auth => request(server, 'GET', '/apis/deAlice/resource?' + qs({ id: 'Item', iri: 'http://ex.org/item/a1' }), { auth });

	test('leer una API: su dueño, root y sus tokens; otro usuario, no', async () => {
		assert.equal((await read(ALICE)).status, 200);
		assert.equal((await read(ROOT)).status, 200);
		assert.equal((await read(BOB)).status, 403);
		assert.equal((await request(server, 'GET', '/apis/deAlice', { auth: BOB })).status, 403);
		const token = (await request(server, 'GET', '/users/alice', { auth: ALICE })).data.apis.deAlice.readToken;
		assert.equal((await request(server, 'GET', '/apis/deAlice/resource?' + qs({ id: 'Item', iri: 'http://ex.org/item/a1' }), { token })).status, 200);
		// la documentación de la API sigue siendo pública
		assert.equal((await request(server, 'GET', '/apis/deAlice/docs/')).status, 200);
		// cada usuario lista sus APIs; root, todas
		assert.deepEqual((await request(server, 'GET', '/apis', { auth: BOB })).data, []);
		assert.ok((await request(server, 'GET', '/apis', { auth: ROOT })).data.some(a => a.apiId === 'deAlice'));
	});

	test('componer una API ajena pide permiso (composableBy), también en cada llamada', async () => {
		let r = await request(server, 'PUT', '/apis/deBob', { auth: BOB, json: composer('deBob', 'deAlice') });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.match(r.data.message, /composableBy/);
		assert.equal((await request(server, 'PUT', '/apis/deAlice', { auth: ALICE, json: filesApi('deAlice', { composableBy: [ 'bob' ] }) })).status, 200);
		r = await request(server, 'PUT', '/apis/deBob', { auth: BOB, json: composer('deBob', 'deAlice') });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const bobRead = () => request(server, 'GET', '/apis/deBob/resource?' + qs({ id: 'Item', iri: 'http://ex.org/item/a1' }), { auth: BOB });
		assert.equal((await bobRead()).data.name, 'uno');
		// alice retira el permiso: la API de bob deja de leerla
		assert.equal((await request(server, 'PUT', '/apis/deAlice', { auth: ALICE, json: { ...filesApi('deAlice', { composableBy: [] }), versionCode: 2 } })).status, 200);
		await request(server, 'POST', '/apis/deBob/cleanCache', { auth: BOB });
		const denied = await bobRead();
		assert.notEqual(denied.status, 200, JSON.stringify(denied.data));
	});

	test('las APIs de otros usuarios no impiden borrar una API; las propias, sí', async () => {
		assert.equal((await request(server, 'PUT', '/apis/deAlice', { auth: ALICE, json: { ...filesApi('deAlice', { composableBy: [ '*' ] }), versionCode: 3 } })).status, 200);
		assert.equal((await request(server, 'PUT', '/apis/propia', { auth: ALICE, json: composer('propia', 'deAlice') })).status, 201);
		let r = await request(server, 'DELETE', '/apis/deAlice', { auth: ALICE });
		assert.equal(r.status, 409, JSON.stringify(r.data));
		assert.match(r.data.message, /"propia"/);
		assert.equal((await request(server, 'DELETE', '/apis/propia', { auth: ALICE })).status, 200);
		// deBob (de otro usuario) la sigue usando, y no lo impide
		r = await request(server, 'DELETE', '/apis/deAlice', { auth: ALICE });
		assert.equal(r.status, 200, JSON.stringify(r.data));
	});
});
