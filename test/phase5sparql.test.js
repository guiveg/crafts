// Pruebas de la fase 5, paso 3 (dic-26): reglas de escritura en elementos SPARQL (dueño, fechas, bloqueo, roles de
// una etiqueta del recurso del usuario y recursos embebidos), contra Oxigraph y con un emisor de JWT de pruebas
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { startCrafts, request, qs, USERS } = require('./helpers');
const { skip, startOxigraph } = require('./oxigraphServer');

const ROOT = 'root:changeme';
const ISSUER = 'https://issuer.test';
const AUDIENCE = 'app-123';
const EX = 'http://ex.org/';
const G = 'http://ex.org/graph/trees';
const USER = `${EX}user/{subject}`;
const DC = 'http://purl.org/dc/terms/';

const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
function sign(sub) {
	const now = Math.floor(Date.now() / 1000);
	const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url');
	const p = Buffer.from(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub, iat: now, exp: now + 600 })).toString('base64url');
	const signature = crypto.sign('sha256', Buffer.from(`${h}.${p}`), rsa.privateKey);
	return `${h}.${p}.${signature.toString('base64url')}`;
}
const as = sub => ({ headers: { Authorization: `Bearer ${sign(sub)}` } });

const write = extra => ({ auth: { issuer: 'test', audience: AUDIENCE }, owner: { label: 'creator', iriTemplate: USER }, ...extra });
const api = sparql => ({
	schemaVersion: 3, apiId: 'trees', versionCode: 1,
	endpoints: [{ id: 's', type: 'sparql', sparqlURI: `${sparql}/sparql`, graphURI: G, sparqlUpdate: { sparqlURI: `${sparql}/update` } }],
	model: [
		{ id: 'Person', notest: true, props: [
			{ label: 'nick', propiri: EX + 'nick', proptype: 'datatype', endpoint: 's' },
			{ label: 'isModerator', propiri: EX + 'isModerator', proptype: 'datatype', endpoint: 's' },
			{ label: 'banned', propiri: EX + 'banned', proptype: 'datatype', endpoint: 's' }
		] },
		{ id: 'Tree', notest: true,
			write: write({
				generated: { created: 'createdAt', modified: 'modifiedAt' },
				rules: { create: [ 'user' ], replace: [ 'owner', 'moderator' ], update: [ 'user' ], delete: [ 'owner', 'moderator' ] },
				roles: { moderator: { element: 'Person', label: 'isModerator' } },
				blocked: { element: 'Person', label: 'banned' }
			}),
			props: [
				{ label: 'name', propiri: EX + 'name', proptype: 'datatype', endpoint: 's' },
				{ label: 'creator', propiri: DC + 'creator', proptype: 'object', targetId: 'Person', embed: true, endpoint: 's' },
				{ label: 'created', propiri: DC + 'created', proptype: 'datatype', endpoint: 's' },
				{ label: 'modified', propiri: DC + 'modified', proptype: 'datatype', endpoint: 's' },
				{ label: 'notes', propiri: EX + 'hasNote', proptype: 'object', targetId: 'Note', embed: true, endpoint: 's' }
			] },
		{ id: 'Note', notest: true,
			write: write({
				generated: { created: 'createdAt' },
				rules: { create: [ 'user' ], replace: [ 'owner' ], update: [ 'owner' ], delete: [ 'owner' ] }
			}),
			props: [
				{ label: 'text', propiri: EX + 'text', proptype: 'datatype', endpoint: 's' },
				{ label: 'creator', propiri: DC + 'creator', proptype: 'object', endpoint: 's' },
				{ label: 'created', propiri: DC + 'created', proptype: 'datatype', endpoint: 's' }
			] },
		{ id: 'Log', notest: true, write: { operations: [ 'create', 'delete' ], maxBodyBytes: 200 },
			props: [ { label: 'text', propiri: EX + 'logText', proptype: 'datatype', endpoint: 's' } ] }
	],
	queryTemplates: []
});

describe('reglas de escritura en elementos SPARQL', { skip }, () => {
	let oxi, issuer, server, me;
	before(async () => {
		oxi = await startOxigraph({ graph: G, prefix: EX });
		issuer = http.createServer((req, res) => {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ keys: [ { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' } ] }));
		});
		await new Promise(resolve => issuer.listen(0, '127.0.0.1', resolve));
		server = await startCrafts({ users: structuredClone(USERS), config: { issuers: { test: { issuer: ISSUER,
			jwksUri: `http://127.0.0.1:${issuer.address().port}/jwks`, algorithms: [ 'RS256' ], jwksMinRefreshS: 0 } } } });
		const r = await request(server, 'PUT', '/apis/trees', { auth: ROOT, json: api(oxi.base) });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		// IRI del recurso de cada usuario
		me = {};
		for (const sub of [ 'alice', 'bob', 'carol', 'dave' ]) {
			const m = await request(server, 'GET', '/apis/trees/me?id=Tree', as(sub));
			assert.equal(m.status, 200, JSON.stringify(m.data));
			me[sub] = USER.replace('{subject}', m.data.subject);
		}
	});
	after(async () => {
		await server?.cleanup();
		await oxi?.close();
		await new Promise(resolve => issuer?.close(resolve));
	});

	const url = (id, iri) => '/apis/trees/resource?' + qs({ id, iri });
	const put = (sub, iri, body, id = 'Tree') => request(server, 'PUT', url(id, iri), { ...(sub ? as(sub) : { auth: ROOT }), json: { iri, ...body } });
	const patch = (sub, iri, ops, id = 'Tree') => request(server, 'PATCH', url(id, iri), { ...(sub ? as(sub) : { auth: ROOT }), json: ops });
	const del = (sub, iri, id) => request(server, 'DELETE', url(id, iri), sub ? as(sub) : { auth: ROOT });
	const get = (iri, id = 'Tree') => request(server, 'GET', url(id, iri), { auth: ROOT }).then(r => r.data);
	const T1 = EX + 'tree/1';
	const list = v => v == null ? [] : Array.isArray(v) ? v : [ v ];
	const refs = v => list(v).map(x => typeof x === 'object' ? x.iri : x).sort();

	test('al publicar se comprueban dueño, fechas, roles y bloqueo', async () => {
		const bad = api(oxi.base);
		bad.apiId = 'trees2';
		bad.model[1].write.owner = { label: 'creator' };
		bad.model[1].write.generated.name = 'createdAt';
		bad.model[1].write.roles.moderator = { element: 'Nadie', label: 'x' };
		const r = await request(server, 'PUT', '/apis/trees2', { auth: ROOT, json: bad });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.match(r.data.message, /needs "iriTemplate"/);
		assert.match(r.data.message, /Nadie/);
	});

	test('un usuario crea: el dueño es él y las fechas las pone el servidor; no puede fijar otro dueño', async () => {
		const r = await put('alice', T1, { name: 'roble', created: '1999-01-01T00:00:00.000Z' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const tree = await get(T1);
		assert.equal(refs(tree.creator)[0], me.alice);
		assert.notEqual(tree.created, '1999-01-01T00:00:00.000Z');
		assert.equal(tree.created, tree.modified);
		const other = await put('alice', EX + 'tree/x', { name: 'x', creator: me.bob });
		assert.equal(other.status, 400, JSON.stringify(other.data));
		assert.match(other.data.message, /"creator" is set by the server/);
	});

	test('otro usuario añade una anotación (es suya), pero no reemplaza el árbol ni cambia su dueño', async () => {
		const tree0 = await get(T1);
		await new Promise(resolve => setTimeout(resolve, 5));
		const r = await patch('bob', T1, [{ op: 'add', path: '/notes', value: { iri: EX + 'note/b1', text: 'de bob', creator: me.alice } }]);
		assert.equal(r.status, 400, JSON.stringify(r.data)); // el dueño de la anotación no lo fija el cliente
		const ok = await patch('bob', T1, [{ op: 'add', path: '/notes', value: { iri: EX + 'note/b1', text: 'de bob' } }]);
		assert.equal(ok.status, 200, JSON.stringify(ok.data));
		const note = await get(EX + 'note/b1', 'Note');
		assert.equal(note.text, 'de bob');
		assert.equal(note.creator, me.bob);
		const tree = await get(T1);
		assert.equal(tree.created, tree0.created);
		assert.notEqual(tree.modified, tree0.modified);
		assert.equal((await put('bob', T1, { name: 'mío' })).status, 403);
		assert.equal((await patch('bob', T1, [{ op: 'replace', path: '/creator', value: me.bob }])).status, 400);
		assert.equal((await patch('bob', T1, [{ op: 'replace', path: '/modified', value: '2000-01-01T00:00:00.000Z' }])).status, 400);
	});

	test('quien no es dueño ni de la anotación ni del árbol no la quita ni la cambia; enlazarla no toca sus datos', async () => {
		assert.equal((await patch('carol', T1, [{ op: 'remove', path: '/notes' }])).status, 403);
		// reemplazar la lista con la misma anotación no la quita: sólo se enlaza, sin tocar sus datos
		assert.equal((await patch('carol', T1, [{ op: 'replace', path: '/notes', value: { iri: EX + 'note/b1', text: 'cambiada' } }])).status, 200);
		assert.equal((await get(EX + 'note/b1', 'Note')).text, 'de bob');
		assert.equal((await patch('carol', T1, [{ op: 'replace', path: '/notes', value: [] }])).status, 403);
		const r = await patch('carol', T1, [{ op: 'add', path: '/notes/-', value: { iri: EX + 'note/b1', text: 'cambiada' } }]);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal((await get(EX + 'note/b1', 'Note')).text, 'de bob');
		assert.equal((await patch('carol', EX + 'note/b1', [{ op: 'replace', path: '/text', value: 'x' }], 'Note')).status, 403);
		// reenviar la lista con lo que ya había no es quitar nada
		const notes = (await get(T1)).notes;
		const again = await patch('carol', T1, [{ op: 'replace', path: '/notes', value: notes }]);
		assert.equal(again.status, 200, JSON.stringify(again.data));
		assert.equal((await get(EX + 'note/b1', 'Note')).text, 'de bob');
	});

	test('el dueño del árbol controla sus anotaciones: las cambia, las quita y las borra', async () => {
		let r = await patch('alice', T1, [{ op: 'add', path: '/notes/-', value: { iri: EX + 'note/b1', text: 'corregida por alice' } }]);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		const note = await get(EX + 'note/b1', 'Note');
		assert.equal(note.text, 'corregida por alice');
		assert.equal(note.creator, me.bob, 'el dueño de la anotación no cambia');
		r = await patch('alice', EX + 'note/b1', [{ op: 'replace', path: '/text', value: 'otra vez' }], 'Note');
		assert.equal(r.status, 200, JSON.stringify(r.data));
		// una anotación de bob en el árbol, que alice quita de la lista
		await patch('bob', T1, [{ op: 'add', path: '/notes/-', value: { iri: EX + 'note/b2', text: 'segunda' } }]);
		const notes = refs((await get(T1)).notes);
		assert.deepEqual(notes, [ EX + 'note/b1', EX + 'note/b2' ]);
		const tree = await get(T1);
		const i = list(tree.notes).map(x => typeof x === 'object' ? x.iri : x).indexOf(EX + 'note/b2');
		r = await patch('alice', T1, [{ op: 'remove', path: `/notes/${i}` }]);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(refs((await get(T1)).notes), [ EX + 'note/b1' ]);
		// y borra directamente la b1 de bob: se quita también su enlace desde el árbol
		r = await del('alice', EX + 'note/b1', 'Note');
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(refs((await get(T1)).notes), []);
		assert.deepEqual(oxi.triples(EX + 'note/b1', G), []);
	});

	test('el creador de una anotación la borra; otro usuario no, y tampoco sabe si existe', async () => {
		await patch('bob', T1, [{ op: 'add', path: '/notes', value: { iri: EX + 'note/b3', text: 'tercera' } }]);
		assert.equal((await del('carol', EX + 'note/b3', 'Note')).status, 403);
		const r = await del('bob', EX + 'note/b3', 'Note');
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(oxi.triples(T1, G).filter(t => t.includes('hasNote')), []);
		assert.deepEqual(refs((await get(T1)).notes), []);
		assert.equal((await del('bob', EX + 'note/nada', 'Note')).status, 403);
	});

	test('un moderador (etiqueta de su recurso) reemplaza el árbol de otro, que sigue siendo de su dueño', async () => {
		oxi.load(`<${me.carol}> <${EX}isModerator> true .`);
		const m = await request(server, 'GET', '/apis/trees/me?id=Tree', as('carol'));
		assert.deepEqual(m.data.roles, [ 'moderator' ]);
		const r = await put('carol', T1, { name: 'roble moderado' });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		const tree = await get(T1);
		assert.equal(tree.name, 'roble moderado');
		assert.equal(refs(tree.creator)[0], me.alice);
	});

	test('un usuario bloqueado no escribe', async () => {
		oxi.load(`<${me.dave}> <${EX}banned> true .`);
		const r = await put('dave', EX + 'tree/d', { name: 'de dave' });
		assert.equal(r.status, 403, JSON.stringify(r.data));
		assert.match(r.data.message, /cannot write/);
		assert.deepEqual(oxi.triples(EX + 'tree/d', G), []);
	});

	test('la administración fija el dueño que quiera; las fechas, el servidor', async () => {
		const iri = EX + 'tree/admin';
		const r = await put(null, iri, { name: 'migrado', creator: me.bob });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const tree = await get(iri);
		assert.equal(refs(tree.creator)[0], me.bob);
		assert.ok(tree.created != null && tree.modified != null);
	});

	test('operaciones y tamaño del cuerpo, también sin reglas (sólo administración)', async () => {
		const iri = EX + 'log/1';
		assert.equal((await put(null, iri, { text: 'x'.repeat(300) }, 'Log')).status, 413);
		assert.equal((await put(null, iri, { text: 'uno' }, 'Log')).status, 201);
		assert.equal((await put(null, iri, { text: 'dos' }, 'Log')).status, 405);
		assert.equal((await patch(null, iri, [{ op: 'replace', path: '/text', value: 'dos' }], 'Log')).status, 405);
		assert.equal((await put('alice', EX + 'log/2', { text: 'uno' }, 'Log')).status, 401);
		assert.equal((await del(null, iri, 'Log')).status, 200);
	});

	test('sin token, 401', async () => {
		const r = await request(server, 'PUT', url('Tree', EX + 'tree/z'), { json: { iri: EX + 'tree/z', name: 'z' } });
		assert.equal(r.status, 401, JSON.stringify(r.data));
	});
});
