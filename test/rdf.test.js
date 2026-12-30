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
		labels: ['txt', 'dbl', 'num', 'int', 'flag', 'js', 'link', 'en', 'wkt', 'gj', 'centroid'],
		output: [{ column: 'txt', label: 'txt' }, { column: 'dbl', label: 'dbl' },
			{ column: 'num', label: 'num' }, { column: 'int', label: 'int', datatype: 'xsd:integer' },
			{ column: 'flag', label: 'flag', datatype: 'xsd:boolean' }, { column: 'js', label: 'js', datatype: 'json' },
			{ column: 'link', label: 'link', datatype: 'iri' }, { column: 'en', label: 'en' },
			{ column: 'wkt', label: 'wkt', datatype: 'wkt' }, { column: 'gj', label: 'gj' }, { column: 'wkt', label: 'centroid', datatype: 'wkt' }] }] },
	// dic-26: una etiqueta con valores sueltos en un extractor (tesela original) y filas en otro (tesela agregada)
	{ id: 'Patch', notest: true, extractors: [
		{ match: { iriRegex: '^http://ex\\.org/patch/(?<id>\\d+)$', groups: { id: 'integer' } },
			source: { endpoint: 'f', file: 'patchsp', join: [{ input: 'id', column: 'patch' }] },
			labels: ['species'], output: [{ column: 'species', label: 'species', datatype: 'iri' }] },
		{ match: { iriRegex: '^http://ex\\.org/patch/L2-(?<id>\\d+)$', groups: { id: 'integer' } },
			source: { endpoint: 'f', file: 'patchsp', join: [{ input: 'id', column: 'patch' }] }, container: 'species',
			labels: ['species', 'pct'], output: [{ column: 'species', label: 'species', datatype: 'iri' }, { column: 'pct', label: 'pct', datatype: 'xsd:decimal' }] }] }],
	queryTemplates: [],
	jsonld: {
		prefixes: { ex: EX, exs: EX + 'sub/' },
		terms: { Thing: { txt: 'ex:txt', dbl: { '@id': 'ex:dbl', '@type': 'xsd:double' }, num: 'ex:num', int: 'ex:int', flag: 'ex:flag', js: 'ex:js', link: { '@id': 'ex:link', '@type': '@id' },
			en: { '@id': 'ex:en', '@language': 'en' },
			// dic-26: GeoSPARQL, con un nodo intermedio: la geometría con IRI, compartida por el WKT y el GeoJSON, y
			// el centroide como nodo en blanco
			wkt: { '@id': 'geo:asWKT', via: 'geo:hasGeometry', viaIri: '{{{iri}}}/geometry' },
			gj: { '@id': 'geo:asGeoJSON', '@type': 'geo:geoJSONLiteral', via: 'geo:hasGeometry', viaIri: '{{{iri}}}/geometry' },
			centroid: { '@id': 'geo:asWKT', via: 'geo:hasCentroid' } },
			Patch: { species: { '@id': 'ex:species', '@type': '@id', fields: { species: 'ex:taxon', pct: 'ex:percentage' } } } }
	}
};
const ROWS = [
	{ id: 1, txt: 'comillas "dobles", barra \\ y\nsalto\ty tab; ñ, € y 🌲; control \u0001', dbl: 23.5, num: 1.25, int: 7, flag: true,
		js: '{"b":[1,2],"a":{"z":null,"y":"é"}}', link: EX + 'sub/hoja', en: 'Pine',
		wkt: 'POINT(-4.72 41.65)', gj: '{"type":"Point","coordinates":[-4.72,41.65]}' },
	{ id: 2, txt: '', dbl: 3, num: 4, int: -2, flag: false, js: '[]', link: EX + 'a b/c', en: null, wkt: null, gj: null }
];

describe('Turtle y N-Triples', { skip }, () => {
	let server, token;
	before(async () => {
		server = await startCrafts({ users: structuredClone(USERS) });
		let r = await request(server, 'PUT', '/apis/ttl', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/ttl/f/files/things', { auth: ROOT, body: JSON.stringify(ROWS), contentType: 'application/json' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/ttl/f/files/patchsp', { auth: ROOT, contentType: 'application/json',
			body: JSON.stringify([{ patch: 1, species: EX + 'taxon/1', pct: 60 }, { patch: 1, species: EX + 'taxon/2', pct: 40 }]) });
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
		assert.ok(expected.includes(`${T} <${EX}en> "Pine"@en`), expected.join('\n')); // "@language" del término
		// un valor JSON es un literal rdf:JSON canónico
		assert.ok(expected.some(t => t.startsWith(`${T} <${EX}js> `) && t.endsWith('^^<http://www.w3.org/1999/02/22-rdf-syntax-ns#JSON>')), expected.join('\n'));
		assert.match(nt, /\\u0001/);
		assert.match(nt, /\\n/);
		assert.match(ttl, /exs:hoja/); // el prefijo más concreto
		assert.match(ttl, /ex:flag true/);
	});

	test('GeoSPARQL: un nodo intermedio con IRI, compartido, y otro en blanco; el JSON no cambia', async () => {
		const GEO = 'http://www.opengis.net/ont/geosparql#';
		const T = `<${EX}thing/1>`;
		const { expected, ttl } = await sameGraphs(get, { iri: EX + 'thing/1' });
		const G1 = `<${EX}thing/1/geometry>`;
		assert.ok(expected.includes(`${T} <${GEO}hasGeometry> ${G1}`), expected.join('\n'));
		assert.ok(expected.includes(`${G1} <${GEO}asWKT> "POINT(-4.72 41.65)"^^<${GEO}wktLiteral>`), expected.join('\n'));
		assert.ok(expected.includes(`${G1} <${GEO}asGeoJSON> ${JSON.stringify(ROWS[0].gj)}^^<${GEO}geoJSONLiteral>`), expected.join('\n'));
		assert.equal(expected.filter(t => t.includes('hasGeometry')).length, 1);
		assert.ok(expected.includes(`${T} <${GEO}hasCentroid> _`), expected.join('\n'));
		assert.ok(expected.includes(`_ <${GEO}asWKT> "POINT(-4.72 41.65)"^^<${GEO}wktLiteral>`), expected.join('\n'));
		assert.match(ttl, /geo:hasCentroid \[\n\t\tgeo:asWKT "POINT\(-4\.72 41\.65\)"\^\^geo:wktLiteral\n\t\]/);
		// el JSON-LD lleva { iri, value }; el JSON, el valor de siempre
		const ld = (await get({ iri: EX + 'thing/1', format: 'jsonld' })).data;
		assert.deepEqual(ld.wkt, { iri: `${EX}thing/1/geometry`, value: 'POINT(-4.72 41.65)' });
		assert.deepEqual(ld.centroid, { value: 'POINT(-4.72 41.65)' });
		const json = (await get({ iri: EX + 'thing/1' })).data;
		assert.equal(json.wkt, 'POINT(-4.72 41.65)');
		const context = (await request(server, 'GET', '/apis/ttl/context.jsonld?id=Thing')).data['@context'];
		assert.deepEqual(context.wkt, { '@id': GEO + 'hasGeometry', '@context': { value: { '@id': GEO + 'asWKT', '@type': GEO + 'wktLiteral' } } });
		// un recurso sin geometría no tiene el nodo
		const { expected: other } = await sameGraphs(get, { iri: EX + 'thing/2' });
		assert.ok(!other.some(t => t.includes('hasGeometry') || t.includes('hasCentroid')), other.join('\n'));
	});

	test('"via" y "@language" mal puestos: errores al publicar', async () => {
		const bad = async (terms, pattern) => {
			const conf = structuredClone(api);
			conf.apiId = 'ttlbad';
			conf.jsonld = { prefixes: api.jsonld.prefixes, terms: { Thing: terms } };
			const r = await request(server, 'PUT', '/apis/ttlbad', { auth: ROOT, json: conf });
			assert.equal(r.status, 400, JSON.stringify(r.data));
			assert.match(r.data.message, pattern);
		};
		await bad({ link: { '@reverse': 'ex:link', via: 'ex:node' } }, /"via" is not for "@reverse"/);
		await bad({ wkt: { '@id': 'geo:asWKT', via: 'geo:hasGeometry', viaIri: 'http://ex.org/geometry' } }, /\{\{\{iri\}\}\}/);
		await bad({ wkt: { '@id': 'geo:asWKT', viaIri: '{{{iri}}}/g' } }, /"viaIri" needs "via"/);
		await bad({ wkt: { '@id': 'geo:asWKT', via: 'nopre:x' } }, /nopre/);
		// "@language" mal puesto
		await bad({ en: { '@id': 'ex:en', '@language': 'e s' } }, /language tag/);
		await bad({ en: { '@id': 'ex:en', '@language': 'en', '@type': 'xsd:string' } }, /"@language" is for texts/);
	});

	test('una etiqueta que es container en un extractor y valores sueltos en otro: los dos, con el mismo predicado', async () => {
		const pget = params => request(server, 'GET', `/apis/ttl/resource?${qs({ id: 'Patch', ...params })}`, { token });
		const { expected: loose } = await sameGraphs(pget, { iri: EX + 'patch/1' });
		assert.deepEqual(loose, [`<${EX}patch/1> <${EX}species> <${EX}taxon/1>`, `<${EX}patch/1> <${EX}species> <${EX}taxon/2>`].sort());
		const { expected: rows } = await sameGraphs(pget, { iri: EX + 'patch/L2-1' });
		assert.equal(rows.length, 6, rows.join('\n'));
		assert.ok(rows.some(t => t.endsWith(`<${EX}taxon> <${EX}taxon/2>`)), rows.join('\n'));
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
		// sin perder dígitos (JSON-LD a RDF, con %1.15E, daría 1.049850006103516E2)
		assert.equal(rdf.canonicalDouble(104.98500061035156), '1.0498500061035156E2');
		assert.equal(Number(rdf.canonicalDouble(0.1 + 0.2)), 0.1 + 0.2);
	});
});
