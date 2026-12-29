// Pruebas de /health (dic-26): la ruta pública, el detalle para root y por API para su dueño, los contadores de
// endpoints, peticiones y caché, un endpoint caído (degraded) y la sonda activa (probe=true)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { startCrafts, request, qs, USERS, freePort } = require('./helpers');

const ROOT = 'root:changeme';
const ALICE = 'alice:a:b:c';
const BOB = 'bob:secreto';

describe('/health', () => {
	let server, token, sparql, down = false;
	before(async () => {
		// un punto SPARQL que responde al publicar y que luego se cae (down: responde 400)
		const port = await freePort();
		sparql = http.createServer((req, res) => {
			req.resume();
			req.on('end', () => {
				res.writeHead(down ? 400 : 200, { 'Content-Type': 'application/sparql-results+json' });
				res.end(down ? 'caído' : JSON.stringify({ head: { vars: [] }, boolean: true, results: { bindings: [] } }));
			});
		});
		await new Promise(resolve => sparql.listen(port, '127.0.0.1', resolve));
		server = await startCrafts({ users: structuredClone(USERS), config: { trustedHosts: [`127.0.0.1:${port}`] } });
		const api = {
			schemaVersion: 3, apiId: 'h', versionCode: 1,
			endpoints: [{ id: 'f', type: 'files' }, { id: 's', type: 'sparql', sparqlURI: `http://127.0.0.1:${port}/sparql` }],
			model: [
				{ id: 'Plot', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/plot/(?<id>\\d+)$', groups: { id: 'integer' } },
					source: { endpoint: 'f', file: 'plots', join: [{ input: 'id', column: 'id' }] }, labels: ['lat'], output: [{ column: 'lat', label: 'lat' }] }] },
				{ id: 'Thing', notest: true, props: [{ label: 'name', propiri: 'http://ex.org/name', proptype: 'datatype', endpoint: 's' }] }
			],
			queryTemplates: []
		};
		let r = await request(server, 'PUT', '/apis/h', { auth: ALICE, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-'));
		fs.writeFileSync(path.join(dir, 'plots.csv'), 'id,lat\n1,41.6\n');
		r = await request(server, 'PUT', '/apis/h/f/files/plots', { auth: ALICE, body: fs.readFileSync(path.join(dir, 'plots.csv')), contentType: 'text/csv' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		token = (await request(server, 'GET', '/users/alice', { auth: ALICE })).data.apis.h.readToken;
	});
	after(async () => {
		await server?.cleanup();
		await new Promise(resolve => sparql?.close(resolve) ?? resolve());
	});

	test('GET /health es público y mínimo', async () => {
		const res = await fetch(`${server.base}/health`);
		assert.equal(res.status, 200);
		const body = await res.json();
		assert.deepEqual(Object.keys(body).sort(), ['startedAt', 'status', 'uptimeSeconds', 'version']);
		assert.equal(body.status, 'ok');
		assert.equal(body.version, require('../package.json').version);
	});

	test('el detalle es sólo para root, y el de una API para su dueño y root', async () => {
		assert.equal((await fetch(`${server.base}/health/details`)).status, 401);
		assert.equal((await request(server, 'GET', '/health/details', { auth: ALICE })).status, 403);
		assert.equal((await request(server, 'GET', '/health/details', { auth: ROOT })).status, 200);
		assert.equal((await request(server, 'GET', '/apis/h/health', { auth: ALICE })).status, 200);
		assert.equal((await request(server, 'GET', '/apis/h/health', { auth: ROOT })).status, 200);
		assert.equal((await request(server, 'GET', '/apis/h/health', { auth: BOB })).status, 403);
	});

	test('cuenta las llamadas a los endpoints, las peticiones y la caché', async () => {
		const get = () => request(server, 'GET', '/apis/h/resource?' + qs({ id: 'Plot', iri: 'http://ex.org/plot/1' }), { token });
		assert.equal((await get()).status, 200);
		assert.equal((await get()).status, 200); // de la caché
		const r = await request(server, 'GET', '/apis/h/health', { auth: ALICE });
		const { endpoints, requests, cache } = r.data;
		assert.equal(endpoints.f.type, 'files');
		assert.ok(endpoints.f.count >= 1, JSON.stringify(endpoints.f));
		assert.equal(endpoints.f.errors, 0);
		assert.ok(endpoints.f.p50Ms != null && endpoints.f.lastOk != null);
		assert.equal(requests.resource.count, 2);
		assert.ok(cache.hits >= 1 && cache.misses >= 1, JSON.stringify(cache));
		const details = (await request(server, 'GET', '/health/details', { auth: ROOT })).data;
		assert.equal(details.apis.h.owner, 'alice');
		assert.ok(details.cache.entries >= 1 && details.cache.maxBytes > 0, JSON.stringify(details.cache));
		assert.ok(details.files.registeredEndpoints >= 1);
		assert.ok(details.process.rssMB > 0);
	});

	test('las llamadas en proceso a otra API del servidor se miden en la API que compone', async () => {
		const comp = { schemaVersion: 3, apiId: 'hc', versionCode: 1, endpoints: [{ id: 'base', type: 'crafts', api: 'h' }],
			model: [{ id: 'Copia', source: { endpoint: 'base', element: 'Plot' } }], queryTemplates: [] };
		let r = await request(server, 'PUT', '/apis/hc', { auth: ALICE, json: comp });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const before = (await request(server, 'GET', '/apis/h/health', { auth: ALICE })).data.endpoints.f.count;
		const hcToken = (await request(server, 'GET', '/users/alice', { auth: ALICE })).data.apis.hc.readToken;
		r = await request(server, 'GET', '/apis/hc/resource?' + qs({ id: 'Copia', iri: 'http://ex.org/plot/1' }), { token: hcToken });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		const hc = (await request(server, 'GET', '/apis/hc/health', { auth: ALICE })).data;
		assert.equal(hc.endpoints.base.type, 'crafts');
		assert.equal(hc.endpoints.base.count, 1, JSON.stringify(hc.endpoints.base));
		assert.ok(hc.endpoints.base.lastOk != null);
		// lo que hace la API llamada (aquí, una consulta a ficheros o la caché) se apunta en la suya
		const h = (await request(server, 'GET', '/apis/h/health', { auth: ALICE })).data;
		assert.ok(h.endpoints.f.count >= before);
		assert.ok(h.cache.hits + h.cache.misses >= 1);
	});

	test('un endpoint caído deja el servicio "degraded", y la sonda lo confirma', async () => {
		down = true;
		const r = await request(server, 'GET', '/apis/h/resource?' + qs({ id: 'Thing', iri: 'http://ex.org/t1' }), { token });
		assert.notEqual(r.status, 200, JSON.stringify(r.data));
		const pub = await (await fetch(`${server.base}/health`)).json();
		assert.equal(pub.status, 'degraded');
		assert.equal(JSON.stringify(pub).includes('"s"'), false); // la pública no nombra endpoints
		let h = (await request(server, 'GET', '/apis/h/health', { auth: ALICE })).data;
		assert.equal(h.status, 'degraded');
		assert.equal(h.endpoints.s.failing, true);
		assert.ok(h.endpoints.s.errors >= 1);
		assert.match(h.endpoints.s.lastError.message, /HTTP error from endpoint "s"/);
		h = (await request(server, 'GET', '/apis/h/health?probe=true', { auth: ALICE })).data;
		assert.equal(h.probe.f.ok, true);
		assert.equal(h.probe.s.ok, false);
	});
});
