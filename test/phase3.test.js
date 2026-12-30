// Pruebas de la fase 3: composición de APIs del mismo servidor (endpoints "crafts"):
// elementos delegados, extractores sobre otra API, plantillas con "calls", caché en cascada y
// comprobaciones al publicar (APIs inexistentes, ciclos, etiquetas repetidas entre fuentes…)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startMockSparql, startCrafts, request, qs, USERS } = require('./helpers');

const ROOT = 'root:changeme';

let mock;
let server;

before(async () => {
	mock = await startMockSparql();
	server = await startCrafts({ users: structuredClone(USERS) });
});
after(async () => {
	await server?.cleanup();
	await mock?.close();
});

const put = (path, json) => request(server, 'PUT', path, { auth: ROOT, json });
const get = path => request(server, 'GET', path, { auth: ROOT });
const upload = (apiId, alias, csv) => request(server, 'PUT', `/apis/${apiId}/f/files/${alias}`, { auth: ROOT, body: csv, contentType: 'text/csv' });

// API de ficheros con parcelas (IRIs http://ex.org/<prefijo>/<id>) y una plantilla de parcelas grandes
function filesApi(apiId, prefix) {
	return { schemaVersion: 3, apiId, versionCode: 1,
		endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'parcelas', format: 'csv', columns: { id: 'VARCHAR', area: 'DOUBLE' }, primaryKey: ['id'] }] }],
		model: [{ id: 'Plot', notest: true, extractors: [{
			match: { iriRegex: `^http://ex\\.org/${prefix}/(?<id>[a-z0-9]+)$` },
			source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'id', column: 'id' }] },
			labels: ['area', 'prov'], output: [{ column: 'area', label: 'area', datatype: 'xsd:decimal' }, { column: 'prov', label: 'prov' }] }] }],
		queryTemplates: [{ id: 'grandes', endpoint: 'f',
			template: `SELECT 'http://ex.org/${prefix}/' || id AS plot, area FROM parcelas WHERE area >= {{min}} ORDER BY id`,
			variables: [{ label: 'plot', type: 'iri' }, { label: 'area', type: 'number' }],
			parameters: [{ label: 'min', type: 'number', default: 0 }] }] };
}

const composedApi = () => ({ schemaVersion: 3, apiId: 'comp', versionCode: 1,
	endpoints: [{ id: 'b', type: 'crafts', api: 'base' }, { id: 'b2', type: 'crafts', api: 'base2' }],
	model: [
		{ id: 'Copia', source: { endpoint: 'b', element: 'Plot' } },
		{ id: 'Mezcla', extractors: [
			{ source: { endpoint: 'b', element: 'Plot' }, output: [{ label: 'area', as: 'superficie' }] },
			{ match: { iriRegex: '^http://ex\\.org/p1/(?<id>[a-z0-9]+)$' },
				source: { endpoint: 'b2', element: 'Plot', iri: 'http://ex.org/p2/{{id}}' },
				output: [{ label: 'area', as: 'superficieAnterior' }, { label: 'prov' }] }
		] }
	],
	queryTemplates: [{ id: 'todas', description: 'Parcelas de las dos APIs (IRIs con el patrón `^http://ex\\.org/p[12]/[a-z0-9]+$`)',
		calls: [{ endpoint: 'b', query: 'grandes', args: { min: '{{min}}' } }, { endpoint: 'b2', query: 'grandes', args: { min: '{{min}}' } }],
		variables: [{ label: 'plot', type: 'iri' }, { label: 'area', type: 'number' }, { label: 'source', type: 'string' }],
		parameters: [{ label: 'min', type: 'number', optional: true }] },
	// dic-26: llamadas condicionales
	{ id: 'elegidas', calls: [
		{ endpoint: 'b', query: 'grandes', args: { min: '{{min}}' }, when: 'uno' },
		{ endpoint: 'b2', query: 'grandes', args: { min: '{{min}}' }, when: ['dos', 'todas'] }],
		variables: [{ label: 'plot', type: 'iri' }, { label: 'source', type: 'string' }],
		parameters: [{ label: 'min', type: 'number', optional: true }, { label: 'uno', type: 'boolean', optional: true },
			{ label: 'dos', type: 'boolean', optional: true }, { label: 'todas', type: 'string', optional: true }] }]
});

// especificación que swagger-ui-init.js da a Swagger UI: se ejecuta el fichero con un SwaggerUIBundle
// de mentira (falla si el JavaScript no es válido)
function swaggerUiSpec(js) {
	let received = null;
	const bundle = Object.assign(options => { received = options; return {}; }, { presets: { apis: {} }, plugins: { DownloadUrl: {} } });
	const context = { window: { location: { search: '', origin: 'http://localhost' } }, SwaggerUIBundle: bundle, SwaggerUIStandalonePreset: {} };
	require('node:vm').runInNewContext(js, context);
	context.window.onload();
	return JSON.parse(JSON.stringify(received?.spec));
}
// opciones de Swagger UI en swagger-ui-init.js (sin la especificación)
function swaggerUiOptions(js) {
	let received = null;
	const bundle = Object.assign(options => { received = options; return {}; }, { presets: { apis: {} }, plugins: { DownloadUrl: {} } });
	const context = { window: { location: { search: '', origin: 'http://localhost' } }, SwaggerUIBundle: bundle, SwaggerUIStandalonePreset: {} };
	require('node:vm').runInNewContext(js, context);
	context.window.onload();
	return received;
}

describe('composición de APIs del mismo servidor', () => {
	before(async () => {
		for (const [apiId, prefix] of [['base', 'p1'], ['base2', 'p2']]) {
			const r = await put(`/apis/${apiId}`, filesApi(apiId, prefix));
			assert.equal(r.status, 201, JSON.stringify(r.data));
		}
		assert.equal((await upload('base', 'parcelas', 'id,area,prov\na,2.5,47\nb,10,47\nc,7,5\n')).status, 201);
		assert.equal((await upload('base2', 'parcelas', 'id,area,prov\na,2,47\nc,6,05\n')).status, 201);
		const r = await put('/apis/comp', composedApi());
		assert.equal(r.status, 201, JSON.stringify(r.data));
	});

	test('un elemento delegado devuelve los recursos de la otra API', async () => {
		const iris = ['http://ex.org/p1/a', 'http://ex.org/p1/c', 'http://ex.org/p1/z'];
		const direct = await get('/apis/base/resources?' + qs([['id', 'Plot'], ...iris.map(iri => ['iris', iri])]));
		const copy = await get('/apis/comp/resources?' + qs([['id', 'Copia'], ...iris.map(iri => ['iris', iri])]));
		assert.equal(copy.status, 200, JSON.stringify(copy.data));
		assert.deepEqual(copy.data, direct.data);
		assert.deepEqual(copy.data[0], { iri: 'http://ex.org/p1/a', area: 2.5, prov: 47 });
	});

	test('un extractor copia etiquetas de otra API, renombradas y con la IRI que forma "source.iri"', async () => {
		const r = await get('/apis/comp/resources?' + qs([['id', 'Mezcla'], ['iris', 'http://ex.org/p1/a'], ['iris', 'http://ex.org/p1/b']]));
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data, [
			{ iri: 'http://ex.org/p1/a', superficie: 2.5, superficieAnterior: 2, prov: '47' },
			{ iri: 'http://ex.org/p1/b', superficie: 10 }
		]);
	});

	test('una plantilla con "calls" une las filas de las dos APIs, cada una con su "source"', async () => {
		const r = await get('/apis/comp/query?' + qs({ id: 'todas', min: 5 }));
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data.head.vars, ['plot', 'area', 'source']);
		assert.deepEqual(r.data.results.bindings.map(b => [b.plot.value, Number(b.area.value), b.source.value]),
			[['http://ex.org/p1/b', 10, 'b'], ['http://ex.org/p1/c', 7, 'b'], ['http://ex.org/p2/c', 6, 'b2']]);
		// sin "min", la otra plantilla usa su valor por defecto
		const all = await get('/apis/comp/query?id=todas');
		assert.equal(all.data.results.bindings.length, 5);
	});

	test('"when": una llamada sólo se hace si alguno de sus parámetros tiene valor (false no cuenta)', async () => {
		const sources = async params => {
			const r = await get('/apis/comp/query?' + qs({ id: 'elegidas', min: 5, ...params }));
			assert.equal(r.status, 200, JSON.stringify(r.data));
			return [...new Set(r.data.results.bindings.map(b => b.source.value))].sort();
		};
		assert.deepEqual(await sources({}), []);
		assert.deepEqual(await sources({ uno: true }), ['b']);
		assert.deepEqual(await sources({ uno: false, dos: true }), ['b2']);
		assert.deepEqual(await sources({ uno: true, todas: 'si' }), ['b', 'b2']);
		const r = await get('/apis/comp/query?' + qs({ id: 'elegidas', dos: true }));
		assert.doesNotMatch(r.data.query, /^b: /m, 'la llamada que no se hace no sale en "query"');
		// al publicar, "when" sólo puede nombrar parámetros de la plantilla
		const conf = composedApi();
		conf.queryTemplates[1].calls[0].when = 'tres';
		const bad = await put('/apis/comp', conf);
		assert.equal(bad.status, 400);
		assert.match(bad.data.message, /"tres" is not a parameter of the template/);
	});

	test('al cambiar los datos de una API se limpia la caché de las que la usan', async () => {
		const iri = 'http://ex.org/p1/a';
		assert.equal((await get('/apis/comp/resource?' + qs({ id: 'Copia', iri }))).data.area, 2.5);
		assert.equal((await upload('base', 'parcelas', 'id,area,prov\na,3.5,47\nb,10,47\nc,7,5\n')).status, 200);
		assert.equal((await get('/apis/comp/resource?' + qs({ id: 'Copia', iri }))).data.area, 3.5);
		const q = await get('/apis/comp/query?' + qs({ id: 'todas', min: 3 }));
		assert.ok(q.data.results.bindings.some(b => b.plot.value === iri), 'la consulta también se recalcula');
	});

	test('una API compuesta no guarda copias de los datos de las APIs del mismo servidor', async () => {
		const iris = ['http://ex.org/p1/a', 'http://ex.org/p1/b'];
		assert.equal((await get('/apis/comp/resources?' + qs([['id', 'Copia'], ...iris.map(iri => ['iris', iri])]))).status, 200);
		assert.equal((await get('/apis/comp/resources?' + qs([['id', 'Mezcla'], ...iris.map(iri => ['iris', iri])]))).status, 200);
		assert.equal((await get('/apis/comp/query?' + qs({ id: 'todas', min: 1 }))).status, 200);
		const comp = await get('/apis/comp/cache');
		assert.equal(comp.status, 200, JSON.stringify(comp.data));
		assert.deepEqual(comp.data, { apiId: 'comp', resources: 0, queries: 0, bytes: 0, elements: {} });
		// los datos están una sola vez, en la caché de las APIs que los dan
		const base = await get('/apis/base/cache');
		assert.ok(base.data.elements.Plot >= 2 && base.data.queries >= 1 && base.data.bytes > 0, JSON.stringify(base.data));
		assert.ok((await get('/apis/base2/cache')).data.queries >= 1);
		// sin copias, un cambio en una API se ve en las que la usan sin limpiar sus cachés
		assert.equal((await upload('base', 'parcelas', 'id,area,prov\na,4.5,47\nb,10,47\nc,7,5\n')).status, 200);
		assert.equal((await get('/apis/comp/resource?' + qs({ id: 'Mezcla', iri: 'http://ex.org/p1/a' }))).data.superficie, 4.5);
	});

	test('los elementos delegados son de sólo lectura y salen en la OpenAPI de la API', async () => {
		const r = await request(server, 'PUT', '/apis/comp/resource?' + qs({ id: 'Copia', iri: 'http://ex.org/p1/a' }),
			{ auth: ROOT, json: { iri: 'http://ex.org/p1/a' } });
		assert.equal(r.status, 405);
		const spec = await get('/apis/comp/openapi.json');
		assert.equal(spec.status, 200, JSON.stringify(spec.data));
		assert.ok(spec.data.paths['/query/todas'].get);
		assert.match(spec.data.components.schemas.Copia.description, /Plot \(endpoint b\)/);
		assert.deepEqual(Object.keys(spec.data.components.schemas.Mezcla.properties), ['iri', 'superficie', 'superficieAnterior', 'prov', '_provenance']);
	});

	test('cada API tiene su documentación interactiva en /apis/{apiId}/docs/', async () => {
		const page = await get('/apis/comp/docs/');
		assert.equal(page.status, 200);
		assert.match(String(page.data), /swagger-ui/);
		const init = await get('/apis/comp/docs/swagger-ui-init.js');
		assert.equal(init.status, 200);
		assert.match(String(init.data), /\/query\/todas/);
		// el JavaScript generado es válido y lleva la especificación tal cual, con el "$`" de la descripción
		assert.deepEqual(swaggerUiSpec(String(init.data)), (await get('/apis/comp/openapi.json')).data);
		// las operaciones apuntan a la API, no a la página de documentación
		assert.deepEqual((await get('/apis/comp/openapi.json')).data.servers, [{ url: '/apis/comp' }]);
		assert.equal((await get('/apis/noexiste/docs/')).status, 404);
		// y la documentación de CRAFTS sigue teniendo la suya
		const crafts = await get('/docs/swagger-ui-init.js');
		assert.equal(crafts.status, 200);
		assert.match(String(crafts.data), /\/apis\/\{apiId\}\/docs\//);
		assert.doesNotMatch(String(crafts.data), /\/query\/todas/);
		// dic-26: sin resaltado de sintaxis (con respuestas grandes bloqueaba el navegador), en las dos
		assert.equal(swaggerUiOptions(String(init.data)).syntaxHighlight, false);
		assert.equal(swaggerUiOptions(String(crafts.data)).syntaxHighlight, false);
	});

	test('no se borra una API que usan otras', async () => {
		const r = await request(server, 'DELETE', '/apis/base2', { auth: ROOT });
		assert.equal(r.status, 409);
		assert.match(r.data.message, /used by "comp"/);
	});

	test('al publicar se rechazan APIs inexistentes, ciclos, etiquetas repetidas y llamadas erróneas', async () => {
		const bad = async (change, pattern) => {
			const conf = composedApi();
			change(conf);
			const r = await put('/apis/comp', conf);
			assert.equal(r.status, 400, JSON.stringify(r.data));
			assert.match(r.data.message, pattern);
		};
		await bad(c => { c.endpoints[0].api = 'noexiste'; }, /"noexiste" does not exist/);
		await bad(c => { c.endpoints[0].api = 'comp'; }, /cannot use itself/);
		await bad(c => { c.model[1].extractors[0].output[0].as = 'prov'; }, /Duplicate label "prov".*rename it with "as"/);
		await bad(c => { c.model[0].source.element = 'Tree'; }, /"Tree" does not exist in the API "base"/);
		await bad(c => { c.model[1].extractors[0].output.push({ label: 'altura' }); }, /"altura" is not a label of Plot/);
		await bad(c => { c.model[1].extractors[1].source.iri = 'http://ex.org/p2/{{otro}}'; }, /"otro" is neither/);
		await bad(c => { c.queryTemplates[0].calls[0].query = 'pequeñas'; }, /"pequeñas" does not exist/);
		await bad(c => { c.queryTemplates[0].calls[0].args.min = '{{max}}'; }, /"max" is not a parameter/);
		await bad(c => { c.queryTemplates[0].calls[0].args.min = 'mín. {{min}}'; }, /alone or a constant/);
		await bad(c => { c.model.push({ id: 'Mal', props: [{ label: 'x', endpoint: 'b', proptype: 'datatype', propiri: 'http://ex.org/x' }] }); },
			/must be a "sparql" endpoint/);
		// ciclo: otra API que usa comp y comp que pasa a usarla
		const otra = { schemaVersion: 3, apiId: 'otra', versionCode: 1, endpoints: [{ id: 'c', type: 'crafts', api: 'comp' }],
			model: [{ id: 'X', source: { endpoint: 'c', element: 'Copia' } }], queryTemplates: [] };
		assert.equal((await put('/apis/otra', otra)).status, 201);
		await bad(c => { c.endpoints.push({ id: 'o', type: 'crafts', api: 'otra' }); }, /cycle between APIs: comp -> otra -> comp/);
		// dos niveles de delegación funcionan
		const x = await get('/apis/otra/resource?' + qs({ id: 'X', iri: 'http://ex.org/p1/b' }));
		assert.deepEqual(x.data, { iri: 'http://ex.org/p1/b', area: 10, prov: 47 });
	});

	// dic-26: una etiqueta puede repetirse dentro de una misma fuente (los extractores de un elemento
	// remoto para IRIs distintas); sólo se rechaza si la dan dos fuentes distintas
	test('se admiten etiquetas repetidas dentro de un elemento remoto, no entre fuentes distintas', async () => {
		const doble = filesApi('doble', 'p1');
		const ext = doble.model[0].extractors[0];
		doble.model[0].extractors.push({ ...structuredClone(ext), match: { iriRegex: '^http://ex\\.org/q1/(?<id>[a-z0-9]+)$' } });
		assert.equal((await put('/apis/doble', doble)).status, 201);
		assert.equal((await upload('doble', 'parcelas', 'id,area,prov\na,2.5,47\nb,10,47\n')).status, 201);
		const usa = { schemaVersion: 3, apiId: 'usadoble', versionCode: 1,
			endpoints: [{ id: 'd', type: 'crafts', api: 'doble' }, { id: 'b2', type: 'crafts', api: 'base2' }],
			model: [{ id: 'Copia', source: { endpoint: 'd', element: 'Plot' } }], queryTemplates: [] };
		const r = await put('/apis/usadoble', usa);
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const res = await get('/apis/usadoble/resources?' + qs([['id', 'Copia'], ['iris', 'http://ex.org/p1/a'], ['iris', 'http://ex.org/q1/b']]));
		assert.deepEqual(res.data, [{ iri: 'http://ex.org/p1/a', area: 2.5, prov: 47 }, { iri: 'http://ex.org/q1/b', area: 10, prov: 47 }]);
		// la misma etiqueta del elemento delegado y de un extractor sobre otra API sí choca
		usa.model[0].extractors = [{ match: { iriRegex: '^http://ex\\.org/p1/(?<id>[a-z0-9]+)$' },
			source: { endpoint: 'b2', element: 'Plot', iri: 'http://ex.org/p2/{{id}}' }, output: [{ label: 'area' }] }];
		const mal = await put('/apis/usadoble', usa);
		assert.equal(mal.status, 400, JSON.stringify(mal.data));
		assert.match(mal.data.message, /Duplicate label "area".*rename it with "as"/);
		usa.model[0].extractors[0].output[0].as = 'areaAnterior';
		assert.equal((await put('/apis/usadoble', usa)).status, 200);
		await request(server, 'DELETE', '/apis/usadoble', { auth: ROOT });
		await request(server, 'DELETE', '/apis/doble', { auth: ROOT });
	});
});

describe('composición con APIs de otro servidor (endpoint "crafts" con baseURL)', () => {
	let otro;
	const remotaApi = baseURL => ({ schemaVersion: 3, apiId: 'remota', versionCode: 1,
		endpoints: [{ id: 'r', type: 'crafts', baseURL, resourcePage: 2, auth: { secret: 'otro-servidor' } }],
		model: [
			{ id: 'Copia', source: { endpoint: 'r', element: 'Plot' } },
			{ id: 'Area', extractors: [{ source: { endpoint: 'r', element: 'Plot' }, output: [{ label: 'area', as: 'superficie' }] }] }
		],
		queryTemplates: [{ id: 'grandes', calls: [{ endpoint: 'r', query: 'grandes', args: { min: '{{min}}' } }],
			variables: [{ label: 'plot', type: 'iri' }, { label: 'source', type: 'string' }],
			parameters: [{ label: 'min', type: 'number', optional: true }] }]
	});
	before(async () => {
		otro = await startCrafts({ users: structuredClone(USERS) });
		const r = await request(otro, 'PUT', '/apis/base', { auth: ROOT, json: filesApi('base', 'p1') });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		assert.equal((await request(otro, 'PUT', '/apis/base/f/files/parcelas',
			{ auth: ROOT, body: 'id,area,prov\na,2.5,47\nb,10,47\nc,7,5\n', contentType: 'text/csv' })).status, 201);
		// la lectura pide credenciales: un usuario del otro servidor (o un token de la API, con type bearer)
		// (dic-26: el secreto dice a qué URLs se puede mandar)
		assert.equal((await put('/users/root/secrets/otro-servidor', { user: 'root', password: 'changeme', type: 'basic', urls: [`${otro.base}/apis`] })).status, 201);
	});
	after(async () => {
		await otro?.cleanup();
	});

	test('elementos delegados, extractores y plantillas sobre una API de otro servidor', async () => {
		const r = await put('/apis/remota', remotaApi(`${otro.base}/apis/base`));
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const iris = ['http://ex.org/p1/a', 'http://ex.org/p1/b', 'http://ex.org/p1/c', 'http://ex.org/p1/z'];
		const copy = await get('/apis/remota/resources?' + qs([['id', 'Copia'], ...iris.map(iri => ['iris', iri])]));
		assert.equal(copy.status, 200, JSON.stringify(copy.data));
		// como en cualquier API, la IRI sin datos devuelve sólo { iri }
		assert.deepEqual(copy.data.map(res => [res.iri, res.area]), [['http://ex.org/p1/a', 2.5], ['http://ex.org/p1/b', 10], ['http://ex.org/p1/c', 7], ['http://ex.org/p1/z', undefined]]);
		const area = await get('/apis/remota/resource?' + qs({ id: 'Area', iri: 'http://ex.org/p1/b' }));
		assert.deepEqual(area.data, { iri: 'http://ex.org/p1/b', superficie: 10 });
		const q = await get('/apis/remota/query?' + qs({ id: 'grandes', min: 5 }));
		assert.equal(q.status, 200, JSON.stringify(q.data));
		assert.deepEqual(q.data.results.bindings.map(b => [b.plot.value, b.source.value]), [['http://ex.org/p1/b', 'r'], ['http://ex.org/p1/c', 'r']]);
		// lo que viene de otro servidor sí se guarda en la caché de la API, para no repetir peticiones HTTP
		const cache = await get('/apis/remota/cache');
		assert.equal(cache.data.elements.Copia, 3, JSON.stringify(cache.data));
		assert.equal(cache.data.elements.Area, 1);
		assert.equal(cache.data.queries, 1);
	});

	test('al publicar se comprueban los elementos y plantillas de la API remota', async () => {
		const bad = async (change, pattern) => {
			const conf = remotaApi(`${otro.base}/apis/base`);
			change(conf);
			const r = await put('/apis/remota', conf);
			assert.equal(r.status, 400, JSON.stringify(r.data));
			assert.match(r.data.message, pattern);
		};
		await bad(c => { c.model[0].source.element = 'Tree'; }, /"Tree" does not exist in the API at/);
		await bad(c => { c.queryTemplates[0].calls[0].query = 'otra'; }, /"otra" does not exist in the API at/);
		await bad(c => { c.endpoints[0].baseURL = `${otro.base}/apis/noexiste`; }, /cannot read the API/);
		await bad(c => { c.endpoints[0].api = 'base'; }, /must match exactly one schema|baseURL/);
	});

	test('las cadenas de APIs se cortan con la cabecera X-Crafts-Depth', async () => {
		// (una IRI que no está en la caché)
		const r = await request(server, 'GET', '/apis/remota/resource?' + qs({ id: 'Copia', iri: 'http://ex.org/p1/y' }),
			{ auth: ROOT, headers: { 'X-Crafts-Depth': '3' } });
		assert.equal(r.status, 508, JSON.stringify(r.data));
		assert.match(r.data.message, /Too many nested API calls/);
	});
});

// dic-26: targets de un elemento delegado: etiquetas de la otra API (o campos de sus containers)
// cuyas IRIs se embeben con un elemento de esta API
describe('targets en elementos delegados', () => {
	const catalogoApi = () => ({ schemaVersion: 3, apiId: 'tcat', versionCode: 1,
		endpoints: [{ id: 'f', type: 'files', files: [
			{ alias: 'provincias', format: 'csv', columns: { id: 'VARCHAR', name: 'VARCHAR' }, primaryKey: ['id'] },
			{ alias: 'especies', format: 'csv', columns: { id: 'VARCHAR', name: 'VARCHAR' }, primaryKey: ['id'] }] }],
		model: [
			{ id: 'Province', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/prov/(?<id>\\d+)$' },
				source: { endpoint: 'f', file: 'provincias', join: [{ input: 'id', column: 'id' }] },
				labels: ['name'], output: [{ column: 'name', label: 'name' }] }] },
			{ id: 'Species', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/sp/(?<id>\\d+)$' },
				source: { endpoint: 'f', file: 'especies', join: [{ input: 'id', column: 'id' }] },
				labels: ['name'], output: [{ column: 'name', label: 'name' }] }] }],
		queryTemplates: [] });
	// parcelas con su provincia (embebida aquí con un elemento delegado en tcat) y sus especies (container)
	const parcelasApi = () => ({ schemaVersion: 3, apiId: 'tpl', versionCode: 1,
		endpoints: [{ id: 'f', type: 'files', files: [
			{ alias: 'parcelas', format: 'csv', columns: { id: 'VARCHAR', area: 'DOUBLE', prov: 'VARCHAR' }, primaryKey: ['id'] },
			{ alias: 'pe', format: 'csv', columns: { plot: 'VARCHAR', sp: 'VARCHAR', cover: 'INTEGER' } }] },
			{ id: 'c', type: 'crafts', api: 'tcat' }],
		model: [
			{ id: 'Plot', notest: true, extractors: [
				{ match: { iriRegex: '^http://ex\\.org/pl/(?<id>[a-z]+)$' },
					source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'id', column: 'id' }] },
					labels: ['area', 'province'], output: [{ column: 'area', label: 'area', datatype: 'xsd:decimal' }, { column: 'prov', label: 'province', datatype: 'iri' }],
					targets: [{ label: 'province', targetId: 'Prov', embed: true }] },
				{ match: { iriRegex: '^http://ex\\.org/pl/(?<id>[a-z]+)$' },
					source: { endpoint: 'f', file: 'pe', join: [{ input: 'id', column: 'plot' }] }, container: 'species',
					labels: ['sp', 'cover'], output: [{ column: 'sp', label: 'sp', datatype: 'iri' }, { column: 'cover', label: 'cover', datatype: 'xsd:integer' }] }] },
			{ id: 'Prov', source: { endpoint: 'c', element: 'Province' } }],
		queryTemplates: [] });
	const usoApi = () => ({ schemaVersion: 3, apiId: 'tuso', versionCode: 1,
		endpoints: [{ id: 'p', type: 'crafts', api: 'tpl' }, { id: 'c', type: 'crafts', api: 'tcat' }],
		model: [
			{ id: 'Parcela', source: { endpoint: 'p', element: 'Plot' }, targets: [
				{ label: 'province', targetId: 'Provincia', embed: true },
				{ container: 'species', label: 'sp', targetId: 'Especie', embed: true }] },
			{ id: 'ParcelaIris', source: { endpoint: 'p', element: 'Plot' }, targets: [{ label: 'province', targetId: 'Provincia' }] },
			{ id: 'Provincia', extractors: [{ source: { endpoint: 'c', element: 'Province' }, output: [{ label: 'name', as: 'nombre' }] }] },
			{ id: 'Especie', extractors: [{ source: { endpoint: 'c', element: 'Species' }, output: [{ label: 'name', as: 'nombre' }] }] }],
		queryTemplates: [] });
	const P = 'http://ex.org/prov/', S = 'http://ex.org/sp/';

	before(async () => {
		for (const conf of [catalogoApi(), parcelasApi()]) {
			const r = await put(`/apis/${conf.apiId}`, conf);
			assert.equal(r.status, 201, JSON.stringify(r.data));
		}
		assert.equal((await upload('tcat', 'provincias', 'id,name\n47,Valladolid\n5,Ávila\n')).status, 201);
		assert.equal((await upload('tcat', 'especies', 'id,name\n21,Pinus sylvestris\n45,Quercus ilex\n')).status, 201);
		assert.equal((await upload('tpl', 'parcelas', `id,area,prov\na,2.5,${P}47\nb,10,${P}5\nc,1,\n`)).status, 201);
		assert.equal((await upload('tpl', 'pe', `plot,sp,cover\na,${S}21,40\na,${S}45,20\nb,${S}45,70\n`)).status, 201);
		const r = await put('/apis/tuso', usoApi());
		assert.equal(r.status, 201, JSON.stringify(r.data));
	});

	test('las IRIs de una etiqueta y de un campo de un container se embeben con elementos de esta API', async () => {
		// en tpl la provincia ya va embebida (con su elemento Prov)
		const orig = await get('/apis/tpl/resource?' + qs({ id: 'Plot', iri: 'http://ex.org/pl/a' }));
		assert.deepEqual(orig.data.province, { iri: `${P}47`, name: 'Valladolid' });
		const r = await get('/apis/tuso/resources?' + qs([['id', 'Parcela'], ['iris', 'http://ex.org/pl/a'], ['iris', 'http://ex.org/pl/b'], ['iris', 'http://ex.org/pl/c']]));
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data, [
			{ iri: 'http://ex.org/pl/a', area: 2.5, province: { iri: `${P}47`, nombre: 'Valladolid' }, species: [
				{ sp: { iri: `${S}21`, nombre: 'Pinus sylvestris' }, cover: 40 },
				{ sp: { iri: `${S}45`, nombre: 'Quercus ilex' }, cover: 20 }] },
			// una sola fila: el container colapsa en un objeto, como en tpl
			{ iri: 'http://ex.org/pl/b', area: 10, province: { iri: `${P}5`, nombre: 'Ávila' }, species: { sp: { iri: `${S}45`, nombre: 'Quercus ilex' }, cover: 70 } },
			{ iri: 'http://ex.org/pl/c', area: 1 }
		]);
		// igual desde la caché
		const again = await get('/apis/tuso/resources?' + qs([['id', 'Parcela'], ['iris', 'http://ex.org/pl/a'], ['iris', 'http://ex.org/pl/b'], ['iris', 'http://ex.org/pl/c']]));
		assert.deepEqual(again.data, r.data);
	});

	test('sin "embed", la etiqueta guarda las IRIs (también la de un recurso que la otra API embebe)', async () => {
		const r = await get('/apis/tuso/resource?' + qs({ id: 'ParcelaIris', iri: 'http://ex.org/pl/a' }));
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data.province, `${P}47`);
		// el resto, tal cual
		assert.deepEqual(r.data.species[0], { sp: `${S}21`, cover: 40 });
	});

	test('los targets salen en la OpenAPI de la API', async () => {
		const spec = await get('/apis/tuso/openapi.json');
		const props = spec.data.components.schemas.Parcela.properties;
		assert.match(props.province.description, /Resources of Provincia \(embedded\)/);
		assert.match(props.species.properties.sp.description, /Resources of Especie/);
	});

	test('al publicar se comprueban los targets', async () => {
		const bad = async (change, pattern) => {
			const conf = usoApi();
			change(conf);
			const r = await put('/apis/tuso', conf);
			assert.equal(r.status, 400, JSON.stringify(r.data));
			assert.match(r.data.message, pattern);
		};
		await bad(c => { c.model[2].targets = [{ label: 'nombre', targetId: 'Especie' }]; }, /only for a delegated element/);
		await bad(c => { c.model[0].targets[0].label = 'provincia'; }, /"provincia" is not a label of Plot in the API "tpl"/);
		await bad(c => { c.model[0].targets[1].container = 'especies'; }, /"especies" is not a container of Plot/);
		await bad(c => { c.model[0].targets[1].label = 'especie'; }, /"especie" is not a label of the container "species"/);
		await bad(c => { c.model[0].targets[0].targetId = 'Region'; }, /"Region" does not exist in the model/);
		await bad(c => { c.model[0].targets.push({ label: 'province', targetId: 'Especie' }); }, /"province" is repeated/);
		await bad(c => { c.model[0].targets[0].targetId = 'Parcela'; }, /Cycle in the model/);
	});
});

// dic-26: la misma etiqueta como valor en un extractor y como container en otro (con iriRegex disjuntas), como
// species en las teselas y las teselas agregadas del MCA: cada recurso con lo suyo
describe('una etiqueta que es un valor en un extractor y un container en otro', () => {
	const conf = () => ({ schemaVersion: 3, apiId: 'tmix', versionCode: 1,
		endpoints: [{ id: 'f', type: 'files', files: [
			{ alias: 'te', format: 'csv', columns: { id: 'VARCHAR', sp: 'VARCHAR' } },
			{ alias: 'ag', format: 'csv', columns: { id: 'VARCHAR', sp: 'VARCHAR', pct: 'DOUBLE' } }] }],
		model: [{ id: 'Patch', notest: true, extractors: [
			{ match: { iriRegex: '^http://ex\\.org/t/(?<id>\\d+)$' },
				source: { endpoint: 'f', file: 'te', join: [{ input: 'id', column: 'id' }] },
				labels: ['species'], output: [{ column: 'sp', label: 'species', datatype: 'iri' }] },
			{ match: { iriRegex: '^http://ex\\.org/a/(?<id>\\d+)$' },
				source: { endpoint: 'f', file: 'ag', join: [{ input: 'id', column: 'id' }] }, container: 'species',
				labels: ['species', 'percentage'], output: [{ column: 'sp', label: 'species', datatype: 'iri' }, { column: 'pct', label: 'percentage', datatype: 'xsd:decimal' }] }] }],
		queryTemplates: [] });
	const S = 'http://ex.org/sp/';

	before(async () => {
		const r = await put('/apis/tmix', conf());
		assert.equal(r.status, 201, JSON.stringify(r.data));
		assert.equal((await upload('tmix', 'te', `id,sp\n1,${S}21\n1,${S}45\n2,${S}26\n`)).status, 201);
		assert.equal((await upload('tmix', 'ag', `id,sp,pct\n1,${S}21,60\n1,${S}45,40\n`)).status, 201);
	});

	test('las teselas dan IRIs y las agregadas filas, juntas o por separado', async () => {
		const iris = ['http://ex.org/t/1', 'http://ex.org/t/2', 'http://ex.org/a/1'];
		const esperado = [
			{ iri: 'http://ex.org/t/1', species: [`${S}21`, `${S}45`] },
			{ iri: 'http://ex.org/t/2', species: `${S}26` },
			{ iri: 'http://ex.org/a/1', species: [{ species: `${S}21`, percentage: 60 }, { species: `${S}45`, percentage: 40 }] }];
		const r = await get('/apis/tmix/resources?' + qs([['id', 'Patch'], ...iris.map(i => ['iris', i])]));
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data, esperado);
		// una a una y desde la caché
		for (const [k, iri] of iris.entries()) {
			const u = await get('/apis/tmix/resource?' + qs({ id: 'Patch', iri }));
			assert.deepEqual(u.data, esperado[k]);
		}
	});
});
