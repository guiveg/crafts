// dic-26: cabecera Last-Modified de GET /apis/:apiId (configuración, ficheros y APIs que compone)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startCrafts, request, USERS } = require('./helpers');

const ROOT = 'root:changeme';
let server;

before(async () => {
	server = await startCrafts({ users: structuredClone(USERS) });
});
after(async () => {
	await server?.cleanup();
});

const put = (path, json) => request(server, 'PUT', path, { auth: ROOT, json });
const get = path => request(server, 'GET', path, { auth: ROOT });
const upload = (alias, csv) => request(server, 'PUT', `/apis/lmbase/f/files/${alias}`, { auth: ROOT, body: csv, contentType: 'text/csv' });
const del = alias => request(server, 'DELETE', `/apis/lmbase/f/files/${alias}`, { auth: ROOT });
// Last-Modified tiene resolución de segundos
const esperar = () => new Promise(resolve => setTimeout(resolve, 1100));
const fecha = res => Date.parse(res.headers.get('last-modified'));

const baseApi = () => ({ schemaVersion: 3, apiId: 'lmbase', versionCode: 1,
	endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'parcelas', format: 'csv', columns: { id: 'VARCHAR', area: 'DOUBLE' }, primaryKey: ['id'] }] }],
	model: [{ id: 'Plot', notest: true, extractors: [{
		match: { iriRegex: '^http://ex\\.org/p/(?<id>[a-z0-9]+)$' },
		source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'id', column: 'id' }] },
		labels: ['area'], output: [{ column: 'area', label: 'area', datatype: 'xsd:decimal' }] }] }],
	queryTemplates: [] });
const compApi = () => ({ schemaVersion: 3, apiId: 'lmcomp', versionCode: 1,
	endpoints: [{ id: 'b', type: 'crafts', api: 'lmbase' }],
	model: [{ id: 'Copia', notest: true, source: { endpoint: 'b', element: 'Plot' } }],
	queryTemplates: [] });

describe('Last-Modified de las APIs', () => {
	test('avanza con la configuración, los ficheros y las APIs que compone', async () => {
		assert.equal((await put('/apis/lmbase', baseApi())).status, 201);
		const r0 = await get('/apis/lmbase');
		assert.equal(r0.status, 200);
		assert.equal(r0.headers.get('cache-control'), 'no-cache');
		const f0 = fecha(r0);
		assert.ok(f0 > 0, 'sin Last-Modified');

		await esperar();
		assert.equal((await put('/apis/lmcomp', compApi())).status, 201);
		const c0 = fecha(await get('/apis/lmcomp'));
		assert.ok(c0 > f0, 'la compuesta toma su propia configuración');

		// subir un fichero al componente hace avanzar la compuesta
		await esperar();
		assert.equal((await upload('parcelas', 'id,area\na,2.5\nb,10\n')).status, 201);
		const f1 = fecha(await get('/apis/lmbase'));
		const c1 = fecha(await get('/apis/lmcomp'));
		assert.ok(f1 > c0, 'el fichero hace avanzar el componente');
		assert.equal(c1, f1, 'la compuesta toma la fecha del componente');

		// borrar el fichero no la hace retroceder
		await esperar();
		assert.equal((await del('parcelas')).status, 200);
		const f2 = fecha(await get('/apis/lmbase'));
		assert.ok(f2 > f1, 'el borrado hace avanzar la fecha');
		assert.equal(fecha(await get('/apis/lmcomp')), f2);

		// republicar el componente
		await esperar();
		assert.equal((await put('/apis/lmbase', baseApi())).status, 200);
		assert.ok(fecha(await get('/apis/lmcomp')) > f2);
	});
});
