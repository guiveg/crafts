const config = require('./config');
const util = require('./util');
const dataManager = require('./dataManager');
const sparqlClient = require('./sparqlClient');

// 31-3-23 detectado un problema con la caché en las actualizaciones
// puede seguir algo en la caché de manera errónea si la misma IRI de un recurso RDF
// se emplea en modelos diferentes, para evitarlo cambio la manera de borrar,
// guardando las IRIs de manera plana y luego iterando por todos los modelos de la API

// 4-10-23 actualizado para mejorar la gestión de la caché en las actualizaciones
// ahora con cada tripla generada se marcan para borrar el sujeto y el objeto de cada tripla generada
// además, se marca en la caché cualquier elemento que referencie a algún recurso actualizado

// oct-26: revisión importante, manteniendo la misma lógica
// - modernizado el código
// - revisado para el nuevo modelo de recursos
// - liberación del cacheado delegado al dataManager
// - pequeño cambio en la estructura para la caché: nuevo objcache

// dic-26 (fase 5, paso 3): revisión de las escrituras SPARQL
// - BORRADOS POR PATRÓN, NO POR VALOR REHECHO. Antes se borraba con DELETE DATA cada valor leído, vuelto a escribir
//   como término RDF desde su JSON; si su forma léxica o su datatype no eran los guardados ("21.0"^^xsd:decimal leído
//   como 21 y borrado como "21"^^xsd:integer, un xsd:date leído como texto, un xsd:dateTime con zona, un xsd:int, un
//   número con transformaciones...), el borrado no casaba y la tripla vieja se quedaba junto a la nueva. Ahora cada
//   etiqueta se borra con DELETE ... WHERE sobre su patrón (con sus restricciones), y un valor concreto (PATCH de un
//   elemento de una lista) se busca por su valor (FILTER), no por su forma
// - nunca se borran etiquetas calculadas (altResult) ni caminos de propiedades: no se escriben, así que tampoco se
//   borran (antes, un PUT borraba triplas inventadas a partir de sus valores)
// - UNA PETICIÓN POR PUNTO DE ACTUALIZACIÓN: los borrados y las inserciones van juntos (operaciones separadas por
//   ";"), así que un fallo a mitad no deja el recurso borrado sin sus datos nuevos
// - el grafo va en la propia operación (GRAPH <g>), las actualizaciones van siempre por POST (no en la URL, que
//   queda en los registros) y su respuesta no tiene que ser JSON (ver sparqlClient)
// - las escrituras de un mismo recurso se hacen de una en una (lectura, cálculo y escritura sin otra en medio)

// escrituras de un mismo recurso, en orden
const locks = new Map();
async function withResourceLock(api, iri, operation) {
	const key = `${api.config.apiId}|${iri}`;
	const previous = locks.get(key) ?? Promise.resolve();
	const current = previous.catch(() => undefined).then(operation);
	const tail = current.catch(() => undefined);
	locks.set(key, tail);
	try {
		return await current;
	} finally {
		if (locks.get(key) === tail)
			locks.delete(key);
	}
}

// representación actual del recurso, con los datos de sólo escritura (writeonly)
async function readCurrent(iri, mel, api, qinfo) {
	// primero borro el recurso de la caché (para pedir de los endpoints todos los datos, incluidos los de solo escritura)
	dataManager.deleteResourceCache(api, mel.id, iri);
	const datos = await dataManager.getData({ api, id: mel.id, iris: [ iri ] }, qinfo, true);
	return datos.data?.[0] ?? { iri };
}

// operaciones de un endpoint de actualización, en una sola petición
async function sendUpdates(api, ops, qinfo, resp) {
	for (const [ epid, list ] of Object.entries(ops)) {
		if (list.length === 0)
			continue;
		const epu = api.endpointsById[`${epid}_update`];
		await sparqlClient.updateEndpoint(epu, list.join(" ;\n"), qinfo);
		resp.numberOfQueries++;
	}
}
const newOps = api => Object.fromEntries(api.config.endpoints.map(ep => [ ep.id, [] ]));
// valores de una etiqueta en una representación (para contar las triplas borradas y para la caché)
const valuesOf = (objr, item) => objr?.[item.label] == null ? [] : Array.isArray(objr[item.label]) ? objr[item.label] : [ objr[item.label] ];
function noteRefs(item, values, objcache) {
	if (item.proptype != null && item.proptype !== "object")
		return;
	for (const v of values) {
		const ref = typeof v === "object" && v != null ? v.iri : v;
		if (typeof ref === "string")
			objcache.refs.add(ref);
	}
}

// CREACIÓN/REEMPLAZO DE RECURSO
function putResource(iri, objr, mel, api, qinfo) {
	return withResourceLock(api, iri, async () => {
		// representación actual (para la caché y para saber si existía)
		const current = await readCurrent(iri, mel, api, qinfo);
		const objcache = { mods: new Set([ iri ]), refs: new Set() };
		const resp = { deletedTriples: 0, insertedTriples: 0, numberOfQueries: 0 };
		const ops = newOps(api);
		// borro todos los valores de cada etiqueta escribible (por patrón)
		for (const w of writableItems(api, mel)) {
			const old = valuesOf(current, w.item);
			if (old.length === 0)
				continue;
			ops[w.endpoint].push(deleteOperation(api, w, iri, null));
			resp.deletedTriples += old.length;
			noteRefs(w.item, old, objcache);
		}
		// inserto los nuevos
		const eit = getEndpointTriples(true, iri, objr, mel, api, objcache);
		for (const epid of Object.keys(eit)) {
			if (eit[epid].length === 0)
				continue;
			ops[epid].push(insertOperation(api, epid, eit[epid]));
			resp.insertedTriples += eit[epid].length;
		}
		await sendUpdates(api, ops, qinfo, resp);
		// tras modificar los triplestores, actualizamos la caché y borramos las consultas cacheadas de la api
		dataManager.deleteReferencesCache(api, objcache);
		dataManager.cleanAPICache(api.config.apiId, true);
		resp.existed = Object.keys(current).some(k => k !== "iri");
		return resp;
	});
}

// BORRADO DE RECURSO
function deleteResource(iri, mel, api, qinfo) {
	return withResourceLock(api, iri, async () => {
		const current = await readCurrent(iri, mel, api, qinfo);
		const objcache = { mods: new Set([ iri ]), refs: new Set() };
		const resp = { deletedTriples: 0, numberOfQueries: 0 };
		const ops = newOps(api);
		for (const w of writableItems(api, mel)) {
			const old = valuesOf(current, w.item);
			if (old.length === 0)
				continue;
			ops[w.endpoint].push(deleteOperation(api, w, iri, null));
			resp.deletedTriples += old.length;
			noteRefs(w.item, old, objcache);
		}
		await sendUpdates(api, ops, qinfo, resp);
		dataManager.deleteReferencesCache(api, objcache);
		dataManager.cleanAPICache(api.config.apiId, true);
		return resp;
	});
}

// ACTUALIZACIÓN DE RECURSO
// las operaciones del patch se aplican en orden sobre la representación actual (objr), y sus borrados e inserciones
// se mandan juntos, en orden, en una petición por endpoint
function patchResource(iri, patch, mel, api, qinfo) {
	return withResourceLock(api, iri, async () => {
		const objr = await readCurrent(iri, mel, api, qinfo);
		const objcache = { mods: new Set([ iri ]), refs: new Set() };
		const resp = { deletedTriples: 0, insertedTriples: 0, numberOfQueries: 0 };
		const ops = newOps(api);
		for (let i = 0; i < patch.length; i++) {
			try {
				applyPatch(iri, objr, patch[i], mel, api, objcache, ops, resp);
			} catch (err) {
				if (err.status === 400)
					err.message = err.message + ' at patch[' + i + ']';
				throw err;
			}
		}
		await sendUpdates(api, ops, qinfo, resp);
		dataManager.deleteReferencesCache(api, objcache);
		dataManager.cleanAPICache(api.config.apiId, true);
		return resp;
	});
}

// FUNCIONES AUXILIARES
const RDF_TYPE = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>';
const XSD_NS = 'http://www.w3.org/2001/XMLSchema#';

// forma escribible de un type o una prop: { predicate, inverse }, o null si no se puede escribir
// (sólo types, propiri y propexpr de una sola propiedad, directa o inversa; nunca altResult)
function shapeOf(item) {
	if (item.altResult != null)
		return null;
	if (item.proptype == null)
		return { predicate: RDF_TYPE, inverse: false };
	if (item.propexpr != null) {
		const m = item.propexpr.match(/^(\^)?<([^>]+)>$/);
		if (!m)
			return null;
		return { predicate: iriTerm(m[2]), inverse: m[1] != null };
	}
	return item.propiri != null ? { predicate: iriTerm(item.propiri), inverse: false } : null;
}
// etiquetas escribibles de un elemento: en un endpoint con SPARQL Update y con forma escribible
function writableItems(api, mel) {
	const melext = dataManager.getExtendedMel(api, mel);
	const out = [];
	for (const item of [ ...melext.types, ...melext.props ]) {
		const ep = api.endpointsById[item.endpoint];
		const shape = ep?.sparqlUpdate != null ? shapeOf(item) : null;
		if (shape != null)
			out.push({ item, endpoint: ep.id, ...shape });
	}
	return out;
}
function graphOf(api, epid) {
	const g = api.endpointsById[`${epid}_update`]?.graphURI;
	return g == null ? null : iriTerm(g);
}
// DELETE de los valores de una etiqueta de un recurso: todos (valueFilter null) o los que cumplen el filtro; con las
// restricciones de la etiqueta, para borrar sólo lo que el modelo ve (las restricciones usan ?s y ?o, como al leer)
function deleteOperation(api, w, iri, valueFilter) {
	const g = graphOf(api, w.endpoint);
	const triple = w.inverse ? `?o ${w.predicate} ?s` : `?s ${w.predicate} ?o`;
	// las restricciones del elemento van en el mismo grupo que la tripla, como al leer: un FILTER sólo ve
	// las variables de su grupo, y sus patrones se buscan en el grafo que se escribe (no en el conjunto
	// por defecto, que en Virtuoso son todos los grafos y en otros almacenes sólo el grafo sin nombre)
	const body = [ `${triple} .`, ...(w.item.restrictions ?? []) ].join("\n");
	const where = [
		`VALUES ?s { ${iriTerm(iri)} }`,
		g == null ? body : `GRAPH ${g} {\n${body}\n}`,
		...(valueFilter != null ? [ `FILTER (${valueFilter})` ] : [])
	].join("\n");
	const template = g == null ? `${triple} .` : `GRAPH ${g} { ${triple} }`;
	return `DELETE { ${template} }\nWHERE {\n${where}\n}`;
}
// INSERT DATA de unas triplas
function insertOperation(api, epid, triples) {
	const g = graphOf(api, epid);
	const body = serializeTriples(triples);
	return g == null ? `INSERT DATA {\n${body}\n}` : `INSERT DATA { GRAPH ${g} {\n${body}\n} }`;
}
// filtro que reconoce un valor leído (su JSON, como lo da la lectura) en ?o, por su valor y no por su forma léxica
function valueFilter(item, valor) {
	if (item.proptype == null || item.proptype === "object") {
		const oiri = typeof valor === "object" && valor != null ? valor.iri : valor;
		return `sameTerm(?o, ${iriTerm(oiri)})`;
	}
	if (typeof valor === "number") {
		if (!Number.isFinite(valor))
			throw Object.assign(new Error('Invalid number in resource data'), { status: 400 });
		// por su valor numérico; la lectura da un número JS (un double), y un decimal largo o un entero enorme no
		// son exactos en JS, ni todos los almacenes pasan bien un decimal a double: también vale el valor guardado
		// pasado a double si difiere en menos de una parte en 10^15 (unos pocos ulp)
		const text = String(valor);
		const tolerance = Math.abs(valor) * 1e-15;
		const close = tolerance === 0 ? "" : ` || abs(<${XSD_NS}double>(?o) - ${util.sparqlLiteral(text, { datatype: XSD_NS + "double" })}) <= ${util.sparqlLiteral(String(tolerance), { datatype: XSD_NS + "double" })}`;
		return `(isNumeric(?o) && (?o = ${text}${close}))`;
	}
	if (typeof valor === "boolean")
		return `(datatype(?o) = <${XSD_NS}boolean> && ?o = ${valor})`;
	if (typeof valor === "object" && valor != null) {
		const [ lang ] = Object.keys(valor);
		if (!util.isValidLangTag(lang))
			throw Object.assign(new Error('Invalid language tag in resource data'), { status: 400 });
		return `(isLiteral(?o) && lcase(lang(?o)) = ${util.sparqlLiteral(lang.toLowerCase())} && str(?o) = ${util.sparqlLiteral(String(valor[lang]))})`;
	}
	if (typeof valor === "string") {
		const lit = util.sparqlLiteral(valor);
		// un xsd:dateTime se lee como instante ISO en UTC: se compara por su valor; uno sin zona se lee como UTC,
		// y comparar uno sin zona con uno con zona no siempre se puede (error, y el filtro no casa): se le pone la Z
		const dt = util.sparqlLiteral(valor, { datatype: XSD_NS + "dateTime" });
		const dateTime = !util.isIsoDateTime(valor) ? "" : ` || ((datatype(?o) = <${XSD_NS}dateTime> || datatype(?o) = <${XSD_NS}dateTimeStamp>)`
			+ ` && (?o = ${dt} || (tz(?o) = "" && strdt(concat(str(?o), "Z"), <${XSD_NS}dateTime>) = ${dt})))`;
		return `(isLiteral(?o) && lang(?o) = "" && (str(?o) = ${lit}${dateTime}))`;
	}
	throw Object.assign(new Error('Invalid literal in resource data'), { status: 400 });
}

// borrado de todos los valores de una etiqueta (o de uno, con valor) en ops; cuenta y caché
function deleteItemValues(api, w, iri, ops, resp, objcache, values, one = undefined) {
	if (w == null)
		return;
	if (one === undefined) {
		if (values.length === 0)
			return;
		ops[w.endpoint].push(deleteOperation(api, w, iri, null));
		resp.deletedTriples += values.length;
		noteRefs(w.item, values, objcache);
	}
	else {
		ops[w.endpoint].push(deleteOperation(api, w, iri, valueFilter(w.item, one)));
		resp.deletedTriples += 1;
		noteRefs(w.item, [ one ], objcache);
	}
}
// inserción de unos valores de una etiqueta (con sus embebidos) en ops
function insertItemValues(api, item, iri, values, ops, resp, objcache) {
	const et = newOps(api);
	getSubelementEndpointTriples(et, true, iri, { [item.label]: values }, item, api, objcache);
	for (const epid of Object.keys(et)) {
		const triples = dedupe(et[epid]);
		if (triples.length === 0)
			continue;
		ops[epid].push(insertOperation(api, epid, triples));
		resp.insertedTriples += triples.length;
	}
}

function applyPatch(iri, objr, pe, mel, api, objcache, ops, resp) {
	// obtengo datos del path
	const tokens = pe.path.split("/");
	const key = tokens[1].replace(/~1/g, '/').replace(/~0/g, '~');
	const ind = tokens[2] == null?
		null : tokens[2].replace(/~1/g, '/').replace(/~0/g, '~'); // cuidado, ind es una cadena
			
	// 2021-11-05 trabajo aquí con melext para manejar bien las herencias
	const melext = dataManager.getExtendedMel(api, mel);
	
	// obtengo el subelemento al que aplica key
	const subel = melext.types.find(el => el.label === key) ??
		melext.props.find(el => el.label === key);
	const w = writableItems(api, mel).find(x => x.item === subel) ?? null;
	const current = valuesOf(objr, subel);

	// si no existe el miembro en el objeto...
	if (objr[key] == null) {
		if (pe.op !== 'add' || ind != null) {
			const err = new Error('Undefined member ' + key + ' in the target resource');
			err.status = 400;
			throw err;
		}
		// petición 'add' a un miembro => sólo inserción
		objr[key] = pe.value;
		insertItemValues(api, subel, iri, pe.value, ops, resp, objcache);
		return;
	}
	// el path no es un array: la etiqueta entera
	if (ind == null) {
		deleteItemValues(api, w, iri, ops, resp, objcache, current);
		if (pe.op === 'remove')
			delete objr[key];
		else { // 'add' y 'replace' son equivalentes
			objr[key] = pe.value;
			insertItemValues(api, subel, iri, pe.value, ops, resp, objcache);
		}
		return;
	}
	// el path es un array => operación sobre un elemento de una colección
	const list = [ ...current ];
	if (ind === '-') { // 'add' de un elemento al final
		insertItemValues(api, subel, iri, pe.value, ops, resp, objcache);
		list.push(pe.value);
	}
	else {
		const pind = Number(ind);
		if (pind >= list.length || (pe.op === 'add' && pind > list.length)) {
			const err = new Error('Undefined member ' + key + '[' + pind + '] in the target resource');
			err.status = 400;
			throw err;
		}
		if (pe.op === 'add') {
			insertItemValues(api, subel, iri, pe.value, ops, resp, objcache);
			list.splice(pind, 0, pe.value);
		}
		else {
			// el valor que se quita, por su valor (no por su forma léxica)
			deleteItemValues(api, w, iri, ops, resp, objcache, current, list[pind]);
			if (pe.op === 'remove')
				list.splice(pind, 1);
			else {
				insertItemValues(api, subel, iri, pe.value, ops, resp, objcache);
				list.splice(pind, 1, pe.value);
			}
		}
	}
	objr[key] = list;
}

// triplas como cuerpo de un INSERT DATA (agrupadas por sujeto y predicado)
function serializeTriples(triples) {
	let prevtriple = null;
	let request = "";
	for (const triple of triples) {
		if (prevtriple == null)
			request += triple.s + " " + triple.p + " " + triple.o;
		else if (triple.s !== prevtriple.s) // si no comparten sujeto
			request += " .\n" + triple.s + " " + triple.p + " " + triple.o;
		else if (triple.p === prevtriple.p) // comparten sujeto y predicado
			request += " ,\n    " + triple.o;
		else // comparten sujeto
			request += " ;\n  " + triple.p + " " + triple.o;
		prevtriple = triple;
	}
	return request + " .";
}
// ordena y quita triplas repetidas
function dedupe(triples) {
	const key = t => `${t.s} ${t.p} ${t.o}`;
	return [ ...new Map(triples.map(t => [ key(t), t ])).values() ].sort((a, b) => key(a).localeCompare(key(b)));
}

// prueba de un endpoint de actualización al publicar: inserta y borra una tripla de prueba en su grafo
async function testUpdate(epu, insert, qinfo) {
	const g = epu.graphURI == null ? null : iriTerm(epu.graphURI);
	const triple = '<http://prueba.es/s> <http://prueba.es/p> <http://prueba.es/o> .';
	const body = g == null ? `{ ${triple} }` : `{ GRAPH ${g} { ${triple} } }`;
	await sparqlClient.updateEndpoint(epu, `${insert ? "INSERT" : "DELETE"} DATA ${body}`, qinfo);
}

// dic-26: serialización segura de los términos (fase 0, S4 y F2)
// - las IRIs se validan (antes una IRI con ">" o una etiqueta de idioma manipulada permitían
//   inyectar operaciones SPARQL Update, incluido DROP ALL)
// - los literales se escapan como cadenas SPARQL
// - sólo las cadenas ISO 8601 completas pasan a xsd:dateTime (antes cualquier texto que
//   Date.parse aceptara, como "Roble 2", se guardaba como fecha)
const XSD = 'http://www.w3.org/2001/XMLSchema#';
function iriTerm(iri) {
	if (!util.isValidIri(iri, config.maxIriLength)) {
		const err = new Error(`Invalid IRI in resource data: ${JSON.stringify(String(iri)).slice(0, 200)}`);
		err.status = 400;
		throw err;
	}
	return `<${iri}>`;
}
// dic-26 (fase 2): tipo declarado en la propiedad (datatype); se comprueba la forma léxica
// de los tipos habituales y se rechaza con 400 un valor que no encaja
const LEXICAL = {
	integer: v => /^[+-]?\d+$/.test(v),
	decimal: v => /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(v),
	double: v => /^([+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?|[+-]?INF|NaN)$/.test(v),
	boolean: v => /^(true|false|1|0)$/.test(v),
	date: v => /^-?\d{4,}-\d{2}-\d{2}(Z|[+-]\d{2}:\d{2})?$/.test(v) && !Number.isNaN(Date.parse(v.slice(0, 10))),
	dateTime: v => util.isIsoDateTime(v),
	anyURI: v => util.isValidIri(v, config.maxIriLength)
};
function datatypeIri(datatype) {
	return datatype.startsWith('xsd:') ? XSD + datatype.slice(4) : datatype;
}
function typedLiteralTerm(valor, datatype) {
	if (typeof valor === "object" && valor != null) // las cadenas con idioma no cambian
		return literalTerm(valor);
	if (typeof valor !== "string" && typeof valor !== "number" && typeof valor !== "boolean") {
		const err = new Error('Invalid literal in resource data');
		err.status = 400;
		throw err;
	}
	const text = String(valor);
	const iri = datatypeIri(datatype);
	if (iri === XSD + 'string')
		return util.sparqlLiteral(text);
	const check = iri.startsWith(XSD) ? LEXICAL[iri.slice(XSD.length)] : null;
	if (check != null && !check(text)) {
		const err = new Error(`Invalid value for ${datatype} in resource data: ${JSON.stringify(text).slice(0, 100)}`);
		err.status = 400;
		throw err;
	}
	if (!util.isValidIri(iri, config.maxIriLength)) {
		const err = new Error(`Invalid datatype: ${datatype}`);
		err.status = 400;
		throw err;
	}
	return util.sparqlLiteral(text, { datatype: iri });
}
function literalTerm(valor) {
	if (typeof valor === "object" && valor != null) { // string con language tag
		const mikey = Object.keys(valor)[0];
		const mivalue = valor[mikey];
		if (typeof mivalue !== "string" && typeof mivalue !== "number" && typeof mivalue !== "boolean") {
			const err = new Error('Invalid language-tagged literal in resource data');
			err.status = 400;
			throw err;
		}
		//if (mikey === config.nolang)
		//	return util.sparqlLiteral(mivalue);
		if (!util.isValidLangTag(mikey)) {
			const err = new Error(`Invalid language tag in resource data: ${JSON.stringify(mikey).slice(0, 50)}`);
			err.status = 400;
			throw err;
		}
		return util.sparqlLiteral(mivalue, { lang: mikey });
	}
	if (typeof valor === "boolean")
		return util.sparqlLiteral(valor ? "true" : "false", { datatype: XSD + "boolean" });
	if (typeof valor === "number") {
		if (!Number.isFinite(valor)) {
			const err = new Error('Invalid number in resource data');
			err.status = 400;
			throw err;
		}
		// mismo tipo que tenía el número escrito tal cual en la v2 (entero, decimal o double si hay exponente)
		const text = String(valor);
		const datatype = Number.isInteger(valor) && !/e/i.test(text) ? "integer"
			: /e/i.test(text) ? "double" : "decimal";
		return util.sparqlLiteral(text, { datatype: XSD + datatype });
	}
	if (typeof valor === "string") {
		if (util.isIsoDateTime(valor))
			return util.sparqlLiteral(valor, { datatype: XSD + "dateTime" });
		if ((valor.startsWith('http://') || valor.startsWith('https://')) && util.isValidIri(valor, config.maxIriLength))
			return util.sparqlLiteral(valor, { datatype: XSD + "anyURI" });
		return util.sparqlLiteral(valor);
	}
	const err = new Error('Invalid literal in resource data');
	err.status = 400;
	throw err;
}
function getTriple(iri, valor, subel, objcache) {
	const tripla = {
		s: iriTerm(iri)
	};
	let inversa = false;
	if (subel.proptype == null)
		tripla.p = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>';
	else {
		let prop = subel.propiri; // caso fácil
		if (subel.propexpr) {
			const regexp = subel.propexpr.match(/^(\^)?<([^>]+)>$/);
			if (!regexp)
				return null;			
			inversa = regexp[1] != null;
			prop = regexp[2];
		}
		tripla.p = iriTerm(prop);
	}
	if (subel.proptype == null || subel.proptype == "object") {
		const oiri = typeof valor === "object" && valor != null ? valor.iri : valor;
		tripla.o = iriTerm(oiri);
		objcache.refs.add(oiri);
		if (inversa) {
			const oaux = tripla.s;
			tripla.s = tripla.o;
			tripla.o = oaux;
		}	
	}
	else // caso datatype
		tripla.o = subel.datatype != null ? typedLiteralTerm(valor, subel.datatype) : literalTerm(valor);
	return tripla;
}

function getSubelementEndpointTriples(et, insert, iri, objr, subel, api, objcache) {
	const ep = api.endpointsById[subel.endpoint];
	
	if (ep.sparqlUpdate == null) // comprobación actualizable
		return;
 
	if (objr[subel.label] == null) // comprobación representación existente
		return;
		
	// obtengo elemento del modelo embebido, si lo hay
	const embmel = subel.targetId != null? api.modelById[subel.targetId] : null;
	
	// formateo valores como array si hace falta
	let valores = objr[subel.label];
	if (!Array.isArray(valores)) // convierto en array
		valores = [ valores ];
	
	// para cada valor preparo una tripla y procesa posibles embebidos
	for (const valor of valores) {
		// obtengo la tripla (aquí se incluirán las refs en objcache)
		const tripla = getTriple(iri, valor, subel, objcache);				
		// incluyo la tripla
		if (tripla != null)
			et[ep.id].push(tripla);
		
		// si es una inserción, hay targetId y hay info embebida, recupero sus triplas a insertar
		if (insert && embmel != null && valor != null && typeof valor === "object") {
			const embeit = getEndpointTriples(insert, valor.iri, valor, embmel, api, objcache);
			for (const embepid in embeit) {
				if (embeit[embepid].length > 0)
					et[embepid].push(...embeit[embepid]);				
			}
		}		
	}
}


function getEndpointTriples(insert, iri, objr, mel, api, objcache) {
	// incluyo la iri del recurso a borrar/crear/modificar
	objcache.mods.add(iri);

    // inicializo objeto a devolver
    const et = {};
    for (const endpoint of api.config.endpoints)
        et[endpoint.id] = [];

    // 2021-11-05 trabajo aquí con melext para manejar bien las herencias
    const melext = dataManager.getExtendedMel(api, mel);

    // analizo types y props
    // no permito joins
	for (const collection of [melext.types, melext.props]) {
		for (const item of collection) {
            getSubelementEndpointTriples(
                et,
                insert,
                iri,
                objr,
                item,
                api,
                objcache
            );
		}
	}

    // ordeno y quito triplas duplicadas
    for (const epid of Object.keys(et)) {
        if (et[epid].length > 0) {
			// ordeno triplas
            et[epid].sort((a, b) =>
                `${a.s}${a.p}${a.o}`.localeCompare(
                    `${b.s}${b.p}${b.o}`
                )
            );
			// quito triplas duplicadas
            et[epid] = et[epid].filter(
                (el, idx, arr) =>
                    idx === 0 ||
                    `${arr[idx - 1].s}${arr[idx - 1].p}${arr[idx - 1].o}` !==
                    `${el.s}${el.p}${el.o}`
            );
        }
    }

    return et;
}


module.exports = {
	putResource,
	deleteResource,
	patchResource,
	testUpdate,
	writableItems
}