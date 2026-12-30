#!/usr/bin/env node
// Comprueba que un almacén de verdad (Virtuoso, Fuseki, GraphDB…) carga el Turtle, el N-Triples y el JSON-LD de los
// recursos de CRAFTS (dic-26) y que quedan las mismas triplas de las que salieron, con el endpoint y las credenciales
// de una API publicada que tenga "sparqlUpdate". Es la vuelta completa, en el grafo de ese endpoint (o en el de
// --graph), como scripts/check-sparql-update.js, con recursos y predicados propios de cada ejecución
// (http://crafts-check.example/<aleatorio>/…) que no casan con datos reales:
//   1. escribe con SPARQL Update unas triplas de prueba (literales con comillas, saltos de línea, caracteres no ASCII
//      e idiomas; números, fechas y booleanos; IRIs; una relación inversa; nodos en blanco)
//   2. las lee con CRAFTS como un recurso (una API de prueba en memoria, con "jsonld": {}), saca su Turtle, su
//      N-Triples (js/rdf.js) y su JSON-LD (con el contexto dentro) y borra las triplas
//   3. con cada formato: lo sube con el protocolo Graph Store (POST, que añade al grafo), compara las triplas que
//      quedan con las de origen (números, booleanos y fechas con hora, por su valor: el almacén puede escribirlos de
//      otra forma, como 23.5 por 2.35E1) y las borra. JSON-LD (el compactado de CRAFTS y uno aplanado de JSON-LD 1.0,
//      sin contexto) es informativo: si el almacén no lo lee, o lo lee mal (el lector de Virtuoso 7 no conoce los
//      contextos por propiedad, @reverse ni los mapas de idiomas), sólo lo avisa
//   4. comprueba que no queda nada (salvo con --keep, que deja las del último formato)
//
//   node scripts/check-rdf-load.js <apiId> <endpointId> [--graph=<IRI>] [--gsp=<URL>] [--graph-param=graph-uri] [--keep] [--verbose]
//
// Se ejecuta en la carpeta del servicio (lee data/config.js, data/users.json, data/secrets.json y apis/<apiId>.json;
// no escribe en ellos y no hace falta parar el servicio). Basta con que el usuario del almacén pueda escribir en ese
// grafo. El protocolo Graph Store va, si no se da --gsp, a la URL de actualización con /sparql-graph-crud-auth en vez
// de /sparql-auth (o de /sparql), como en Virtuoso; las credenciales sólo se mandan si esa URL está en las del secreto.
// Termina con 0 si todo fue bien y con 1 si falló alguna comprobación.
const crypto = require('node:crypto');
const path = require('node:path');

const args = process.argv.slice(2);
const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const [ apiId, endpointId ] = args.filter(arg => !arg.startsWith('--'));
const keep = args.includes('--keep');
const verbose = args.includes('--verbose');
if (apiId == null || endpointId == null) {
	console.error('Usage: node scripts/check-rdf-load.js <apiId> <endpointId> [--graph=<IRI>] [--gsp=<URL>] [--graph-param=graph-uri] [--keep] [--verbose]');
	process.exit(2);
}

const js = name => require(path.join(__dirname, '..', 'js', name));
const config = js('config');
const util = js('util');
const userStore = js('userStore');
const secretStore = js('secretStore');
const configMigrator = js('configMigrator');
const apiRegistry = js('apiRegistry');
const sparqlClient = js('sparqlClient');
const dataManager = js('dataManager');
const telemetry = js('telemetry');
const rdf = js('rdf');
const jsonld = js('jsonld');
const DigestClient = require('digest-fetch').default;
for (const transport of js('logger').transports)
	if (transport.name === 'console' && !verbose)
		transport.silent = true;

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const RUN = crypto.randomBytes(6).toString('hex');
const EX = `http://crafts-check.example/${RUN}/`;
const P = name => `${EX}p/${name}`;
const R = name => `${EX}r/${name}`;

let failures = 0;
function check(name, ok, detail) {
	if (ok)
		console.log(`ok    ${name}`);
	else {
		failures++;
		console.log(`FAIL  ${name}`);
		if (detail !== undefined)
			console.log('      ' + (typeof detail === 'string' ? detail : JSON.stringify(detail, null, 1)).replaceAll('\n', '\n      '));
	}
}

// triplas de un grafo, normalizadas para comparar: nodos en blanco como "_", idiomas en minúsculas, xsd:string sin
// tipo, y los números, los booleanos y las fechas con hora por su valor (CRAFTS da 10:11:12.000Z por 10:11:12Z)
const NUMERIC = new Set([ 'integer', 'int', 'long', 'decimal', 'double', 'float' ].map(t => XSD + t));
const short = iri => iri.replace(EX, 'ex:').replace(XSD, 'xsd:');
function term(b) {
	if (b.type === 'bnode')
		return '_';
	if (b.type === 'uri')
		return `<${short(b.value)}>`;
	if (b['xml:lang'])
		return `${JSON.stringify(b.value)}@${b['xml:lang'].toLowerCase()}`;
	if (b.datatype == null || b.datatype === XSD + 'string')
		return JSON.stringify(b.value);
	if (NUMERIC.has(b.datatype))
		return `${Number(b.value)}^^number`;
	if (b.datatype === XSD + 'dateTime' && !Number.isNaN(Date.parse(b.value)))
		return `${new Date(b.value).toISOString()}^^xsd:dateTime`;
	if (b.datatype === XSD + 'boolean')
		return `${b.value === '1' || b.value === 'true'}^^xsd:boolean`;
	return `${JSON.stringify(b.value)}^^${short(b.datatype)}`;
}

// JSON-LD aplanado (flattened, de JSON-LD 1.0) de un grafo: un nodo por sujeto, IRIs completas y objetos de valor,
// sin contexto; lo leen también los lectores que no conocen JSON-LD 1.1
function flattened(graph) {
	const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
	const id = t => t.iri ?? `_:${t.bnode}`;
	const nodes = new Map();
	for (const [ s, p, o ] of graph.triples) {
		let node = nodes.get(id(s));
		if (node == null)
			nodes.set(id(s), node = { '@id': id(s) });
		if (p.iri === RDF_TYPE && o.iri != null) {
			(node['@type'] ??= []).push(o.iri);
			continue;
		}
		const value = o.iri != null || o.bnode != null ? { '@id': id(o) }
			: o.language != null ? { '@value': o.value, '@language': o.language }
			: o.datatype === XSD + 'string' ? { '@value': o.value } : { '@value': o.value, '@type': o.datatype };
		(node[p.iri] ??= []).push(value);
	}
	return { '@graph': [ ...nodes.values() ] };
}

(async () => {
	await userStore.load();
	await secretStore.load();
	const owner = userStore.logins().find(login => userStore.apisOf(login).includes(apiId));
	if (owner == null)
		throw new Error(`No user has the API "${apiId}"`);
	const published = configMigrator.migrate(await util.loadFile(path.join('.', config.apisPath, `${apiId}.json`))).config;
	const ep = published.endpoints.find(e => e.id === endpointId);
	if (ep == null || ep.type !== 'sparql' || ep.sparqlUpdate == null)
		throw new Error(`The API "${apiId}" has no SPARQL endpoint "${endpointId}" with sparqlUpdate`);

	const graph = option('graph') ?? ep.sparqlUpdate.graphURI ?? ep.graphURI;
	if (graph == null)
		throw new Error('The endpoint has no graphURI: give one with --graph=<IRI>');
	// una API de prueba con el mismo endpoint (y sus credenciales), en ese grafo
	const endpoint = { ...ep, graphURI: graph, sparqlUpdate: { ...ep.sparqlUpdate, graphURI: graph } };
	const id = ep.id;
	const checkConfig = {
		schemaVersion: 3, apiId: `crafts_check_${RUN}`, versionCode: 1, endpoints: [ endpoint ], queryTemplates: [],
		model: [{ id: 'Thing', notest: true,
			types: [{ label: 'types', endpoint: id }],
			props: [
				{ label: 'name', propiri: P('name'), proptype: 'datatype', endpoint: id },
				{ label: 'label', propiri: P('label'), proptype: 'datatype', endpoint: id },
				{ label: 'size', propiri: P('size'), proptype: 'datatype', datatype: 'xsd:decimal', endpoint: id },
				{ label: 'ratio', propiri: P('ratio'), proptype: 'datatype', datatype: 'xsd:double', endpoint: id },
				{ label: 'count', propiri: P('count'), proptype: 'datatype', datatype: 'xsd:integer', endpoint: id },
				{ label: 'flag', propiri: P('flag'), proptype: 'datatype', datatype: 'xsd:boolean', endpoint: id },
				{ label: 'day', propiri: P('day'), proptype: 'datatype', datatype: 'xsd:date', endpoint: id },
				{ label: 'when', propiri: P('when'), proptype: 'datatype', datatype: 'xsd:dateTime', endpoint: id },
				{ label: 'species', propiri: P('species'), proptype: 'object', endpoint: id },
				{ label: 'container', propexpr: `^<${P('contains')}>`, proptype: 'object', endpoint: id },
				{ label: 'trees', propiri: P('tree'), proptype: 'object', endpoint: id,
					rows: [ { label: 'sp', propiri: P('sp'), proptype: 'object' }, { label: 'n', propiri: P('n'), proptype: 'datatype', datatype: 'xsd:integer' } ] }
			] }],
		jsonld: {}
	};
	const api = apiRegistry.create(checkConfig, false, owner);
	const epq = api.endpointsById[id];
	const epu = api.endpointsById[`${id}_update`];
	const qinfo = () => ({ quuid: `check-${RUN}`, apiId: checkConfig.apiId, depth: 0, stats: telemetry.newStats(), nocache: true });
	const raw = update => sparqlClient.updateEndpoint(epu, update, qinfo());
	const A = R('A');
	const BOX = R('box');
	// las triplas de prueba que hay en el grafo: las de A y box, y las de las filas de A (nodos en blanco)
	const testTriples = async () => (await sparqlClient.queryEndpoint(epq,
		`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { { VALUES ?s { <${A}> <${BOX}> } ?s ?p ?o } UNION { <${A}> <${P('tree')}> ?s . ?s ?p ?o } } }`,
		{}, null, qinfo())).results.bindings
		.map(b => `${term(b.s)} ${term(b.p)} ${term(b.o)}`).sort();
	// y su borrado: las filas por sus predicados (propios de esta ejecución), y después A y box
	const clean = () => raw(`DELETE WHERE { GRAPH <${graph}> { ?b <${P('sp')}> ?o } } ;
DELETE WHERE { GRAPH <${graph}> { ?b <${P('n')}> ?o } } ;
DELETE { GRAPH <${graph}> { ?s ?p ?o } } WHERE { VALUES ?s { <${A}> <${BOX}> } GRAPH <${graph}> { ?s ?p ?o } }`);

	// el protocolo Graph Store, con las credenciales del endpoint de actualización
	const gsp = option('gsp') ?? epu.sparqlURI.replace(/\/sparql(-auth)?\/?$/, '/sparql-graph-crud-auth');
	if (gsp === epu.sparqlURI)
		throw new Error(`Cannot guess the Graph Store URL from ${epu.sparqlURI}: give it with --gsp=<URL>`);
	if (epu.authInfo != null && !secretStore.urlAllowed(epu.authInfo.urls, gsp))
		throw new Error(`${gsp} is not in the urls of the secret of the endpoint: add it, or give another --gsp`);
	async function post(graph, body, type) {
		const url = `${gsp}?${option('graph-param') ?? 'graph-uri'}=${encodeURIComponent(graph)}`;
		const options = { method: 'POST', headers: { 'Content-Type': `${type}; charset=utf-8` }, body, redirect: 'manual' };
		const auth = epu.authInfo;
		const response = auth == null ? await fetch(url, options)
			: auth.type === 'bearer' ? await fetch(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${auth.token}` } })
			: await new DigestClient(auth.user, auth.password, { basic: auth.type === 'basic' }).fetch(url, options);
		const text = await response.text();
		if (!response.ok)
			throw new Error(`POST to ${gsp} (graph <${graph}>) gave HTTP ${response.status}: ${text.slice(0, 300)}`);
	}
	console.log(`Checking Turtle, N-Triples and JSON-LD loads on ${gsp}, graph <${graph}>, resources under ${EX}\n`);

	try {
		// 1. el origen
		await raw(`INSERT DATA { GRAPH <${graph}> {
<${A}> a <${P('Thing')}> ;
	<${P('name')}> "con \\"comillas\\", barra \\\\ y\\nsalto, tab\\t, ñ, € y 🌲" , "" ;
	<${P('label')}> "Pino silvestre"@es , "Pino albar"@es , "Scots pine"@en ;
	<${P('size')}> "21.50"^^<${XSD}decimal> ; <${P('ratio')}> "2.35E1"^^<${XSD}double> ; <${P('count')}> "-7"^^<${XSD}integer> ;
	<${P('flag')}> "true"^^<${XSD}boolean> ; <${P('day')}> "2020-01-02"^^<${XSD}date> ;
	<${P('when')}> "2020-01-02T10:11:12Z"^^<${XSD}dateTime> ;
	<${P('species')}> <${R('sp1')}> , <${R('sp2')}> ;
	<${P('tree')}> [ <${P('sp')}> <${R('sp1')}> ; <${P('n')}> 3 ] , [ <${P('sp')}> <${R('sp2')}> ; <${P('n')}> 1 ] .
<${BOX}> <${P('contains')}> <${A}> .
} }`);
		const source = await testTriples();
		check(`writes the source triples (${source.length})`, source.length === 21, source);

		// 2. el recurso, y fuera las triplas
		const resource = (await dataManager.getData({ api, id: 'Thing', iris: [ A ] }, qinfo(), false)).data?.[0] ?? {};
		check('reads the resource with CRAFTS', resource.iri === A && [].concat(resource.trees ?? []).length === 2, resource);
		await clean();
		check('deletes the source triples', (await testTriples()).length === 0);

		// 3 y 4. Turtle, N-Triples y JSON-LD (con el contexto dentro, pues el almacén no llega a la URL del de
		// CRAFTS), al almacén; JSON-LD sólo se comprueba si el almacén lo carga (no todos lo leen)
		const ld = { ...jsonld.contextOf(api, 'Thing'), ...jsonld.renderNode(api, 'Thing', resource) };
		const texts = {
			ttl: rdf.serialize(api, 'Thing', [ resource ], 'ttl'),
			nt: rdf.serialize(api, 'Thing', [ resource ], 'nt'),
			jsonld: JSON.stringify(ld, null, 1),
			flat: JSON.stringify(flattened(rdf.graphOf(api, 'Thing', [ resource ])), null, 1)
		};
		const FORMATS = [ [ 'ttl', rdf.TURTLE ], [ 'nt', rdf.NTRIPLES ], [ 'jsonld', jsonld.MEDIA_TYPE ], [ 'flat', jsonld.MEDIA_TYPE ] ];
		const label = (format, type) => format === 'jsonld' ? `${type} (compacted, as CRAFTS serves it)` : format === 'flat' ? `${type} (flattened, JSON-LD 1.0)` : type;
		for (const [ format, type ] of FORMATS) {
			const text = texts[format];
			const name = label(format, type);
			// JSON-LD es informativo: no todos los almacenes lo leen, ni JSON-LD 1.1 (contextos por propiedad,
			// @reverse, mapas de idiomas); los procesadores conformes lo comprueban las pruebas (Oxigraph)
			const strict = format === 'ttl' || format === 'nt';
			if (verbose)
				console.log(`\n${text}`);
			let loaded = false;
			try {
				await post(graph, text, type);
				loaded = true;
			} catch (error) {
				if (strict)
					check(`${name}: the store loads it`, false, error.message);
				else
					console.log(`warn  ${name}: the store does not load it (${error.message.slice(0, 200)})`);
			}
			if (loaded) {
				const got = await testTriples();
				const missing = source.filter(t => !got.includes(t));
				const extra = got.filter(t => !source.includes(t));
				const same = missing.length === 0 && extra.length === 0 && got.length === source.length;
				if (strict) {
					check(`${name}: the store loads it`, true);
					check(`${name}: the same ${source.length} triples as the source`, same, { missing, extra });
				} else if (same)
					console.log(`ok    ${name}: the store loads it, with the same ${source.length} triples as the source`);
				else
					console.log(`warn  ${name}: the store loads it, but with other triples (its JSON-LD reader is not conformant)\n      `
						+ JSON.stringify({ missing, extra }, null, 1).replaceAll('\n', '\n      '));
				if (!keep || format !== 'flat')
					await clean();
			}
		}
	} finally {
		if (!keep) {
			await clean();
			const left = await testTriples();
			check('clean-up: no test triple is left in the graph', left.length === 0, left);
		} else
			console.log(`\n--keep: the test triples of the last format (flattened JSON-LD) stay in <${graph}>, under ${EX}`);
	}
	console.log(failures === 0 ? '\nAll checks passed' : `\n${failures} check(s) failed`);
	process.exit(failures === 0 ? 0 : 1);
})().catch(error => {
	console.error(`Error: ${error.message}`);
	process.exit(1);
});
