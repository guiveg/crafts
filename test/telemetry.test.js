// Pruebas de la telemetría (dic-26): línea "request" del registro con los contadores de cada fuente
// y de la caché, y eventos de GA4 por lotes (sin las peticiones que llegan de otro CRAFTS)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { startMockSparql, startCrafts, request, qs, USERS, freePort } = require('./helpers');

const ROOT = 'root:changeme';
let mock;
let ga;
let server;

// GA4 simulado: guarda cada lote recibido
async function startMockGa() {
	const batches = [];
	const srv = http.createServer((req, res) => {
		let body = '';
		req.on('data', chunk => body += chunk);
		req.on('end', () => {
			const url = new URL(req.url, 'http://localhost');
			batches.push({ query: Object.fromEntries(url.searchParams), body: JSON.parse(body) });
			res.writeHead(204);
			res.end();
		});
	});
	const port = await freePort();
	await new Promise(resolve => srv.listen(port, '127.0.0.1', resolve));
	return { batches, url: `http://127.0.0.1:${port}/mp/collect`, close: () => new Promise(resolve => srv.close(resolve)) };
}

// líneas "request" del registro (winston escribe de forma asíncrona: se espera a que aparezcan)
async function requestLines(predicate, n = 1) {
	const dir = path.join(server.dir, 'logs');
	for (let i = 0; i < 50; i++) {
		const lines = fs.readdirSync(dir).filter(f => f.startsWith('info-')).flatMap(f =>
			fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)))
			.filter(line => line.event === 'request' && predicate(line));
		if (lines.length >= n)
			return lines;
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	assert.fail('the request lines did not show up in the log');
}

const get = (p, headers) => request(server, 'GET', p, { auth: ROOT, headers });

before(async () => {
	mock = await startMockSparql();
	ga = await startMockGa();
	server = await startCrafts({ users: structuredClone(USERS),
		config: { gaMeasurementId: 'G-TEST', gaApiSecret: 'SECRET', gaURLbase: ga.url, gaFlushMs: 300 } });
	const files = { schemaVersion: 3, apiId: 'tf', versionCode: 1,
		endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'parcelas', format: 'csv', columns: { id: 'VARCHAR', area: 'DOUBLE' }, primaryKey: ['id'] }] },
			{ id: 's', type: 'sparql', sparqlURI: mock.url }],
		model: [
			{ id: 'Plot', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/p/(?<id>[a-z]+)$' },
				source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'id', column: 'id' }] },
				labels: ['area'], output: [{ column: 'area', label: 'area', datatype: 'xsd:decimal' }] }] },
			{ id: 'Thing', notest: true, props: [{ label: 'name', endpoint: 's', proptype: 'datatype', propiri: 'http://ex.org/name' }] }],
		queryTemplates: [{ id: 'grandes', endpoint: 'f', template: "SELECT 'http://ex.org/p/' || id AS plot FROM parcelas WHERE area >= {{min}}",
			variables: [{ label: 'plot', type: 'iri' }], parameters: [{ label: 'min', type: 'number', default: 0 }] }] };
	assert.equal((await request(server, 'PUT', '/apis/tf', { auth: ROOT, json: files })).status, 201);
	assert.equal((await request(server, 'PUT', '/apis/tf/f/files/parcelas', { auth: ROOT, body: 'id,area\na,2\nb,5\n', contentType: 'text/csv' })).status, 201);
	const comp = { schemaVersion: 3, apiId: 'tc', versionCode: 1, endpoints: [{ id: 'b', type: 'crafts', api: 'tf' }],
		model: [{ id: 'Copia', source: { endpoint: 'b', element: 'Plot' } }], queryTemplates: [] };
	assert.equal((await request(server, 'PUT', '/apis/tc', { auth: ROOT, json: comp })).status, 201);
});
after(async () => {
	await server?.cleanup();
	await mock?.close();
	await ga?.close();
});

describe('telemetría', () => {
	test('la línea de una petición cuenta las consultas a ficheros y las búsquedas en la caché', async () => {
		const url = '/apis/tf/resources?' + qs([['id', 'Plot'], ['iris', 'http://ex.org/p/a'], ['iris', 'http://ex.org/p/b']]);
		assert.equal((await get(url)).status, 200);
		assert.equal((await get(url)).status, 200);
		const [first, second] = await requestLines(line => line.url === url, 2);
		assert.equal(first.kind, 'resources');
		assert.equal(first.target, 'Plot');
		assert.equal(first.iris, 2);
		assert.equal(first.files, 1);
		assert.ok(first.filesMs >= 0);
		assert.deepEqual([first.cacheHits, first.cacheMisses], [0, 2]);
		// la segunda vez, todo de la caché
		assert.equal(second.files, undefined);
		assert.deepEqual([second.cacheHits, second.cacheMisses], [2, 0]);
		assert.equal(typeof second.timeMilliseconds, 'number');
	});

	test('cuenta también las consultas SPARQL, las plantillas y las llamadas a otras APIs', async () => {
		const thing = '/apis/tf/resource?' + qs({ id: 'Thing', iri: 'http://ex.org/t1' });
		const query = '/apis/tf/query?' + qs({ id: 'grandes', min: 3 });
		const copia = '/apis/tc/resource?' + qs({ id: 'Copia', iri: 'http://ex.org/p/a' });
		for (const p of [thing, query, query, copia])
			assert.equal((await get(p)).status, 200);
		const [t] = await requestLines(line => line.url === thing);
		assert.equal(t.sparql, 1);
		assert.equal(t.kind, 'resource');
		const [q1, q2] = await requestLines(line => line.url === query, 2);
		assert.equal(q1.kind, 'query');
		assert.deepEqual([q1.files, q1.cacheMisses, q2.files, q2.cacheHits], [1, 1, undefined, 1]);
		// la API compuesta llama en proceso a tf, que da la parcela de su caché
		const [c] = await requestLines(line => line.url === copia);
		assert.equal(c.local, 1);
		assert.equal(c.cacheHits, 1);
		assert.equal(c.apiId, 'tc');
	});

	test('los eventos llegan a GA4 por lotes, sin las peticiones que vienen de otro CRAFTS', async () => {
		const before = ga.batches.length;
		const url = '/apis/tf/resource?' + qs({ id: 'Plot', iri: 'http://ex.org/p/b' });
		for (let i = 0; i < 3; i++)
			assert.equal((await get(url)).status, 200);
		assert.equal((await get(url, { 'X-Crafts-Depth': '1' })).status, 200);
		await new Promise(resolve => setTimeout(resolve, 1200));
		const batches = ga.batches.slice(before);
		assert.ok(batches.length >= 1);
		assert.equal(batches[0].query.measurement_id, 'G-TEST');
		const events = batches.flatMap(batch => batch.body.events).filter(ev => ev.params.target === 'Plot' && ev.params.kind === 'resource');
		// las tres peticiones, en un solo lote (mismo usuario), con su hora
		assert.equal(events.length, 3);
		assert.ok(batches.some(batch => batch.body.events.length >= 3));
		assert.ok(events.every(ev => ev.name === 'api_call' && ev.timestamp_micros > 0));
		assert.deepEqual(Object.keys(events[0].params).sort(),
			['api_id', 'cache_hits', 'cache_misses', 'duration_ms', 'kind', 'method', 'num_iris', 'status_code', 'target']);
		assert.equal(events[0].params.num_iris, 1);
		// la que venía de otro CRAFTS queda en el registro, pero no en GA
		const nested = await requestLines(line => line.url === url && line.depth === 1);
		assert.equal(nested.length, 1);
	});
});
