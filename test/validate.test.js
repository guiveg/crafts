// Pruebas de POST /apis/{apiId}/validate (dic-26): las comprobaciones del PUT sin publicar nada, con lo que cambiaría,
// los endpoints de ficheros que se borrarían y las APIs que usan lo que se quita
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startCrafts, request, USERS } = require('./helpers');

const ROOT = 'root:changeme';
const ALICE = 'alice:a:b:c';
const BOB = 'bob:secreto';

const base = () => ({ schemaVersion: 3, apiId: 'vb', versionCode: 1,
	endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'parcelas', format: 'csv', columns: { id: 'VARCHAR', area: 'DOUBLE' }, primaryKey: ['id'] }] }],
	model: [{ id: 'Plot', notest: true, extractors: [{
		match: { iriRegex: '^http://ex\\.org/p/(?<id>[a-z0-9]+)$' },
		source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'id', column: 'id' }] },
		labels: ['area'], output: [{ column: 'area', label: 'area' }] }] }],
	queryTemplates: [{ id: 'grandes', endpoint: 'f',
		template: "SELECT 'http://ex.org/p/' || id AS plot, area FROM parcelas WHERE area >= {{min}} ORDER BY id",
		variables: [{ label: 'plot', type: 'iri' }, { label: 'area', type: 'number' }],
		parameters: [{ label: 'min', type: 'number', default: 0 }] }] });

const composed = () => ({ schemaVersion: 3, apiId: 'vc', versionCode: 1,
	endpoints: [{ id: 'b', type: 'crafts', api: 'vb' }],
	model: [{ id: 'Copia', source: { endpoint: 'b', element: 'Plot' } }],
	queryTemplates: [{ id: 'todas', calls: [{ endpoint: 'b', query: 'grandes', args: { min: '{{min}}' } }],
		variables: [{ label: 'plot', type: 'iri' }, { label: 'area', type: 'number' }],
		parameters: [{ label: 'min', type: 'number', optional: true }] }] });

describe('POST /apis/{apiId}/validate', () => {
	let server;
	const validate = (apiId, json, auth = ALICE) => request(server, 'POST', `/apis/${apiId}/validate`, { auth, json });
	before(async () => {
		server = await startCrafts({ users: structuredClone(USERS) });
		let r = await request(server, 'PUT', '/apis/vb', { auth: ALICE, json: base() });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/vb/f/files/parcelas', { auth: ALICE, body: Buffer.from('id,area\na1,10\na2,30\n'), contentType: 'text/csv' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/vc', { auth: ALICE, json: composed() });
		assert.equal(r.status, 201, JSON.stringify(r.data));
	});
	after(async () => await server?.cleanup());

	test('una API nueva: válida, sin publicarla', async () => {
		const r = await validate('vnueva', { ...base(), apiId: 'vnueva' });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data.created, true);
		assert.equal('changes' in r.data, false);
		assert.match(r.data.message, /PUT would create API "vnueva"/);
		assert.equal((await request(server, 'GET', '/apis/vnueva', { auth: ROOT })).status, 404);
		const mine = (await request(server, 'GET', '/apis', { auth: ALICE })).data.map(a => a.apiId);
		assert.equal(mine.includes('vnueva'), false);
	});

	test('la misma configuración: nada cambia', async () => {
		const r = await validate('vb', base());
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data.created, false);
		const none = { added: [], removed: [], changed: [] };
		assert.deepEqual(r.data.changes, { endpoints: none, model: none, queryTemplates: none });
		assert.deepEqual(r.data.usedBy, ['vc']);
		assert.equal('warnings' in r.data, false);
	});

	test('lo que cambiaría, lo que se borraría y lo que rompería a otras APIs', async () => {
		const conf = base();
		conf.versionCode = 2;
		conf.model[0].id = 'Parcela'; // quita Plot, que usa vc
		conf.queryTemplates[0].parameters[0].default = 5; // cambia grandes
		conf.queryTemplates.push({ ...conf.queryTemplates[0], id: 'todas' });
		conf.endpoints[0].id = 'g'; // quita el endpoint de ficheros f (y sus ficheros)
		conf.model[0].extractors[0].source.endpoint = 'g';
		for (const q of conf.queryTemplates)
			q.endpoint = 'g';
		const r = await validate('vb', conf);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data.changes.endpoints, { added: ['g'], removed: ['f'], changed: [] });
		assert.deepEqual(r.data.changes.model, { added: ['Parcela'], removed: ['Plot'], changed: [] });
		assert.deepEqual(r.data.changes.queryTemplates, { added: ['todas'], removed: [], changed: ['grandes'] });
		assert.deepEqual(r.data.changes.other, ['versionCode']);
		assert.ok(r.data.warnings.some(w => /files endpoint "f" would be removed/.test(w)), JSON.stringify(r.data.warnings));
		assert.ok(r.data.warnings.some(w => /"vc" uses the element "Plot"/.test(w)), JSON.stringify(r.data.warnings));
		assert.equal(r.data.warnings.some(w => /uses the query/.test(w)), false); // grandes sigue
		// nada se ha publicado ni borrado
		const published = (await request(server, 'GET', '/apis/vb', { auth: ALICE })).data;
		assert.equal(published.versionCode, 1);
		assert.equal(published.model[0].id, 'Plot');
		const token = (await request(server, 'GET', '/users/alice', { auth: ALICE })).data.apis.vb.readToken;
		const rows = await request(server, 'GET', '/apis/vb/query?id=grandes&min=20', { token });
		assert.equal(rows.status, 200, JSON.stringify(rows.data));
		assert.equal(rows.data.results.bindings.length, 1);
	});

	test('una plantilla que usa otra API', async () => {
		const conf = base();
		conf.queryTemplates = [];
		const r = await validate('vb', conf);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data.changes.queryTemplates.removed, ['grandes']);
		assert.ok(r.data.warnings.some(w => /"vc" uses the query "grandes"/.test(w)), JSON.stringify(r.data.warnings));
	});

	test('una configuración no válida: el mismo 400 que el PUT, y no se publica', async () => {
		const conf = base();
		conf.model.push(structuredClone(conf.model[0]));
		const v = await validate('vb', conf);
		assert.equal(v.status, 400);
		assert.match(v.data.message, /Duplicate id "Plot"/);
		const p = await request(server, 'PUT', '/apis/vb', { auth: ALICE, json: conf });
		assert.equal(p.status, 400);
		assert.equal(v.data.message, p.data.message);
		const wrongId = await validate('vb', { ...base(), apiId: 'otra' });
		assert.equal(wrongId.status, 400);
		assert.match(wrongId.data.message, /wrong apiId/);
	});

	test('sólo su dueño y root; sin usuario, 401', async () => {
		assert.equal((await validate('vb', base(), BOB)).status, 403);
		assert.equal((await validate('vb', base(), ROOT)).status, 200);
		const anon = await fetch(`${server.base}/apis/vb/validate`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(base()) });
		assert.equal(anon.status, 401);
	});

	test('una configuración con credenciales dentro no se valida ni guarda secretos', async () => {
		const before = (await request(server, 'GET', '/users/alice/secrets', { auth: ALICE })).data;
		const conf = { apiId: 'vsecreto', versionCode: 1,
			endpoints: [{ id: 's', sparqlURI: 'http://127.0.0.1:9/sparql', authInfo: { user: 'u', password: 'nada', type: 'digest' } }],
			model: [], queryTemplates: [] };
		const r = await validate('vsecreto', conf);
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.match(r.data.message, /credentials inside \(authInfo/);
		assert.doesNotMatch(JSON.stringify(r.data), /nada/);
		const after = (await request(server, 'GET', '/users/alice/secrets', { auth: ALICE })).data;
		assert.deepEqual(after, before);
	});
});
