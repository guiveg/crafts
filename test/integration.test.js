// Pruebas de integración de la fase 0: cada hallazgo de la revisión de diciembre de 2026
// se reproduce contra un servidor CRAFTS real y un punto SPARQL simulado
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startMockSparql, startCrafts, request, qs, USERS } = require('./helpers');

const ROOT = 'root:changeme';
const ALICE = 'alice:a:b:c'; // contraseña con dos puntos

let mock;
let server;

// API de root con un endpoint SPARQL (simulado), uno de actualización y uno de ficheros
function rootApi(mockUrl) {
	return {
		apiId: 'demo', versionCode: 1,
		endpoints: [
			{ id: 's', type: 'sparql', sparqlURI: mockUrl, sparqlUpdate: { sparqlURI: mockUrl } },
			{ id: 'f', type: 'files' }
		],
		model: [
			{ id: 'Thing', props: [
				{ label: 'name', endpoint: 's', proptype: 'datatype', propiri: 'http://ex.org/name' },
				{ label: 'rel', endpoint: 's', proptype: 'object', propiri: 'http://ex.org/rel' }
			] },
			{ id: 'Plot', notest: true, extractors: [{
				iriRegex: '^http://ex\\.org/plot/(?<prov>[^/]+)/(?<num>[^/]+)$', labels: ['fecha', 'area'], endpoint: 'f', file: 'parc',
				inputJoin: [{ parameter: 'prov', column: 'Provincia', type: 'number' }, { parameter: 'num', column: 'Estadillo', type: 'number' }],
				output: [{ column: 'Fecha', variable: 'fecha' }, { column: 'Area', variable: 'area' }]
			}] }
		],
		queryTemplates: [
			{ id: 'byName', endpoint: 's', template: 'SELECT ?s WHERE { ?s <http://ex.org/name> "{{n}}" }', variables: ['s'],
				parameters: [{ label: 'n', type: 'string' }] },
			{ id: 'byIri', endpoint: 's', template: 'SELECT ?o WHERE { <{{{iri}}}> <http://ex.org/p> ?o }', variables: ['o'],
				parameters: [{ label: 'iri', type: 'iri' }] },
			{ id: 'datos', endpoint: 'f', file: 'datos', selectTemplate: 'SELECT nombre, valor', whereTemplate: "WHERE nombre = '{{n}}'",
				variables: [{ label: 'nombre', type: 'string' }, { label: 'valor', type: 'integer' }], parameters: [{ label: 'n', type: 'string' }] },
			{ id: 'secreto', endpoint: 'f', file: 'datos', selectTemplate: "SELECT (SELECT content FROM read_text('data/users.json')) AS nombre",
				whereTemplate: 'LIMIT 1', variables: [{ label: 'nombre', type: 'string' }], parameters: [] },
			{ id: 'todo', endpoint: 'f', file: 'datos', selectTemplate: 'SELECT nombre', whereTemplate: '',
				variables: [{ label: 'nombre', type: 'string' }], parameters: [] }
		]
	};
}

// API en formato v2 (sin "type" en los endpoints) que se deja en apis/ antes de arrancar
function legacyApi(mockUrl) {
	return {
		apiId: 'legacy', versionCode: 7,
		endpoints: [{ id: 'sf', sparqlURI: mockUrl, httpMethod: 'GET' }],
		model: [{ id: 'Species', props: [{ label: 'label', propiri: 'http://www.w3.org/2000/01/rdf-schema#label', proptype: 'datatype', endpoint: 'sf' }] }],
		queryTemplates: [{ id: 'baseProvinces', template: 'SELECT DISTINCT ?prov WHERE { ?prov a <http://ex.org/Province> }', variables: ['prov'], parameters: [], endpoint: 'sf' }]
	};
}

before(async () => {
	mock = await startMockSparql();
	const users = structuredClone(USERS);
	users.root.apis.legacy = { created: '2026-01-01T00:00:00.000Z', readToken: 'read-legacy', writeToken: 'write-legacy' };
	server = await startCrafts({ users, apis: { legacy: legacyApi(mock.url) } });
	const r = await request(server, 'PUT', '/apis/demo', { auth: ROOT, json: rootApi(mock.url) });
	assert.equal(r.status, 201, JSON.stringify(r.data));
	const parc = 'Provincia,Estadillo,Fecha,Area\n47,1,2020-05-01,12.50\n47,2,2021-06-02,3.25\n';
	assert.equal((await request(server, 'PUT', '/apis/demo/f/files/parc', { auth: ROOT, body: parc, contentType: 'text/csv' })).status, 201);
	const datos = "nombre,valor\nroble,3\nL'Hospitalet & Co,9\n";
	assert.equal((await request(server, 'PUT', '/apis/demo/f/files/datos', { auth: ROOT, body: datos, contentType: 'text/csv' })).status, 201);
});

after(async () => {
	await server?.cleanup();
	await mock?.close();
});

describe('migración de configuraciones v2 al cargar', () => {
	test('una API v2 en apis/ responde a /query (antes, 500)', async () => {
		const r = await request(server, 'GET', '/apis/legacy/query?id=baseProvinces', { auth: ROOT });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.ok(fs.existsSync(path.join(server.dir, 'apis', 'legacy.json.v2.bak')), 'copia de la versión anterior');
		const migrated = JSON.parse(fs.readFileSync(path.join(server.dir, 'apis', 'legacy.json'), 'utf8'));
		assert.equal(migrated.endpoints[0].type, 'sparql');
	});
});

describe('autenticación (S5)', () => {
	test('"toString" y "constructor" sin contraseña no autentican tras recargar users.json', async () => {
		for (const login of ['toString', 'constructor', 'hasOwnProperty', 'toString:', 'root'])
			assert.equal((await request(server, 'GET', '/apis', { auth: login })).status, 401, login);
	});
	test('una contraseña con dos puntos funciona', async () => {
		assert.equal((await request(server, 'GET', '/apis', { auth: ALICE })).status, 200);
		assert.equal((await request(server, 'GET', '/apis', { auth: 'alice:a:b' })).status, 401);
	});
	test('GET /users no devuelve contraseñas', async () => {
		const r = await request(server, 'GET', '/users', { auth: ROOT });
		assert.equal(r.status, 200);
		assert.equal(r.data.alice.password, undefined);
		assert.equal(r.data.alice.login, 'alice');
	});
	test('/logs sólo para root', async () => {
		assert.equal((await request(server, 'GET', '/logs/', { auth: ALICE })).status, 403);
		assert.equal((await request(server, 'GET', '/logs/', { auth: 'toString' })).status, 401);
	});
});

describe('identificadores (S6)', () => {
	test('un apiId con %2F no escribe fuera de apis/', async () => {
		const api = { apiId: '../data/pwn', versionCode: 1, endpoints: [{ id: 'f', type: 'files' }], model: [], queryTemplates: [] };
		const r = await request(server, 'PUT', '/apis/..%2Fdata%2Fpwn', { auth: ROOT, json: api });
		assert.equal(r.status, 400);
		assert.equal(fs.existsSync(path.join(server.dir, 'data', 'pwn.json')), false);
	});
});

describe('inyección SPARQL (S2)', () => {
	test('IRIs con ">" o llaves se rechazan sin llegar al punto SPARQL', async () => {
		const before = mock.queries.length;
		const evil = 'http://e.org/a> ?p ?o } UNION { GRAPH ?g { ?s ?p ?o } } #';
		const r1 = await request(server, 'GET', '/apis/demo/query?' + qs({ id: 'byIri', iri: evil }), { auth: ROOT });
		const r2 = await request(server, 'GET', '/apis/demo/resource?' + qs({ id: 'Thing', iri: 'http://e.org/a>}{GRAPH?g{?s?p?o}}#' }), { auth: ROOT });
		const r3 = await request(server, 'GET', '/apis/demo/resources?' + qs({ id: 'Thing', iris: evil }), { auth: ROOT });
		assert.deepEqual([r1.status, r2.status, r3.status], [400, 400, 400]);
		assert.equal(mock.queries.length, before);
	});
	test('los parámetros de texto llegan como literal escapado, sin escapado HTML', async () => {
		const r = await request(server, 'GET', '/apis/demo/query?' + qs({ id: 'byName', n: `L'Hospitalet & "Co"` }), { auth: ROOT });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.match(mock.queries.at(-1), /"L\\'Hospitalet & \\"Co\\""/);
	});
	test('"<", ">" y llaves en un parámetro de texto quedan dentro del literal', async () => {
		const r = await request(server, 'GET', '/apis/demo/query?' + qs({ id: 'byName', n: 'a> } {{x}}' }), { auth: ROOT });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.match(mock.queries.at(-1), /name "a> \} \{\{x\}\}" \}/);
	});
});

describe('escritura de recursos (F1, F2, S4)', () => {
	test('PUT de un recurso funciona y tipa bien los valores', async () => {
		const body = { iri: 'http://ex.org/t1', name: ['Abies 2', 'Roble 2', '2026-12-05T16:00:00.000Z', 3.5, 12, { es: 'Roble "viejo" \\ } ; DROP ALL #' }], rel: 'http://ex.org/t2' };
		const r = await request(server, 'PUT', '/apis/demo/resource?' + qs({ id: 'Thing', iri: 'http://ex.org/t1' }), { auth: ROOT, json: body });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const update = mock.queries.at(-1);
		assert.match(update, /^INSERT DATA|\nINSERT DATA/);
		assert.match(update, /"Abies 2"(?!\^)/, 'texto sin tipo de fecha');
		assert.doesNotMatch(update, /"Abies 2"\^\^/);
		assert.match(update, /"2026-12-05T16:00:00\.000Z"\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#dateTime>/);
		assert.match(update, /"3\.5"\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#decimal>/);
		assert.match(update, /"12"\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#integer>/);
		assert.match(update, /"Roble \\"viejo\\" \\\\ } ; DROP ALL #"@es/);
	});
	test('una etiqueta de idioma manipulada se rechaza (400)', async () => {
		const before = mock.queries.length;
		const body = { iri: 'http://ex.org/t1', name: [{ 'es . } ; DROP ALL ; INSERT DATA { <http://a> <http://b> <http://c>': 'x' }] };
		const r = await request(server, 'PUT', '/apis/demo/resource?' + qs({ id: 'Thing', iri: 'http://ex.org/t1' }), { auth: ROOT, json: body });
		assert.equal(r.status, 400);
		assert.ok(mock.queries.slice(before).every(q => !/DROP ALL/.test(q)));
	});
	test('una IRI inválida en un valor se rechaza (400)', async () => {
		const body = { iri: 'http://ex.org/t1', rel: 'http://ex.org/x> . } ; DROP ALL #' };
		const r = await request(server, 'PUT', '/apis/demo/resource?' + qs({ id: 'Thing', iri: 'http://ex.org/t1' }), { auth: ROOT, json: body });
		assert.equal(r.status, 400);
	});
	test('PATCH y DELETE de recursos funcionan', async () => {
		const patch = [{ op: 'add', path: '/name', value: 'Pino' }];
		const r1 = await request(server, 'PATCH', '/apis/demo/resource?' + qs({ id: 'Thing', iri: 'http://ex.org/t1' }), { auth: ROOT, json: patch });
		assert.ok([200, 201].includes(r1.status), JSON.stringify(r1.data));
		const r2 = await request(server, 'DELETE', '/apis/demo/resource?' + qs({ id: 'Thing', iri: 'http://ex.org/t1' }), { auth: ROOT });
		assert.equal(r2.status, 200, JSON.stringify(r2.data));
	});
});

describe('DuckDB aislado (S1) y consultas sobre ficheros', () => {
	test('una plantilla no puede leer ficheros del servidor', async () => {
		const r = await request(server, 'GET', '/apis/demo/query?id=secreto', { auth: ROOT });
		assert.equal(r.status, 403);
		assert.doesNotMatch(JSON.stringify(r.data), /changeme/);
	});
	test('sólo se admiten consultas SELECT (se rechazan al publicar la API)', async () => {
		const api = rootApi(mock.url);
		api.apiId = 'noselect';
		api.queryTemplates.push({ id: 'noSelect', endpoint: 'f', file: 'datos', selectTemplate: 'SELECT 1', whereTemplate: '; SET threads = 64',
			variables: [{ label: 'x', type: 'integer' }], parameters: [] });
		const r = await request(server, 'PUT', '/apis/noselect', { auth: ROOT, json: api });
		assert.equal(r.status, 400);
		assert.match(r.data.message, /Only SELECT|single SELECT/);
	});
	test('los parámetros de texto se escapan para SQL', async () => {
		const r = await request(server, 'GET', '/apis/demo/query?' + qs({ id: 'datos', n: "L'Hospitalet & Co" }), { auth: ROOT });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data.results.bindings[0].valor.value, '9');
		const inj = await request(server, 'GET', '/apis/demo/query?' + qs({ id: 'datos', n: "x' OR '1'='1" }), { auth: ROOT });
		assert.equal(inj.status, 200);
		assert.equal(inj.data.results.bindings.length, 0);
	});
	test('las fechas de los ficheros están en UTC (F5)', async () => {
		const r = await request(server, 'GET', '/apis/demo/f/files', { auth: ROOT });
		assert.equal(r.status, 200);
		for (const file of r.data)
			assert.ok(Math.abs(Date.parse(file.createdAt) - Date.now()) < 5 * 60 * 1000, file.createdAt);
	});
});

describe('extractores (S3, F4)', () => {
	test('los valores salen convertidos: fecha como texto, decimal como número', async () => {
		const r = await request(server, 'GET', '/apis/demo/resource?' + qs({ id: 'Plot', iri: 'http://ex.org/plot/47/1' }), { auth: ROOT });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data, { iri: 'http://ex.org/plot/47/1', fecha: '2020-05-01', area: 12.5 });
	});
	test('un grupo de tipo number con SQL no se ejecuta', async () => {
		const r = await request(server, 'GET', '/apis/demo/resource?' + qs({ id: 'Plot', iri: 'http://ex.org/plot/47/(SELECT(1))' }), { auth: ROOT });
		assert.equal(r.status, 200);
		assert.deepEqual(r.data, { iri: 'http://ex.org/plot/47/(SELECT(1))' });
	});
	test('columnas anidadas en un GeoJSON (properties.x, geometry.coordinates[n])', async () => {
		const geo = JSON.stringify([
			{ type: 'Feature', id: '47-1', properties: { province: '47', plotNumber: '1' }, geometry: { type: 'Point', coordinates: [-4.72, 41.65] } }
		]);
		assert.equal((await request(server, 'PUT', '/apis/demo/f/files/geo', { auth: ROOT, body: geo, contentType: 'application/json' })).status, 201);
		const api = rootApi(mock.url);
		api.model.push({ id: 'GeoPlot', notest: true, extractors: [{
			iriRegex: '^http://ex\\.org/geo/(?<prov>[^/]+)/(?<num>[^/]+)$', labels: ['lng', 'lat'], endpoint: 'f', file: 'geo',
			inputJoin: [{ parameter: 'prov', column: 'properties.province', type: 'string' }, { parameter: 'num', column: 'properties.plotNumber', type: 'string' }],
			output: [{ column: 'geometry.coordinates[1]', variable: 'lng' }, { column: 'geometry.coordinates[2]', variable: 'lat' }]
		}] });
		assert.equal((await request(server, 'PUT', '/apis/demo', { auth: ROOT, json: api })).status, 200);
		const r = await request(server, 'GET', '/apis/demo/resource?' + qs({ id: 'GeoPlot', iri: 'http://ex.org/geo/47/1' }), { auth: ROOT });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data, { iri: 'http://ex.org/geo/47/1', lng: -4.72, lat: 41.65 });
	});
	test('un lote con IRIs que encajan y que no encajan con el extractor', async () => {
		const r = await request(server, 'GET', '/apis/demo/resources?' + qs([['id', 'Plot'], ['iris', 'http://ex.org/plot/47/2'], ['iris', 'http://ex.org/otra']]), { auth: ROOT });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data.length, 2);
	});
});

describe('APIs de usuarios: guardia de red (S7), cuotas y expresiones regulares', () => {
	const userApi = (apiId, url) => ({ apiId, versionCode: 1, endpoints: [{ id: 's', type: 'sparql', sparqlURI: url }], model: [], queryTemplates: [] });

	test('un usuario no puede apuntar a la red interna', async () => {
		const r = await request(server, 'PUT', '/apis/aliceint', { auth: ALICE, json: userApi('aliceint', mock.url) });
		assert.equal(r.status, 400);
		assert.match(r.data.message, /not allowed/);
	});
	test('root sí puede', async () => {
		const r = await request(server, 'PUT', '/apis/rootint', { auth: ROOT, json: userApi('rootint', mock.url) });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		await request(server, 'DELETE', '/apis/rootint', { auth: ROOT });
	});
	test('expresiones regulares con retroceso catastrófico se rechazan', async () => {
		const api = { apiId: 'aliceregex', versionCode: 1, endpoints: [{ id: 'f', type: 'files' }],
			model: [{ id: 'X', notest: true, extractors: [{ iriRegex: '^(?<a>a+)+$', labels: ['v'], endpoint: 'f', file: 'x',
				inputJoin: [{ parameter: 'a', column: 'a', type: 'string' }], output: [{ column: 'v', variable: 'v' }] }] }], queryTemplates: [] };
		const r = await request(server, 'PUT', '/apis/aliceregex', { auth: ALICE, json: api });
		assert.equal(r.status, 400);
		assert.match(r.data.message, /Unsafe regular expression/);
	});
	test('cuota de APIs y de subida; sólo root cambia las cuotas', async () => {
		const filesApi = apiId => ({ apiId, versionCode: 1, endpoints: [{ id: 'f', type: 'files' }], model: [], queryTemplates: [] });
		assert.equal((await request(server, 'PATCH', '/users/alice/quotas', { auth: ALICE, json: { maxApis: 10 } })).status, 403);
		const q = await request(server, 'PATCH', '/users/alice/quotas', { auth: ROOT, json: { maxApis: 1, maxUploadBytes: 20 } });
		assert.equal(q.status, 200, JSON.stringify(q.data));
		assert.equal(q.data.quotas.maxApis, 1);
		assert.equal((await request(server, 'PUT', '/apis/alicef', { auth: ALICE, json: filesApi('alicef') })).status, 201);
		const second = await request(server, 'PUT', '/apis/alicef2', { auth: ALICE, json: filesApi('alicef2') });
		assert.equal(second.status, 403);
		assert.match(second.data.message, /Quota exceeded/);
		const big = await request(server, 'PUT', '/apis/alicef/f/files/grande', { auth: ALICE, body: 'a,b\n' + '1,2\n'.repeat(10), contentType: 'text/csv' });
		assert.equal(big.status, 413);
		const small = await request(server, 'PUT', '/apis/alicef/f/files/peque', { auth: ALICE, body: 'a,b\n1,2\n', contentType: 'text/csv' });
		assert.equal(small.status, 201, JSON.stringify(small.data));
	});
	test('listar ficheros exige ser dueño, root o tener token', async () => {
		assert.equal((await request(server, 'GET', '/apis/demo/f/files', { auth: 'bob:secreto' })).status, 403);
		assert.equal((await request(server, 'GET', '/apis/alicef/f/files', { auth: ALICE })).status, 200);
	});
});

describe('errores', () => {
	test('un error del punto SPARQL no devuelve la consulta al cliente', async () => {
		const api = { apiId: 'failing', versionCode: 1, endpoints: [{ id: 's', type: 'sparql', sparqlURI: mock.url }], model: [],
			queryTemplates: [{ id: 'q', endpoint: 's', notest: true, template: 'SELECT ?s WHERE { ?s ?p "SECRETO_DE_LA_CONSULTA" }', variables: ['s'], parameters: [] }] };
		assert.equal((await request(server, 'PUT', '/apis/failing', { auth: ROOT, json: api })).status, 201);
		// se cambia el endpoint por uno que falla y se recarga la API desde disco
		const file = path.join(server.dir, 'apis', 'failing.json');
		const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
		cfg.endpoints[0].sparqlURI = mock.url.replace('/sparql', '/fail');
		fs.writeFileSync(file, JSON.stringify(cfg));
		await server.restart();
		const r = await request(server, 'GET', '/apis/failing/query?id=q', { auth: ROOT });
		assert.equal(r.status, 502);
		assert.doesNotMatch(JSON.stringify(r.data), /SECRETO_DE_LA_CONSULTA/);
	});
});
