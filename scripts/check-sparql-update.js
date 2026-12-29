#!/usr/bin/env node
// Comprueba las escrituras SPARQL de CRAFTS (dic-26, fase 5, paso 3) contra un almacén de verdad (Virtuoso,
// Fuseki, GraphDB…), con el endpoint y las credenciales de una API publicada: lo mismo que prueba
// test/sparqlwrites.test.js con Oxigraph.
//
//   node scripts/check-sparql-update.js <apiId> <endpointId> [--graph=<IRI>] [--keep] [--verbose]
//
// Se ejecuta en la carpeta del servicio (lee data/config.js, data/users.json, data/secrets.json y
// apis/<apiId>.json; no escribe en ellos y no hace falta parar el servicio). Escribe en el grafo del endpoint
// de actualización (o en el de --graph) recursos de prueba con IRIs y predicados propios
// (http://crafts-check.example/<aleatorio>/…), que no casan con datos reales, y al terminar borra todas sus
// triplas (salvo con --keep) y comprueba que no queda ninguna. No escribe nada fuera de ese grafo.
// Con --verbose se ven en la consola las consultas y actualizaciones (sin él, sólo van a logs/, como las del servicio).
// Termina con 0 si todo fue bien y con 1 si falló alguna comprobación.
const crypto = require('node:crypto');
const path = require('node:path');

const args = process.argv.slice(2);
const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const [ apiId, endpointId ] = args.filter(arg => !arg.startsWith('--'));
const keep = args.includes('--keep');
const verbose = args.includes('--verbose');
if (apiId == null || endpointId == null) {
	console.error('Usage: node scripts/check-sparql-update.js <apiId> <endpointId> [--graph=<IRI>] [--keep] [--verbose]');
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
const resourceUpdater = js('resourceUpdater');
const dataManager = js('dataManager');
const telemetry = js('telemetry');
// la consola, sólo para el resultado de las comprobaciones (salvo con --verbose)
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

	// una API de prueba con el mismo endpoint (y sus credenciales) y un modelo propio, en el grafo elegido
	const endpoint = { ...ep, graphURI: graph, sparqlUpdate: { ...ep.sparqlUpdate, graphURI: graph } };
	const id = ep.id;
	const checkConfig = {
		schemaVersion: 3, apiId: `crafts_check_${RUN}`, versionCode: 1, endpoints: [ endpoint ], queryTemplates: [],
		model: [
			{ id: 'Thing', notest: true,
				types: [{ label: 'types', endpoint: id }],
				props: [
					{ label: 'name', propiri: P('name'), proptype: 'datatype', endpoint: id },
					{ label: 'size', propiri: P('size'), proptype: 'datatype', endpoint: id },
					{ label: 'count', propiri: P('count'), proptype: 'datatype', endpoint: id },
					{ label: 'day', propiri: P('day'), proptype: 'datatype', endpoint: id },
					{ label: 'when', propiri: P('when'), proptype: 'datatype', endpoint: id },
					{ label: 'flag', propiri: P('flag'), proptype: 'datatype', endpoint: id },
					{ label: 'page', propiri: P('page'), proptype: 'datatype', endpoint: id },
					{ label: 'label', propiri: P('label'), proptype: 'datatype', endpoint: id, restrictions: [ "FILTER (LANG(?o) = 'es' || LANG(?o) = 'en')" ] },
					{ label: 'tags', propiri: P('tag'), proptype: 'datatype', endpoint: id },
					{ label: 'species', propiri: P('species'), proptype: 'object', endpoint: id, restrictions: [ `?o a <${P('Species')}> .` ] },
					{ label: 'parts', propiri: P('hasPart'), proptype: 'object', targetId: 'Part', embed: true, endpoint: id },
					{ label: 'container', propexpr: `^<${P('contains')}>`, proptype: 'object', endpoint: id },
					{ label: 'ntags', propiri: P('tag'), proptype: 'datatype', altResult: '(?o as ?n)', altVariable: 'n', endpoint: id },
					{ label: 'deep', propexpr: `<${P('a')}>/<${P('b')}>`, proptype: 'datatype', endpoint: id }
				] },
			{ id: 'Part', notest: true, props: [{ label: 'partName', propiri: P('partName'), proptype: 'datatype', endpoint: id }] },
			// dic-26: consultas de una etiqueta (con limit, con el filtro de valores) y filas de nodos en blanco ("rows")
			{ id: 'Probe', notest: true, props: [
				{ label: 'firstSpecies', propiri: P('species'), proptype: 'object', restrictions: [ `?o a <${P('Species')}> .` ], orderBy: '?o', limit: 1, endpoint: id },
				{ label: 'firstTag', propiri: P('tag'), proptype: 'datatype', orderBy: '?o', limit: 1, endpoint: id },
				{ label: 'tagNodes', propiri: P('tag'), proptype: 'object', endpoint: id, rows: [{ label: 'x', propiri: P('x'), proptype: 'datatype' }] }
			] }
		]
	};
	const api = apiRegistry.create(checkConfig, false, owner);
	const epu = api.endpointsById[`${id}_update`];
	const qinfo = () => ({ quuid: `check-${RUN}`, apiId: checkConfig.apiId, depth: 0, stats: telemetry.newStats(), nocache: true });
	const mel = api.modelById.Thing;
	console.log(`Checking SPARQL writes on ${epu.sparqlURI} (parameter "${epu.parameter ?? 'query'}"), graph <${graph}>, resources under ${EX}\n`);

	// las actualizaciones que manda CRAFTS, contadas
	let updates = 0;
	const updateEndpoint = sparqlClient.updateEndpoint;
	sparqlClient.updateEndpoint = (...callArgs) => {
		updates++;
		return updateEndpoint(...callArgs);
	};
	const raw = update => updateEndpoint(epu, update, qinfo());
	const load = triples => raw(`INSERT DATA { GRAPH <${graph}> {\n${triples}\n} }`);
	// triplas de un sujeto, normalizadas: <iri> (con ex: por el prefijo), "v", "v"@lang o "v"^^dt
	const short = iri => iri.replace(EX, 'ex:').replace(XSD, 'xsd:');
	const term = b => b.type === 'bnode' ? '_' : b.type === 'uri' ? `<${short(b.value)}>`
		: b['xml:lang'] ? `${JSON.stringify(b.value)}@${b['xml:lang'].toLowerCase()}`
		: b.datatype && b.datatype !== XSD + 'string' ? `${JSON.stringify(b.value)}^^${short(b.datatype)}`
		: JSON.stringify(b.value);
	async function triples(s) {
		const datos = await sparqlClient.queryEndpoint(api.endpointsById[id],
			`SELECT ?p ?o WHERE { GRAPH <${graph}> { <${s}> ?p ?o } }`, {}, null, qinfo());
		return datos.results.bindings.map(b => `${short(b.p.value)} ${term(b.o)}`).sort();
	}
	const ofPred = (list, name) => list.filter(t => t.startsWith(`ex:p/${name} `));
	const get = async iri => {
		dataManager.deleteResourceCache(api, 'Thing', iri);
		return (await dataManager.getData({ api, id: 'Thing', iris: [ iri ] }, qinfo(), false)).data?.[0] ?? {};
	};
	const put = (iri, body) => resourceUpdater.putResource(iri, { iri, ...body }, mel, api, qinfo());
	const patch = (iri, ops) => resourceUpdater.patchResource(iri, ops, mel, api, qinfo());
	const lit = (value, datatype) => `${JSON.stringify(value)}^^<${datatype.startsWith('http') ? datatype : XSD + datatype}>`;

	const subjects = [ 'A', 'B', 'C', 'D', 'mid', 'box', 'sp1', 'notsp', 'part1' ].map(R);
	try {
		// 1. un PUT borra los valores guardados por otros, aunque su forma o su datatype no sean los de CRAFTS
		const A = R('A');
		await load(`
<${A}> <${P('size')}> ${lit('21.0', 'decimal')} ; <${P('count')}> ${lit('7', 'int')} ; <${P('day')}> ${lit('2020-01-02', 'date')} ;
	<${P('when')}> ${lit('2020-01-02T10:11:12+01:00', 'dateTime')} , ${lit('2021-05-06T07:08:09', 'dateTime')} ;
	<${P('flag')}> ${lit('1', 'boolean')} ; <${P('page')}> "http://example.org/page" ; <${P('name')}> "con \\"comillas\\"" ;
	<${P('label')}> "Uno"@ES , "One"@en , "Un"@fr ; <${P('tag')}> "x" , "y" , [ <${P('x')}> 1 ] ;
	<${P('species')}> <${R('sp1')}> , <${R('notsp')}> ; <${P('a')}> <${R('mid')}> ; <${P('other')}> "fuera del modelo" .
<${R('sp1')}> a <${P('Species')}> .
<${R('mid')}> <${P('b')}> "profundo" .
<${R('box')}> <${P('contains')}> <${A}> .`);
		const read = await get(A);
		check('reads the values written by others (but not the blank node)', read.size === 21 && read.count === 7 && read.flag === true && read.deep === 'profundo'
			&& read.container === R('box') && read.species === R('sp1') && [].concat(read.tags).length === 2, read);
		dataManager.deleteResourceCache(api, 'Probe', A);
		const single = (await dataManager.getData({ api, id: 'Probe', iris: [ A ] }, qinfo(), false)).data?.[0] ?? {};
		check('queries of one label with limit leave out blank nodes (and literals of object properties)',
			single.firstSpecies === R('sp1') && single.firstTag === 'x', single);
		check('rows of blank nodes', JSON.stringify([].concat(single.tagNodes ?? [])) === JSON.stringify([{ x: 1 }]), single);
		updates = 0;
		let resp = await put(A, { name: 'nuevo', size: 3, tags: [ 'c' ] });
		check('PUT of an existing resource: one update request', updates === 1, { updates });
		check('PUT of an existing resource: existed', resp.existed === true, resp);
		const afterPut = await triples(A);
		check('PUT removes every old value, whatever its form (but not the blank node, which reads do not see)', JSON.stringify([
			ofPred(afterPut, 'name'), ofPred(afterPut, 'size').length, ofPred(afterPut, 'tag'), ofPred(afterPut, 'label'), ofPred(afterPut, 'species'),
			[ 'count', 'day', 'when', 'flag', 'page' ].flatMap(name => ofPred(afterPut, name))
		]) === JSON.stringify([ [ 'ex:p/name "nuevo"' ], 1, [ 'ex:p/tag "c"', 'ex:p/tag _' ], [ 'ex:p/label "Un"@fr' ], [ 'ex:p/species <ex:r/notsp>' ], [] ]), afterPut);
		check('PUT keeps what the model does not write (paths, other predicates)',
			afterPut.includes('ex:p/a <ex:r/mid>') && afterPut.includes('ex:p/other "fuera del modelo"')
			&& (await triples(R('mid'))).includes('ex:p/b "profundo"'), afterPut);
		check('PUT removes the inverse property', (await triples(R('box'))).length === 0, await triples(R('box')));

		// 2. PATCH quita elementos de una lista por su valor
		const B = R('B');
		await load(`<${B}> <${P('tag')}> ${lit('10', 'int')} , ${lit('2.50', 'decimal')} , ${lit('2020-05-06', 'date')} ,
	${lit('2020-05-06T00:00:00+02:00', 'dateTime')} , ${lit('2021-01-01T08:30:00', 'dateTime')} , ${lit('AB-1', EX + 'code')} ,
	${lit('0.1', 'float')} , ${lit('0.12345678901234567', 'decimal')} , ${lit('keep', EX + 'code')} .`);
		const tagsB = [].concat((await get(B)).tags);
		const toRemove = tagsB.filter(value => !(value === 10 || value === 'keep'));
		check('reads the nine values of the list', tagsB.length === 9, tagsB);
		for (const value of toRemove) {
			const current = [].concat((await get(B)).tags);
			await patch(B, [{ op: 'remove', path: `/tags/${current.indexOf(value)}` }]);
		}
		const leftB = ofPred(await triples(B), 'tag');
		check('PATCH removes list items by value (number, date, dateTime with and without zone, custom datatype, float, long decimal)',
			leftB.length === 2 && leftB.some(t => t.includes('"keep"')), { removed: toRemove, left: leftB });

		// 3. varias operaciones en una petición, y escrituras a la vez sobre el mismo recurso
		const C = R('C');
		await put(C, { name: 'c', tags: [ 'base' ] });
		updates = 0;
		await patch(C, [{ op: 'replace', path: '/name', value: 'otro' }, { op: 'add', path: '/tags/-', value: 'dos' }]);
		check('PATCH with delete and insert: one update request', updates === 1, { updates });
		await Promise.all([ 'p', 'q', 'r', 's' ].map(tag => patch(C, [{ op: 'add', path: '/tags/-', value: tag }])));
		const tagsC = ofPred(await triples(C), 'tag').map(t => JSON.parse(t.slice(t.indexOf(' ') + 1))).sort();
		check('four PATCH at the same time do not lose each other', JSON.stringify(tagsC) === JSON.stringify([ 'base', 'dos', 'p', 'q', 'r', 's' ]), tagsC);
		check('PATCH replaced the name', JSON.stringify(ofPred(await triples(C), 'name')) === JSON.stringify([ 'ex:p/name "otro"' ]), await triples(C));

		// 4. literales con comillas y saltos de línea, recurso embebido y propiedad inversa
		const D = R('D');
		const nasty = '" } ; DROP ALL ; INSERT DATA { <http://x> <http://y> "z\n\\ fin';
		resp = await put(D, { name: nasty, label: { es: 'a"b' }, parts: [{ iri: R('part1'), partName: 'pieza' }], container: R('box') });
		check('PUT of a new resource: did not exist', resp.existed === false, resp);
		const readD = await get(D);
		check('strings with quotes, line breaks and backslashes round-trip', readD.name === nasty && JSON.stringify(readD.label) === JSON.stringify({ es: 'a"b' }), readD);
		check('embedded resource and inverse property written', JSON.stringify(await triples(R('part1'))) === JSON.stringify([ 'ex:p/partName "pieza"' ])
			&& (await triples(R('box'))).includes('ex:p/contains <ex:r/D>'), { part: await triples(R('part1')), box: await triples(R('box')) });
		await patch(D, [{ op: 'remove', path: '/name' }, { op: 'remove', path: '/label' }]);
		check('PATCH removes those strings by value', ofPred(await triples(D), 'name').length === 0 && ofPred(await triples(D), 'label').length === 0, await triples(D));

		// 5. DELETE
		await resourceUpdater.deleteResource(A, mel, api, qinfo());
		check('DELETE removes what the model writes and keeps the rest', JSON.stringify(await triples(A)) === JSON.stringify([ 'ex:p/a <ex:r/mid>', 'ex:p/label "Un"@fr', 'ex:p/other "fuera del modelo"', 'ex:p/species <ex:r/notsp>', 'ex:p/tag _' ]), await triples(A));

		// 6. la prueba de publicación, en el grafo
		const probe = async () => (await sparqlClient.queryEndpoint(api.endpointsById[id],
			`SELECT ?o WHERE { GRAPH <${graph}> { <http://prueba.es/s> <http://prueba.es/p> ?o } }`, {}, null, qinfo())).results.bindings.length;
		await resourceUpdater.testUpdate(epu, true, qinfo());
		const inserted = await probe();
		await resourceUpdater.testUpdate(epu, false, qinfo());
		check('publish test writes its triple in the graph and deletes it', inserted === 1 && await probe() === 0, { inserted });
	} finally {
		if (!keep) {
			// borro todas las triplas de los recursos de prueba, como sujetos y como objetos
			const values = subjects.map(s => `<${s}>`).join(' ');
			// el nodo en blanco de prueba, por su predicado (propio de esta ejecución)
			await raw(`DELETE WHERE { GRAPH <${graph}> { ?b <${P('x')}> ?o } }`);
			await raw(`DELETE { GRAPH <${graph}> { ?s ?p ?o } } WHERE { VALUES ?s { ${values} } GRAPH <${graph}> { ?s ?p ?o } } ;
DELETE { GRAPH <${graph}> { ?s ?p ?o } } WHERE { VALUES ?o { ${values} } GRAPH <${graph}> { ?s ?p ?o } }`);
			const blank = (await sparqlClient.queryEndpoint(api.endpointsById[id],
				`SELECT ?b WHERE { GRAPH <${graph}> { ?b <${P('x')}> ?o } }`, {}, null, qinfo())).results.bindings;
			const left = [ ...(await Promise.all(subjects.map(triples))).flat(), ...blank.map(() => '_ ex:p/x') ];
			check('clean-up: no test triple is left in the graph', left.length === 0, left);
		} else
			console.log(`\n--keep: the test triples stay in <${graph}>, under ${EX}`);
	}
	console.log(failures === 0 ? '\nAll checks passed' : `\n${failures} check(s) failed`);
	process.exit(failures === 0 ? 0 : 1);
})().catch(error => {
	console.error(`Error: ${error.message}`);
	process.exit(1);
});
