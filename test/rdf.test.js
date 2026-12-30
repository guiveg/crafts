// Pruebas de Turtle y N-Triples (dic-26): literales difíciles (comillas, saltos de línea, caracteres de control y no
// ASCII), números con y sin tipo, valores JSON, IRIs que no valen como nombre local y recursos sin datos; los tres
// formatos dan el mismo grafo
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startCrafts, request, qs, USERS } = require('./helpers');
const { skip } = require('./oxigraphServer');
const { sameGraphs, rdfTriples } = require('./rdfHelpers');
const path = require('node:path');
process.env.CRAFTS_CONFIG ??= path.join(__dirname, '..', 'data', 'config.example.js');
const rdf = require('../js/rdf');

const ROOT = 'root:changeme';
const EX = 'http://ex.org/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

const api = {
	schemaVersion: 3, apiId: 'ttl', versionCode: 1,
	endpoints: [{ id: 'f', type: 'files' }],
	model: [{ id: 'Thing', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/thing/(?<id>\\d+)$', groups: { id: 'integer' } },
		source: { endpoint: 'f', file: 'things', join: [{ input: 'id', column: 'id' }] },
		labels: ['txt', 'dbl', 'num', 'int', 'flag', 'js', 'link', 'en'],
		output: [{ column: 'txt', label: 'txt' }, { column: 'dbl', label: 'dbl' },
			{ column: 'num', label: 'num' }, { column: 'int', label: 'int', datatype: 'xsd:integer' },
			{ column: 'flag', label: 'flag', datatype: 'xsd:boolean' }, { column: 'js', label: 'js', datatype: 'json' },
			{ column: 'link', label: 'link', datatype: 'iri' }, { column: 'en', label: 'en' }] }] }],
	queryTemplates: [],
	jsonld: {
		prefixes: { ex: EX, exs: EX + 'sub/' },
		terms: { Thing: { txt: 'ex:txt', dbl: { '@id': 'ex:dbl', '@type': 'xsd:double' }, num: 'ex:num', int: 'ex:int', flag: 'ex:flag', js: 'ex:js', link: { '@id': 'ex:link', '@type': '@id' },
			en: { '@id': 'ex:en', '@container': '@language' } } }
	}
};
const ROWS = [
	{ id: 1, txt: 'comillas "dobles", barra \\ y\nsalto\ty tab; ñ, € y 🌲; control \u0001', dbl: 23.5, num: 1.25, int: 7, flag: true,
		js: '{"b":[1,2],"a":{"z":null,"y":"é"}}', link: EX + 'sub/hoja', en: 'Pine' },
	{ id: 2, txt: '', dbl: 3, num: 4, int: -2, flag: false, js: '[]', link: EX + 'a b/c', en: null }
];

describe('Turtle y N-Triples', { skip }, () => {
	let server, token;
	before(async () => {
		server = await startCrafts({ users: structuredClone(USERS) });
		let r = await request(server, 'PUT', '/apis/ttl', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/ttl/f/files/things', { auth: ROOT, body: JSON.stringify(ROWS), contentType: 'application/json' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		token = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis.ttl.readToken;
	});
	after(async () => {
		await server?.cleanup();
	});
	const get = params => request(server, 'GET', `/apis/ttl/resource?${qs({ id: 'Thing', ...params })}`, { token });
	const getMany = params => {
		const { iris, ...rest } = params;
		return request(server, 'GET', `/apis/ttl/resources?${qs([['id', 'Thing'], ...iris.map(i => ['iris', i]), ...Object.entries(rest)])}`, { token });
	};

	test('literales difíciles: el mismo grafo en los tres formatos', async () => {
		const { expected, ttl, nt } = await sameGraphs(get, { iri: EX + 'thing/1' });
		const T = `<${EX}thing/1>`;
		assert.ok(expected.includes(`${T} <${EX}txt> ${JSON.stringify(ROWS[0].txt)}^^<${XSD}string>`), expected.join('\n'));
		assert.ok(expected.some(t => t.startsWith(`${T} <${EX}dbl> "`) && t.endsWith(`^^<${XSD}double>`)), expected.join('\n'));
		assert.ok(expected.includes(`${T} <${EX}flag> "true"^^<${XSD}boolean>`));
		assert.ok(expected.includes(`${T} <${EX}link> <${EX}sub/hoja>`));
		assert.ok(expected.includes(`${T} <${EX}en> "Pine"^^<${XSD}string>`));
		// un valor JSON es un literal rdf:JSON canónico
		assert.ok(expected.some(t => t.startsWith(`${T} <${EX}js> `) && t.endsWith('^^<http://www.w3.org/1999/02/22-rdf-syntax-ns#JSON>')), expected.join('\n'));
		assert.match(nt, /\\u0001/);
		assert.match(nt, /\\n/);
		assert.match(ttl, /exs:hoja/); // el prefijo más concreto
		assert.match(ttl, /ex:flag true/);
	});

	test('una IRI con espacio se deja fuera, y varios recursos van en un documento', async () => {
		const { expected, ttl } = await sameGraphs(getMany, { iris: [EX + 'thing/1', EX + 'thing/2', EX + 'thing/9'] });
		// una IRI con un espacio no es válida: no da tripla, como en JSON-LD
		assert.ok(!expected.some(t => t.includes(`<${EX}thing/2> <${EX}link>`)), expected.join('\n'));
		assert.doesNotMatch(ttl, /a b\/c|a%20b/);
		assert.match(ttl, /ex:int -2/);
		// sin datos, ninguna tripla: thing/9 no aparece
		assert.ok(!expected.some(t => t.includes('thing/9')));
	});

	test('un recurso sin datos da un documento vacío', async () => {
		for (const format of ['ttl', 'nt']) {
			const r = await get({ iri: EX + 'thing/9', format });
			assert.equal(r.status, 200);
			assert.deepEqual(rdfTriples(r.data, format === 'ttl' ? 'text/turtle' : 'application/n-triples'), []);
		}
	});

	test('forma canónica de xsd:double, como JSON-LD', () => {
		assert.equal(rdf.canonicalDouble(23.5), '2.35E1');
		assert.equal(rdf.canonicalDouble(1), '1.0E0');
		assert.equal(rdf.canonicalDouble(-0.00125), '-1.25E-3');
		assert.equal(rdf.canonicalDouble(1e21), '1.0E21');
	});
});
