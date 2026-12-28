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
