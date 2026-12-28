// Hosts de confianza: una API de usuario puede usar un host interno si está en config.trustedHosts
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startMockSparql, startCrafts, request, USERS } = require('./helpers');

let mock;
let server;

before(async () => {
	mock = await startMockSparql();
	server = await startCrafts({ users: structuredClone(USERS), config: { trustedHosts: [`127.0.0.1:${mock.port}`] } });
});
after(async () => {
	await server?.cleanup();
	await mock?.close();
});

test('un host de confianza es accesible para las APIs de usuarios', async () => {
	const api = { apiId: 'alicetrusted', versionCode: 1, endpoints: [{ id: 's', type: 'sparql', sparqlURI: mock.url }], model: [],
		queryTemplates: [{ id: 'q', endpoint: 's', template: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1', variables: ['s'], parameters: [] }] };
	const r = await request(server, 'PUT', '/apis/alicetrusted', { auth: 'alice:a:b:c', json: api });
	assert.equal(r.status, 201, JSON.stringify(r.data));
	assert.equal((await request(server, 'GET', '/apis/alicetrusted/query?id=q', { auth: 'alice:a:b:c' })).status, 200);
});

test('otro puerto del mismo host no es de confianza', async () => {
	const url = mock.url.replace(`:${mock.port}/`, `:${mock.port + 1}/`);
	const api = { apiId: 'aliceother', versionCode: 1, endpoints: [{ id: 's', type: 'sparql', sparqlURI: url }], model: [], queryTemplates: [] };
	const r = await request(server, 'PUT', '/apis/aliceother', { auth: 'alice:a:b:c', json: api });
	assert.equal(r.status, 400);
	assert.match(r.data.message, /not allowed/);
});
