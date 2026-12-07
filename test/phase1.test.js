// Pruebas de la fase 1: credenciales, logs, límites por IP, subidas en flujo y compresión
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
	server = await startCrafts({
		users: structuredClone(USERS),
		config: {
			maxUploadBytes: 4096,
			maxIrisPerRequest: 5,
			rateLimits: {
				registration: { windowMs: 60000, limit: 2 },
				activation: { windowMs: 60000, limit: 50 },
				failedAuth: { windowMs: 60000, limit: 3 }
			}
		}
	});
	const api = {
		apiId: 'p1', versionCode: 1,
		endpoints: [{ id: 's', type: 'sparql', sparqlURI: mock.url }, { id: 'f', type: 'files' }],
		model: [{ id: 'Thing', props: [{ label: 'name', endpoint: 's', proptype: 'datatype', propiri: 'http://ex.org/name' }] }],
		queryTemplates: [{ id: 'todo', endpoint: 'f', file: 'datos', selectTemplate: 'SELECT nombre', whereTemplate: '',
			variables: [{ label: 'nombre', type: 'string' }], parameters: [], notest: true }]
	};
	assert.equal((await request(server, 'PUT', '/apis/p1', { auth: ROOT, json: api })).status, 201);
});

after(async () => {
	await server?.cleanup();
	await mock?.close();
});

describe('contraseñas', () => {
	test('las contraseñas en claro se guardan como hashes scrypt al arrancar', async () => {
		const stored = JSON.parse(fs.readFileSync(path.join(server.dir, 'data', 'users.json'), 'utf8'));
		for (const login of ['root', 'alice', 'bob'])
			assert.match(stored[login].password, /^scrypt\$/, login);
		assert.doesNotMatch(JSON.stringify(stored), /changeme|a:b:c|secreto/);
		assert.equal((await request(server, 'GET', '/apis', { auth: ALICE })).status, 200);
	});
	test('al cambiar la contraseña deja de valer la anterior (también en la caché de credenciales)', async () => {
		assert.equal((await request(server, 'GET', '/users/bob', { auth: 'bob:secreto' })).status, 200);
		const body = { login: 'bob', password: 'nueva-clave', email: 'bob@example.org', firstName: 'B', lastName: 'B' };
		assert.equal((await request(server, 'PUT', '/users/bob', { auth: 'bob:secreto', json: body })).status, 200);
		assert.equal((await request(server, 'GET', '/users/bob', { auth: 'bob:secreto' })).status, 401);
		assert.equal((await request(server, 'GET', '/users/bob', { auth: 'bob:nueva-clave' })).status, 200);
		const stored = JSON.parse(fs.readFileSync(path.join(server.dir, 'data', 'users.json'), 'utf8'));
		assert.match(stored.bob.password, /^scrypt\$/);
	});
});

describe('logs', () => {
	test('los tokens no se guardan en el log, sólo un hash corto', async () => {
		const users = await request(server, 'GET', '/users/root', { auth: ROOT });
		const token = users.data.apis.p1.readToken;
		assert.equal((await request(server, 'GET', '/apis/p1', { token })).status, 200);
		await new Promise(resolve => setTimeout(resolve, 300));
		const logs = fs.readdirSync(path.join(server.dir, 'logs'))
			.map(f => fs.readFileSync(path.join(server.dir, 'logs', f), 'utf8')).join('\n');
		assert.ok(logs.includes('/apis/p1'), 'la petición está en el log');
		assert.ok(!logs.includes(token), 'el token no aparece en el log');
	});
});

describe('subidas en flujo', () => {
	test('un CSV se recibe y se consulta', async () => {
		const r = await request(server, 'PUT', '/apis/p1/f/files/datos', { auth: ROOT, body: 'nombre\nroble\npino\n', contentType: 'text/csv' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		assert.equal(r.data.file.uploadedSize, 18);
		const q = await request(server, 'GET', '/apis/p1/query?id=todo', { auth: ROOT });
		assert.equal(q.data.results.bindings.length, 2);
	});
	test('un JSON que no es una lista de objetos se rechaza (422)', async () => {
		for (const body of ['{"a": 1}', '[1, 2]', 'no es json']) {
			const r = await request(server, 'PUT', '/apis/p1/f/files/malo', { auth: ROOT, body, contentType: 'application/json' });
			assert.equal(r.status, 422, body);
		}
		const ok = await request(server, 'PUT', '/apis/p1/f/files/bueno', { auth: ROOT, body: '[{"a": 1}, {"a": 2}]', contentType: 'application/json' });
		assert.equal(ok.status, 201, JSON.stringify(ok.data));
	});
	test('el tope absoluto de subida se aplica con Content-Length y sin él', async () => {
		const big = 'a\n' + '1\n'.repeat(3000);
		const r1 = await request(server, 'PUT', '/apis/p1/f/files/grande', { auth: ROOT, body: big, contentType: 'text/csv' });
		assert.equal(r1.status, 413);
		// cuerpo en trozos, sin Content-Length
		const chunks = [Buffer.from('a\n'), ...Array.from({ length: 30 }, () => Buffer.from('1\n'.repeat(100)))];
		const stream = new ReadableStream({
			pull(controller) {
				const chunk = chunks.shift();
				if (chunk)
					controller.enqueue(chunk);
				else
					controller.close();
			}
		});
		const r2 = await fetch(server.base + '/apis/p1/f/files/grande', {
			method: 'PUT', duplex: 'half', body: stream,
			headers: { Authorization: 'Basic ' + Buffer.from(ROOT).toString('base64'), 'Content-Type': 'text/csv' }
		});
		assert.equal(r2.status, 413);
		const list = await request(server, 'GET', '/apis/p1/f/files', { auth: ROOT });
		assert.ok(!list.data.some(f => f.alias === 'grande'));
	});
	test('sin credenciales no se recibe nada', async () => {
		const r = await request(server, 'PUT', '/apis/p1/f/files/anonimo', { body: 'a\n1\n', contentType: 'text/csv' });
		assert.equal(r.status, 401);
		const entries = fs.readdirSync(path.join(require('node:os').tmpdir(), 'crafts-duckdb')).filter(e => e.startsWith('upload-'));
		assert.deepEqual(entries, []);
	});
});

describe('compresión', () => {
	test('las respuestas grandes van comprimidas si el cliente lo acepta', async () => {
		const r = await fetch(server.base + '/apis/p1', {
			headers: { Authorization: 'Basic ' + Buffer.from(ROOT).toString('base64'), 'Accept-Encoding': 'gzip' }
		});
		assert.equal(r.status, 200);
		const text = await r.text();
		if (text.length > 1024)
			assert.equal(r.headers.get('content-encoding'), 'gzip');
	});
});

describe('límite de IRIs por llamada', () => {
	test('/resources rechaza más IRIs de las permitidas', async () => {
		const iris = Array.from({ length: 6 }, (_, i) => ['iris', `http://ex.org/t${i}`]);
		const r = await request(server, 'GET', '/apis/p1/resources?' + qs([['id', 'Thing'], ...iris]), { auth: ROOT });
		assert.equal(r.status, 400);
		assert.match(r.data.message, /too many "iris"/);
		const ok = await request(server, 'GET', '/apis/p1/resources?' + qs([['id', 'Thing'], ...iris.slice(0, 5)]), { auth: ROOT });
		assert.equal(ok.status, 200, JSON.stringify(ok.data));
	});
});

describe('caché y extracción', () => {
	test('con una caché diminuta los recursos se sirven igual (F7: antes, 500 al expulsar entradas en construcción)', async () => {
		const small = await startCrafts({
			users: { root: structuredClone(USERS.root) },
			config: { defaultOptions: { ...require('../data/config.example.js').defaultOptions,
				cache: { maxSize: 3, ttl: 60000, ttlAutopurge: true } } }
		});
		try {
			const api = { apiId: 'mini', versionCode: 1, endpoints: [{ id: 's', type: 'sparql', sparqlURI: mock.url }],
				model: [{ id: 'Thing', props: [
					{ label: 'name', endpoint: 's', proptype: 'datatype', propiri: 'http://ex.org/name' },
					{ label: 'other', endpoint: 's', proptype: 'datatype', propiri: 'http://ex.org/other' }] }],
				queryTemplates: [] };
			assert.equal((await request(small, 'PUT', '/apis/mini', { auth: ROOT, json: api })).status, 201);
			const iris = Array.from({ length: 20 }, (_, i) => ['iris', `http://ex.org/t${i}`]);
			const r = await request(small, 'GET', '/apis/mini/resources?' + qs([['id', 'Thing'], ...iris]), { auth: ROOT });
			assert.equal(r.status, 200, JSON.stringify(r.data));
			assert.equal(r.data.length, 20);
		} finally {
			await small.cleanup();
		}
	});
	test('un valor que no es un número en toNumber se descarta sin tumbar la petición', async () => {
		const csv = 'id,valor\n1,12.5\n2,abc\n';
		assert.equal((await request(server, 'PUT', '/apis/p1/f/files/medidas', { auth: ROOT, body: csv, contentType: 'text/csv' })).status, 201);
		const conf = (await request(server, 'GET', '/apis/p1', { auth: ROOT })).data;
		conf.model.push({ id: 'Medida', notest: true, extractors: [{
			match: { iriRegex: '^http://ex\\.org/m/(?<id>\\d+)$', groups: { id: 'integer' } },
			source: { endpoint: 'f', file: 'medidas', join: [{ input: 'id', column: 'id' }] },
			labels: ['valor'],
			output: [{ column: 'valor', label: 'valor' }],
			transforms: [{ operation: 'toNumber', source: 'valor', variable: 'valor' }]
		}] });
		const put = await request(server, 'PUT', '/apis/p1', { auth: ROOT, json: conf });
		assert.equal(put.status, 200, JSON.stringify(put.data));
		const r = await request(server, 'GET', '/apis/p1/resources?' + qs([['id', 'Medida'], ['iris', 'http://ex.org/m/1'], ['iris', 'http://ex.org/m/2']]), { auth: ROOT });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data, [{ iri: 'http://ex.org/m/1', valor: 12.5 }, { iri: 'http://ex.org/m/2' }]);
	});
});

describe('registro y activación', () => {
	test('alta, activación por enlace y login con la contraseña guardada como hash', async () => {
		const srv = await startCrafts({
			users: { root: structuredClone(USERS.root) },
			config: { smtpServer: { jsonTransport: true, auth: { user: 'crafts@example.org' } } }
		});
		try {
			const user = { login: 'carmen', password: 'clave-larga', email: 'carmen@example.org', firstName: 'C', lastName: 'C' };
			const r = await request(srv, 'POST', '/users', { json: user });
			assert.equal(r.status, 201, JSON.stringify(r.data));
			assert.equal((await request(srv, 'GET', '/apis', { auth: 'carmen:clave-larga' })).status, 401, 'sin activar');
			const stored = JSON.parse(fs.readFileSync(path.join(srv.dir, 'data', 'users.json'), 'utf8')).carmen;
			assert.match(stored.password, /^scrypt\$/);
			assert.equal((await request(srv, 'GET', `/users/carmen/otra-clave`)).status, 403);
			assert.equal((await request(srv, 'GET', `/users/carmen/${stored.activationKey}`)).status, 200);
			assert.equal((await request(srv, 'GET', '/apis', { auth: 'carmen:clave-larga' })).status, 200);
			const me = await request(srv, 'GET', '/users/carmen', { auth: 'carmen:clave-larga' });
			assert.equal(me.data.password, undefined);
		} finally {
			await srv.cleanup();
		}
	});
});

describe('URLs largas', () => {
	test('/resources admite URLs de más de 16 KB (el límite por defecto de Node)', async () => {
		const srv = await startCrafts({ users: { root: structuredClone(USERS.root) } });
		try {
			const api = { apiId: 'larga', versionCode: 1, endpoints: [{ id: 's', type: 'sparql', sparqlURI: mock.url }],
				model: [{ id: 'Thing', props: [{ label: 'name', endpoint: 's', proptype: 'datatype', propiri: 'http://ex.org/name' }] }],
				queryTemplates: [] };
			assert.equal((await request(srv, 'PUT', '/apis/larga', { auth: ROOT, json: api })).status, 201);
			const base = 'https://datos.iepnb.es/recurso/sector-publico/medio-ambiente/ifn4/plot/plot-';
			const iris = Array.from({ length: 500 }, (_, i) => ['iris', `${base}${String(i).padStart(6, '0')}`]);
			const url = '/apis/larga/resources?' + qs([['id', 'Thing'], ...iris]);
			assert.ok(url.length > 40000, String(url.length));
			const r = await request(srv, 'GET', url, { auth: ROOT });
			assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 200));
			assert.equal(r.data.length, 500);
		} finally {
			await srv.cleanup();
		}
	});
});

// al final: bloquean la IP de las pruebas
describe('límites por IP', () => {
	test('el registro tiene un máximo de altas por IP', async () => {
		const user = n => ({ login: `nuevo${n}`, password: 'secreto1', email: `n${n}@example.org`, firstName: 'N', lastName: 'N' });
		const statuses = [];
		for (let n = 1; n <= 3; n++)
			statuses.push((await request(server, 'POST', '/users', { json: user(n) })).status);
		assert.equal(statuses[2], 429, String(statuses));
	});
	test('tras varios fallos de autenticación la IP queda bloqueada, también con credenciales buenas', async () => {
		// cuentan también los fallos de pruebas anteriores (la contraseña antigua de bob)
		const statuses = [];
		for (let i = 0; i < 4; i++)
			statuses.push((await request(server, 'GET', '/apis', { auth: 'alice:mala' })).status);
		assert.ok(statuses.includes(401) && statuses.at(-1) === 429, String(statuses));
		const r = await request(server, 'GET', '/apis', { auth: ALICE, headers: { 'X-Forwarded-For': '203.0.113.9' } });
		assert.equal(r.status, 429, JSON.stringify(r.data));
		assert.match(r.data.message, /Too many failed authentications/);
	});
});

