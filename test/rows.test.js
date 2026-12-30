// Pruebas de la revisión de la extracción (dic-26): nodos en blanco (filtrados en la consulta, o leídos como filas con
// "rows"), entradas de los joins sin transforms, e IRIs de las filas de los containers (rowIri)
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startCrafts, request, qs, USERS } = require('./helpers');
const { oxigraph, skip, startOxigraph } = require('./oxigraphServer');
const { sameGraphs } = require('./rdfHelpers');

const ROOT = 'root:changeme';
const EX = 'http://ex.org/';
const G = 'http://ex.org/g';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const GEO = 'http://www.opengis.net/ont/geosparql#';
const norm = v => Array.isArray(v) ? v.map(norm).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
	: v != null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)])) : v;
const same = (actual, expected, message) => assert.deepEqual(norm(actual), norm(expected), message);

const TURTLE = `
@prefix ex: <${EX}> . @prefix xsd: <${XSD}> . @prefix geo: <${GEO}> .
ex:p1 ex:measure [ ex:value "23.5"^^xsd:decimal ; ex:unit ex:M ; ex:note [ ex:x 1 ] ] , [ ex:value 1.2 ; ex:unit ex:CM ] , ex:notBlank , [ ex:other 1 ] ;
	ex:geom [ geo:asWKT "POINT(1 2)"^^geo:wktLiteral ] ;
	ex:seen [ ex:x 1 ] , [ ex:x 2 ] , ex:ok1 ;
	ex:tag [ ex:x 3 ] , "lit" , ex:t1 ;
	ex:tag2 [ ex:x 4 ] , "z" , ex:t2 ;
	ex:vname "Pino"@es .
ex:ok1 ex:name "OK" .
ex:pino ex:called "Pino"@es .
`;

const sparqlApi = base => ({
	schemaVersion: 3, apiId: 'rs', versionCode: 1,
	endpoints: [{ id: 's', type: 'sparql', sparqlURI: `${base}/sparql`, graphURI: G, sparqlUpdate: { sparqlURI: `${base}/update` } }],
	model: [{ id: 'Plot', notest: true,
		props: [
			{ label: 'measures', propiri: EX + 'measure', proptype: 'object', endpoint: 's', rowIri: 'measure/{{value}}/{{unit}}',
				rows: [{ label: 'value', propiri: EX + 'value', proptype: 'datatype', datatype: 'xsd:decimal' },
					{ label: 'unit', propiri: EX + 'unit', proptype: 'object' },
					{ label: 'note', propiri: EX + 'note', proptype: 'object' }] },
			{ label: 'hashed', propiri: EX + 'measure', proptype: 'object', endpoint: 's', rowIri: { hash: ['value'] },
				rows: [{ label: 'value', propiri: EX + 'value', proptype: 'datatype' }] },
			{ label: 'wkt', propexpr: `<${EX}geom>/<${GEO}asWKT>`, proptype: 'datatype', endpoint: 's' },
			{ label: 'hasGeom', propiri: EX + 'geom', proptype: 'datatype', altResult: '(true as ?hg)', altVariable: 'hg', endpoint: 's' },
			{ label: 'firstSeen', propiri: EX + 'seen', proptype: 'object', orderBy: '?o', limit: 1, endpoint: 's' },
			{ label: 'tags', propiri: EX + 'tag', proptype: 'datatype', endpoint: 's' },
			{ label: 'firstTag', propiri: EX + 'tag2', proptype: 'datatype', orderBy: '?o', limit: 1, endpoint: 's' },
			{ label: 'vname', propiri: EX + 'vname', proptype: 'datatype', endpoint: 's' }
		],
		joins: [
			{ label: 'seenName', type: 'sparql', endpoint: 's', input: { source: { label: 'firstSeen' } }, propiri: EX + 'name', proptype: 'datatype' },
			{ label: 'namedAs', type: 'sparql', endpoint: 's', input: { source: { label: 'vname' } }, propexpr: `^<${EX}called>`, proptype: 'object' }
		] }],
	queryTemplates: [],
	jsonld: {}
});

describe('nodos en blanco en SPARQL', { skip }, () => {
	let oxi, server, token;
	before(async () => {
		oxi = await startOxigraph({ graph: G, prefix: EX });
		oxi.load(TURTLE);
		server = await startCrafts({ users: structuredClone(USERS) });
		const r = await request(server, 'PUT', '/apis/rs', { auth: ROOT, json: sparqlApi(oxi.base) });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		token = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis.rs.readToken;
	});
	after(async () => {
		await server?.cleanup();
		await oxi?.close();
	});
	beforeEach(() => {
		oxi.requests.length = 0;
	});
	const get = (params = {}) => request(server, 'GET', '/apis/rs/resource?' + qs({ id: 'Plot', iri: EX + 'p1', ...params }), { token });

	test('los nodos en blanco se quitan en la consulta: no cuentan en "limit" y no llegan', async () => {
		await request(server, 'POST', '/apis/rs/cleanCache', { auth: ROOT });
		const r = await get();
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.equal(r.data.firstSeen, EX + 'ok1'); // antes: el primer valor (un nodo en blanco) se gastaba el limit 1
		same(r.data.tags, ['lit', EX + 't1']);
		assert.equal(r.data.wkt, 'POINT(1 2)'); // un camino a través de un nodo en blanco sigue valiendo
		assert.equal(r.data.hasGeom, true); // con altResult no se filtra
		assert.equal(r.data.firstTag, EX + 't2'); // en ORDER BY, los nodos en blanco van antes que las IRIs y los literales
		const queries = oxi.requests.map(q => q.text);
		assert.ok(queries.some(q => q.includes('FILTER(isIRI(?o))')), 'sin filtro de IRIs');
		assert.ok(queries.some(q => q.includes('FILTER(!isBlank(?o))')), 'sin filtro de nodos en blanco');
		// en las uniones no: Virtuoso no compila una UNION con un FILTER en cada rama
		assert.ok(queries.some(q => q.includes('UNION')), 'sin consultas compactadas');
		assert.ok(!queries.some(q => q.includes('UNION') && /FILTER\((isIRI|!isBlank)\(\?o\)\)/.test(q)), 'filtro de valores en una UNION');
	});

	test('una prop con "rows" lee cada nodo en blanco como una fila, con una IRI si tiene rowIri', async () => {
		const r = await get();
		const base = `${server.base}/apis/rs/id/measure/`;
		same(r.data.measures, [
			{ iri: `${base}23.5/${encodeURIComponent(EX + 'M')}`, value: 23.5, unit: EX + 'M' },
			{ iri: `${base}1.2/${encodeURIComponent(EX + 'CM')}`, value: 1.2, unit: EX + 'CM' }
			// el nodo sin ninguno de los campos no da fila; ex:notBlank no es un nodo en blanco; ex:note es otro nodo
		]);
		const hashed = r.data.hashed;
		assert.equal(hashed.length, 2); // el nodo que sólo tiene ex:other no tiene ningún campo: no es una fila
		for (const row of hashed)
			assert.match(row.iri, new RegExp(`^http://localhost:\\d+/\\.well-known/genid/rs/[A-Za-z0-9_-]{22}$`));
		// estable: la misma IRI en otra petición (sin caché)
		await request(server, 'POST', '/apis/rs/cleanCache', { auth: ROOT });
		same((await get()).data.hashed, hashed);
		assert.ok(oxi.requests.some(q => /GROUP BY \?s \?o/.test(q.text)));
	});

	test('las entradas de un join sin transforms son términos SPARQL (IRIs y textos con idioma)', async () => {
		const r = await get();
		assert.equal(r.data.seenName, 'OK');
		assert.equal(r.data.namedAs, EX + 'pino');
	});

	test('las filas son de sólo lectura: no se escriben, y un PUT no las borra', async () => {
		let r = await request(server, 'PUT', '/apis/rs/resource?' + qs({ id: 'Plot', iri: EX + 'p1' }), { auth: ROOT,
			json: { iri: EX + 'p1', measures: [{ value: 1 }] } });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.match(r.data.message, /read-only/);
		r = await request(server, 'PATCH', '/apis/rs/resource?' + qs({ id: 'Plot', iri: EX + 'p1' }), { auth: ROOT,
			json: [{ op: 'add', path: '/measures/-', value: { value: 1 } }] });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/rs/resource?' + qs({ id: 'Plot', iri: EX + 'p1' }), { auth: ROOT,
			json: { iri: EX + 'p1', tags: ['nuevo'] } });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		r = await get();
		assert.equal(r.data.measures.length, 2);
		assert.equal(r.data.tags, 'nuevo');
		// el PUT quitó ex:seen (no venía), pero sólo lo que se lee: los nodos en blanco siguen ahí
		const seen = oxi.store.match(oxigraph.namedNode(EX + 'p1'), oxigraph.namedNode(EX + 'seen'), null, oxigraph.namedNode(G));
		assert.deepEqual(seen.map(q => q.object.termType), ['BlankNode', 'BlankNode']);
		const tags = oxi.store.match(oxigraph.namedNode(EX + 'p1'), oxigraph.namedNode(EX + 'tag'), null, oxigraph.namedNode(G));
		same(tags.map(q => q.object.termType === 'BlankNode' ? '_' : q.object.value), ['_', 'nuevo']);
	});

	test('en JSON-LD, las filas son nodos con los predicados de sus campos', async () => {
		const r = await get({ format: 'jsonld' });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		const ctx = (await (await fetch(r.data['@context'])).json())['@context'];
		assert.deepEqual(ctx.measures['@id'], EX + 'measure');
		assert.deepEqual(ctx.measures['@context'].value, { '@id': EX + 'value', '@type': XSD + 'decimal' });
		assert.deepEqual(ctx.measures['@context'].unit, { '@id': EX + 'unit', '@type': '@id' });
		const row = r.data.measures.find(m => m.unit === EX + 'M');
		assert.equal(row.value, '23.5');
		assert.match(row.iri, /\/apis\/rs\/id\/measure\//);
	});

	test('Turtle y N-Triples: las filas con IRI y sin ella, el mismo grafo que el JSON-LD', async () => {
		const { expected, ttl } = await sameGraphs(get, {});
		assert.ok(expected.some(t => t.startsWith(`<${EX}p1> <${EX}measure> <`) && t.includes('/apis/rs/id/measure/')), expected.join('\n'));
		assert.match(ttl, /\/apis\/rs\/id\/measure\//);
	});

	test('errores de "rows" y "rowIri" al publicar', async () => {
		const bad = async (change, pattern) => {
			const conf = sparqlApi(oxi.base);
			conf.apiId = 'rsbad';
			change(conf.model[0].props[0]);
			const r = await request(server, 'PUT', '/apis/rsbad', { auth: ROOT, json: conf });
			assert.equal(r.status, 400, JSON.stringify(r.data));
			assert.match(r.data.message, pattern);
		};
		await bad(p => p.proptype = 'datatype', /proptype "object"/);
		await bad(p => p.limit = 2, /"limit" cannot go with "rows"/);
		await bad(p => p.rows.push({ label: 'value', propiri: EX + 'x', proptype: 'datatype' }), /duplicate field "value"/);
		await bad(p => p.rowIri = 'm/{{nada}}', /"nada" is not a field/);
		await bad(p => { delete p.rows; }, /only for properties with "rows"/);
		await bad(p => { delete p.rows; delete p.rowIri; p.restrictions = ['?o <http://ex.org/p> ?crafts_label .']; }, /"crafts_" are reserved/);
	});
});

describe('rowIri en los containers de ficheros', () => {
	let server, token, warnings;
	const api = rowIri => ({
		schemaVersion: 3, apiId: 'rw', versionCode: 1,
		endpoints: [{ id: 'f', type: 'files', files: [{ alias: 'trees', format: 'csv', primaryKey: ['plot', 'code'] }] }],
		model: [{ id: 'Plot', notest: true, extractors: [
			{ match: { iriRegex: '^http://ex\\.org/plot/(?<id>\\d+)$' }, source: { endpoint: 'f', file: 'trees', join: [{ input: 'id', column: 'plot' }] },
				container: 'trees', labels: ['species', 'n'], rowIri,
				output: [{ column: 'code', label: 'code' }, { column: 'species', label: 'species', datatype: 'iri' }, { column: 'n', label: 'n', datatype: 'xsd:integer' }] },
			// otro extractor con el mismo container que encaja con la misma IRI: sus filas se juntan
			{ match: { iriRegex: '^http://ex\\.org/plot/(?<id>\\d+)$' }, source: { endpoint: 'f', file: 'more', join: [{ input: 'id', column: 'plot' }] },
				container: 'trees', labels: ['species', 'n'], rowIri,
				output: [{ column: 'code', label: 'code' }, { column: 'species', label: 'species', datatype: 'iri' }, { column: 'n', label: 'n', datatype: 'xsd:integer' }] },
			{ match: { iriRegex: '^http://ex\\.org/plot/(?<id>\\d+)$' }, source: { endpoint: 'f', file: 'trees', join: [{ input: 'id', column: 'plot' }] },
				container: 'hashed', labels: ['n'], rowIri: { hash: ['code'], base: 'https://example.org/genid/' },
				output: [{ column: 'code', label: 'code' }, { column: 'n', label: 'n', datatype: 'xsd:integer' }] },
			{ match: { iriRegex: '^http://ex\\.org/plot/(?<id>\\d+)$' }, source: { endpoint: 'f', file: 'trees', join: [{ input: 'id', column: 'plot' }] },
				container: 'absolute', labels: ['n'], rowIri: '{{{iri}}}#tree-{{code}}',
				output: [{ column: 'code', label: 'code' }, { column: 'n', label: 'n', datatype: 'xsd:integer' }] }
		] }],
		queryTemplates: [],
		jsonld: { prefixes: { ex: EX }, terms: { Plot: { trees: { '@id': 'ex:tree', fields: { species: 'ex:species', n: 'ex:count' } } } } }
	});
	before(async () => {
		server = await startCrafts({ users: structuredClone(USERS) });
		let r = await request(server, 'PUT', '/apis/rw', { auth: ROOT, json: api('tree/{{id}}/{{code}}') });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		warnings = r.data.warnings ?? [];
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rowiri-'));
		fs.writeFileSync(path.join(dir, 'trees.csv'), `plot,code,species,n\n1,PS,${EX}sp/PS,3\n1,QI,${EX}sp/QI,1\n`);
		r = await request(server, 'PUT', '/apis/rw/f/files/trees', { auth: ROOT, body: fs.readFileSync(path.join(dir, 'trees.csv')), contentType: 'text/csv' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		fs.writeFileSync(path.join(dir, 'more.csv'), `plot,code,species,n\n1,PP,${EX}sp/PP,7\n`);
		r = await request(server, 'PUT', '/apis/rw/f/files/more', { auth: ROOT, body: fs.readFileSync(path.join(dir, 'more.csv')), contentType: 'text/csv' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		token = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis.rw.readToken;
	});
	after(async () => {
		await server?.cleanup();
	});
	const get = params => request(server, 'GET', '/apis/rw/resource?' + qs({ id: 'Plot', iri: EX + 'plot/1', ...params }), { token });

	test('una plantilla relativa cuelga del espacio de la API; una absoluta va tal cual; un hash tras su base', async () => {
		const r = await get();
		assert.equal(r.status, 200, JSON.stringify(r.data));
		same(r.data.trees, [
			{ iri: `${server.base}/apis/rw/id/tree/1/PS`, species: EX + 'sp/PS', n: 3 },
			{ iri: `${server.base}/apis/rw/id/tree/1/QI`, species: EX + 'sp/QI', n: 1 },
			{ iri: `${server.base}/apis/rw/id/tree/1/PP`, species: EX + 'sp/PP', n: 7 } // del otro extractor
		]);
		same(r.data.absolute.map(row => row.iri), [EX + 'plot/1#tree-PS', EX + 'plot/1#tree-QI']);
		for (const row of r.data.hashed)
			assert.match(row.iri, /^https:\/\/example\.org\/genid\/[A-Za-z0-9_-]{22}$/);
		assert.notEqual(r.data.hashed[0].iri, r.data.hashed[1].iri);
		assert.deepEqual(warnings.filter(w => w.includes('rowIri')), []);
	});

	test('en JSON-LD, una fila con IRI es un nodo con nombre', async () => {
		const r = await get({ format: 'jsonld' });
		const row = r.data.trees.find(t => t.n === 3);
		assert.deepEqual(row, { iri: `${server.base}/apis/rw/id/tree/1/PS`, species: EX + 'sp/PS', n: 3 });
	});

	test('Turtle y N-Triples de las filas con IRI de ficheros', { skip }, async () => {
		const { expected } = await sameGraphs(get, {});
		assert.ok(expected.includes(`<${EX}plot/1> <${EX}tree> <${server.base}/apis/rw/id/tree/1/PP>`), expected.join('\n'));
	});

	test('aviso si la IRI no depende de toda la clave primaria; error con un nombre que no existe', async () => {
		let r = await request(server, 'PUT', '/apis/rw2', { auth: ROOT, json: { ...api('tree/{{code}}'), apiId: 'rw2' } });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		assert.ok(r.data.warnings.some(w => /does not depend on the column "plot"/.test(w)), JSON.stringify(r.data.warnings));
		r = await request(server, 'PUT', '/apis/rw3', { auth: ROOT, json: { ...api('tree/{{nada}}'), apiId: 'rw3' } });
		assert.equal(r.status, 400, JSON.stringify(r.data));
		assert.match(r.data.message, /"nada" is not a field/);
	});
});
