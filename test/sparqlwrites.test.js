// Pruebas de las escrituras SPARQL (dic-26, fase 5, paso 3), contra un almacén RDF de verdad (Oxigraph, en memoria)
// servido como un punto SPARQL al estilo de Virtuoso: consultas con "query" y default-graph-uri, y actualizaciones
// también con "query" (o "update")
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
// (oxigraph es una dependencia de desarrollo: sin ella, estas pruebas se saltan)
let oxigraph = null;
try {
	oxigraph = require('oxigraph');
} catch {
	// npm install --save-dev oxigraph
}
const skip = oxigraph == null ? 'oxigraph no está instalado (npm install --save-dev oxigraph)' : false;
const { startCrafts, request, qs, USERS } = require('./helpers');

const ROOT = 'root:changeme';
const EX = 'http://ex.org/';
const G = 'http://ex.org/graph/data';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

// punto SPARQL sobre Oxigraph; guarda las peticiones (método, parámetros) para comprobarlas
async function startOxigraph() {
	const store = new oxigraph.Store();
	const requests = [];
	let failUpdates = false;
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', c => body += c);
		req.on('end', () => {
			const url = new URL(req.url, 'http://localhost');
			const params = new URLSearchParams(req.method === 'POST' ? body : url.search);
			const text = params.get('update') ?? params.get('query') ?? '';
			const isUpdate = params.has('update') || /^\s*(PREFIX[^\n]*\n\s*)*(INSERT|DELETE|WITH|CLEAR|DROP)/i.test(text);
			requests.push({ method: req.method, path: url.pathname, isUpdate, text, defaultGraph: params.get('default-graph-uri'), inUrl: url.search.length > 1 });
			try {
				if (isUpdate) {
					if (failUpdates)
						throw new Error('simulated failure');
					store.update(text);
					res.writeHead(200, { 'Content-Type': 'text/plain' });
					return res.end('ok');
				}
				const options = { results_format: 'json' };
				if (params.get('default-graph-uri'))
					options.default_graph = oxigraph.namedNode(params.get('default-graph-uri'));
				const out = store.query(text, options);
				res.writeHead(200, { 'Content-Type': 'application/sparql-results+json' });
				res.end(out);
			} catch (error) {
					res.writeHead(500, { 'Content-Type': 'text/plain' });
				res.end(error.message);
			}
		});
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	return {
		store, requests, base,
		failUpdates: value => failUpdates = value,
		// triplas de un sujeto en un grafo, como "p o" en N-Triples (ordenadas)
		triples: (s, graph = G) => store.match(oxigraph.namedNode(s), null, null, oxigraph.namedNode(graph))
			.map(q => `${q.predicate.value.replace(EX, 'ex:')} ${q.object.termType === 'NamedNode' ? '<' + q.object.value.replace(EX, 'ex:') + '>' : JSON.stringify(q.object.value) + (q.object.language ? '@' + q.object.language : '^^' + q.object.datatype.value.replace(XSD, 'xsd:').replace(EX, 'ex:'))}`).sort(),
		load: (turtle, graph = G) => store.load(turtle, { format: 'text/turtle', to_graph_name: oxigraph.namedNode(graph) }),
		close: () => new Promise(resolve => server.close(resolve))
	};
}

const api = sparql => ({
	schemaVersion: 3, apiId: 'w', versionCode: 1,
	endpoints: [{ id: 's', type: 'sparql', sparqlURI: `${sparql}/sparql`, graphURI: G, sparqlUpdate: { sparqlURI: `${sparql}/update` } }],
	model: [
		{ id: 'Thing', notest: true,
			types: [{ label: 'types', endpoint: 's' }],
			props: [
				{ label: 'name', propiri: EX + 'name', proptype: 'datatype', endpoint: 's' },
				{ label: 'size', propiri: EX + 'size', proptype: 'datatype', endpoint: 's' },
				{ label: 'count', propiri: EX + 'count', proptype: 'datatype', endpoint: 's' },
				{ label: 'day', propiri: EX + 'day', proptype: 'datatype', endpoint: 's' },
				{ label: 'when', propiri: EX + 'when', proptype: 'datatype', endpoint: 's' },
				{ label: 'flag', propiri: EX + 'flag', proptype: 'datatype', endpoint: 's' },
				{ label: 'page', propiri: EX + 'page', proptype: 'datatype', endpoint: 's' },
				{ label: 'label', propiri: EX + 'label', proptype: 'datatype', endpoint: 's', restrictions: ["FILTER (LANG(?o) = 'es' || LANG(?o) = 'en')"] },
				{ label: 'tags', propiri: EX + 'tag', proptype: 'datatype', endpoint: 's' },
				{ label: 'parts', propiri: EX + 'hasPart', proptype: 'object', targetId: 'Part', embed: true, endpoint: 's' },
				{ label: 'container', propexpr: `^<${EX}contains>`, proptype: 'object', endpoint: 's' },
				{ label: 'ntags', propiri: EX + 'tag', proptype: 'datatype', altResult: '(concat("#", str(?o)) as ?n)', altVariable: 'n', endpoint: 's' },
				{ label: 'deep', propexpr: `<${EX}a>/<${EX}b>`, proptype: 'datatype', endpoint: 's' },
				{ label: 'species', propiri: EX + 'species', proptype: 'object', endpoint: 's', restrictions: [`?o a <${EX}Species> .`] },
				{ label: 'born', propiri: EX + 'born', proptype: 'datatype', datatype: 'xsd:date', endpoint: 's' }
			] },
		{ id: 'Part', notest: true, props: [{ label: 'partName', propiri: EX + 'partName', proptype: 'datatype', endpoint: 's' }] }
	],
	queryTemplates: []
});

describe('escrituras SPARQL', { skip }, () => {
	let oxi, server;
	before(async () => {
		oxi = await startOxigraph();
		server = await startCrafts({ users: structuredClone(USERS) });
		const r = await request(server, 'PUT', '/apis/w', { auth: ROOT, json: api(oxi.base) });
		assert.equal(r.status, 201, JSON.stringify(r.data));
	});
	after(async () => {
		await server?.cleanup();
		await oxi?.close();
	});
	beforeEach(() => {
		oxi.requests.length = 0;
	});
	const put = (iri, body) => request(server, 'PUT', '/apis/w/resource?' + qs({ id: 'Thing', iri }), { auth: ROOT, json: { iri, ...body } });
	const patch = (iri, ops) => request(server, 'PATCH', '/apis/w/resource?' + qs({ id: 'Thing', iri }), { auth: ROOT, json: ops });
	const get = iri => request(server, 'GET', '/apis/w/resource?' + qs({ id: 'Thing', iri }), { auth: ROOT });

	test('PUT crea; un segundo PUT reemplaza sin dejar triplas viejas', async () => {
		const iri = EX + 'thing/1';
		let r = await put(iri, { types: EX + 'Thing', name: 'uno', size: 21.5, tags: ['a', 'b'], label: { es: 'Uno' } });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await put(iri, { types: EX + 'Thing', name: 'dos', size: 3, tags: ['c'] });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(oxi.triples(iri), [
			'ex:name "dos"^^xsd:string', 'ex:size "3"^^xsd:integer', 'ex:tag "c"^^xsd:string',
			'http://www.w3.org/1999/02/22-rdf-syntax-ns#type <ex:Thing>'
		]);
		assert.deepEqual((await get(iri)).data, { iri, types: EX + 'Thing', name: 'dos', size: 3, tags: 'c', ntags: '#c' });
	});

	test('un PUT borra los valores guardados por otros aunque su forma léxica o su datatype no sean los de CRAFTS', async () => {
		const iri = EX + 'thing/2';
		oxi.load(`
			<${iri}> <${EX}size> "21.0"^^<${XSD}decimal> ;
				<${EX}count> "7"^^<${XSD}int> ;
				<${EX}day> "2020-01-02"^^<${XSD}date> ;
				<${EX}when> "2020-01-02T10:11:12+01:00"^^<${XSD}dateTime> ;
				<${EX}flag> "1"^^<${XSD}boolean> ;
				<${EX}page> "http://ex.org/page" ;
				<${EX}name> "con \\"comillas\\"" ;
				<${EX}label> "Uno"@ES , "One"@en , "Un"@fr .`);
		const before = (await get(iri)).data;
		// (Oxigraph pasa las etiquetas de idioma a minúsculas)
		before.label?.sort((a, b) => Object.keys(a)[0].localeCompare(Object.keys(b)[0]));
		assert.deepEqual(before, { iri, size: 21, count: 7, day: '2020-01-02', when: '2020-01-02T09:11:12.000Z', flag: true,
			page: 'http://ex.org/page', name: 'con "comillas"', label: [{ en: 'One' }, { es: 'Uno' }] });
		const r = await put(iri, { name: 'nuevo' });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		// sólo queda lo nuevo y la etiqueta en francés, que el modelo no ve (restricción)
		assert.deepEqual(oxi.triples(iri), [ 'ex:label "Un"@fr', 'ex:name "nuevo"^^xsd:string' ]);
	});

	test('PATCH: reemplazar y quitar una etiqueta, y quitar o cambiar un elemento de una lista por su valor', async () => {
		const iri = EX + 'thing/3';
		oxi.load(`<${iri}> <${EX}tag> "x" , "y" , "z" ; <${EX}size> "2.50"^^<${XSD}decimal> ; <${EX}name> "a" .`);
		const tags = (await get(iri)).data.tags;
		const iz = tags.indexOf('z');
		let r = await patch(iri, [{ op: 'remove', path: `/tags/${iz}` }, { op: 'replace', path: '/size', value: 3.75 }, { op: 'remove', path: '/name' }]);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(oxi.triples(iri), [ 'ex:size "3.75"^^xsd:decimal', 'ex:tag "x"^^xsd:string', 'ex:tag "y"^^xsd:string' ]);
		const tags2 = (await get(iri)).data.tags;
		r = await patch(iri, [{ op: 'replace', path: `/tags/${tags2.indexOf('x')}`, value: 'w' }, { op: 'add', path: '/tags/-', value: 'v' }]);
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(oxi.triples(iri).filter(t => t.startsWith('ex:tag')), [ 'ex:tag "v"^^xsd:string', 'ex:tag "w"^^xsd:string', 'ex:tag "y"^^xsd:string' ]);
	});

	test('PATCH quita por su valor un número, una fecha y un literal con datatype propio', async () => {
		const iri = EX + 'thing/4';
		oxi.load(`<${iri}> <${EX}tag> "10"^^<${XSD}int> , "2.50"^^<${XSD}decimal> , "2020-05-06"^^<${XSD}date> ,
			"2020-05-06T00:00:00+02:00"^^<${XSD}dateTime> , "2021-01-01T08:30:00"^^<${XSD}dateTime> , "AB-1"^^<${EX}code> ,
			"0.1"^^<${XSD}float> , "0.12345678901234567"^^<${XSD}decimal> , "keep"^^<${EX}code> .`);
		for (const value of [ 2.5, '2020-05-06', '2020-05-05T22:00:00.000Z', '2021-01-01T08:30:00.000Z', 'AB-1', 0.1, Number("0.12345678901234567") ]) {
			const tags = (await get(iri)).data.tags;
			assert.ok(tags.includes(value), JSON.stringify(tags));
			const r = await patch(iri, [{ op: 'remove', path: `/tags/${tags.indexOf(value)}` }]);
			assert.equal(r.status, 200, JSON.stringify(r.data));
		}
		assert.deepEqual(oxi.triples(iri), [ 'ex:tag "10"^^xsd:integer', 'ex:tag "keep"^^ex:code' ]);
	});

	test('DELETE borra lo escribible del recurso y nada más: ni lo calculado, ni los caminos, ni otros grafos', async () => {
		const iri = EX + 'thing/5';
		oxi.load(`<${iri}> <${EX}name> "cinco" ; <${EX}tag> "t" ; <${EX}a> <${EX}mid> ; <${EX}other> "fuera del modelo" .
			<${EX}mid> <${EX}b> "profundo" .
			<${EX}box> <${EX}contains> <${iri}> .`);
		oxi.load(`<${iri}> <${EX}name> "en otro grafo" .`, 'http://ex.org/graph/other');
		const read = (await get(iri)).data;
		assert.equal(read.deep, 'profundo');
		assert.equal(read.ntags, '#t');
		assert.equal(read.container, EX + 'box');
		const r = await request(server, 'DELETE', '/apis/w/resource?' + qs({ id: 'Thing', iri }), { auth: ROOT });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(oxi.triples(iri), [ 'ex:a <ex:mid>', 'ex:other "fuera del modelo"^^xsd:string' ]);
		assert.deepEqual(oxi.triples(EX + 'mid'), [ 'ex:b "profundo"^^xsd:string' ]);
		assert.deepEqual(oxi.triples(EX + 'box'), [], 'la propiedad inversa se borra');
		assert.deepEqual(oxi.triples(iri, 'http://ex.org/graph/other'), [ 'ex:name "en otro grafo"^^xsd:string' ]);
	});

	test('cada escritura es una sola petición POST por endpoint, sin datos en la URL ni default-graph-uri', async () => {
		const iri = EX + 'thing/6';
		await put(iri, { name: 'seis', tags: ['a'] });
		oxi.requests.length = 0;
		await patch(iri, [{ op: 'replace', path: '/name', value: 'otro' }, { op: 'add', path: '/tags/-', value: 'b' }]);
		const updates = oxi.requests.filter(r => r.isUpdate);
		assert.equal(updates.length, 1);
		assert.equal(updates[0].method, 'POST');
		assert.equal(updates[0].inUrl, false);
		assert.equal(updates[0].defaultGraph, null);
		assert.match(updates[0].text, /GRAPH <http:\/\/ex\.org\/graph\/data>/);
	});

	test('si la actualización falla, el recurso queda como estaba (todo va en una petición)', async () => {
		const iri = EX + 'thing/7';
		await put(iri, { name: 'siete', tags: ['a', 'b'] });
		const before = oxi.triples(iri);
		oxi.failUpdates(true);
		try {
			const r = await put(iri, { name: 'otro' });
			assert.ok(r.status >= 500, String(r.status));
		} finally {
			oxi.failUpdates(false);
		}
		assert.deepEqual(oxi.triples(iri), before);
	});

	test('dos PATCH a la vez sobre el mismo recurso no se pisan', async () => {
		const iri = EX + 'thing/8';
		await put(iri, { tags: ['base'] });
		const results = await Promise.all([ 'p', 'q', 'r', 's' ].map(t => patch(iri, [{ op: 'add', path: '/tags/-', value: t }])));
		assert.ok(results.every(r => r.status === 200), results.map(r => r.status).join(','));
		assert.deepEqual(oxi.triples(iri).map(t => t.split('"')[1]).sort(), [ 'base', 'p', 'q', 'r', 's' ]);
	});

	test('PUT con un recurso embebido y con la propiedad inversa', async () => {
		const iri = EX + 'thing/9';
		const r = await put(iri, { parts: [{ iri: EX + 'part/1', partName: 'pieza' }], container: EX + 'box9' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		assert.deepEqual(oxi.triples(iri), [ 'ex:hasPart <ex:part/1>' ]);
		assert.deepEqual(oxi.triples(EX + 'part/1'), [ 'ex:partName "pieza"^^xsd:string' ]);
		assert.deepEqual(oxi.triples(EX + 'box9'), [ 'ex:contains <ex:thing/9>' ]);
		const g = (await get(iri)).data;
		assert.deepEqual(g.parts, { iri: EX + 'part/1', partName: 'pieza' });
	});

	test('las restricciones con patrones se respetan al borrar (sólo se borra lo que el modelo ve)', async () => {
		const iri = EX + 'thing/11';
		oxi.load(`<${iri}> <${EX}species> <${EX}sp1> , <${EX}notsp> . <${EX}sp1> a <${EX}Species> .`);
		assert.equal((await get(iri)).data.species, EX + 'sp1');
		const r = await put(iri, { name: 'once', born: '2001-02-03' });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(oxi.triples(iri), [ 'ex:born "2001-02-03"^^xsd:date', 'ex:name "once"^^xsd:string', 'ex:species <ex:notsp>' ]);
		const p = await patch(iri, [{ op: 'replace', path: '/born', value: '2001-02-04' }]);
		assert.equal(p.status, 200, JSON.stringify(p.data));
		assert.deepEqual(oxi.triples(iri)[0], 'ex:born "2001-02-04"^^xsd:date');
		const bad = await patch(iri, [{ op: 'replace', path: '/born', value: 'ayer' }]);
		assert.equal(bad.status, 400, JSON.stringify(bad.data));
	});

	test('la prueba de publicación escribe y borra su tripla en el grafo, sin dejar nada', async () => {
		assert.equal(oxi.store.match(oxigraph.namedNode('http://prueba.es/s'), null, null, null).length, 0);
		oxi.requests.length = 0;
		const r = await request(server, 'PUT', '/apis/w', { auth: ROOT, json: { ...api(oxi.base), versionCode: 2 } });
		assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.data));
		const tests = oxi.requests.filter(q => q.isUpdate && q.text.includes('prueba.es'));
		assert.equal(tests.length, 2);
		assert.ok(tests.every(q => q.text.includes(`GRAPH <${G}>`)), tests.map(q => q.text).join('\n'));
		assert.equal(oxi.store.match(oxigraph.namedNode('http://prueba.es/s'), null, null, null).length, 0);
	});

	test('los literales no pueden inyectar nada en la actualización', async () => {
		const iri = EX + 'thing/10';
		const nasty = '" } ; DROP ALL ; INSERT DATA { <http://x> <http://y> "z';
		const r = await put(iri, { name: nasty, label: { es: 'a"b' } });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		assert.equal((await get(iri)).data.name, nasty);
		assert.ok(oxi.store.size > 5, 'no se borró todo');
		// y se borra bien por valor
		const p = await patch(iri, [{ op: 'remove', path: '/name' }, { op: 'remove', path: '/label' }]);
		assert.equal(p.status, 200, JSON.stringify(p.data));
		assert.deepEqual(oxi.triples(iri), []);
	});
});

describe('escrituras SPARQL con el parámetro "update" y sin grafo', { skip }, () => {
	let oxi, server;
	before(async () => {
		oxi = await startOxigraph();
		server = await startCrafts({ users: structuredClone(USERS) });
		const config = {
			schemaVersion: 3, apiId: 'u', versionCode: 1,
			endpoints: [{ id: 's', type: 'sparql', sparqlURI: `${oxi.base}/sparql`, sparqlUpdate: { sparqlURI: `${oxi.base}/update`, parameter: 'update' } }],
			model: [{ id: 'Thing', notest: true, props: [{ label: 'name', propiri: EX + 'name', proptype: 'datatype', endpoint: 's' }] }],
			queryTemplates: []
		};
		const r = await request(server, 'PUT', '/apis/u', { auth: ROOT, json: config });
		assert.equal(r.status, 201, JSON.stringify(r.data));
	});
	after(async () => {
		await server?.cleanup();
		await oxi?.close();
	});

	test('las actualizaciones van en "update" y al grafo por defecto', async () => {
		const iri = EX + 'u/1';
		oxi.requests.length = 0;
		let r = await request(server, 'PUT', '/apis/u/resource?' + qs({ id: 'Thing', iri }), { auth: ROOT, json: { iri, name: 'a' } });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/u/resource?' + qs({ id: 'Thing', iri }), { auth: ROOT, json: { iri, name: 'b' } });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		const updates = oxi.requests.filter(q => q.isUpdate);
		assert.equal(updates.length, 2);
		assert.ok(updates.every(q => q.method === 'POST' && !q.text.includes('GRAPH')));
		const quads = oxi.store.match(oxigraph.namedNode(iri), null, null, oxigraph.defaultGraph());
		assert.deepEqual(quads.map(q => q.object.value), [ 'b' ]);
	});
});
