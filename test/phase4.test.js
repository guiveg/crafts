// Pruebas de la fase 4: fuentes REST de terceros (endpoints "rest"): huecos de la petición según dónde
// van, plantillas de consulta y extractores con SQL sobre la respuesta, lotes, entradas que salen de
// etiquetas del recurso, 404, 429 con Retry-After, redirecciones, límites por host, apiKey y guardia de red
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startCrafts, request, qs, USERS, freePort } = require('./helpers');
const queryTemplate = require('../js/queryTemplate');

const ROOT = 'root:changeme';

// --- servidor REST simulado (Wikipedia, API de acción de Commons, Overpass y otros casos) ----------
async function startMockRest() {
	const calls = [];
	let busy = 0;
	const summaries = {
		'Quercus ilex': { titles: { normalized: 'Quercus ilex' }, extract: 'La encina es un árbol.', thumbnail: { source: 'https://upload.example/encina-320.jpg' }, originalimage: { source: 'https://upload.example/encina.jpg' } },
		'Pinus pinea': { titles: { normalized: 'Pinus pinea' }, extract: 'El pino piñonero.' },
		'Caña': { titles: { normalized: 'Caña' }, extract: 'Con eñe.' }
	};
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', chunk => body += chunk);
		req.on('end', () => {
			const url = new URL(req.url, 'http://localhost');
			calls.push({ method: req.method, path: url.pathname, query: url.search, body, headers: req.headers, at: Date.now() });
			const json = (status, data, headers = {}) => {
				res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
				res.end(data === undefined ? '' : JSON.stringify(data));
			};
			// Wikipedia: /es/api/rest_v1/page/summary/{title}
			const summary = url.pathname.match(/^\/es\/api\/rest_v1\/page\/summary\/(.+)$/);
			if (summary) {
				const title = decodeURIComponent(summary[1]).replaceAll('_', ' ');
				if (title === 'Redirige')
					return json(302, undefined, { Location: '/es/api/rest_v1/page/summary/Quercus_ilex' });
				if (title === 'Ocupado') {
					const n = calls.filter(c => c.path === url.pathname).length;
					return n === 1 ? json(429, { error: 'busy' }, { 'Retry-After': '0' }) : json(200, summaries['Quercus ilex']);
				}
				if (title === 'Roto')
					return json(500, { error: 'boom' });
				return summaries[title] ? json(200, summaries[title]) : json(404, { type: 'not_found' });
			}
			// Commons, API de acción con formatversion=2: titles=File:A|File:B
			if (url.pathname === '/w/api.php') {
				const titles = (url.searchParams.get('titles') ?? '').split('|');
				const pages = titles.map(t => t === 'File:Nada.jpg'
					? { title: t, missing: true }
					: { title: t.replaceAll('_', ' '), imageinfo: [{ extmetadata: { LicenseShortName: { value: 'CC BY-SA 4.0' }, Artist: { value: `Autor de ${t}` } } }] });
				const normalized = titles.filter(t => t.includes('_')).map(t => ({ fromencoded: false, from: t, to: t.replaceAll('_', ' ') }));
				return json(200, { batchcomplete: true, query: { normalized, pages } });
			}
			// Overpass: POST /api/interpreter con data=…
			if (url.pathname === '/api/interpreter') {
				const data = new URLSearchParams(body).get('data') ?? '';
				const ids = data.match(/way\(id:([0-9,]+)\)/);
				if (ids)
					return json(200, { version: 0.6, elements: ids[1].split(',').filter(id => id !== '999').map(id => ({ type: 'way', id: Number(id), tags: { name: `Vía ${id}`, highway: 'track' } })) });
				const around = data.match(/around:(\d+),([-\d.]+),([-\d.]+)/);
				if (around)
					return json(200, { version: 0.6, elements: [{ type: 'node', id: 1, lat: Number(around[2]) + 0.001, lon: Number(around[3]), tags: { name: `Cerca de ${around[2]}` } }] });
				return json(400, { error: 'bad query' });
			}
			// API con clave: en una cabecera o en la consulta
			if (url.pathname === '/key/data')
				return req.headers['x-api-key'] === 'k3y' || url.searchParams.get('apikey') === 'k3y' ? json(200, { ok: 'sí' }) : json(401, { error: 'no key' });
			// límites: responde tarde y cuenta las simultáneas
			if (url.pathname.startsWith('/slow/')) {
				busy++;
				const max = Math.max(busy, Number(server.maxBusy ?? 0));
				server.maxBusy = max;
				return setTimeout(() => { busy--; json(200, { id: url.pathname.slice(6) }); }, 150);
			}
			// Overpass cuando la consulta no termina: 200 con un "remark" y sin datos
			if (url.pathname === '/busy/interpreter')
				return json(200, { version: 0.6, remark: 'runtime error: Query timed out in "query" at line 1 after 26 seconds.', elements: [] });
			if (url.pathname === '/big')
				return json(200, { text: 'x'.repeat(5000) });
			if (url.pathname === '/text') {
				res.writeHead(200, { 'Content-Type': 'text/plain' });
				return res.end('esto no es JSON');
			}
			json(404, { error: 'unknown' });
		});
	});
	const port = await freePort();
	await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
	return { port, base: `http://127.0.0.1:${port}`, calls, server, close: () => new Promise(resolve => server.close(resolve)) };
}

let rest;
let server;
before(async () => {
	rest = await startMockRest();
	server = await startCrafts({ users: structuredClone(USERS) });
});
after(async () => {
	await server?.cleanup();
	await rest?.close();
});

const put = (path, json, auth = ROOT) => request(server, 'PUT', path, { auth, json });
const get = path => request(server, 'GET', path, { auth: ROOT });
const resources = (apiId, id, iris) => get(`/apis/${apiId}/resources?` + qs([['id', id], ...iris.map(iri => ['iris', iri])]));
const query = (apiId, id, params = {}) => get(`/apis/${apiId}/query?` + qs({ id, ...params }));
const values = data => data.results.bindings.map(b => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.value])));

// --- huecos de la petición ------------------------------------------------------------------
describe('peticiones REST: cada hueco según dónde va', () => {
	const P = new Map([['title', 'string'], ['lat', 'number'], ['lng', 'number'], ['ids', 'integer[]'], ['tag', 'string'], ['opt', 'string']]);
	test('en la ruta, cada valor codificado', () => {
		assert.equal(queryTemplate.renderRequest({ path: '/page/summary/{{title}}' }, P, { title: 'AC/DC ñ' }).path, '/page/summary/AC%2FDC%20%C3%B1');
	});
	// dic-26 (R5): "/page/summary/.." acababa en ".../rest_v1/page/" al formar la URL
	test('en la ruta no se admiten "." ni ".."', () => {
		for (const title of ['.', '..'])
			assert.throws(() => queryTemplate.renderRequest({ path: '/page/summary/{{title}}' }, P, { title }), /cannot be "\.{1,2}" in a path/);
		assert.equal(queryTemplate.renderRequest({ path: '/page/summary/{{title}}' }, P, { title: '...' }).path, '/page/summary/...');
	});
	test('un campo entero va tal cual; una lista, unida con el separador; sin valor, el campo no va', () => {
		const r = queryTemplate.renderRequest({ query: { titles: '{{ids}}', x: '{{opt}}', q: '{{tag}}' }, separator: '|' }, P, { ids: [1, 2], tag: 'a"; b' });
		assert.deepEqual(r.query, [['titles', '1|2'], ['q', 'a"; b']]);
	});
	test('dentro de un texto sólo números y cadenas seguras (no pueden cambiar una consulta de Overpass)', () => {
		const r = queryTemplate.renderRequest({ body: { form: { data: 'nwr(around:100,{{lat}},{{lng}})[{{tag}}];way(id:{{ids}});' } } }, P, { lat: 41.6, lng: -4.7, tag: 'tourism', ids: [1, 2] });
		assert.equal(r.method, 'POST');
		assert.deepEqual(r.body.form, [['data', 'nwr(around:100,41.6,-4.7)[tourism];way(id:1,2);']]);
		assert.throws(() => queryTemplate.renderRequest({ body: { form: { data: '[{{tag}}]' } } }, P, { tag: 'x"];out;' }), /cannot go inside a text/);
	});
	test('en un cuerpo JSON, un hueco entero da su valor con su tipo', () => {
		const r = queryTemplate.renderRequest({ body: { json: { ids: '{{ids}}', where: { lat: '{{lat}}', label: 'p-{{lat}}', opt: '{{opt}}' } } } }, P, { ids: [1, 2], lat: 41.5 });
		assert.deepEqual(r.body.json, { ids: [1, 2], where: { lat: 41.5, label: 'p-41.5' } });
	});
});

// --- APIs de prueba ---------------------------------------------------------------------------
const restEndpoints = () => [
	{ id: 'wikies', type: 'rest', baseURL: `${rest.base}/es/api/rest_v1`, rateLimit: { requests: 50, perMs: 1000 } },
	{ id: 'commons', type: 'rest', baseURL: `${rest.base}/w/api.php` },
	{ id: 'overpass', type: 'rest', baseURL: `${rest.base}/api` }
];
const wikiApi = () => ({ schemaVersion: 3, apiId: 'wiki', versionCode: 1,
	endpoints: [...restEndpoints(), { id: 'f', type: 'files', files: [{ alias: 'parcelas', format: 'csv', columns: { id: 'VARCHAR', lat: 'DOUBLE', lng: 'DOUBLE' }, primaryKey: ['id'] }] }],
	model: [
		{ id: 'WikipediaPageES', notest: true, extractors: [{
			match: { iriRegex: '^https://es\\.wikipedia\\.org/wiki/(?<title>[^?#]+)$' },
			source: { endpoint: 'wikies' },
			request: { path: '/page/summary/{{title}}' },
			template: "SELECT json->'titles'->>'normalized' AS title, json->>'extract' AS extract, json->'thumbnail'->>'source' AS image, json->'originalimage'->>'source' AS imageFull, 'https://creativecommons.org/licenses/by-sa/4.0/' AS textLicense FROM response",
			labels: ['title', 'extract', 'image', 'imageFull', 'textLicense'],
			output: [{ column: 'title', label: 'title' }, { column: 'extract', label: 'extract' }, { column: 'image', label: 'image', datatype: 'iri' },
				{ column: 'imageFull', label: 'imageFull', datatype: 'iri' }, { column: 'textLicense', label: 'textLicense', datatype: 'iri' }] }] },
		{ id: 'CommonsFile', notest: true, extractors: [{
			match: { iriRegex: '^https://commons\\.wikimedia\\.org/wiki/File:(?<file>.+)$' },
			source: { endpoint: 'commons' },
			batch: { size: 2, key: 'file', input: 'file' },
			request: { query: { action: 'query', format: 'json', formatversion: '2', prop: 'imageinfo', iiprop: 'extmetadata', titles: '{{titles}}' }, separator: '|' },
			inputs: [{ name: 'titles', template: 'File:{{file}}' }],
			template: "WITH p AS (SELECT unnest(json_extract(json, '$.query.pages[*]')) AS page FROM response), n AS (SELECT unnest(json_extract(json, '$.query.normalized[*]')) AS m FROM response) SELECT regexp_replace(coalesce((SELECT m->>'from' FROM n WHERE m->>'to' = page->>'title'), page->>'title'), '^File:', '') AS file, page->'imageinfo'->0->'extmetadata'->'LicenseShortName'->>'value' AS license, page->'imageinfo'->0->'extmetadata'->'Artist'->>'value' AS artist FROM p WHERE page->>'missing' IS NULL",
			labels: ['license', 'artist'], output: [{ column: 'license', label: 'license' }, { column: 'artist', label: 'artist' }] }] },
		{ id: 'OsmWay', notest: true, extractors: [{
			match: { iriRegex: '^https://www\\.openstreetmap\\.org/way/(?<id>[0-9]+)$', groups: { id: 'integer' } },
			source: { endpoint: 'overpass' },
			batch: { size: 100, key: 'iri' },
			request: { method: 'POST', path: '/interpreter', body: { form: { data: '[out:json][timeout:25];way(id:{{id}});out tags;' } } },
			template: "SELECT 'https://www.openstreetmap.org/way/' || (e->>'id') AS iri, e->'tags'->>'name' AS name, e->'tags'->>'highway' AS highway FROM response, UNNEST(json_extract(json, '$.elements[*]')) AS t(e)",
			labels: ['name', 'highway'], output: [{ column: 'name', label: 'name' }, { column: 'highway', label: 'highway' }] }] },
		{ id: 'Plot', notest: true, extractors: [
			{ match: { iriRegex: '^http://ex\\.org/p/(?<id>[a-z0-9]+)$' },
				source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'id', column: 'id' }] },
				labels: ['lat', 'lng'], output: [{ column: 'lat', label: 'lat', datatype: 'xsd:decimal' }, { column: 'lng', label: 'lng', datatype: 'xsd:decimal' }] },
			// segunda pasada: las coordenadas salen de las etiquetas del recurso
			{ source: { endpoint: 'overpass' },
				inputs: [{ name: 'lat', label: 'lat', type: 'number' }, { name: 'lng', label: 'lng', type: 'number' }],
				request: { method: 'POST', path: '/interpreter', body: { form: { data: '[out:json];nwr(around:500,{{lat}},{{lng}})[tourism];out tags 5;' } } },
				template: "SELECT e->'tags'->>'name' AS name FROM response, UNNEST(json_extract(json, '$.elements[*]')) AS t(e)",
				labels: ['nearby'], output: [{ column: 'name', label: 'nearby' }] }] }
	],
	queryTemplates: [{ id: 'osmNear', endpoint: 'overpass',
		request: { method: 'POST', path: '/interpreter', body: { form: { data: '[out:json][timeout:25];nwr(around:{{radius}},{{lat}},{{lng}})[tourism];out tags center 50;' } } },
		template: "SELECT e->>'type' || '/' || (e->>'id') AS osm, e->'tags'->>'name' AS name, (e->>'lat')::DOUBLE AS lat FROM response, UNNEST(json_extract(json, '$.elements[*]')) AS t(e) WHERE (e->>'lat')::DOUBLE >= {{minLat}}",
		variables: [{ label: 'osm', type: 'string' }, { label: 'name', type: 'string' }, { label: 'lat', type: 'number' }],
		parameters: [{ label: 'lat', type: 'number', min: -90, max: 90 }, { label: 'lng', type: 'number', min: -180, max: 180 },
			{ label: 'radius', type: 'integer', max: 2000, default: 500 }, { label: 'minLat', type: 'number', default: -90 }] }]
});

describe('fuentes REST: extractores y plantillas', () => {
	before(async () => {
		const r = await put('/apis/wiki', wikiApi());
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const u = await request(server, 'PUT', '/apis/wiki/f/files/parcelas', { auth: ROOT, body: 'id,lat,lng\na,41.6,-4.7\nb,42,-5\n', contentType: 'text/csv' });
		assert.equal(u.status, 201, JSON.stringify(u.data));
	});

	test('un extractor por recurso: resumen de Wikipedia, sin imagen, 404, redirección, eñe y User-Agent', async () => {
		const iris = ['https://es.wikipedia.org/wiki/Quercus_ilex', 'https://es.wikipedia.org/wiki/Pinus_pinea',
			'https://es.wikipedia.org/wiki/No_existe', 'https://es.wikipedia.org/wiki/Redirige', 'https://es.wikipedia.org/wiki/Ca%C3%B1a'];
		const r = await resources('wiki', 'WikipediaPageES', iris);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		const byIri = Object.fromEntries(r.data.map(item => [item.iri, item]));
		assert.equal(byIri[iris[0]].extract, 'La encina es un árbol.');
		assert.equal(byIri[iris[0]].image, 'https://upload.example/encina-320.jpg');
		assert.equal(byIri[iris[0]].textLicense, 'https://creativecommons.org/licenses/by-sa/4.0/');
		assert.equal(byIri[iris[1]].title, 'Pinus pinea');
		assert.equal(byIri[iris[1]].image, undefined);
		assert.deepEqual(byIri[iris[2]], { iri: iris[2] });
		assert.equal(byIri[iris[3]].title, 'Quercus ilex');
		assert.equal(byIri[iris[4]].extract, 'Con eñe.');
		const call = rest.calls.find(c => c.path.endsWith('/Quercus_ilex'));
		assert.match(call.headers['user-agent'], /^CRAFTS\/.*crafts@gsic\.uva\.es/);
		// la eñe se descodifica de la IRI y se vuelve a codificar una sola vez
		assert.ok(rest.calls.some(c => c.path.endsWith('/Ca%C3%B1a')));
	});

	test('con 429 y Retry-After se reintenta una vez; con 500 el recurso no se guarda en la caché', async () => {
		const ok = await resources('wiki', 'WikipediaPageES', ['https://es.wikipedia.org/wiki/Ocupado']);
		assert.equal(ok.data[0].title, 'Quercus ilex');
		assert.equal(rest.calls.filter(c => c.path.endsWith('/Ocupado')).length, 2);
		const before = rest.calls.filter(c => c.path.endsWith('/Roto')).length;
		const broken = await resources('wiki', 'WikipediaPageES', ['https://es.wikipedia.org/wiki/Roto']);
		assert.equal(broken.status, 200);
		assert.deepEqual(broken.data[0], { iri: 'https://es.wikipedia.org/wiki/Roto' });
		await resources('wiki', 'WikipediaPageES', ['https://es.wikipedia.org/wiki/Roto']);
		assert.equal(rest.calls.filter(c => c.path.endsWith('/Roto')).length, before + 2);
		// lo que fue bien sí está en la caché
		const n = rest.calls.length;
		await resources('wiki', 'WikipediaPageES', ['https://es.wikipedia.org/wiki/Ocupado']);
		assert.equal(rest.calls.length, n);
	});

	test('por lotes: una petición para varios recursos, repartida por la columna key (Commons, con "|")', async () => {
		const n = rest.calls.filter(c => c.path === '/w/api.php').length;
		const iris = ['https://commons.wikimedia.org/wiki/File:Encina_1.jpg', 'https://commons.wikimedia.org/wiki/File:Pino.jpg', 'https://commons.wikimedia.org/wiki/File:Nada.jpg'];
		const r = await resources('wiki', 'CommonsFile', iris);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		const byIri = Object.fromEntries(r.data.map(item => [item.iri, item]));
		assert.equal(byIri[iris[0]].license, 'CC BY-SA 4.0');
		assert.equal(byIri[iris[0]].artist, 'Autor de File:Encina_1.jpg');
		assert.equal(byIri[iris[1]].artist, 'Autor de File:Pino.jpg');
		assert.deepEqual(byIri[iris[2]], { iri: iris[2] });
		// tres recursos en lotes de dos: dos peticiones
		const calls = rest.calls.filter(c => c.path === '/w/api.php').slice(n);
		assert.equal(calls.length, 2);
		assert.equal(new URLSearchParams(calls[0].query).get('titles'), 'File:Encina_1.jpg|File:Pino.jpg');
	});

	test('por lotes con POST y la IRI como key (Overpass): una sola petición', async () => {
		const n = rest.calls.length;
		const iris = [1, 2, 3, 999].map(id => `https://www.openstreetmap.org/way/${id}`);
		const r = await resources('wiki', 'OsmWay', iris);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data.find(item => item.iri === iris[1]).name, 'Vía 2');
		assert.deepEqual(r.data.find(item => item.iri === iris[3]), { iri: iris[3] });
		const calls = rest.calls.slice(n);
		assert.equal(calls.length, 1);
		assert.equal(new URLSearchParams(calls[0].body).get('data'), '[out:json][timeout:25];way(id:1,2,3,999);out tags;');
	});

	test('entradas que salen de etiquetas del recurso: Overpass alrededor de las coordenadas de la parcela', async () => {
		const r = await resources('wiki', 'Plot', ['http://ex.org/p/a', 'http://ex.org/p/zz']);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data[0], { iri: 'http://ex.org/p/a', lat: 41.6, lng: -4.7, nearby: 'Cerca de 41.6' });
		// sin coordenadas no hay petición
		assert.deepEqual(r.data[1], { iri: 'http://ex.org/p/zz' });
	});

	test('una plantilla de consulta REST, con parámetros en la petición y en el SQL', async () => {
		const r = await query('wiki', 'osmNear', { lat: 41.5, lng: -4.5, radius: 300 });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(values(r.data), [{ osm: 'node/1', name: 'Cerca de 41.5', lat: '41.501' }]);
		assert.equal(r.data.results.bindings[0].lat.datatype, 'http://www.w3.org/2001/XMLSchema#double');
		const none = await query('wiki', 'osmNear', { lat: 41.5, lng: -4.5, minLat: 50 });
		assert.deepEqual(values(none.data), []);
	});

	test('la OpenAPI de la API describe los extractores y la plantilla REST', async () => {
		const r = await get('/apis/wiki/openapi.json');
		assert.equal(r.status, 200);
		assert.ok(r.data.paths['/query/osmNear'] ?? Object.keys(r.data.paths).some(p => p.includes('osmNear')), Object.keys(r.data.paths).join(', '));
	});
});

describe('fuentes REST: límites, claves, tamaño y seguridad', () => {
	test('límite del endpoint: peticiones simultáneas y por ventana', async () => {
		const api = { schemaVersion: 3, apiId: 'lentas', versionCode: 1,
			endpoints: [{ id: 's', type: 'rest', baseURL: `${rest.base}/slow`, maxConcurrentQueries: 2, rateLimit: { requests: 3, perMs: 400 } }],
			model: [{ id: 'Cosa', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/s/(?<id>[0-9]+)$' }, source: { endpoint: 's' },
				request: { path: '/{{id}}' }, template: "SELECT json->>'id' AS id FROM response", labels: ['id2'], output: [{ column: 'id', label: 'id2' }] }] }],
			queryTemplates: [] };
		assert.equal((await put('/apis/lentas', api)).status, 201);
		rest.server.maxBusy = 0;
		const n = rest.calls.length;
		const r = await resources('lentas', 'Cosa', [1, 2, 3, 4, 5, 6].map(i => `http://ex.org/s/${i}`));
		assert.equal(r.status, 200);
		assert.equal(r.data.filter(item => item.id2 != null).length, 6);
		assert.ok(rest.server.maxBusy <= 2, `simultáneas: ${rest.server.maxBusy}`);
		const starts = rest.calls.slice(n).map(c => c.at);
		// la cuarta empieza al menos una ventana después de la primera (400 ms); la llegada de la primera
		// puede retrasarse unas decenas de ms al abrir la conexión, así que se deja margen
		assert.ok(starts[3] - starts[0] >= 330, `${starts[3] - starts[0]} ms`);
	});

	// dic-26 (R1): el tiempo máximo cuenta desde que sale la petición; antes contaba también la espera
	// en los límites, y con una petición simultánea las de detrás caducaban sin enviarse
	test('el tiempo máximo no cuenta la espera en los límites', async () => {
		const api = { schemaVersion: 3, apiId: 'encola', versionCode: 1,
			endpoints: [{ id: 's', type: 'rest', baseURL: `${rest.base}/slow`, maxConcurrentQueries: 1, timeoutMs: 400 }],
			model: [{ id: 'Cosa', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/q/(?<id>[0-9]+)$' }, source: { endpoint: 's' },
				request: { path: '/{{id}}' }, template: "SELECT json->>'id' AS id FROM response", labels: ['id2'], output: [{ column: 'id', label: 'id2' }] }] }],
			queryTemplates: [] };
		assert.equal((await put('/apis/encola', api)).status, 201);
		// cinco peticiones de 150 ms en fila: 750 ms en total, más que los 400 ms de cada una
		const r = await resources('encola', 'Cosa', [1, 2, 3, 4, 5].map(i => `http://ex.org/q/${i}`));
		assert.equal(r.status, 200);
		assert.deepEqual(r.data.map(item => item.id2).sort(), ['1', '2', '3', '4', '5']);
	});

	// dic-26 (R2): como mucho maxRequestsPerCall peticiones a un endpoint en cada llamada
	test('tope de peticiones por llamada', async () => {
		const api = { schemaVersion: 3, apiId: 'tope', versionCode: 1,
			endpoints: [{ id: 's', type: 'rest', baseURL: `${rest.base}/slow`, maxRequestsPerCall: 3 }],
			model: [{ id: 'Cosa', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/t/(?<id>[0-9]+)$' }, source: { endpoint: 's' },
				request: { path: '/{{id}}' }, template: "SELECT json->>'id' AS id FROM response", labels: ['id2'], output: [{ column: 'id', label: 'id2' }] }] }],
			queryTemplates: [] };
		assert.equal((await put('/apis/tope', api)).status, 201);
		const iris = [1, 2, 3, 4, 5].map(i => `http://ex.org/t/${i}`);
		let n = rest.calls.length;
		const first = await resources('tope', 'Cosa', iris);
		assert.equal(first.status, 200);
		assert.equal(rest.calls.length - n, 3, 'tres peticiones');
		assert.equal(first.data.filter(item => item.id2 != null).length, 3);
		// los que se quedaron sin datos no se guardaron en la caché: en la siguiente llamada se piden
		n = rest.calls.length;
		const second = await resources('tope', 'Cosa', iris);
		assert.equal(rest.calls.length - n, 2);
		assert.equal(second.data.filter(item => item.id2 != null).length, 5);
	});

	// dic-26 (R3): un 200 que cumple errorWhen es un fallo, y no se guarda en la caché
	test('errorWhen: Overpass responde 200 con un remark cuando la consulta no termina', async () => {
		const template = (id, ep) => ({ id, endpoint: ep, parameters: [], request: { path: '/interpreter', body: { form: { data: '[out:json];node(1);out;' } } },
			template: "SELECT e->>'id' AS id FROM response, UNNEST(CAST(json->'elements' AS JSON[])) AS t(e)", variables: [{ label: 'id', type: 'string' }] });
		const api = { schemaVersion: 3, apiId: 'remark', versionCode: 1,
			endpoints: [
				{ id: 'o', type: 'rest', baseURL: `${rest.base}/busy`, errorWhen: "json->>'remark' LIKE 'runtime error%'" },
				{ id: 'sin', type: 'rest', baseURL: `${rest.base}/busy` }],
			model: [], queryTemplates: [template('nodos', 'o'), template('nodosSin', 'sin')] };
		const bad = await put('/apis/remark', { ...api, endpoints: [{ ...api.endpoints[0], errorWhen: "json->>'remark' LIKE" }, api.endpoints[1]] });
		assert.equal(bad.status, 400);
		assert.match(bad.data.message, /Wrong "errorWhen" in endpoint "o"/);
		assert.equal((await put('/apis/remark', api)).status, 201);
		// sin errorWhen, el 200 vacío se toma por bueno
		const sin = await query('remark', 'nodosSin');
		assert.equal(sin.status, 200);
		assert.equal(sin.data.results.bindings.length, 0);
		// con errorWhen es un fallo, y la siguiente llamada vuelve a preguntar
		const n = rest.calls.length;
		for (let k = 0; k < 2; k++) {
			const r = await query('remark', 'nodos');
			assert.equal(r.status, 502, JSON.stringify(r.data));
			assert.match(r.data.message, /errorWhen/);
		}
		assert.equal(rest.calls.length - n, 2);
	});

	test('apiKey en una cabecera o en la consulta, con un secreto bearer', async () => {
		const s = await put('/users/root/secrets/clave', { type: 'bearer', token: 'k3y', urls: [`${rest.base}/key`] });
		assert.ok([200, 201].includes(s.status), JSON.stringify(s.data));
		const api = where => ({ schemaVersion: 3, apiId: `clave${where}`, versionCode: 1,
			endpoints: [{ id: 'k', type: 'rest', baseURL: `${rest.base}/key`, auth: { secret: 'clave', apiKey: where === 'h' ? { in: 'header', name: 'X-API-Key' } : { in: 'query', name: 'apikey' } } }],
			model: [], queryTemplates: [{ id: 'datos', endpoint: 'k', request: { path: '/data' }, template: "SELECT json->>'ok' AS ok FROM response",
				variables: [{ label: 'ok', type: 'string' }], parameters: [] }] });
		for (const where of ['h', 'q']) {
			assert.equal((await put(`/apis/clave${where}`, api(where))).status, 201);
			const r = await query(`clave${where}`, 'datos');
			assert.equal(r.status, 200, JSON.stringify(r.data));
			assert.deepEqual(values(r.data), [{ ok: 'sí' }]);
		}
	});

	test('respuestas demasiado grandes o que no son JSON: error en una plantilla', async () => {
		const api = { schemaVersion: 3, apiId: 'raras', versionCode: 1,
			endpoints: [{ id: 'r', type: 'rest', baseURL: rest.base, maxResponseBytes: 1000 }],
			model: [], queryTemplates: [
				{ id: 'grande', endpoint: 'r', request: { path: '/big' }, template: "SELECT 1 AS x FROM response", variables: [{ label: 'x', type: 'integer' }], parameters: [] },
				{ id: 'texto', endpoint: 'r', request: { path: '/text' }, template: "SELECT 1 AS x FROM response", variables: [{ label: 'x', type: 'integer' }], parameters: [] }] };
		assert.equal((await put('/apis/raras', api)).status, 201);
		const big = await query('raras', 'grande');
		assert.equal(big.status, 502);
		assert.match(big.data.message, /larger than 1000 bytes/);
		const text = await query('raras', 'texto');
		assert.equal(text.status, 502);
		assert.match(text.data.message, /did not answer with JSON/);
	});

	test('al publicar: request obligatorio, nombres conocidos, cabeceras reservadas, GET sin cuerpo, entradas de etiquetas', async () => {
		const base = () => wikiApi();
		const cases = [
			[api => { delete api.queryTemplates[0].request; }, /needs it/],
			[api => { api.queryTemplates[0].request.path = '/x/{{nada}}'; }, /"nada" is not a parameter/],
			[api => { api.endpoints[0].headers = { 'User-Agent': 'otro' }; }, /cannot be set/],
			[api => { api.model[0].extractors[0].request.method = 'GET'; api.model[0].extractors[0].request.body = { form: { a: 'b' } }; }, /GET request has no body/],
			[api => { api.model[3].extractors[1].inputs[0].label = 'nearby'; }, /is not a label of Plot/],
			[api => { api.model[0].extractors[0].template = "SELECT '{{title}}' AS x FROM response"; }, /inside a string literal/],
			[api => { api.model[0].extractors[0].template = 'SELEC mal'; }, /Wrong SQL/],
			[api => { api.model[2].extractors[0].batch.input = 'otro'; }, /batch.input/],
			[api => { api.queryTemplates.push({ id: 'x', endpoint: 'f', request: { path: '/' }, template: 'SELECT 1 AS a', variables: [{ label: 'a', type: 'integer' }], parameters: [] }); }, /only for "rest" endpoints/]
		];
		for (const [change, expected] of cases) {
			const api = base();
			api.apiId = 'malo';
			change(api);
			const r = await put('/apis/malo', api);
			assert.equal(r.status, 400, `${expected}: ${JSON.stringify(r.data)}`);
			assert.match(r.data.message, expected);
		}
	});

	test('APIs que no son de root: hosts permitidos y guardia de red', async () => {
		const api = { schemaVersion: 3, apiId: 'dealice', versionCode: 1,
			endpoints: [{ id: 'w', type: 'rest', baseURL: `${rest.base}/es/api/rest_v1` }],
			model: [{ id: 'Pagina', notest: true, extractors: [{ match: { iriRegex: '^https://es\\.wikipedia\\.org/wiki/(?<title>.+)$' }, source: { endpoint: 'w' },
				request: { path: '/page/summary/{{title}}' }, template: "SELECT json->>'extract' AS extract FROM response", labels: ['extract'], output: [{ column: 'extract', label: 'extract' }] }] }],
			queryTemplates: [] };
		// sin lista de hosts se publica, pero la guardia de red no deja ir a 127.0.0.1
		const r = await put('/apis/dealice', api, 'alice:a:b:c');
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const n = rest.calls.length;
		const data = await request(server, 'GET', '/apis/dealice/resources?' + qs([['id', 'Pagina'], ['iris', 'https://es.wikipedia.org/wiki/Quercus_ilex']]), { auth: 'alice:a:b:c' });
		assert.equal(data.status, 200, JSON.stringify(data.data));
		assert.deepEqual(data.data[0], { iri: 'https://es.wikipedia.org/wiki/Quercus_ilex' });
		assert.equal(rest.calls.length, n);
	});
});

describe('fuentes REST: lista de hosts permitidos', () => {
	let other;
	before(async () => {
		other = await startCrafts({ users: structuredClone(USERS), config: { rest: { allowedHosts: ['*.wikipedia.org'], queueTimeoutMs: 250, defaultHostLimit: { concurrency: 1 } } } });
	});
	after(async () => {
		await other?.cleanup();
	});
	test('una API que no es de root sólo puede usar los hosts de la lista; root, cualquiera', async () => {
		const api = baseURL => ({ schemaVersion: 3, apiId: 'h', versionCode: 1,
			endpoints: [{ id: 'w', type: 'rest', baseURL }], model: [], queryTemplates: [] });
		const bad = await request(other, 'PUT', '/apis/h', { auth: 'alice:a:b:c', json: api('https://example.org/api') });
		assert.equal(bad.status, 400);
		assert.match(bad.data.message, /not allowed on this server/);
		const ok = await request(other, 'PUT', '/apis/h', { auth: 'alice:a:b:c', json: api('https://es.wikipedia.org/api/rest_v1') });
		assert.equal(ok.status, 201, JSON.stringify(ok.data));
		const root = await request(other, 'PUT', '/apis/h2', { auth: ROOT, json: { ...api('https://example.org/api'), apiId: 'h2' } });
		assert.equal(root.status, 201, JSON.stringify(root.data));
	});
	// dic-26 (R4): un host que no está en hostLimits tiene los límites de defaultHostLimit, aunque el
	// endpoint permita más
	test('límites por defecto para cualquier host (defaultHostLimit)', async () => {
		const api = { schemaVersion: 3, apiId: 'porDefecto', versionCode: 1,
			endpoints: [{ id: 's', type: 'rest', baseURL: `${rest.base}/slow`, maxConcurrentQueries: 4 }],
			model: [{ id: 'Cosa', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/d/(?<id>[0-9]+)$' }, source: { endpoint: 's' },
				request: { path: '/{{id}}' }, template: "SELECT json->>'id' AS id FROM response", labels: ['id2'], output: [{ column: 'id', label: 'id2' }] }] }],
			queryTemplates: [] };
		assert.equal((await request(other, 'PUT', '/apis/porDefecto', { auth: ROOT, json: api })).status, 201);
		rest.server.maxBusy = 0;
		const r = await request(other, 'GET', '/apis/porDefecto/resources?' + qs([['id', 'Cosa'], ['iris', 'http://ex.org/d/1'], ['iris', 'http://ex.org/d/2']]), { auth: ROOT });
		assert.equal(r.status, 200);
		assert.equal(r.data.filter(item => item.id2 != null).length, 2);
		assert.equal(rest.server.maxBusy, 1);
	});

	// dic-26 (R1): una petición que espera su turno más de queueTimeoutMs no se hace; el recurso sale
	// sin esos datos y no se guarda en la caché
	test('espera máxima en los límites (queueTimeoutMs)', async () => {
		const api = { schemaVersion: 3, apiId: 'espera', versionCode: 1,
			endpoints: [{ id: 's', type: 'rest', baseURL: `${rest.base}/slow`, maxConcurrentQueries: 1 }],
			model: [{ id: 'Cosa', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/w/(?<id>[0-9]+)$' }, source: { endpoint: 's' },
				request: { path: '/{{id}}' }, template: "SELECT json->>'id' AS id FROM response", labels: ['id2'], output: [{ column: 'id', label: 'id2' }] }] }],
			queryTemplates: [] };
		assert.equal((await request(other, 'PUT', '/apis/espera', { auth: ROOT, json: api })).status, 201);
		const n = rest.calls.length;
		// seis peticiones de 150 ms en fila: las que esperan más de 250 ms no salen
		const r = await request(other, 'GET', '/apis/espera/resources?' + qs([['id', 'Cosa'], ...[1, 2, 3, 4, 5, 6].map(i => ['iris', `http://ex.org/w/${i}`])]), { auth: ROOT });
		assert.equal(r.status, 200);
		const got = r.data.filter(item => item.id2 != null).length;
		assert.ok(got >= 1 && got < 6, `con datos: ${got}`);
		assert.equal(rest.calls.length - n, got, 'las que no salen no llegan al servidor');
	});
});
