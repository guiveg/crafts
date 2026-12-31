// Pruebas de las versiones de las APIs (dic-26): cada publicación se guarda, se listan, se leen y se vuelve a una
// (POST /apis/{apiId}/versions/{version}/restore), sólo las "keep" más recientes, y se borran con la API
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startCrafts, request, USERS } = require('./helpers');

const ROOT = 'root:changeme';
const ALICE = 'alice:a:b:c';
const BOB = 'bob:secreto';

const conf = (versionCode, label = 'area') => ({ schemaVersion: 3, apiId: 'av', versionCode,
	endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'parcelas', format: 'csv', columns: { id: 'VARCHAR', area: 'DOUBLE' }, primaryKey: ['id'] }] }],
	model: [{ id: 'Plot', notest: true, extractors: [{
		match: { iriRegex: '^http://ex\\.org/p/(?<id>[a-z0-9]+)$' },
		source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'id', column: 'id' }] },
		labels: [label], output: [{ column: 'area', label }] }] }],
	queryTemplates: [] });

describe('versiones de una API', () => {
	let server;
	const put = json => request(server, 'PUT', '/apis/av', { auth: ALICE, json });
	const versions = (auth = ALICE) => request(server, 'GET', '/apis/av/versions', { auth });
	const dir = () => path.join(server.dir, 'apis', '.versions', 'av');
	before(async () => {
		server = await startCrafts({ users: structuredClone(USERS), config: { apiVersions: { keep: 3 } } });
	});
	after(async () => await server?.cleanup());

	test('cada publicación es una versión; la misma configuración no añade otra', async () => {
		let r = await put(conf(1));
		assert.equal(r.status, 201, JSON.stringify(r.data));
		assert.equal(r.data.version, 1);
		r = await put(conf(1));
		assert.equal(r.status, 200);
		assert.equal(r.data.version, 1);
		r = await put(conf(2, 'superficie'));
		assert.equal(r.data.version, 2);
		const list = (await versions()).data;
		assert.deepEqual(list.map(v => [v.version, v.versionCode, v.savedBy, v.current ?? false]),
			[[2, 2, 'alice', true], [1, 1, 'alice', false]]);
		assert.ok(list.every(v => !Number.isNaN(Date.parse(v.savedAt))));
		assert.equal('config' in list[0], false);
	});

	test('se lee una versión, y sólo su dueño y root', async () => {
		const r = await request(server, 'GET', '/apis/av/versions/1', { auth: ALICE });
		assert.equal(r.status, 200);
		assert.deepEqual(r.data.config, conf(1));
		assert.equal((await request(server, 'GET', '/apis/av/versions/9', { auth: ALICE })).status, 404);
		assert.equal((await request(server, 'GET', '/apis/av/versions/uno', { auth: ALICE })).status, 400);
		assert.equal((await versions(BOB)).status, 403);
		assert.equal((await versions(ROOT)).status, 200);
		assert.equal((await request(server, 'POST', '/apis/av/versions/1/restore', { auth: BOB })).status, 403);
	});

	test('volver a una versión la publica otra vez, como la más reciente', async () => {
		const r = await request(server, 'POST', '/apis/av/versions/1/restore', { auth: ALICE });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data.restoredFrom, 1);
		assert.equal(r.data.version, 3);
		assert.deepEqual((await request(server, 'GET', '/apis/av', { auth: ALICE })).data, conf(1));
		const list = (await versions()).data;
		assert.deepEqual(list.map(v => [v.version, v.current ?? false]), [[3, true], [2, false], [1, false]]);
		assert.equal((await request(server, 'POST', '/apis/av/versions/9/restore', { auth: ALICE })).status, 404);
	});

	test('sólo se guardan las "keep" más recientes', async () => {
		const r = await put(conf(4, 'otra'));
		assert.equal(r.data.version, 4);
		assert.deepEqual((await versions()).data.map(v => v.version), [4, 3, 2]);
		assert.equal((await request(server, 'GET', '/apis/av/versions/1', { auth: ALICE })).status, 404);
	});

	test('una API sin versiones guarda la que había al volver a publicarla', async () => {
		fs.rmSync(dir(), { recursive: true, force: true });
		const r = await put(conf(5));
		assert.equal(r.data.version, 2);
		const list = (await versions()).data;
		assert.deepEqual(list.map(v => [v.version, v.versionCode, v.savedBy]), [[2, 5, 'alice'], [1, 4, null]]);
		assert.deepEqual((await request(server, 'GET', '/apis/av/versions/1', { auth: ALICE })).data.config, conf(4, 'otra'));
	});

	test('una versión que ya no es válida no se publica', async () => {
		const bad = conf(6);
		bad.endpoints.push({ id: 'c', type: 'crafts', api: 'noexiste' });
		fs.writeFileSync(path.join(dir(), '000099.json'), JSON.stringify({ version: 99, savedAt: null, savedBy: null, versionCode: 6, config: bad }));
		const r = await request(server, 'POST', '/apis/av/versions/99/restore', { auth: ALICE });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.match(r.data.message, /does not exist on this server/);
		assert.equal((await request(server, 'GET', '/apis/av', { auth: ALICE })).data.versionCode, 5);
		fs.rmSync(path.join(dir(), '000099.json'));
	});

	test('al borrar la API se borran sus versiones', async () => {
		assert.equal((await request(server, 'DELETE', '/apis/av', { auth: ALICE })).status, 200);
		assert.equal(fs.existsSync(dir()), false);
	});
});
