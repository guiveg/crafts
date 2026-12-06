// Pruebas de la fase 2: esquema 3, secretos, plantillas SQL completas, extractores generalizados,
// ficheros declarados, datasets compartidos, opciones de API y OpenAPI por API
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startMockSparql, startCrafts, request, qs, USERS } = require('./helpers');

const ROOT = 'root:changeme';
const ALICE = 'alice:a:b:c';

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

const readJson = file => JSON.parse(fs.readFileSync(path.join(server.dir, file), 'utf8'));

describe('secretos', () => {
	test('las credenciales de una configuración antigua pasan a un secreto del dueño', async () => {
		const api = { apiId: 'consecreto', versionCode: 1,
			endpoints: [{ id: 's', sparqlURI: mock.url, authInfo: { user: 'lector', password: 'muy-secreta', type: 'digest' },
				sparqlUpdate: { sparqlURI: mock.url, authInfo: { user: 'escritor', password: 'otra-secreta', type: 'digest' } } }],
			model: [], queryTemplates: [] };
		const r = await request(server, 'PUT', '/apis/consecreto', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const conf = (await request(server, 'GET', '/apis/consecreto', { auth: ROOT })).data;
		assert.equal(conf.schemaVersion, 3);
		assert.deepEqual(conf.endpoints[0].auth, { secret: 'consecreto-s' });
		assert.deepEqual(conf.endpoints[0].sparqlUpdate.auth, { secret: 'consecreto-s-update' });
		for (const text of [JSON.stringify(conf), fs.readFileSync(path.join(server.dir, 'apis', 'consecreto.json'), 'utf8')])
			assert.doesNotMatch(text, /muy-secreta|otra-secreta/);
		assert.equal(readJson('data/secrets.json')['consecreto-s'].password, 'muy-secreta');
		const list = await request(server, 'GET', '/secrets', { auth: ROOT });
		assert.equal(list.status, 200, JSON.stringify(list.data));
		assert.doesNotMatch(JSON.stringify(list.data), /muy-secreta/);
		assert.deepEqual(list.data.find(s => s.name === 'consecreto-s').usedBy, ['consecreto']);
	});
	test('sólo root gestiona secretos y cada usuario usa sólo los suyos', async () => {
		assert.equal((await request(server, 'GET', '/secrets', { auth: ALICE })).status, 403);
		assert.equal((await request(server, 'PUT', '/secrets/compartido', { auth: ALICE, json: { user: 'u', password: 'p' } })).status, 403);
		assert.equal((await request(server, 'PUT', '/secrets/compartido', { auth: ROOT, json: { user: 'u', password: 'p' } })).status, 201);
		const api = { schemaVersion: 3, apiId: 'aliceauth', versionCode: 1,
			endpoints: [{ id: 's', type: 'sparql', sparqlURI: 'https://example.org/sparql', auth: { secret: 'compartido' } }],
			model: [], queryTemplates: [] };
		const denied = await request(server, 'PUT', '/apis/aliceauth', { auth: ALICE, json: api });
		assert.equal(denied.status, 400);
		assert.match(denied.data.message, /cannot be used by "alice"/);
		assert.equal((await request(server, 'PUT', '/secrets/compartido', { auth: ROOT, json: { user: 'u', password: 'p', users: ['nadie'] } })).status, 400);
		assert.equal((await request(server, 'DELETE', '/secrets/consecreto-s', { auth: ROOT })).status, 409);
		assert.equal((await request(server, 'DELETE', '/secrets/compartido', { auth: ROOT })).status, 200);
	});
});

describe('plantillas SQL completas', () => {
	before(async () => {
		const api = { schemaVersion: 3, apiId: 'sql', versionCode: 1,
			endpoints: [{ id: 'f', type: 'files' }], model: [],
			queryTemplates: [
				{ id: 'join', endpoint: 'f', description: 'parcelas con su provincia',
					template: 'SELECT p.id AS id, v.nombre AS provincia, p.area AS area FROM parcelas p JOIN provincias v ON p.prov = v.prov ' +
						'WHERE p.area >= $min {{#prov}}AND v.nombre = $prov {{/prov}}ORDER BY p.id LIMIT $limit',
					variables: [{ label: 'id', type: 'string' }, { label: 'provincia', type: 'string' }, { label: 'area', type: 'number' }],
					parameters: [
						{ label: 'min', type: 'number', default: 0, min: 0 },
						{ label: 'prov', type: 'string', optional: true },
						{ label: 'limit', type: 'integer', default: 10, min: 1, max: 100 }
					] }
			] };
		const r = await request(server, 'PUT', '/apis/sql', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		await request(server, 'PUT', '/apis/sql/f/files/parcelas', { auth: ROOT, body: 'id,prov,area\na1,47,3.5\na2,47,10\na3,5,7\n', contentType: 'text/csv' });
		await request(server, 'PUT', '/apis/sql/f/files/provincias', { auth: ROOT, body: "prov,nombre\n47,Valladolid\n5,Ávila\n", contentType: 'text/csv' });
	});
	test('JOIN entre ficheros con parámetros enlazados y valores por defecto', async () => {
		const all = await request(server, 'GET', '/apis/sql/query?id=join', { auth: ROOT });
		assert.equal(all.status, 200, JSON.stringify(all.data));
		assert.deepEqual(all.data.results.bindings.map(b => b.id.value), ['a1', 'a2', 'a3']);
		const some = await request(server, 'GET', '/apis/sql/query?' + qs({ id: 'join', prov: 'Valladolid', min: 5 }), { auth: ROOT });
		assert.deepEqual(some.data.results.bindings.map(b => [b.id.value, b.provincia.value]), [['a2', 'Valladolid']]);
	});
	test('un valor con comillas no cambia la consulta', async () => {
		const r = await request(server, 'GET', '/apis/sql/query?' + qs({ id: 'join', prov: "x' OR '1'='1" }), { auth: ROOT });
		assert.equal(r.status, 200);
		assert.equal(r.data.results.bindings.length, 0);
	});
	test('las restricciones de los parámetros se aplican', async () => {
		const r = await request(server, 'GET', '/apis/sql/query?' + qs({ id: 'join', limit: 1000 }), { auth: ROOT });
		assert.equal(r.status, 400);
		assert.match(r.data.message, /greater than 100/);
	});
	test('al publicar se rechazan interpolaciones Mustache y parámetros no declarados', async () => {
		const base = { schemaVersion: 3, apiId: 'sqlmala', versionCode: 1, endpoints: [{ id: 'f', type: 'files' }], model: [] };
		const variables = [{ label: 'x', type: 'string' }];
		const interp = await request(server, 'PUT', '/apis/sqlmala', { auth: ROOT, json: { ...base,
			queryTemplates: [{ id: 'q', endpoint: 'f', template: "SELECT x FROM t WHERE x = '{{v}}'", variables, parameters: [{ label: 'v', type: 'string' }] }] } });
		assert.equal(interp.status, 400);
		assert.match(interp.data.message, /not allowed in SQL templates/);
		const undeclared = await request(server, 'PUT', '/apis/sqlmala', { auth: ROOT, json: { ...base,
			queryTemplates: [{ id: 'q', endpoint: 'f', template: 'SELECT x FROM t WHERE x = $otro', variables, parameters: [] }] } });
		assert.equal(undeclared.status, 400);
		assert.match(undeclared.data.message, /"\$otro" is not a parameter/);
		const syntax = await request(server, 'PUT', '/apis/sqlmala', { auth: ROOT, json: { ...base,
			queryTemplates: [{ id: 'q', endpoint: 'f', template: 'SELEC x FRM t', variables, parameters: [] }] } });
		assert.equal(syntax.status, 400);
		assert.match(syntax.data.message, /Wrong SQL/);
	});
});

describe('ficheros declarados', () => {
	before(async () => {
		const api = { schemaVersion: 3, apiId: 'decl', versionCode: 1,
			endpoints: [{ id: 'f', type: 'files', files: [
				{ alias: 'parcelas', format: 'csv', columns: { prov: 'VARCHAR', estadillo: 'INTEGER' }, primaryKey: ['prov', 'estadillo'],
					csv: { delimiter: ';' } },
				{ alias: 'puntos', format: 'json', columns: { id: 'VARCHAR', x: 'DOUBLE' } }
			] }],
			model: [{ id: 'Plot', notest: true, extractors: [{
				match: { iriRegex: '^http://ex\\.org/plot/(?<prov>\\d{2})-(?<num>\\d+)$', groups: { num: 'integer' } },
				source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'prov', column: 'prov' }, { input: 'num', column: 'estadillo' }] },
				labels: ['area'], output: [{ column: 'area', label: 'area', datatype: 'xsd:decimal' }] }] }],
			queryTemplates: [] };
		const r = await request(server, 'PUT', '/apis/decl', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
	});
	test('los tipos declarados se respetan al leer ("01" sigue siendo "01")', async () => {
		const csv = 'prov;estadillo;area\n01;7;2.5\n47;7;4\n';
		const r = await request(server, 'PUT', '/apis/decl/f/files/parcelas', { auth: ROOT, body: csv, contentType: 'text/csv' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const a = await request(server, 'GET', '/apis/decl/resources?' + qs([['id', 'Plot'], ['iris', 'http://ex.org/plot/01-7'], ['iris', 'http://ex.org/plot/47-0007']]), { auth: ROOT });
		assert.deepEqual(a.data, [{ iri: 'http://ex.org/plot/01-7', area: 2.5 }, { iri: 'http://ex.org/plot/47-0007', area: 4 }]);
		// sin la declaración, "01" se habría leído como 1 y no encajaría con el grupo "01"
		const one = await request(server, 'GET', '/apis/decl/resource?' + qs({ id: 'Plot', iri: 'http://ex.org/plot/1-7' }), { auth: ROOT });
		assert.deepEqual(one.data, { iri: 'http://ex.org/plot/1-7' }, 'la IRI no encaja con la regex (\\d{2})');
	});
	test('clave primaria repetida o vacía, columnas que faltan, tipos y formato erróneos: 422', async () => {
		const put = (alias, body, contentType = 'text/csv') => request(server, 'PUT', `/apis/decl/f/files/${alias}`, { auth: ROOT, body, contentType });
		const dup = await put('parcelas', 'prov;estadillo;area\n01;7;2.5\n01;7;3\n');
		assert.equal(dup.status, 422);
		assert.match(dup.data.message, /repeated values, e\.g\. 01\/7/);
		assert.equal((await put('parcelas', 'prov;estadillo;area\n;7;2.5\n')).status, 422);
		const missing = await put('parcelas', 'prov;area\n01;2.5\n');
		assert.equal(missing.status, 422);
		assert.match(missing.data.message, /estadillo/);
		const badType = await put('parcelas', 'prov;estadillo;area\n01;siete;2.5\n');
		assert.equal(badType.status, 422);
		assert.doesNotMatch(badType.data.message, /crafts-duckdb/);
		const format = await put('parcelas', '[{"prov": "01", "estadillo": 7}]', 'application/json');
		assert.equal(format.status, 422);
		assert.match(format.data.message, /declared as csv/);
		// el fichero anterior sigue intacto
		const list = await request(server, 'GET', '/apis/decl/f/files', { auth: ROOT });
		assert.equal(list.data.find(f => f.alias === 'parcelas').rowCount, 2);
	});
	test('en JSON los tipos declarados se imponen con CAST', async () => {
		const ok = await request(server, 'PUT', '/apis/decl/f/files/puntos', { auth: ROOT, body: '[{"id": 1, "x": "2.5"}]', contentType: 'application/json' });
		assert.equal(ok.status, 201, JSON.stringify(ok.data));
		const bad = await request(server, 'PUT', '/apis/decl/f/files/puntos', { auth: ROOT, body: '[{"id": 1, "x": "no"}]', contentType: 'application/json' });
		assert.equal(bad.status, 422);
	});
});

describe('datasets compartidos', () => {
	const filesApi = (apiId, dataset) => ({ schemaVersion: 3, apiId, versionCode: 1,
		endpoints: [{ id: 'f', type: 'files', dataset }], model: [],
		queryTemplates: [{ id: 'todo', endpoint: 'f', template: 'SELECT n FROM nums ORDER BY n', variables: [{ label: 'n', type: 'integer' }], parameters: [] }] });
	test('dos APIs del mismo dueño ven los mismos ficheros; el espacio cuenta una vez', async () => {
		assert.equal((await request(server, 'PUT', '/apis/ds1', { auth: ALICE, json: filesApi('ds1', 'comun') })).status, 201);
		assert.equal((await request(server, 'PUT', '/apis/ds2', { auth: ALICE, json: filesApi('ds2', 'comun') })).status, 201);
		assert.equal((await request(server, 'PUT', '/apis/ds1/f/files/nums', { auth: ALICE, body: 'n\n1\n2\n', contentType: 'text/csv' })).status, 201);
		const q1 = await request(server, 'GET', '/apis/ds2/query?id=todo', { auth: ALICE });
		assert.deepEqual(q1.data.results.bindings.map(b => b.n.value), ['1', '2']);
		// la caché de ds2 se limpia al cambiar el fichero desde ds1
		assert.equal((await request(server, 'PUT', '/apis/ds1/f/files/nums', { auth: ALICE, body: 'n\n3\n', contentType: 'text/csv' })).status, 200);
		const q2 = await request(server, 'GET', '/apis/ds2/query?id=todo', { auth: ALICE });
		assert.deepEqual(q2.data.results.bindings.map(b => b.n.value), ['3']);
	});
	test('un dataset con el mismo nombre de otro dueño es otro dataset', async () => {
		assert.equal((await request(server, 'PUT', '/apis/dsroot', { auth: ROOT, json: filesApi('dsroot', 'comun') })).status, 201);
		const list = await request(server, 'GET', '/apis/dsroot/f/files', { auth: ROOT });
		assert.deepEqual(list.data, []);
	});
	test('el dataset se borra cuando ya no lo usa ninguna API', async () => {
		const file = path.join(server.dir, 'duckdb', 'datasets', 'alice', 'comun.duckdb');
		assert.ok(fs.existsSync(file));
		assert.equal((await request(server, 'DELETE', '/apis/ds1', { auth: ALICE })).status, 200);
		assert.ok(fs.existsSync(file), 'ds2 todavía lo usa');
		const q = await request(server, 'GET', '/apis/ds2/query?id=todo', { auth: ALICE });
		assert.deepEqual(q.data.results.bindings.map(b => b.n.value), ['3']);
		assert.equal((await request(server, 'DELETE', '/apis/ds2', { auth: ALICE })).status, 200);
		assert.equal(fs.existsSync(file), false);
	});
});

describe('opciones de API', () => {
	test('maxIris por API y elementos de sólo lectura', async () => {
		const api = { schemaVersion: 3, apiId: 'opciones', versionCode: 1, options: { maxIris: 2 },
			endpoints: [{ id: 's', type: 'sparql', sparqlURI: mock.url, sparqlUpdate: { sparqlURI: mock.url } }],
			model: [{ id: 'Thing', writable: false, props: [{ label: 'name', endpoint: 's', proptype: 'datatype', propiri: 'http://ex.org/name' }] }],
			queryTemplates: [] };
		assert.equal((await request(server, 'PUT', '/apis/opciones', { auth: ROOT, json: api })).status, 201);
		const iris = n => Array.from({ length: n }, (_, i) => ['iris', `http://ex.org/t${i}`]);
		assert.equal((await request(server, 'GET', '/apis/opciones/resources?' + qs([['id', 'Thing'], ...iris(2)]), { auth: ROOT })).status, 200);
		const many = await request(server, 'GET', '/apis/opciones/resources?' + qs([['id', 'Thing'], ...iris(3)]), { auth: ROOT });
		assert.equal(many.status, 400);
		assert.match(many.data.message, /max\. 2/);
		const put = await request(server, 'PUT', '/apis/opciones/resource?' + qs({ id: 'Thing', iri: 'http://ex.org/t1' }), { auth: ROOT, json: { iri: 'http://ex.org/t1', name: 'x' } });
		assert.equal(put.status, 405);
		assert.equal((await request(server, 'DELETE', '/apis/opciones/resource?' + qs({ id: 'Thing', iri: 'http://ex.org/t1' }), { auth: ROOT })).status, 405);
	});
});
