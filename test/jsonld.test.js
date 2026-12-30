// Pruebas del JSON-LD de los recursos (dic-26): negociación, contexto público, términos deducidos y configurados, y
// las triplas que salen (se cargan en Oxigraph, que procesa JSON-LD 1.1, con los contextos del servidor ya puestos)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startCrafts, request, qs, USERS } = require('./helpers');
const { oxigraph, skip, startOxigraph } = require('./oxigraphServer');

const ROOT = 'root:changeme';
const EX = 'http://ex.org/';
const G = 'http://ex.org/g';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const GEO = 'http://www.opengis.net/ont/geosparql#';
const LD = 'application/ld+json';
// los valores de una etiqueta no tienen orden: se comparan ordenados
const norm = v => Array.isArray(v) ? v.map(norm).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
	: v != null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)])) : v;
const same = (actual, expected, message) => assert.deepEqual(norm(actual), norm(expected), message);

const TURTLE = `
@prefix ex: <${EX}> . @prefix xsd: <${XSD}> .
ex:sp1 a ex:Species ; ex:name "Pinus sylvestris" ; ex:vulgar "Pino silvestre"@es, "Pino albar"@es, "Scots pine"@en ;
	ex:height "23.5"^^xsd:decimal ; ex:taxon ex:tax1 ; ex:born "2020-01-02"^^xsd:date ; ex:a "uno" ; ex:code "C1" .
ex:sp2 a ex:Species ; ex:name "Quercus ilex" ; ex:vulgar "Encina"@es, "holm oak" .
ex:tax1 ex:rank "species" .
ex:forest1 ex:contains ex:sp1 .
`;

const ldApi = sparql => ({
	schemaVersion: 3, apiId: 'ld', versionCode: 1,
	endpoints: [{ id: 's', type: 'sparql', sparqlURI: `${sparql}/sparql`, graphURI: G }, { id: 'f', type: 'files' }],
	model: [
		{ id: 'Species', notest: true,
			types: [{ label: 'types', endpoint: 's' },
				{ label: 'isSpecies', endpoint: 's', altResult: '(true as ?isSpecies)', altVariable: 'isSpecies', restrictions: [`VALUES ?o { <${EX}Species> }`] }],
			props: [
				{ label: 'name', propiri: EX + 'name', proptype: 'datatype', endpoint: 's' },
				{ label: 'vulgar', propiri: EX + 'vulgar', proptype: 'datatype', endpoint: 's' },
				{ label: 'height', propiri: EX + 'height', proptype: 'datatype', datatype: 'xsd:decimal', endpoint: 's' },
				{ label: 'born', propiri: EX + 'born', proptype: 'datatype', datatype: 'xsd:date', endpoint: 's' },
				{ label: 'taxon', propiri: EX + 'taxon', proptype: 'object', targetId: 'Taxon', embed: true, endpoint: 's' },
				{ label: 'inForest', propexpr: `^<${EX}contains>`, proptype: 'object', endpoint: 's' },
				{ label: 'either', propexpr: `<${EX}a>|<${EX}b>`, proptype: 'datatype', endpoint: 's' },
				{ label: 'code', propiri: EX + 'code', proptype: 'datatype', endpoint: 's',
					transforms: [{ operation: 'lowercase' }] }
			] },
		{ id: 'Taxon', notest: true, props: [{ label: 'rank', propiri: EX + 'rank', proptype: 'datatype', endpoint: 's' }] },
		{ id: 'Plot', notest: true, extractors: [
			{ match: { iriRegex: '^http://ex\\.org/plot/(?<id>\\d+)$', groups: { id: 'integer' } },
				source: { endpoint: 'f', file: 'plots', join: [{ input: 'id', column: 'id' }] },
				labels: ['lat', 'lng', 'province', 'day', 'geom', 'note'],
				output: [{ column: 'lat', label: 'lat', datatype: 'xsd:decimal' }, { column: 'lng', label: 'lng', datatype: 'xsd:decimal' },
					{ column: 'prov', label: 'provCode', datatype: 'xsd:integer' }, { column: 'day', label: 'day', datatype: 'xsd:date' },
					{ column: 'geom', label: 'geom', datatype: 'json' }, { column: 'note', label: 'note' }],
				transforms: [{ operation: 'mustache', source: 'provCode', variable: 'province', template: 'http://ex.org/prov/{{provCode}}' }] },
			{ match: { iriRegex: '^http://ex\\.org/plot/(?<id>\\d+)$', groups: { id: 'integer' } },
				source: { endpoint: 'f', file: 'trees', join: [{ input: 'id', column: 'plot' }] },
				container: 'trees', labels: ['species', 'n', 'dbh'],
				output: [{ column: 'species', label: 'species', datatype: 'iri' }, { column: 'n', label: 'n', datatype: 'xsd:integer' },
					{ column: 'dbh', label: 'dbh', datatype: 'xsd:decimal' }],
				targets: [{ label: 'species', targetId: 'Species' }] }
		] }
	],
	queryTemplates: [],
	jsonld: {
		prefixes: { ex: EX, wgs: 'http://www.w3.org/2003/01/geo/wgs84_pos#' },
		terms: {
			Species: { name: 'ex:scientificName', isSpecies: null },
			Plot: {
				lat: 'wgs:lat', lng: 'wgs:long', day: 'ex:day', note: 'ex:note',
				province: { '@id': 'ex:province', '@type': '@id' },
				geom: { '@id': 'geo:asGeoJSON', '@type': 'geo:geoJSONLiteral' },
				trees: { '@id': 'ex:tree', fields: { species: 'ex:species', n: 'ex:count' } }
			}
		}
	}
});
// otra API que toma especies de "ld": por un extractor "crafts" y delegando un elemento
const otherApi = () => ({
	schemaVersion: 3, apiId: 'ld2', versionCode: 1,
	endpoints: [{ id: 'c', type: 'crafts', api: 'ld' }],
	model: [
		{ id: 'Sp', notest: true, extractors: [{ source: { endpoint: 'c', element: 'Species' },
			output: [{ label: 'name', as: 'nombre' }, { label: 'vulgar' }, { label: 'isSpecies' }] }] },
		{ id: 'Delegated', notest: true, source: { endpoint: 'c', element: 'Species' } }
	],
	queryTemplates: [],
	jsonld: {}
});
const plainApi = () => ({
	schemaVersion: 3, apiId: 'plain', versionCode: 1,
	endpoints: [{ id: 'f', type: 'files' }],
	model: [{ id: 'Plot', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/plot/(?<id>\\d+)$', groups: { id: 'integer' } },
		source: { endpoint: 'f', file: 'plots', join: [{ input: 'id', column: 'id' }] }, labels: ['lat'], output: [{ column: 'lat', label: 'lat' }] }] }],
	queryTemplates: []
});

// pone en un documento los contextos del servidor (los procesadores los descargarían) y lo carga en Oxigraph
async function triplesOf(server, doc) {
	const cache = new Map();
	const inline = async value => {
		if (Array.isArray(value))
			return Promise.all(value.map(inline));
		if (value == null || typeof value !== 'object')
			return value;
		const out = {};
		for (const [k, v] of Object.entries(value)) {
			if (k === '@context' && typeof v === 'string') {
				if (!cache.has(v)) {
					const res = await fetch(v);
					assert.equal(res.status, 200, v);
					cache.set(v, (await res.json())['@context']);
					cache.set(v, await inline(cache.get(v)));
				}
				out[k] = cache.get(v);
			}
			else
				out[k] = await inline(v);
		}
		return out;
	};
	const store = new oxigraph.Store();
	store.load(JSON.stringify(await inline(doc)), { format: LD });
	const term = t => t.termType === 'NamedNode' ? `<${t.value.replace(EX, 'ex:').replace(GEO, 'geo:')}>`
		: t.termType === 'BlankNode' ? '_' : JSON.stringify(t.value) + (t.language ? '@' + t.language : '^^' + t.datatype.value.replace(XSD, 'xsd:').replace(GEO, 'geo:'));
	return store.match().map(q => `${term(q.subject)} ${term(q.predicate)} ${term(q.object)}`).sort();
}

describe('JSON-LD de los recursos', { skip }, () => {
	let oxi, server, token, token2, warnings;
	before(async () => {
		oxi = await startOxigraph({ graph: G, prefix: EX });
		oxi.load(TURTLE);
		server = await startCrafts({ users: structuredClone(USERS) });
		let r = await request(server, 'PUT', '/apis/ld', { auth: ROOT, json: ldApi(oxi.base) });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		warnings = r.data.warnings;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonld-'));
		fs.writeFileSync(path.join(dir, 'plots.csv'), 'id,lat,lng,prov,day,geom,note\n1,42.81234,-2.5,47,2019-06-12,"{""type"":""Point"",""coordinates"":[-2.5,42.81234]}",hola\n');
		fs.writeFileSync(path.join(dir, 'trees.csv'), `plot,species,n,dbh\n1,${EX}sp1,3,21.5\n1,${EX}sp2,1,40.25\n`);
		for (const file of ['plots', 'trees']) {
			r = await request(server, 'PUT', `/apis/ld/f/files/${file}`, { auth: ROOT, body: fs.readFileSync(path.join(dir, file + '.csv')), contentType: 'text/csv' });
			assert.equal(r.status, 201, JSON.stringify(r.data));
		}
		r = await request(server, 'PUT', '/apis/ld2', { auth: ROOT, json: otherApi() });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/plain', { auth: ROOT, json: plainApi() });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/plain/f/files/plots', { auth: ROOT, body: fs.readFileSync(path.join(dir, 'plots.csv')), contentType: 'text/csv' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		const apis = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis;
		token = apis.ld.readToken;
		token2 = apis.ld2.readToken;
	});
	after(async () => {
		await server?.cleanup();
		await oxi?.close();
	});
	const get = (route, params, headers = {}, t = token) => request(server, 'GET', `${route}?${qs(params)}`, { token: t, headers });

	test('la publicación avisa de las etiquetas que el JSON-LD deja fuera, y por qué', () => {
		assert.ok(Array.isArray(warnings), 'sin avisos');
		const species = warnings.find(w => w.includes('"Species"'));
		assert.match(species, /either \(a property path with no single predicate: give it one in jsonld.terms\)/);
		assert.match(species, /code \(values changed by transforms\)/);
		assert.doesNotMatch(species, /isSpecies/); // quitada a propósito (null)
		assert.match(warnings.find(w => w.includes('"Plot"')), /trees\.dbh \(no predicate\)/);
	});

	test('sin pedirlo, el JSON de siempre (también con */*), y la respuesta varía con Accept', async () => {
		for (const accept of [undefined, '*/*', 'application/json', 'application/json, application/ld+json']) {
			const r = await get('/apis/ld/resource', { id: 'Species', iri: EX + 'sp2' }, accept ? { Accept: accept } : {});
			assert.equal(r.status, 200, JSON.stringify(r.data));
			assert.match(r.headers.get('content-type'), /^application\/json/);
			assert.match(r.headers.get('vary') ?? '', /Accept/);
			same(r.data, { iri: EX + 'sp2', types: EX + 'Species', isSpecies: true, name: 'Quercus ilex', vulgar: [{ es: 'Encina' }, 'holm oak'] });
		}
	});

	test('con Accept: application/ld+json, el recurso en JSON-LD con las mismas etiquetas', async () => {
		const r = await get('/apis/ld/resource', { id: 'Species', iri: EX + 'sp1' }, { Accept: LD });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.match(r.headers.get('content-type'), /^application\/ld\+json/);
		same(r.data, {
			'@context': `${server.base}/apis/ld/context.jsonld?id=Species`,
			iri: EX + 'sp1',
			types: EX + 'Species',
			name: 'Pinus sylvestris',
			vulgar: { es: ['Pino silvestre', 'Pino albar'], en: 'Scots pine' },
			height: '23.5',
			born: '2020-01-02',
			taxon: { iri: EX + 'tax1', rank: 'species' },
			inForest: EX + 'forest1'
		});
		assert.deepEqual(await triplesOf(server, r.data), [
			'<ex:forest1> <ex:contains> <ex:sp1>',
			'<ex:sp1> <ex:born> "2020-01-02"^^xsd:date',
			'<ex:sp1> <ex:height> "23.5"^^xsd:decimal',
			'<ex:sp1> <ex:scientificName> "Pinus sylvestris"^^xsd:string',
			'<ex:sp1> <ex:taxon> <ex:tax1>',
			'<ex:sp1> <ex:vulgar> "Pino albar"@es',
			'<ex:sp1> <ex:vulgar> "Pino silvestre"@es',
			'<ex:sp1> <ex:vulgar> "Scots pine"@en',
			'<ex:sp1> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <ex:Species>',
			'<ex:tax1> <ex:rank> "species"^^xsd:string'
		]);
	});

	test('textos con idioma y sin él en la misma etiqueta: objetos de valor', async () => {
		const r = await get('/apis/ld/resource', { id: 'Species', iri: EX + 'sp2', format: 'jsonld' });
		same(r.data.vulgar, [{ '@value': 'Encina', '@language': 'es' }, 'holm oak']);
		const triples = await triplesOf(server, r.data);
		assert.ok(triples.includes('<ex:sp2> <ex:vulgar> "Encina"@es'));
		assert.ok(triples.includes('<ex:sp2> <ex:vulgar> "holm oak"^^xsd:string'));
	});

	test('ficheros: tipos de las salidas, predicados de la configuración y filas de un container como nodos en blanco', async () => {
		const r = await get('/apis/ld/resources', { id: 'Plot', iris: EX + 'plot/1', format: 'jsonld' });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data['@context'], `${server.base}/apis/ld/context.jsonld?id=Plot`);
		const [plot] = r.data['@graph'];
		assert.equal(plot.lat, '42.81234');
		assert.equal(plot.province, EX + 'prov/47');
		assert.equal(plot.geom, '{"type":"Point","coordinates":[-2.5,42.81234]}');
		assert.equal(plot.provCode, undefined);
		same(plot.trees, [{ species: EX + 'sp1', n: 3 }, { species: EX + 'sp2', n: 1 }]);
		assert.deepEqual(await triplesOf(server, r.data), [
			'<ex:plot/1> <ex:day> "2019-06-12"^^xsd:date',
			'<ex:plot/1> <ex:note> "hola"^^xsd:string',
			'<ex:plot/1> <ex:province> <ex:prov/47>',
			'<ex:plot/1> <ex:tree> _',
			'<ex:plot/1> <ex:tree> _',
			'<ex:plot/1> <geo:asGeoJSON> "{\\"type\\":\\"Point\\",\\"coordinates\\":[-2.5,42.81234]}"^^geo:geoJSONLiteral',
			'<ex:plot/1> <http://www.w3.org/2003/01/geo/wgs84_pos#lat> "42.81234"^^xsd:decimal',
			'<ex:plot/1> <http://www.w3.org/2003/01/geo/wgs84_pos#long> "-2.5"^^xsd:decimal',
			'_ <ex:count> "1"^^xsd:integer',
			'_ <ex:count> "3"^^xsd:integer',
			'_ <ex:species> <ex:sp1>',
			'_ <ex:species> <ex:sp2>'
		]);
	});

	test('el contexto es público y describe cada etiqueta con término', async () => {
		const res = await fetch(`${server.base}/apis/ld/context.jsonld?id=Species`);
		assert.equal(res.status, 200);
		assert.match(res.headers.get('content-type'), /^application\/ld\+json/);
		const { '@context': ctx } = await res.json();
		assert.equal(ctx['@version'], 1.1);
		assert.equal(ctx.iri, '@id');
		assert.deepEqual(ctx.vulgar, { '@id': EX + 'vulgar', '@container': '@language' });
		assert.deepEqual(ctx.height, { '@id': EX + 'height', '@type': XSD + 'decimal' });
		assert.deepEqual(ctx.taxon, { '@id': EX + 'taxon', '@type': '@id', '@context': `${server.base}/apis/ld/context.jsonld?id=Taxon` });
		assert.deepEqual(ctx.inForest, { '@reverse': EX + 'contains', '@type': '@id' });
		for (const label of ['isSpecies', 'either', 'code'])
			assert.equal(ctx[label], undefined, label);
		const plot = (await (await fetch(`${server.base}/apis/ld/context.jsonld?id=Plot`)).json())['@context'];
		assert.deepEqual(plot.trees, { '@id': EX + 'tree', '@context': {
			species: { '@id': EX + 'species', '@type': '@id', '@context': `${server.base}/apis/ld/context.jsonld?id=Species` },
			n: { '@id': EX + 'count', '@type': XSD + 'integer' } } });
		assert.equal((await fetch(`${server.base}/apis/ld/context.jsonld?id=Nada`)).status, 404);
		assert.equal((await fetch(`${server.base}/apis/plain/context.jsonld?id=Plot`)).status, 404);
	});

	test('otra API toma los términos de la API de la que compone (extractor "crafts" y elemento delegado)', async () => {
		let r = await get('/apis/ld2/resource', { id: 'Sp', iri: EX + 'sp1', format: 'jsonld' }, {}, token2);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		same(r.data, { '@context': `${server.base}/apis/ld2/context.jsonld?id=Sp`, iri: EX + 'sp1', nombre: 'Pinus sylvestris',
			vulgar: { es: ['Pino silvestre', 'Pino albar'], en: 'Scots pine' } });
		let triples = await triplesOf(server, r.data);
		assert.ok(triples.includes('<ex:sp1> <ex:scientificName> "Pinus sylvestris"^^xsd:string'));
		r = await get('/apis/ld2/resource', { id: 'Delegated', iri: EX + 'sp1', format: 'jsonld' }, {}, token2);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data.height, '23.5');
		assert.deepEqual(r.data.taxon, { iri: EX + 'tax1', rank: 'species' });
		triples = await triplesOf(server, r.data);
		assert.ok(triples.includes('<ex:tax1> <ex:rank> "species"^^xsd:string'));
		assert.ok(triples.includes('<ex:forest1> <ex:contains> <ex:sp1>'));
	});

	test('406 si se pide JSON-LD a una API sin "jsonld"; ?format=json da JSON aunque Accept pida JSON-LD', async () => {
		const plainToken = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis.plain.readToken;
		let r = await get('/apis/plain/resource', { id: 'Plot', iri: EX + 'plot/1' }, { Accept: LD }, plainToken);
		assert.equal(r.status, 406, JSON.stringify(r.data));
		r = await get('/apis/plain/resource', { id: 'Plot', iri: EX + 'plot/1' }, {}, plainToken);
		assert.equal(r.status, 200);
		r = await get('/apis/ld/resource', { id: 'Species', iri: EX + 'sp2', format: 'json' }, { Accept: LD });
		assert.match(r.headers.get('content-type'), /^application\/json/);
		assert.equal(r.data.isSpecies, true);
	});

	test('errores de "jsonld" al publicar', async () => {
		const bad = async (jsonld, pattern) => {
			const r = await request(server, 'PUT', '/apis/ldbad', { auth: ROOT, json: { ...ldApi(oxi.base), apiId: 'ldbad', jsonld } });
			assert.equal(r.status, 400, JSON.stringify(r.data));
			assert.match(r.data.message, pattern);
		};
		await bad({ terms: { Species: { name: 'nope:x' } } }, /unknown prefix "nope"/);
		await bad({ terms: { Species: { nada: 'ex:x' } } }, /has no label "nada"/);
		await bad({ terms: { Nada: {} } }, /no element "Nada"/);
		await bad({ terms: { Species: { name: { '@id': EX + 'a', '@reverse': EX + 'b' } } } }, /cannot go together/);
		await bad({ terms: { Species: { name: { '@id': EX + 'a', fields: {} } } } }, /only for labels that are containers/);
		await bad({ terms: { Plot: { trees: { fields: { nada: 'ex:x' } } } } }, /no field "nada"/);
		await bad({ terms: { Species: { name: 'relativo' } } }, /not an absolute IRI nor a CURIE/);
	});

	test('el OpenAPI de la API documenta el JSON-LD', async () => {
		const r = await request(server, 'GET', '/apis/ld/openapi.json', { token });
		const op = r.data.paths['/resource/Species'].get;
		assert.ok(op.responses[200].content[LD]);
		assert.ok(op.responses[200].content['text/turtle']);
		assert.ok(op.responses[200].content['application/n-triples']);
		assert.deepEqual(op.parameters.find(p => p.name === 'format').schema.enum, ['json', 'jsonld', 'ttl', 'nt']);
	});

	// dic-26: Turtle y N-Triples dan el mismo grafo que el JSON-LD (los nodos en blanco se comparan como "_")
	const rdfTriples = (text, format) => {
		const store = new oxigraph.Store();
		store.load(text, { format });
		const term = t => t.termType === 'NamedNode' ? `<${t.value.replace(EX, 'ex:').replace(GEO, 'geo:')}>`
			: t.termType === 'BlankNode' ? '_' : JSON.stringify(t.value) + (t.language ? '@' + t.language : '^^' + t.datatype.value.replace(XSD, 'xsd:').replace(GEO, 'geo:'));
		return store.match().map(q => `${term(q.subject)} ${term(q.predicate)} ${term(q.object)}`).sort();
	};
	const CASES = [
		['/apis/ld/resource', { id: 'Species', iri: EX + 'sp1' }],
		['/apis/ld/resource', { id: 'Species', iri: EX + 'sp2' }],
		['/apis/ld/resource', { id: 'Plot', iri: EX + 'plot/1' }],
		['/apis/ld/resources', [['id', 'Species'], ['iris', EX + 'sp1'], ['iris', EX + 'sp2'], ['iris', EX + 'nada']]],
		['/apis/ld2/resource', { id: 'Sp', iri: EX + 'sp1' }, 'ld2'],
		['/apis/ld2/resource', { id: 'Delegated', iri: EX + 'sp1' }, 'ld2']
	];
	test('Turtle y N-Triples: el mismo grafo que el JSON-LD, por Accept y por ?format', async () => {
		for (const [route, params, apiId] of CASES) {
			const t = apiId === 'ld2' ? token2 : token;
			const ld = await get(route, params, { Accept: LD }, t);
			assert.equal(ld.status, 200, JSON.stringify(ld.data));
			const expected = await triplesOf(server, ld.data);
			assert.ok(expected.length > 0, route);
			for (const [accept, format, type] of [['text/turtle', 'ttl', 'text/turtle'], ['application/n-triples', 'nt', 'application/n-triples']]) {
				for (const r of [await get(route, params, { Accept: accept }, t), await get(route, [...(Array.isArray(params) ? params : Object.entries(params)), ['format', format]], {}, t)]) {
					assert.equal(r.status, 200, String(r.data));
					assert.match(r.headers.get('content-type'), new RegExp('^' + type.replace('/', '\\/') + '; charset=utf-8'));
					assert.match(r.headers.get('vary') ?? '', /Accept/);
					assert.deepEqual(rdfTriples(r.data, type), expected, `${route} ${JSON.stringify(params)} ${format}`);
				}
			}
		}
	});

	test('Turtle: prefijos usados, "a", literales abreviados y filas dentro de [ ]', async () => {
		let r = await get('/apis/ld/resource', { id: 'Species', iri: EX + 'sp1', format: 'ttl' });
		const ttl = r.data;
		assert.match(ttl, /^@prefix ex: <http:\/\/ex\.org\/> \.$/m);
		assert.match(ttl, /^@prefix xsd: </m);
		assert.doesNotMatch(ttl, /@prefix (owl|rdfs|wgs):/); // sólo los que se usan
		assert.match(ttl, /^ex:sp1\n\ta ex:Species ;$/m);
		assert.match(ttl, /ex:height 23\.5 ;/); // xsd:decimal sin comillas
		assert.match(ttl, /ex:born "2020-01-02"\^\^xsd:date/);
		assert.match(ttl, /ex:vulgar ("Pino silvestre"@es|"Pino albar"@es|"Scots pine"@en)(, ("Pino silvestre"@es|"Pino albar"@es|"Scots pine"@en)){2}/);
		assert.match(ttl, /^ex:forest1\n\tex:contains ex:sp1 \.$/m); // la etiqueta inversa
		r = await get('/apis/ld/resource', { id: 'Plot', iri: EX + 'plot/1', format: 'ttl' });
		assert.match(r.data, /ex:tree \[\n\t\tex:species ex:sp[12] ;\n\t\tex:count [13]\n\t\]/);
		assert.match(r.data, /wgs:lat 42\.81234|wgs:lat "42\.81234"\^\^xsd:decimal/);
		assert.match(r.data, /geo:asGeoJSON "\{\\"type\\":\\"Point\\",\\"coordinates\\":\[-2\.5,42\.81234\]\}"\^\^geo:geoJSONLiteral/);
		assert.match(r.data, /^<http:\/\/ex\.org\/plot\/1>$/m); // "plot/1" no vale como nombre local
		// N-Triples: una tripla por línea, sin prefijos y con los nodos en blanco con etiqueta
		r = await get('/apis/ld/resource', { id: 'Plot', iri: EX + 'plot/1', format: 'nt' });
		const lines = r.data.trim().split('\n');
		assert.ok(lines.every(l => / \.$/.test(l) && !l.startsWith('@')));
		assert.ok(lines.some(l => /^<http:\/\/ex\.org\/plot\/1> <http:\/\/ex\.org\/tree> _:b\d+ \.$/.test(l)));
	});

	test('406 si se pide Turtle o N-Triples a una API sin "jsonld"', async () => {
		const plainToken = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis.plain.readToken;
		for (const headers of [{ Accept: 'text/turtle' }, { Accept: 'application/n-triples' }]) {
			const r = await get('/apis/plain/resource', { id: 'Plot', iri: EX + 'plot/1' }, headers, plainToken);
			assert.equal(r.status, 406, JSON.stringify(r.data));
		}
		const r = await get('/apis/plain/resource', { id: 'Plot', iri: EX + 'plot/1', format: 'ttl' }, {}, plainToken);
		assert.equal(r.status, 406);
	});
});

describe('consultas: application/sparql-results+json y variables', () => {
	let server, token;
	before(async () => {
		server = await startCrafts({ users: structuredClone(USERS) });
		const api = {
			schemaVersion: 3, apiId: 'q', versionCode: 1,
			endpoints: [{ id: 'f', type: 'files' }],
			model: [],
			queryTemplates: [{ id: 'uno', endpoint: 'f', parameters: [], template: 'SELECT 1 AS n', variables: [{ label: 'n', type: 'integer' }] }]
		};
		let r = await request(server, 'PUT', '/apis/q', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/q2', { auth: ROOT, json: { ...api, apiId: 'q2', queryTemplates: [{ ...api.queryTemplates[0], variables: [] }] } });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.match(r.data.message, /need at least one typed variable/);
		token = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis.q.readToken;
	});
	after(async () => {
		await server?.cleanup();
	});

	test('el tipo de la respuesta, según Accept', async () => {
		let r = await request(server, 'GET', '/apis/q/query?id=uno', { token });
		assert.match(r.headers.get('content-type'), /^application\/json/);
		assert.match(r.headers.get('vary') ?? '', /Accept/);
		r = await request(server, 'GET', '/apis/q/query?id=uno', { token, headers: { Accept: 'application/sparql-results+json' } });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.match(r.headers.get('content-type'), /^application\/sparql-results\+json/);
		assert.deepEqual(r.data.results.bindings, [{ n: { type: 'literal', datatype: XSD + 'integer', value: '1' } }]);
	});
});
