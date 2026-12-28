// Pruebas de la fase 5, paso 2 (dic-26): usuarios finales con JWT, seudónimos y reglas por fila
// Un emisor de pruebas sirve sus claves (JWKS) en local; los tokens se firman aquí con RS256 y ES256
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { startCrafts, request, qs, USERS } = require('./helpers');

const ROOT = 'root:changeme';
const ALICE = 'alice:a:b:c';
const ISSUER = 'https://issuer.test';
const AUDIENCE = 'app-123';

// EMISOR DE PRUEBAS
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const rsa2 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }); // clave que se publica más tarde (rotación)
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }); // clave de nadie
let publishRotated = false;
let jwksRequests = 0;
const jwk = (key, kid) => ({ ...key.publicKey.export({ format: 'jwk' }), kid, use: 'sig' });
function sign({ key = rsa, kid = 'rsa1', alg = 'RS256', claims = {}, header = {} } = {}) {
	const now = Math.floor(Date.now() / 1000);
	const h = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT', ...header })).toString('base64url');
	const p = Buffer.from(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: 'user-1', iat: now, exp: now + 600, ...claims })).toString('base64url');
	const data = Buffer.from(`${h}.${p}`);
	const signature = alg === 'none' ? Buffer.alloc(0)
		: alg.startsWith('ES') ? crypto.sign('sha256', data, { key: key.privateKey, dsaEncoding: 'ieee-p1363' })
		: crypto.sign('sha256', data, key.privateKey);
	return `${h}.${p}.${signature.toString('base64url')}`;
}
const bearer = token => ({ headers: { Authorization: `Bearer ${token}` } });

describe('usuarios finales con JWT', () => {
	let issuer, server, tokens;
	before(async () => {
		issuer = http.createServer((req, res) => {
			jwksRequests++;
			const keys = [ jwk(rsa, 'rsa1'), jwk(ec, 'ec1'), ...(publishRotated ? [ jwk(rsa2, 'rsa2') ] : []) ];
			res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' });
			res.end(JSON.stringify({ keys }));
		});
		await new Promise(resolve => issuer.listen(0, '127.0.0.1', resolve));
		const jwksUri = `http://127.0.0.1:${issuer.address().port}/jwks`;
		server = await startCrafts({ users: structuredClone(USERS),
			config: { issuers: { test: { issuer: ISSUER, jwksUri, algorithms: [ 'RS256', 'ES256' ], jwksMinRefreshS: 0 } } } });
		const api = {
			schemaVersion: 3, apiId: 'notas', versionCode: 1,
			endpoints: [{ id: 'f', type: 'files', files: [
				{ alias: 'notas', format: 'json', writable: true,
					columns: { id: 'VARCHAR', texto: 'VARCHAR', autor: 'VARCHAR', cambia: 'VARCHAR', creada: 'TIMESTAMP' }, primaryKey: ['id'],
					generated: { id: 'uuid', autor: 'subject', cambia: 'modifiedBy', creada: 'createdAt' } },
				{ alias: 'usuarios', format: 'json', writable: true, columns: { usuario: 'VARCHAR', rol: 'VARCHAR' }, primaryKey: ['usuario', 'rol'] }
			] }],
			model: [
				{ id: 'Note', notest: true,
					write: {
						auth: { issuer: 'test', audience: AUDIENCE },
						rules: { create: ['user'], update: ['owner', 'moderator'], delete: ['owner', 'moderator'] },
						roles: { moderator: { file: 'usuarios', subject: 'usuario', role: 'rol' }, editor: { claim: 'groups', values: ['editores'] } },
						rateLimit: { windowMs: 60000, max: 50, per: 'subject' }
					},
					extractors: [{
						match: { iriRegex: '^http://ex\\.org/note/(?<id>[0-9a-f-]{36})$', iriTemplate: 'http://ex.org/note/{{id}}' },
						source: { endpoint: 'f', file: 'notas', join: [{ input: 'id', column: 'id' }] },
						labels: ['text', 'author', 'modifiedBy', 'created'],
						output: [{ column: 'texto', label: 'text' }, { column: 'autor', label: 'author' },
							{ column: 'cambia', label: 'modifiedBy' }, { column: 'creada', label: 'created' }] }] },
				{ id: 'Guest', notest: true,
					write: { auth: { issuer: 'test', audience: AUDIENCE }, rules: { create: ['anyone'], update: ['editor'] },
						roles: { editor: { claim: 'groups', values: ['editores'] } } },
					extractors: [{
						match: { iriRegex: '^http://ex\\.org/guest/(?<id>[0-9a-f-]{36})$', iriTemplate: 'http://ex.org/guest/{{id}}' },
						source: { endpoint: 'f', file: 'notas', join: [{ input: 'id', column: 'id' }] },
						labels: ['text'], output: [{ column: 'texto', label: 'text' }] }] }
			],
			queryTemplates: []
		};
		const r = await request(server, 'PUT', '/apis/notas', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		tokens = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis.notas;
	});
	after(async () => {
		await server?.cleanup();
		await new Promise(resolve => issuer?.close(resolve));
	});

	const post = (token, body, id = 'Note') => request(server, 'POST', '/apis/notas/resource?id=' + id, { ...(token ? bearer(token) : {}), json: body });
	const get = iri => request(server, 'GET', '/apis/notas/resource?' + qs({ id: 'Note', iri }), { auth: ROOT });

	let iri, alicePseudonym;
	test('un usuario crea con su JWT; el creador es su seudónimo, que no se puede fijar', async () => {
		const r = await post(sign(), { text: 'hola' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		iri = r.data.iri;
		const note = (await get(iri)).data;
		assert.equal(note.text, 'hola');
		assert.match(note.author, /^[A-Za-z0-9_-]{22}$/);
		assert.equal(note.author, note.modifiedBy);
		assert.notEqual(note.author, 'user-1');
		alicePseudonym = note.author;
		assert.equal((await post(sign(), { text: 'x', author: 'otro' })).status, 400);
	});
	test('/me da el mismo seudónimo; el seudónimo es estable y distinto para otro usuario', async () => {
		const me = await request(server, 'GET', '/apis/notas/me?id=Note', bearer(sign()));
		assert.equal(me.status, 200, JSON.stringify(me.data));
		assert.deepEqual(me.data, { subject: alicePseudonym, element: 'Note', roles: [] });
		const other = await request(server, 'GET', '/apis/notas/me?id=Note', bearer(sign({ claims: { sub: 'user-2' } })));
		assert.notEqual(other.data.subject, alicePseudonym);
		// con ES256 también
		const es = await request(server, 'GET', '/apis/notas/me?id=Note', bearer(sign({ key: ec, kid: 'ec1', alg: 'ES256' })));
		assert.equal(es.data.subject, alicePseudonym);
	});
	test('el autor cambia y borra lo suyo; otro usuario no (403); sin token, 401', async () => {
		const patch = (token, text) => request(server, 'PATCH', '/apis/notas/resource?' + qs({ id: 'Note', iri }),
			{ ...(token ? bearer(token) : {}), json: [{ op: 'replace', path: '/text', value: text }] });
		assert.equal((await patch(sign({ claims: { sub: 'user-2' } }), 'no')).status, 403);
		assert.equal((await patch(null, 'no')).status, 401);
		const r = await patch(sign(), 'cambiada');
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal((await get(iri)).data.text, 'cambiada');
		assert.equal((await request(server, 'DELETE', '/apis/notas/resource?' + qs({ id: 'Note', iri }), bearer(sign({ claims: { sub: 'user-2' } })))).status, 403);
	});
	test('un moderador (rol de un fichero) cambia lo de otros; modifiedBy es él y el creador no cambia', async () => {
		const mod = sign({ claims: { sub: 'mod-1' } });
		const modSubject = (await request(server, 'GET', '/apis/notas/me?id=Note', bearer(mod))).data.subject;
		// el dueño de la API da de alta el rol
		const w = await request(server, 'PATCH', '/apis/notas/f/files/usuarios', { auth: ROOT, json: { upsert: [{ usuario: modSubject, rol: 'moderator' }] } });
		assert.equal(w.status, 200, JSON.stringify(w.data));
		assert.deepEqual((await request(server, 'GET', '/apis/notas/me?id=Note', bearer(mod))).data.roles, ['moderator']);
		const r = await request(server, 'PATCH', '/apis/notas/resource?' + qs({ id: 'Note', iri }), { ...bearer(mod), json: [{ op: 'replace', path: '/text', value: 'moderada' }] });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		const note = (await get(iri)).data;
		assert.equal(note.author, alicePseudonym);
		assert.equal(note.modifiedBy, modSubject);
		const d = await request(server, 'DELETE', '/apis/notas/resource?' + qs({ id: 'Note', iri }), bearer(mod));
		assert.equal(d.status, 200, JSON.stringify(d.data));
	});
	test('roles de un campo del token, y "anyone" sin token', async () => {
		const r = await post(null, { text: 'anónima' }, 'Guest');
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const patch = token => request(server, 'PATCH', '/apis/notas/resource?' + qs({ id: 'Guest', iri: r.data.iri }),
			{ ...bearer(token), json: [{ op: 'replace', path: '/text', value: 'editada' }] });
		assert.equal((await patch(sign())).status, 403);
		assert.equal((await patch(sign({ claims: { groups: ['editores'] } }))).status, 200);
		// sin regla, sólo administración: borrar no lo puede nadie más
		assert.equal((await request(server, 'DELETE', '/apis/notas/resource?' + qs({ id: 'Guest', iri: r.data.iri }), bearer(sign()))).status, 403);
	});
	test('tokens no válidos: 401', async () => {
		const cases = {
			caducado: sign({ claims: { exp: Math.floor(Date.now() / 1000) - 3600 } }),
			'otra audiencia': sign({ claims: { aud: 'otra-app' } }),
			'otro emisor': sign({ claims: { iss: 'https://malo.test' } }),
			'clave de nadie': sign({ key: other, kid: 'rsa1' }),
			'sin firma': sign({ alg: 'none' }),
			'HS256': (() => { const t = sign(); const [h, p] = t.split('.'); const h2 = Buffer.from(JSON.stringify({ alg: 'HS256', kid: 'rsa1' })).toString('base64url');
				return `${h2}.${p}.${crypto.createHmac('sha256', 'x').update(`${h2}.${p}`).digest('base64url')}`; })(),
			// (un carácter de en medio: el último puede llevar bits que no cuentan)
			'firma cambiada': (() => { const t = sign(); const i = t.length - 20; return t.slice(0, i) + (t[i] === 'A' ? 'B' : 'A') + t.slice(i + 1); })(),
			'sin sub': sign({ claims: { sub: '' } }),
			'del futuro': sign({ claims: { nbf: Math.floor(Date.now() / 1000) + 3600 } })
		};
		for (const [name, token] of Object.entries(cases)) {
			const r = await post(token, { text: 'x' });
			assert.equal(r.status, 401, `${name}: ${JSON.stringify(r.data)}`);
		}
	});
	test('una clave nueva del emisor (rotación) se acepta sin reiniciar', async () => {
		publishRotated = true;
		const r = await post(sign({ key: rsa2, kid: 'rsa2' }), { text: 'rotada' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
	});
	test('administración: el dueño y el token de escritura pueden todo, sin reglas; el JWT no sirve para leer ni administrar', async () => {
		const a = await post(sign(), { text: 'de un usuario' });
		const del = await request(server, 'DELETE', '/apis/notas/resource?' + qs({ id: 'Note', iri: a.data.iri }), { token: tokens.writeToken });
		assert.equal(del.status, 200, JSON.stringify(del.data));
		// otro usuario de CRAFTS no
		const b = await post(sign(), { text: 'otra' });
		assert.equal((await request(server, 'DELETE', '/apis/notas/resource?' + qs({ id: 'Note', iri: b.data.iri }), { auth: ALICE })).status, 403);
		// leer con sólo un JWT no vale; con el token de la API en X-Crafts-Token, sí
		assert.equal((await request(server, 'GET', '/apis/notas/resource?' + qs({ id: 'Note', iri: b.data.iri }), bearer(sign()))).status, 401);
		const read = await request(server, 'GET', '/apis/notas/resource?' + qs({ id: 'Note', iri: b.data.iri }),
			{ headers: { Authorization: `Bearer ${sign()}`, 'X-Crafts-Token': tokens.readToken } });
		assert.equal(read.status, 200, JSON.stringify(read.data));
		assert.equal(read.data.text, 'otra');
		// dic-26 (revisión): con el token de lectura en X-Crafts-Token (un proxy que lo pone en todas las peticiones), el
		// usuario del JWT sigue escribiendo con su identidad
		const behind = await request(server, 'POST', '/apis/notas/resource?id=Note',
			{ headers: { Authorization: `Bearer ${sign()}`, 'X-Crafts-Token': tokens.readToken }, json: { text: 'tras el proxy' } });
		assert.equal(behind.status, 201, JSON.stringify(behind.data));
		const mine = await request(server, 'GET', '/apis/notas/resource?' + qs({ id: 'Note', iri: behind.data.iri }), { auth: ROOT });
		assert.equal(mine.data.author, (await request(server, 'GET', '/apis/notas/me?id=Note', bearer(sign()))).data.subject);
		// y sin JWT, con el de lectura, es anónimo: vale para "anyone" (Guest) y no para lo demás
		assert.equal((await request(server, 'POST', '/apis/notas/resource?id=Guest', { headers: { 'X-Crafts-Token': tokens.readToken }, json: { text: 'x' } })).status, 201);
		assert.equal((await request(server, 'POST', '/apis/notas/resource?id=Note', { headers: { 'X-Crafts-Token': tokens.readToken }, json: { text: 'x' } })).status, 401);
		// un token que no es de la API, sin JWT, sigue siendo 401
		assert.equal((await request(server, 'POST', '/apis/notas/resource?id=Note', { headers: { 'X-Crafts-Token': 'nada' }, json: { text: 'x' } })).status, 401);
		// un JWT no administra ficheros
		assert.equal((await request(server, 'PATCH', '/apis/notas/f/files/usuarios', { ...bearer(sign()), json: { upsert: [{ usuario: 'x', rol: 'moderator' }] } })).status, 403);
		// una contraseña mala, 401 (no pasa por anónima)
		assert.equal((await request(server, 'POST', '/apis/notas/resource?id=Guest', { auth: 'root:mala', json: { text: 'x' } })).status, 401);
	});
	test('límite de escrituras por usuario', async () => {
		await server.restart();
		const t = sign({ claims: { sub: 'prolífico' } });
		let last;
		for (let i = 0; i < 51; i++)
			last = await post(t, { text: 'n' + i });
		assert.equal(last.status, 429, JSON.stringify(last.data));
		// otro usuario desde la misma dirección sigue pudiendo
		assert.equal((await post(sign({ claims: { sub: 'otro' } }), { text: 'y' })).status, 201);
	});
	test('al publicar: emisor no configurado, roles desconocidos, owner sin columna subject o sin auth', async () => {
		const base = () => ({ schemaVersion: 3, apiId: 'mal', versionCode: 1,
			endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'n', format: 'json', writable: true,
				columns: { id: 'VARCHAR', t: 'VARCHAR', a: 'VARCHAR' }, primaryKey: ['id'], generated: { id: 'uuid', a: 'subject' } }] }],
			model: [{ id: 'N', notest: true, write: { auth: { issuer: 'test', audience: 'x' }, rules: { create: ['user'], update: ['owner'] } },
				extractors: [{ match: { iriRegex: '^http://ex\\.org/n/(?<id>[0-9a-f-]{36})$', iriTemplate: 'http://ex.org/n/{{id}}' },
					source: { endpoint: 'f', file: 'n', join: [{ input: 'id', column: 'id' }] }, labels: ['t'], output: [{ column: 't', label: 't' }] }] }],
			queryTemplates: [] });
		const ok = await request(server, 'PUT', '/apis/mal', { auth: ROOT, json: base() });
		assert.equal(ok.status, 201, JSON.stringify(ok.data));
		const variants = [
			[api => { api.model[0].write.auth.issuer = 'nadie'; }, /not configured/],
			[api => { api.model[0].write.rules.update = ['jefe']; }, /unknown role/],
			[api => { delete api.endpoints[0].files[0].generated.a; }, /no column with "generated": "subject"/],
			[api => { delete api.model[0].write.auth; api.model[0].write.rules = { create: ['anyone'] }; }, /need "write.auth"/],
			[api => { api.model[0].write.rules.create = ['owner']; }, /makes no sense/]
		];
		for (const [change, pattern] of variants) {
			const api = base();
			api.versionCode = 2;
			change(api);
			const r = await request(server, 'PUT', '/apis/mal', { auth: ROOT, json: api });
			assert.equal(r.status, 400, JSON.stringify(r.data));
			assert.match(r.data.message, pattern);
		}
	});
});
