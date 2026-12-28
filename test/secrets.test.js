// Pruebas de los secretos con dueño y destino (dic-26, fase 3): cada usuario gestiona los suyos, un
// secreto sólo se manda a sus urls (ni siquiera tras una redirección), se comparte con otros usuarios
// y el formato anterior de data/secrets.json se migra al arrancar
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

process.env.CRAFTS_CONFIG ??= path.join(__dirname, '..', 'data', 'config.example.js');
const secretStore = require('../js/secretStore');
const { startMockSparql, startCrafts, request, freePort, USERS } = require('./helpers');

const ROOT = 'root:changeme';
const ALICE = 'alice:a:b:c';
const BOB = 'bob:secreto';
// las APIs de alice y bob pasan por la guardia de red: el SPARQL simulado tiene que ser de confianza
let server, mock, SPARQL;
before(async () => {
	mock = await startMockSparql();
	SPARQL = mock.url;
	server = await startCrafts({ users: structuredClone(USERS), config: { trustedHosts: [`127.0.0.1:${mock.port}`] } });
});
after(async () => {
	await server?.cleanup();
	await mock?.close();
});

// registros de un servidor de prueba (logs/*.log)
const logsOf = instance => fs.readdirSync(path.join(instance.dir, 'logs'))
	.map(file => fs.readFileSync(path.join(instance.dir, 'logs', file), 'utf8')).join('\n');
// el registro se escribe en el fichero de forma asíncrona: se espera un poco a que aparezca la línea
async function logsMatching(instance, pattern) {
	for (let i = 0; i < 40 && !pattern.test(logsOf(instance)); i++)
		await new Promise(resolve => setTimeout(resolve, 50));
	return logsOf(instance);
}

const readJson = file => JSON.parse(fs.readFileSync(path.join(server.dir, file), 'utf8'));
const putSecret = (auth, login, name, body) => request(server, 'PUT', `/users/${login}/secrets/${name}`, { auth, json: body });
// API sin consultas (no hace falta que el endpoint responda) con un endpoint SPARQL y su secreto
const sparqlApi = (apiId, sparqlURI, auth) => ({ schemaVersion: 3, apiId, versionCode: 1,
	endpoints: [{ id: 's', type: 'sparql', sparqlURI, auth }], model: [], queryTemplates: [] });

test('urls de un secreto: mismo origen y ruta por debajo del prefijo, cortando en "/"', () => {
	const urls = ['https://example.org/sparql', 'http://localhost:8008/apis/worldclim'];
	for (const ok of ['https://example.org/sparql', 'https://example.org/sparql/', 'https://example.org/sparql?query=x',
		'http://localhost:8008/apis/worldclim', 'http://localhost:8008/apis/worldclim/query?id=a'])
		assert.equal(secretStore.urlAllowed(urls, ok), true, ok);
	for (const bad of ['https://example.org/sparql2', 'http://example.org/sparql', 'https://example.org:8443/sparql',
		'https://evil.example.org/sparql', 'https://example.org.evil.com/sparql', 'http://localhost:8008/apis/worldclim2',
		'http://localhost:8008/apis', 'no es una URL'])
		assert.equal(secretStore.urlAllowed(urls, bad), false, bad);
	assert.equal(secretStore.urlAllowed(['https://example.org/'], 'https://example.org/cualquier/cosa'), true);
	assert.equal(secretStore.urlAllowed([], 'https://example.org/sparql'), false);
});

describe('secretos de cada usuario', () => {
	test('cada usuario gestiona los suyos y nunca se devuelve la credencial', async () => {
		const r = await putSecret(ALICE, 'alice', 'tok', { type: 'bearer', token: 'T-ALICE', urls: [SPARQL] });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const list = await request(server, 'GET', '/users/alice/secrets', { auth: ALICE });
		assert.equal(list.status, 200, JSON.stringify(list.data));
		assert.deepEqual(list.data, [{ owner: 'alice', name: 'tok', type: 'bearer', urls: [SPARQL], sharedWith: [], usedBy: [] }]);
		assert.doesNotMatch(JSON.stringify(list.data), /T-ALICE/);
		assert.equal((await request(server, 'GET', '/users/alice/secrets/tok', { auth: ROOT })).data.name, 'tok');
		// otros usuarios no ven ni tocan los secretos de alice
		assert.equal((await request(server, 'GET', '/users/alice/secrets', { auth: BOB })).status, 403);
		assert.equal((await putSecret(BOB, 'alice', 'otro', { type: 'bearer', token: 'x', urls: [SPARQL] })).status, 403);
		assert.equal((await request(server, 'DELETE', '/users/alice/secrets/tok', { auth: BOB })).status, 403);
		// al actualizar con el mismo tipo se puede omitir el token para conservarlo
		assert.equal((await putSecret(ALICE, 'alice', 'tok', { type: 'bearer', urls: [SPARQL, 'https://example.org/otro'] })).status, 200);
		const stored = readJson('data/secrets.json')['alice/tok'];
		assert.equal(stored.token, 'T-ALICE');
		assert.deepEqual(stored.urls, [SPARQL, 'https://example.org/otro']);
		assert.equal((await putSecret(ALICE, 'alice', 'tok', { type: 'bearer', urls: [SPARQL] })).status, 200);
	});

	test('se rechazan los secretos mal formados', async () => {
		const bad = async (body, pattern) => {
			const r = await putSecret(ALICE, 'alice', 'malo', body);
			assert.equal(r.status, 400, JSON.stringify(r.data));
			assert.match(r.data.message, pattern);
		};
		await bad({ type: 'bearer', token: 't' }, /urls/);
		await bad({ type: 'bearer', token: 't', urls: [] }, /urls/);
		await bad({ type: 'bearer', token: 't', urls: ['ftp://example.org/x'] }, /http and https/);
		await bad({ type: 'bearer', token: 't', urls: ['https://u:p@example.org/x'] }, /credentials/);
		await bad({ type: 'bearer', user: 'u', password: 'p', urls: [SPARQL] }, /token/);
		await bad({ type: 'basic', user: 'u', urls: [SPARQL] }, /password/);
		await bad({ type: 'basic', user: 'u', password: 'p', token: 't', urls: [SPARQL] }, /not "token"/);
		await bad({ type: 'bearer', token: 't', urls: [SPARQL], sharedWith: ['nadie'] }, /Unknown users/);
	});

	test('una API sólo manda un secreto a sus urls', async () => {
		const ok = await request(server, 'PUT', '/apis/aliceok', { auth: ALICE, json: sparqlApi('aliceok', SPARQL, { secret: 'tok' }) });
		assert.equal(ok.status, 201, JSON.stringify(ok.data));
		for (const url of [`${SPARQL}2`, 'https://evil.example.org/sparql']) {
			const r = await request(server, 'PUT', '/apis/alicemal', { auth: ALICE, json: sparqlApi('alicemal', url, { secret: 'tok' }) });
			assert.equal(r.status, 400, JSON.stringify(r.data));
			assert.match(r.data.message, /cannot be sent to/);
		}
		// también el sparqlUpdate, que hereda el secreto del endpoint
		const conUpdate = sparqlApi('alicemal', SPARQL, { secret: 'tok' });
		conUpdate.endpoints[0].sparqlUpdate = { sparqlURI: 'https://evil.example.org/update' };
		const r = await request(server, 'PUT', '/apis/alicemal', { auth: ALICE, json: conUpdate });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.match(r.data.message, /sparqlUpdate.*cannot be sent to/);
		assert.deepEqual((await request(server, 'GET', '/users/alice/secrets/tok', { auth: ALICE })).data.usedBy, ['aliceok']);
	});

	test('compartir: con owner se usa el de otro usuario; sin owner, el propio o uno de root', async () => {
		assert.equal((await putSecret(BOB, 'bob', 'compartido', { type: 'basic', user: 'u', password: 'p', urls: [SPARQL] })).status, 201);
		const deBob = sparqlApi('alicebob', SPARQL, { secret: 'compartido', owner: 'bob' });
		let r = await request(server, 'PUT', '/apis/alicebob', { auth: ALICE, json: deBob });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.match(r.data.message, /cannot be used by "alice"/);
		assert.equal((await putSecret(BOB, 'bob', 'compartido', { type: 'basic', user: 'u', urls: [SPARQL], sharedWith: ['alice'] })).status, 200);
		r = await request(server, 'PUT', '/apis/alicebob', { auth: ALICE, json: deBob });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		// sin owner se busca entre los de alice y después entre los de root, no entre los de bob
		r = await request(server, 'PUT', '/apis/alicesin', { auth: ALICE, json: sparqlApi('alicesin', SPARQL, { secret: 'compartido' }) });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.match(r.data.message, /does not exist/);
		assert.equal((await putSecret(ROOT, 'root', 'deroot', { type: 'digest', user: 'u', password: 'p', urls: [SPARQL], sharedWith: ['alice'] })).status, 201);
		r = await request(server, 'PUT', '/apis/alicesin', { auth: ALICE, json: sparqlApi('alicesin', SPARQL, { secret: 'deroot' }) });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const all = await request(server, 'GET', '/secrets', { auth: ROOT });
		assert.deepEqual(all.data.find(s => s.owner === 'bob' && s.name === 'compartido').usedBy, ['alicebob']);
		assert.deepEqual(all.data.find(s => s.owner === 'root' && s.name === 'deroot').usedBy, ['alicesin']);
	});

	test('no se puede cambiar ni borrar un secreto de forma que una API deje de funcionar', async () => {
		let r = await putSecret(BOB, 'bob', 'compartido', { type: 'basic', user: 'u', password: 'p', urls: [SPARQL] });
		assert.equal(r.status, 409, JSON.stringify(r.data));
		assert.match(r.data.message, /alicebob.*would no longer be allowed/);
		r = await putSecret(BOB, 'bob', 'compartido', { type: 'basic', user: 'u', password: 'p', urls: ['https://example.org/otra'], sharedWith: ['alice'] });
		assert.equal(r.status, 409, JSON.stringify(r.data));
		assert.match(r.data.message, /would not be in the urls/);
		assert.equal((await request(server, 'DELETE', '/users/bob/secrets/compartido', { auth: BOB })).status, 409);
		// cuando ninguna API lo usa, se puede borrar
		assert.equal((await request(server, 'DELETE', '/apis/alicebob', { auth: ALICE })).status, 200);
		assert.equal((await request(server, 'DELETE', '/users/bob/secrets/compartido', { auth: BOB })).status, 200);
		assert.equal((await request(server, 'GET', '/users/bob/secrets/compartido', { auth: BOB })).status, 404);
	});

	test('cuota de secretos por usuario', async () => {
		assert.equal((await request(server, 'PATCH', '/users/bob/quotas', { auth: ROOT, json: { maxSecrets: 1 } })).status, 200);
		assert.equal((await putSecret(BOB, 'bob', 'uno', { type: 'bearer', token: 't', urls: [SPARQL] })).status, 201);
		const r = await putSecret(BOB, 'bob', 'dos', { type: 'bearer', token: 't', urls: [SPARQL] });
		assert.equal(r.status, 403, JSON.stringify(r.data));
		assert.match(r.data.message, /Quota/);
		// actualizar uno que ya existe no cuenta
		assert.equal((await putSecret(BOB, 'bob', 'uno', { type: 'bearer', token: 't2', urls: [SPARQL] })).status, 200);
	});

	test('al dar de baja a un usuario se borran sus secretos, salvo que los usen APIs de otros', async () => {
		assert.equal((await putSecret(BOB, 'bob', 'uno', { type: 'bearer', token: 't2', urls: [SPARQL], sharedWith: ['alice'] })).status, 200);
		assert.equal((await putSecret(ALICE, 'alice', 'tok', { type: 'bearer', urls: [SPARQL], sharedWith: ['bob'] })).status, 200);
		const api = sparqlApi('aliceuno', SPARQL, { secret: 'uno', owner: 'bob' });
		assert.equal((await request(server, 'PUT', '/apis/aliceuno', { auth: ALICE, json: api })).status, 201);
		const r = await request(server, 'DELETE', '/users/bob', { auth: ROOT });
		assert.equal(r.status, 409, JSON.stringify(r.data));
		assert.match(r.data.message, /uno \(aliceuno\)/);
		assert.equal((await request(server, 'DELETE', '/apis/aliceuno', { auth: ALICE })).status, 200);
		assert.equal((await request(server, 'DELETE', '/users/bob', { auth: ROOT })).status, 200);
		const stored = readJson('data/secrets.json');
		assert.deepEqual(Object.keys(stored).filter(key => key.startsWith('bob/')), []);
		assert.deepEqual(stored['alice/tok'].sharedWith, []);
	});
});

describe('las credenciales no siguen una redirección fuera de las urls del secreto', () => {
	let redirector, target;
	const received = [];
	before(async () => {
		// target apunta las cabeceras Authorization que recibe; redirector manda todo a target
		target = http.createServer((req, res) => {
			received.push(req.headers.authorization ?? null);
			res.setHeader('Content-Type', 'application/sparql-results+json');
			res.end(JSON.stringify({ head: { vars: ['s'] }, results: { bindings: [] } }));
		});
		const targetPort = await freePort();
		await new Promise(resolve => target.listen(targetPort, '127.0.0.1', resolve));
		redirector = http.createServer((req, res) => {
			res.writeHead(307, { Location: `http://127.0.0.1:${targetPort}${req.url}` });
			res.end();
		});
		const port = await freePort();
		await new Promise(resolve => redirector.listen(port, '127.0.0.1', resolve));
		redirector.url = `http://127.0.0.1:${port}/sparql`;
	});
	after(async () => {
		await new Promise(resolve => redirector?.close(resolve));
		await new Promise(resolve => target?.close(resolve));
	});

	test('la petición falla y el otro servidor no recibe las credenciales', async () => {
		assert.equal((await putSecret(ROOT, 'root', 'redir', { type: 'basic', user: 'u', password: 'NO-SALE', urls: [redirector.url] })).status, 201);
		const api = { schemaVersion: 3, apiId: 'redir', versionCode: 1,
			endpoints: [{ id: 's', type: 'sparql', sparqlURI: redirector.url, auth: { secret: 'redir' } }], model: [],
			queryTemplates: [{ id: 'q', endpoint: 's', template: 'SELECT ?s WHERE { ?s ?p ?o }', variables: [{ label: 's' }], parameters: [], notest: true }] };
		// al publicar se prueba el endpoint, que redirige fuera de las urls del secreto
		const r = await request(server, 'PUT', '/apis/redir', { auth: ROOT, json: api });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.equal(received.filter(auth => auth != null).length, 0);
		assert.match(await logsMatching(server, /redirected to a URL that is not in the urls of its secret/), /redirected to a URL that is not in the urls of its secret/);
		assert.doesNotMatch(logsOf(server), /NO-SALE/);
	});
});

describe('migración del formato anterior de data/secrets.json', () => {
	let mock, viejo;
	before(async () => {
		mock = await startMockSparql();
		const users = structuredClone(USERS);
		users.alice.apis = { legado: { created: '2026-01-01T00:00:00.000Z', readToken: 'r-legado', writeToken: 'w-legado' } };
		viejo = await startCrafts({ users, apis: {
			legado: { schemaVersion: 3, apiId: 'legado', versionCode: 1,
				endpoints: [{ id: 's', type: 'sparql', sparqlURI: mock.url, auth: { secret: 'lectura' },
					sparqlUpdate: { auth: { secret: 'escritura' } } }],
				model: [], queryTemplates: [] }
		} });
		// el fichero de secretos anterior se deja con el servicio parado
		await viejo.stop();
		fs.writeFileSync(path.join(viejo.dir, 'data', 'secrets.json'), JSON.stringify({
			lectura: { user: 'lector', password: 'clave-l', type: 'digest', users: ['alice'] },
			escritura: { user: 'escritor', password: 'clave-e', type: 'basic', users: ['alice'] },
			token: { user: 'x', password: 'clave-t', type: 'bearer', users: [] }
		}));
		await viejo.start();
	});
	after(async () => {
		await viejo?.cleanup();
		await mock?.close();
	});

	test('pasan a root, users pasa a sharedWith y las urls salen de las APIs que los usan', async () => {
		const secrets = JSON.parse(fs.readFileSync(path.join(viejo.dir, 'data', 'secrets.json'), 'utf8'));
		assert.deepEqual(secrets['root/lectura'], { owner: 'root', name: 'lectura', type: 'digest', urls: [mock.url], sharedWith: ['alice'], user: 'lector', password: 'clave-l' });
		assert.deepEqual(secrets['root/escritura'].urls, [mock.url]);
		assert.equal(secrets['root/escritura'].type, 'basic');
		// el de tipo bearer guarda su token, y sin APIs que lo usen se queda sin urls (con un aviso)
		assert.deepEqual(secrets['root/token'], { owner: 'root', name: 'token', type: 'bearer', urls: [], sharedWith: [], token: 'clave-t' });
		assert.match(logsOf(viejo), /Secret \\?"token\\?" migrated without urls/);
		assert.ok(fs.existsSync(path.join(viejo.dir, 'data', 'secrets.json.v1.bak')));
		// la API de alice sigue usando los secretos de root (sin owner, se buscan también entre los de root)
		const list = await request(viejo, 'GET', '/secrets', { auth: ROOT });
		assert.deepEqual(list.data.find(s => s.name === 'lectura').usedBy, ['legado']);
		assert.deepEqual(list.data.find(s => s.name === 'escritura').usedBy, ['legado']);
		// y al volver a arrancar no se migra otra vez
		await viejo.restart();
		assert.deepEqual(JSON.parse(fs.readFileSync(path.join(viejo.dir, 'data', 'secrets.json'), 'utf8')), secrets);
	});
});
