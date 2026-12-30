// Pruebas de ETag e If-Match en los recursos (dic-26): GET /resource da una ETag fuerte (hash del JSON del recurso,
// con el formato en JSON-LD, Turtle y N-Triples) y responde 304 con If-None-Match; PUT, PATCH y DELETE con If-Match
// sólo se hacen si el recurso existe y no ha cambiado (412 con la ETag actual si no), en ficheros y en SPARQL
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startCrafts, request, qs, USERS } = require('./helpers');
const { skip, startOxigraph } = require('./oxigraphServer');

const ROOT = 'root:changeme';
const EX = 'http://ex.org/';
const G = 'http://ex.org/graph/data';

// GET con node:http (fetch no deja ver los 304: los resuelve con su caché)
function rawGet(server, path, headers) {
	return new Promise((resolve, reject) => {
		http.get(server.base + path, { headers: { Authorization: 'Basic ' + Buffer.from(ROOT).toString('base64'), ...headers } }, res => {
			res.resume();
			res.on('end', () => resolve({ status: res.statusCode, etag: res.headers.etag }));
		}).on('error', reject);
	});
}

// las mismas pruebas para un elemento de ficheros y para uno SPARQL
function suite(name, setup) {
	describe(name, { skip: setup.skip ?? false }, () => {
		let server, ctx;
		before(async () => {
			ctx = await setup.start();
			server = ctx.server;
		});
		after(async () => {
			await server?.cleanup();
			await ctx?.close?.();
		});
		const url = iri => `/apis/${setup.apiId}/resource?` + qs({ id: setup.element, iri });
		const get = (iri, headers = {}) => request(server, 'GET', url(iri), { auth: ROOT, headers });
		const put = (iri, body, headers = {}) => request(server, 'PUT', url(iri), { auth: ROOT, json: { iri, ...body }, headers });
		const patch = (iri, ops, headers = {}) => request(server, 'PATCH', url(iri), { auth: ROOT, json: ops, headers });
		const del = (iri, headers = {}) => request(server, 'DELETE', url(iri), { auth: ROOT, headers });

		test('GET da una ETag fuerte, la misma para todos y distinta en cada formato; 304 con If-None-Match', async () => {
			const iri = setup.iri(1);
			let r = await put(iri, setup.body('uno'));
			assert.ok([200, 201].includes(r.status), JSON.stringify(r.data));
			r = await get(iri);
			const etag = r.headers.get('etag');
			assert.match(etag, /^"[A-Za-z0-9_-]{22}"$/);
			assert.equal((await get(iri)).headers.get('etag'), etag);
			r = await request(server, 'GET', url(iri) + '&format=ttl', { auth: ROOT });
			assert.equal(r.headers.get('etag'), etag.replace(/"$/, '-ttl"'));
			assert.equal((await rawGet(server, url(iri), { 'If-None-Match': etag })).status, 304);
			assert.equal((await rawGet(server, url(iri) + '&format=ttl', { 'If-None-Match': etag })).status, 200);
		});

		test('PUT con If-Match: se hace con la ETag actual y da la nueva; con una vieja, 412 con la actual', async () => {
			const iri = setup.iri(2);
			await put(iri, setup.body('dos'));
			const etag1 = (await get(iri)).headers.get('etag');
			// alguien lo cambia entre medias
			let r = await put(iri, setup.body('otro'));
			assert.equal(r.status, 200, JSON.stringify(r.data));
			const etag2 = (await get(iri)).headers.get('etag');
			assert.notEqual(etag1, etag2);
			// con la ETag de antes, 412, y no se escribe
			r = await put(iri, setup.body('perdido'), { 'If-Match': etag1 });
			assert.equal(r.status, 412, JSON.stringify(r.data));
			assert.equal(r.headers.get('etag'), etag2);
			assert.equal(setup.value((await get(iri)).data), 'otro');
			// con la actual (aunque sea la de otro formato), sí, y la respuesta trae la nueva
			r = await put(iri, setup.body('bueno'), { 'If-Match': etag2.replace(/"$/, '-ttl"') });
			assert.equal(r.status, 200, JSON.stringify(r.data));
			const read = await get(iri);
			assert.equal(setup.value(read.data), 'bueno');
			assert.equal(r.headers.get('etag'), read.headers.get('etag'));
		});

		test('PATCH y DELETE con If-Match; "*" sólo si existe; una ETag débil nunca casa', async () => {
			const iri = setup.iri(3);
			await put(iri, setup.body('tres'));
			let etag = (await get(iri)).headers.get('etag');
			let r = await patch(iri, setup.patch('cuatro'), { 'If-Match': 'W/' + etag });
			assert.equal(r.status, 412, JSON.stringify(r.data));
			r = await patch(iri, setup.patch('cuatro'), { 'If-Match': `"otra", ${etag}` });
			assert.equal(r.status, 200, JSON.stringify(r.data));
			assert.equal(setup.value((await get(iri)).data), 'cuatro');
			// la ETag de antes del PATCH ya no vale para borrar
			r = await del(iri, { 'If-Match': etag });
			assert.equal(r.status, 412, JSON.stringify(r.data));
			etag = (await get(iri)).headers.get('etag');
			r = await del(iri, { 'If-Match': etag });
			assert.equal(r.status, 200, JSON.stringify(r.data));
			// ya no existe: "*" da 412, y un PUT con If-Match no lo crea
			r = await del(iri, { 'If-Match': '*' });
			assert.equal(r.status, 412, JSON.stringify(r.data));
			r = await put(iri, setup.body('nuevo'), { 'If-Match': etag });
			assert.equal(r.status, 412, JSON.stringify(r.data));
			r = await put(iri, setup.body('nuevo'), { 'If-Match': '*' });
			assert.equal(r.status, 412, JSON.stringify(r.data));
			assert.equal(setup.value((await get(iri)).data), undefined);
			// sin If-Match, como siempre
			r = await put(iri, setup.body('nuevo'));
			assert.equal(r.status, 201, JSON.stringify(r.data));
		});

		test('If-Match mal formado: 400', async () => {
			const r = await put(setup.iri(4), setup.body('x'), { 'If-Match': 'sin comillas' });
			assert.equal(r.status, 400, JSON.stringify(r.data));
		});
	});
}

suite('ETag e If-Match en un elemento de ficheros', {
	apiId: 'fm', element: 'Note',
	iri: n => `${EX}note/${n}`,
	body: text => ({ text }),
	patch: text => [{ op: 'replace', path: '/text', value: text }],
	value: data => data.text,
	start: async () => {
		const server = await startCrafts({ users: structuredClone(USERS) });
		const api = {
			schemaVersion: 3, apiId: 'fm', versionCode: 1,
			endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'notas', format: 'json', writable: true,
				columns: { id: 'INTEGER', texto: 'VARCHAR' }, primaryKey: ['id'] }] }],
			model: [{ id: 'Note', notest: true, write: {},
				extractors: [{ match: { iriRegex: '^http://ex\\.org/note/(?<id>\\d+)$', groups: { id: 'integer' }, iriTemplate: 'http://ex.org/note/{{id}}' },
					source: { endpoint: 'f', file: 'notas', join: [{ input: 'id', column: 'id' }] },
					labels: ['text'], output: [{ column: 'texto', label: 'text' }] }] }],
			queryTemplates: [],
			jsonld: { terms: { Note: { text: EX + 'text' } } }
		};
		const r = await request(server, 'PUT', '/apis/fm', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		return { server };
	}
});

suite('ETag e If-Match en un elemento SPARQL', {
	skip,
	apiId: 'sm', element: 'Thing',
	iri: n => `${EX}thing/${n}`,
	body: name => ({ name }),
	patch: name => [{ op: 'replace', path: '/name', value: name }],
	value: data => data.name,
	start: async () => {
		const oxi = await startOxigraph({ graph: G, prefix: EX });
		const server = await startCrafts({ users: structuredClone(USERS) });
		const api = {
			schemaVersion: 3, apiId: 'sm', versionCode: 1,
			endpoints: [{ id: 's', type: 'sparql', sparqlURI: `${oxi.base}/sparql`, graphURI: G, sparqlUpdate: { sparqlURI: `${oxi.base}/update` } }],
			model: [{ id: 'Thing', notest: true, props: [{ label: 'name', propiri: EX + 'name', proptype: 'datatype', endpoint: 's' }] }],
			queryTemplates: [],
			jsonld: {}
		};
		const r = await request(server, 'PUT', '/apis/sm', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		return { server, close: () => oxi.close() };
	}
});
