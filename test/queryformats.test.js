// Pruebas de format=csv, ndjson y parquet en /query (dic-26): sobre ficheros, el fichero que escribe DuckDB, en flujo
// y sin el máximo de filas del JSON; las demás plantillas ("calls" aquí), convertidas desde sus resultados
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DuckDBInstance } = require('@duckdb/node-api');
const { startCrafts, request, USERS } = require('./helpers');

const ALICE = 'alice:a:b:c';

const filesApi = () => ({ schemaVersion: 3, apiId: 'qf', versionCode: 1,
	endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'parcelas', format: 'csv',
		columns: { id: 'VARCHAR', area: 'DOUBLE', nombre: 'VARCHAR' }, primaryKey: ['id'] }] }],
	model: [],
	queryTemplates: [
		{ id: 'grandes', endpoint: 'f',
			template: "SELECT 'http://ex.org/p/' || id AS plot, area, nombre FROM parcelas WHERE area >= {{min}} ORDER BY id -- final",
			variables: [{ label: 'plot', type: 'iri' }, { label: 'area', type: 'number' }, { label: 'nombre', type: 'string' }],
			parameters: [{ label: 'min', type: 'number', default: 0 }] },
		{ id: 'conformato', endpoint: 'f', template: 'SELECT id FROM parcelas WHERE nombre = {{format}} ORDER BY id',
			variables: [{ label: 'id', type: 'string' }], parameters: [{ label: 'format', type: 'string' }] }
	] });
const composed = () => ({ schemaVersion: 3, apiId: 'qc', versionCode: 1,
	endpoints: [{ id: 'b', type: 'crafts', api: 'qf' }], model: [],
	queryTemplates: [{ id: 'todas', calls: [{ endpoint: 'b', query: 'grandes', args: { min: '{{min}}' } }],
		variables: [{ label: 'plot', type: 'iri' }, { label: 'area', type: 'number' }, { label: 'nombre', type: 'string' }],
		parameters: [{ label: 'min', type: 'number', optional: true }] }] });

describe('/query en CSV, NDJSON y Parquet', () => {
	let server, token, ctoken;
	const get = (apiId, qs, headers = {}) => fetch(`${server.base}/apis/${apiId}/query?${qs}`,
		{ headers: { Authorization: `Bearer ${apiId === 'qf' ? token : ctoken}`, ...headers } });
	before(async () => {
		// máximo de 2 filas en las consultas en JSON
		server = await startCrafts({ users: structuredClone(USERS), config: { defaultQuotas: { maxQueryRows: 2 } } });
		let r = await request(server, 'PUT', '/apis/qf', { auth: ALICE, json: filesApi() });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/qf/f/files/parcelas', { auth: ALICE, contentType: 'text/csv',
			body: Buffer.from('id,area,nombre\na1,10,"Uno, el primero"\na2,30.5,dos\na3,7,"con ""comillas"""\n') });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/qc', { auth: ALICE, json: composed() });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const apis = (await request(server, 'GET', '/users/alice', { auth: ALICE })).data.apis;
		token = apis.qf.readToken;
		ctoken = apis.qc.readToken;
	});
	after(async () => await server?.cleanup());

	test('en JSON sigue el máximo de filas; en CSV no', async () => {
		const json = await get('qf', 'id=grandes');
		assert.equal(json.status, 400);
		assert.match((await json.json()).message, /more than 2 rows/);
		const res = await get('qf', 'id=grandes&format=csv');
		assert.equal(res.status, 200);
		assert.match(res.headers.get('content-type'), /^text\/csv/);
		assert.equal(await res.text(), 'plot,area,nombre\nhttp://ex.org/p/a1,10.0,"Uno, el primero"\nhttp://ex.org/p/a2,30.5,dos\nhttp://ex.org/p/a3,7.0,"con ""comillas"""\n');
	});

	test('NDJSON, con los parámetros y por Accept', async () => {
		let res = await get('qf', 'id=grandes&min=8&format=ndjson');
		assert.equal(res.status, 200);
		assert.match(res.headers.get('content-type'), /^application\/x-ndjson/);
		const rows = (await res.text()).trim().split('\n').map(line => JSON.parse(line));
		assert.deepEqual(rows, [{ plot: 'http://ex.org/p/a1', area: 10, nombre: 'Uno, el primero' }, { plot: 'http://ex.org/p/a2', area: 30.5, nombre: 'dos' }]);
		res = await get('qf', 'id=grandes&min=20', { Accept: 'text/csv' });
		assert.equal(await res.text(), 'plot,area,nombre\nhttp://ex.org/p/a2,30.5,dos\n');
	});

	test('Parquet, como descarga, y sin temporales al terminar', async () => {
		const res = await get('qf', 'id=grandes&format=parquet');
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('content-type'), 'application/vnd.apache.parquet');
		assert.match(res.headers.get('content-disposition'), /attachment; filename="grandes\.parquet"/);
		const bytes = Buffer.from(await res.arrayBuffer());
		assert.equal(bytes.subarray(0, 4).toString(), 'PAR1');
		const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qf-')), 'r.parquet');
		fs.writeFileSync(file, bytes);
		const connection = await (await DuckDBInstance.create(':memory:')).connect();
		const rows = (await connection.runAndReadAll(`SELECT plot, area FROM '${file}' ORDER BY plot`)).getRowObjects();
		assert.deepEqual(rows.map(r => [r.plot, r.area]), [['http://ex.org/p/a1', 10], ['http://ex.org/p/a2', 30.5], ['http://ex.org/p/a3', 7]]);
		connection.closeSync();
		await new Promise(resolve => setTimeout(resolve, 200));
		const left = [];
		const walk = dir => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				if (entry.isDirectory()) {
					if (entry.name.startsWith('query-'))
						left.push(path.join(dir, entry.name));
					walk(path.join(dir, entry.name));
				}
			}
		};
		walk(server.dir);
		assert.deepEqual(left, []);
	});

	test('una plantilla con "calls": CSV y NDJSON desde sus resultados, sin Parquet', async () => {
		let res = await get('qc', 'id=todas&min=8&format=csv');
		assert.equal(res.status, 200, await res.clone().text());
		// las plantillas con "calls" añaden la variable source (el endpoint de cada fila)
		assert.equal(await res.text(), 'plot,area,nombre,source\r\nhttp://ex.org/p/a1,10,"Uno, el primero",b\r\nhttp://ex.org/p/a2,30.5,dos,b\r\n');
		res = await get('qc', 'id=todas&min=8&format=ndjson');
		const rows = (await res.text()).trim().split('\n').map(line => JSON.parse(line));
		assert.deepEqual(rows[1], { plot: 'http://ex.org/p/a2', area: 30.5, nombre: 'dos', source: 'b' });
		res = await get('qc', 'id=todas&format=parquet');
		assert.equal(res.status, 400);
		assert.match((await res.json()).message, /only available for query templates over files endpoints/);
	});

	test('un formato desconocido es un 400; con un parámetro "format" propio, se elige con Accept', async () => {
		assert.equal((await get('qf', 'id=grandes&format=xml')).status, 400);
		let res = await get('qf', 'id=conformato&format=dos');
		assert.equal(res.status, 200);
		assert.deepEqual((await res.json()).results.bindings.map(b => b.id.value), ['a2']);
		res = await get('qf', 'id=conformato&format=dos', { Accept: 'text/csv' });
		assert.equal(await res.text(), 'id\na2\n');
	});

	test('la OpenAPI de la API lo dice', async () => {
		const spec = (await request(server, 'GET', '/apis/qf/openapi.json', { token })).data;
		const params = name => spec.paths[`/query/${name}`].get.parameters.filter(p => p.name === 'format');
		assert.deepEqual(params('grandes')[0].schema.enum, ['json', 'csv', 'ndjson', 'parquet']);
		assert.equal(params('conformato')[0].schema.enum, undefined); // el suyo, un string
		assert.ok(spec.paths['/query/grandes'].get.responses[200].content['application/vnd.apache.parquet']);
		const cspec = (await request(server, 'GET', '/apis/qc/openapi.json', { token: ctoken })).data;
		assert.deepEqual(cspec.paths['/query/todas'].get.parameters.find(p => p.name === 'format').schema.enum, ['json', 'csv', 'ndjson']);
	});
});
