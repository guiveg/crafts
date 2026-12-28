// Pruebas de la transformación "map" y del tipo de salida "json" en los extractores de ficheros
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startCrafts, startMockSparql, request, qs, USERS } = require('./helpers');

const ROOT = 'root:changeme';
let server;
const get = p => request(server, 'GET', p, { auth: ROOT });

const api = () => ({ schemaVersion: 3, apiId: 'tt', versionCode: 1,
	endpoints: [{ id: 'f', type: 'files', files: [
		{ alias: 'parcelas', format: 'csv', columns: { id: 'VARCHAR', clase: 'VARCHAR', n: 'INTEGER', nombres: 'JSON', lista: 'VARCHAR' }, primaryKey: ['id'] }] }],
	model: [{ id: 'Plot', extractors: [
		{ match: { iriRegex: '^http://ex\\.org/p/(?<id>[a-z]+)$' },
			source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'id', column: 'id' }] },
			labels: ['clase', 'n', 'nombres', 'lista'],
			output: [{ column: 'clase', label: 'clase' }, { column: 'n', label: 'n', datatype: 'xsd:integer' },
				{ column: 'nombres', label: 'nombres', datatype: 'json' }, { column: 'lista', label: 'lista', datatype: 'json' }],
			transforms: [
				{ source: 'clase', variable: 'clase', operation: 'map', mappings: { A: 'Alta', B: 'Baja', X: null } },
				{ source: 'n', variable: 'n', operation: 'map', mappings: { 1: 'uno', 2: 2.5 } }] },
		{ match: { iriRegex: '^http://ex\\.org/p/(?<id>[a-z]+)$' }, container: 'filas',
			source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'id', column: 'id' }] },
			labels: ['nombres'], output: [{ column: 'nombres', label: 'nombres', datatype: 'json' }] }] }],
	queryTemplates: [] });

before(async () => {
	server = await startCrafts({ users: structuredClone(USERS) });
	const r = await request(server, 'PUT', '/apis/tt', { auth: ROOT, json: api() });
	assert.equal(r.status, 201, JSON.stringify(r.data));
	const csv = 'id,clase,n,nombres,lista\n' +
		'a,A,1,"{""es"":""Pino"",""en"":""Pine""}","[1,2]"\n' +
		'b,X,2,"{""es"":""Roble""}",no es json\n' +
		'c,Z,3,,"""texto"""\n';
	const u = await request(server, 'PUT', '/apis/tt/f/files/parcelas', { auth: ROOT, body: csv, contentType: 'text/csv' });
	assert.equal(u.status, 201, JSON.stringify(u.data));
});
after(() => server?.cleanup());

test('map traduce los valores (las claves son su texto), deja los que no están y null los quita', async () => {
	const r = await get('/apis/tt/resources?' + qs([['id', 'Plot'], ['iris', 'http://ex.org/p/a'], ['iris', 'http://ex.org/p/b'], ['iris', 'http://ex.org/p/c']]));
	assert.equal(r.status, 200, JSON.stringify(r.data));
	const [a, b, c] = r.data;
	assert.equal(a.clase, 'Alta');
	assert.equal(a.n, 'uno');
	assert.equal(b.clase, undefined); // X -> null: se quita
	assert.equal(b.n, 2.5);
	assert.equal(c.clase, 'Z'); // sin correspondencia: igual
	assert.equal(c.n, 3);
});

test('json da objetos, arrays y textos; lo que no es JSON no sale', async () => {
	const r = await get('/apis/tt/resources?' + qs([['id', 'Plot'], ['iris', 'http://ex.org/p/a'], ['iris', 'http://ex.org/p/b'], ['iris', 'http://ex.org/p/c']]));
	const [a, b, c] = r.data;
	assert.deepEqual(a.nombres, { es: 'Pino', en: 'Pine' });
	assert.deepEqual(a.lista, [1, 2]);
	assert.deepEqual(a.filas, { nombres: { es: 'Pino', en: 'Pine' } });
	assert.deepEqual(b.nombres, { es: 'Roble' });
	assert.equal(b.lista, undefined);
	assert.equal(c.nombres, undefined);
	assert.equal(c.lista, 'texto');
});

test('al publicar, map pide alguna correspondencia', async () => {
	for (const mappings of [{}]) {
		const conf = api();
		conf.model[0].extractors[0].transforms[0].mappings = mappings;
		const r = await request(server, 'PUT', '/apis/tt', { auth: ROOT, json: conf });
		assert.equal(r.status, 400, JSON.stringify(mappings));
	}
});

test('la OpenAPI de la API describe las salidas json', async () => {
	const r = await get('/apis/tt/openapi.json');
	assert.equal(r.status, 200);
	assert.match(JSON.stringify(r.data.components.schemas.Plot), /JSON value/);
});

test('map puede dar objetos y arrays; mustache llega a los campos de un objeto json', async () => {
	const conf = api();
	conf.model[0].extractors[0].transforms[0].mappings = { A: { nivel: 1, nombre: 'Alta' }, B: ['b1', 'b2'] };
	conf.model[0].extractors[0].labels.push('nombreEs');
	conf.model[0].extractors[0].transforms.push({ source: 'nombres', variable: 'nombreEs', operation: 'mustache', template: '{{nombres.es}}' });
	const r = await request(server, 'PUT', '/apis/tt', { auth: ROOT, json: conf });
	assert.equal(r.status, 200, JSON.stringify(r.data));
	const a = (await get('/apis/tt/resource?' + qs({ id: 'Plot', iri: 'http://ex.org/p/a' }))).data;
	assert.deepEqual(a.clase, { nivel: 1, nombre: 'Alta' });
	assert.equal(a.nombreEs, 'Pino');
	// vuelvo a la configuración de las otras pruebas
	assert.equal((await request(server, 'PUT', '/apis/tt', { auth: ROOT, json: api() })).status, 200);
});

test('json en plantillas de ficheros: literal rdf:JSON con el texto JSON', async () => {
	const conf = api();
	conf.queryTemplates = [{ id: 'nombres', endpoint: 'f',
		template: "SELECT 'http://ex.org/p/' || id AS plot, nombres, lista, [n, n * 10] AS par FROM parcelas ORDER BY id",
		variables: [{ label: 'plot', type: 'iri' }, { label: 'nombres', type: 'json' }, { label: 'lista', type: 'json' }, { label: 'par', type: 'json' }],
		parameters: [] }];
	assert.equal((await request(server, 'PUT', '/apis/tt', { auth: ROOT, json: conf })).status, 200);
	const r = await get('/apis/tt/query?id=nombres');
	assert.equal(r.status, 200, JSON.stringify(r.data));
	const [a, b] = r.data.results.bindings;
	const RDFJSON = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#JSON';
	assert.deepEqual(a.nombres, { type: 'literal', datatype: RDFJSON, value: '{"es":"Pino","en":"Pine"}' });
	assert.deepEqual(JSON.parse(a.lista.value), [1, 2]);
	assert.deepEqual(JSON.parse(a.par.value), [1, 10]);
	assert.equal(b.lista, undefined, 'un texto que no es JSON no sale');
	assert.equal((await request(server, 'PUT', '/apis/tt', { auth: ROOT, json: api() })).status, 200);
});

// dic-26: un type con altResult da un literal (Virtuoso devuelve "true" como el entero 1) y se perdía
// porque a los types sólo se les admitían IRIs
describe('types con altResult', () => {
	let mock, srv;
	before(async () => {
		mock = await startMockSparql({ respond: query => /\(true as \?isSpecies\)/.test(query)
			? [{ s: { type: 'uri', value: 'http://ex.org/t/Species23' }, isSpecies: { type: 'typed-literal', datatype: 'http://www.w3.org/2001/XMLSchema#integer', value: '1' } }]
			: null });
		srv = await startCrafts({ users: structuredClone(USERS) });
	});
	after(async () => {
		await srv?.cleanup();
		await mock?.close();
	});
	test('el literal de altResult llega a la salida, y un map lo deja en booleano', async () => {
		const api = { schemaVersion: 3, apiId: 'tipos', versionCode: 1,
			endpoints: [{ id: 's', type: 'sparql', sparqlURI: mock.url }],
			model: [{ id: 'Species', notest: true, types: [
				{ label: 'isSpecies', altResult: '(true as ?isSpecies)', altVariable: 'isSpecies', endpoint: 's',
					restrictions: ['VALUES ?o { <http://ex.org/def/Species> }'] },
				{ label: 'isSpeciesBool', altResult: '(true as ?isSpecies)', altVariable: 'isSpecies', endpoint: 's',
					restrictions: ['VALUES ?o { <http://ex.org/def/Species> }'], transforms: [{ operation: 'map', mappings: { 1: true } }] }] }],
			queryTemplates: [] };
		const r = await request(srv, 'PUT', '/apis/tipos', { auth: 'root:changeme', json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const g = await request(srv, 'GET', '/apis/tipos/resource?' + qs({ id: 'Species', iri: 'http://ex.org/t/Species23' }), { auth: 'root:changeme' });
		assert.equal(g.status, 200, JSON.stringify(g.data));
		assert.equal(g.data.isSpecies, 1);
		assert.equal(g.data.isSpeciesBool, true);
	});
});
