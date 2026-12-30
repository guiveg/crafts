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
//   elemento de una lista) se quita así: se leen los términos guardados de la etiqueta y se borran, tal cual están
//   (DELETE DATA), los que dan ese valor al leerlos con la misma conversión que las lecturas (no se compara en
//   SPARQL: Virtuoso da error al comparar valores de tipos distintos, y cada almacén normaliza a su manera); los
//   números, por su valor (FILTER con isNumeric), porque Virtuoso devuelve redondeado un decimal largo
// - nunca se borran etiquetas calculadas (altResult) ni caminos de propiedades: no se escriben, así que tampoco se
//   borran (antes, un PUT borraba triplas inventadas a partir de sus valores)
// - UNA PETICIÓN POR PUNTO DE ACTUALIZACIÓN: los borrados y las inserciones van juntos (operaciones separadas por
//   ";"), así que un fallo a mitad no deja el recurso borrado sin sus datos nuevos
// - el grafo va en la propia operación (GRAPH <g>), las actualizaciones van siempre por POST (no en la URL, que
//   queda en los registros) y su respuesta no tiene que ser JSON (ver sparqlClient)
// - las escrituras de un mismo recurso se hacen de una en una (lectura, cálculo y escritura sin otra en medio)

// dic-26 (fase 5, paso 3): un recurso embebido marcado con REPLACE (sparqlResources: uno que ya existe y que quien
// escribe controla) se reescribe: sus etiquetas presentes se borran antes de insertar las nuevas. Sin marca, como
// siempre, de un embebido sólo se añade (puede ser compartido, como el creador)
const REPLACE = Symbol('crafts.replaceEmbedded');
function embeddedReplaceOps(api, items, objr, ops, objcache) {
	for (const item of items) {
		if (item.targetId == null || objr?.[item.label] == null)
			continue;
		const embmel = api.modelById[item.targetId];
		if (embmel == null)
			continue;
		for (const v of Array.isArray(objr[item.label]) ? objr[item.label] : [ objr[item.label] ]) {
			if (v == null || typeof v !== 'object' || typeof v.iri !== 'string')
				continue;
			if (v[REPLACE] === true)
				for (const w of writableItems(api, embmel))
					if (Object.hasOwn(v, w.item.label)) {
						ops[w.endpoint].push(deleteOperation(api, w, v.iri));
						objcache.mods.add(v.iri);
					}
			embeddedReplaceOps(api, dataManager.getExtendedMel(api, embmel).props, v, ops, objcache);
		}
	}
}

// escrituras de un mismo recurso, en orden
const withResourceLock = (api, iri, operation) => util.withLock(`sparql|${api.config.apiId}|${iri}`, operation);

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

// dic-26 (fase 5, paso 3): options.prepare(current) se llama con la representación actual, dentro del bloqueo del
// recurso, para decidir con ella (reglas de escritura, ver sparqlResources.js) y devolver lo que se escribe:
// en un PUT, la representación nueva; en un PATCH, las operaciones; en un DELETE, { unlink } (enlaces a quitar)
// dic-26: options.precondition(), después (If-Match, ver routes/resources.js), también dentro del bloqueo

// CREACIÓN/REEMPLAZO DE RECURSO
function putResource(iri, objr, mel, api, qinfo, { prepare, precondition } = {}) {
	return withResourceLock(api, iri, async () => {
		// representación actual (para la caché y para saber si existía)
		const current = await readCurrent(iri, mel, api, qinfo);
		if (prepare != null)
			objr = await prepare(structuredClone(current));
		await precondition?.();
		const objcache = { mods: new Set([ iri ]), refs: new Set() };
		const resp = { deletedTriples: 0, insertedTriples: 0, numberOfQueries: 0 };
		const ops = newOps(api);
		// borro todos los valores de cada etiqueta escribible (por patrón)
		for (const w of writableItems(api, mel)) {
			const old = valuesOf(current, w.item);
			if (old.length === 0)
				continue;
			ops[w.endpoint].push(deleteOperation(api, w, iri));
			resp.deletedTriples += old.length;
			noteRefs(w.item, old, objcache);
		}
		// los embebidos que se reescriben
		embeddedReplaceOps(api, dataManager.getExtendedMel(api, mel).props, objr, ops, objcache);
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
// (paso 3: unlink, de options.prepare, son enlaces { endpoint, predicate } que llegan al recurso desde otros —p. ej.,
// desde los recursos que lo embeben— y se quitan en la misma petición)
function deleteResource(iri, mel, api, qinfo, { prepare, precondition } = {}) {
	return withResourceLock(api, iri, async () => {
		const current = await readCurrent(iri, mel, api, qinfo);
		const { unlink = [] } = prepare != null ? (await prepare(structuredClone(current))) ?? {} : {};
		await precondition?.();
		const objcache = { mods: new Set([ iri ]), refs: new Set() };
		const resp = { deletedTriples: 0, numberOfQueries: 0 };
		const ops = newOps(api);
		for (const { endpoint, predicate } of unlink)
			ops[endpoint].push(unlinkOperation(api, endpoint, predicate, iri));
		for (const w of writableItems(api, mel)) {
			const old = valuesOf(current, w.item);
			if (old.length === 0)
				continue;
			ops[w.endpoint].push(deleteOperation(api, w, iri));
			resp.deletedTriples += old.length;
			noteRefs(w.item, old, objcache);
		}
		await sendUpdates(api, ops, qinfo, resp);
		dataManager.deleteReferencesCache(api, objcache);
		// con enlaces quitados no se sabe qué recursos cambiaron: toda la caché de la API
		dataManager.cleanAPICache(api.config.apiId, unlink.length === 0);
		return resp;
	});
}

// ACTUALIZACIÓN DE RECURSO
// las operaciones del patch se aplican en orden sobre la representación actual (objr), y sus borrados e inserciones
// se mandan juntos, en orden, en una petición por endpoint
function patchResource(iri, patch, mel, api, qinfo, { prepare, precondition } = {}) {
	return withResourceLock(api, iri, async () => {
		const objr = await readCurrent(iri, mel, api, qinfo);
		if (prepare != null)
			patch = await prepare(structuredClone(objr));
		await precondition?.();
		const objcache = { mods: new Set([ iri ]), refs: new Set() };
		const resp = { deletedTriples: 0, insertedTriples: 0, numberOfQueries: 0 };
		const ops = newOps(api);
		// términos guardados de las etiquetas de las que se quita o se cambia un elemento concreto
		const stored = await storedTermsFor(api, mel, iri, patch, qinfo, resp);
		for (let i = 0; i < patch.length; i++) {
			try {
				applyPatch(iri, objr, patch[i], mel, api, objcache, ops, resp, stored);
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
	// dic-26: tampoco las filas de nodos en blanco ("rows"), que son de sólo lectura (un PUT no las borra)
	if (item.altResult != null || item.rows != null)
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
// DELETE de todos los valores de una etiqueta de un recurso, con las restricciones de la etiqueta, para borrar sólo lo
// que el modelo ve (las restricciones usan ?s y ?o, como al leer)
// dic-26 (revisión de la extracción): sólo se borra lo que la lectura ve: nunca los nodos en blanco (que no se leen)
// ni, en los types y las object properties, los literales; antes un PUT borraba también los que colgaban de la etiqueta
function seenFilter(item) {
	const filter = dataManager.valueFilter(item);
	return filter == null ? [] : [ `FILTER(${filter})` ];
}
function deleteOperation(api, w, iri) {
	const g = graphOf(api, w.endpoint);
	const triple = w.inverse ? `?o ${w.predicate} ?s` : `?s ${w.predicate} ?o`;
	// las restricciones del elemento van en el mismo grupo que la tripla, como al leer: un FILTER sólo ve
	// las variables de su grupo, y sus patrones se buscan en el grafo que se escribe (no en el conjunto
	// por defecto, que en Virtuoso son todos los grafos y en otros almacenes sólo el grafo sin nombre)
	const body = [ `${triple} .`, ...(w.item.restrictions ?? []), ...seenFilter(w.item) ].join("\n");
	const where = [
		`VALUES ?s { ${iriTerm(iri)} }`,
		g == null ? body : `GRAPH ${g} {\n${body}\n}`
	].join("\n");
	const template = g == null ? `${triple} .` : `GRAPH ${g} { ${triple} }`;
	return `DELETE { ${template} }\nWHERE {\n${where}\n}`;
}
// borrado de los enlaces ?r <predicate> <iri> que llegan a un recurso
function unlinkOperation(api, epid, predicate, iri) {
	const g = graphOf(api, epid);
	const triple = `?r ${iriTerm(predicate)} ${iriTerm(iri)}`;
	return g == null ? `DELETE WHERE { ${triple} }` : `DELETE WHERE { GRAPH ${g} { ${triple} } }`;
}
// INSERT DATA de unas triplas
function insertOperation(api, epid, triples) {
	const g = graphOf(api, epid);
	const body = serializeTriples(triples);
	return g == null ? `INSERT DATA {\n${body}\n}` : `INSERT DATA { GRAPH ${g} {\n${body}\n} }`;
}
// filtro que reconoce un valor leído (su JSON, como lo da la lectura) en ?o, por su valor y no por su forma léxica
// términos guardados (como los devuelve el almacén) de las etiquetas en las que el patch quita o cambia un elemento de
// la lista: label -> [ término SPARQL JSON ]
async function storedTermsFor(api, mel, iri, patch, qinfo, resp) {
	const stored = new Map();
	const melext = dataManager.getExtendedMel(api, mel);
	for (const pe of patch) {
		const tokens = typeof pe?.path === "string" ? pe.path.split("/") : [];
		if (tokens[2] == null || tokens[2] === "-" || pe.op === "add")
			continue;
		const key = tokens[1].replace(/~1/g, '/').replace(/~0/g, '~');
		if (stored.has(key))
			continue;
		const subel = melext.types.find(el => el.label === key) ?? melext.props.find(el => el.label === key);
		const w = writableItems(api, mel).find(x => x.item === subel) ?? null;
		if (w == null)
			continue;
		// con transforms, un valor leído no corresponde a un término guardado
		if ((subel.transforms ?? []).length > 0)
			throw Object.assign(new Error(`One value of "${key}" cannot be removed or replaced: its values are transformed when read. Replace the whole label`), { status: 400 });
		const g = graphOf(api, w.endpoint);
		const triple = w.inverse ? `?o ${w.predicate} ?s` : `?s ${w.predicate} ?o`;
		const body = [ `${triple} .`, ...(subel.restrictions ?? []) ].join("\n");
		const query = `SELECT DISTINCT ?o WHERE {\nVALUES ?s { ${iriTerm(iri)} }\n${g == null ? body : `GRAPH ${g} {\n${body}\n}`}\n}`;
		const datos = await sparqlClient.queryEndpoint(api.endpointsById[w.endpoint], query, {}, null, qinfo);
		resp.numberOfQueries++;
		stored.set(key, (datos.results?.bindings ?? []).map(b => b.o).filter(o => o != null && o.type !== "bnode"));
	}
	return stored;
}
// término SPARQL de un término JSON de unos resultados (null si no se puede escribir)
function sparqlTermOf(t) {
	if (t.type === "uri")
		return util.isValidIri(t.value, config.maxIriLength) ? `<${t.value}>` : null;
	if (t["xml:lang"] != null)
		return util.isValidLangTag(t["xml:lang"]) ? util.sparqlLiteral(t.value, { lang: t["xml:lang"] }) : null;
	if (t.datatype != null)
		return util.isValidIri(t.datatype, config.maxIriLength) ? util.sparqlLiteral(t.value, { datatype: t.datatype }) : null;
	return util.sparqlLiteral(t.value);
}
const sameValue = (a, b) => a === b || (a != null && b != null && typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b));
function deleteItemValues(api, w, iri, ops, resp, objcache, values, one = undefined, stored = new Map()) {
	if (w == null)
		return;
	if (one === undefined) {
		if (values.length === 0)
			return;
		ops[w.endpoint].push(deleteOperation(api, w, iri));
		resp.deletedTriples += values.length;
		noteRefs(w.item, values, objcache);
		return;
	}
	// los términos guardados que dan ese valor al leerlos (los de un objeto embebido, por su IRI)
	const target = typeof one === "object" && one != null && (w.item.proptype == null || w.item.proptype === "object") ? one.iri : one;
	const terms = stored.get(w.item.label) ?? [];
	const solouri = dataManager.uriOnly(w.item);
	const matches = terms.filter(t => sameValue(dataManager.extractSPARQLValue(t, solouri), target));
	stored.set(w.item.label, terms.filter(t => !matches.includes(t)));
	// un número se borra por su valor (Virtuoso escribe un decimal largo redondeado, y ese texto ya no es el valor
	// guardado); comparar números en SPARQL sí funciona en todos los almacenes, sin mezclar tipos (isNumeric)
	const numeric = matches.filter(t => typeof dataManager.extractSPARQLValue(t, solouri) === "number");
	if (numeric.length > 0) {
		ops[w.endpoint].push(numericDeleteOperation(api, w, iri, target));
		resp.deletedTriples += numeric.length;
	}
	const triples = matches.filter(t => !numeric.includes(t)).map(sparqlTermOf).filter(term => term != null)
		.map(term => w.inverse ? `${term} ${w.predicate} ${iriTerm(iri)} .` : `${iriTerm(iri)} ${w.predicate} ${term} .`);
	if (triples.length > 0) {
		const g = graphOf(api, w.endpoint);
		ops[w.endpoint].push(g == null ? `DELETE DATA {\n${triples.join("\n")}\n}` : `DELETE DATA { GRAPH ${g} {\n${triples.join("\n")}\n} }`);
		resp.deletedTriples += triples.length;
	}
	if (numeric.length > 0 || triples.length > 0)
		noteRefs(w.item, [ one ], objcache);
}
// DELETE de los números de una etiqueta con un valor: el leído (un double de JS) o uno que difiere en menos de una
// parte en 10^15 (un decimal largo o un entero enorme no son exactos en JS, ni todos los almacenes pasan bien un
// decimal a double)
function numericDeleteOperation(api, w, iri, value) {
	if (!Number.isFinite(value))
		throw Object.assign(new Error('Invalid number in resource data'), { status: 400 });
	const text = String(value);
	const double = v => util.sparqlLiteral(String(v), { datatype: XSD_NS + "double" });
	const tolerance = Math.abs(value) * 1e-15;
	const close = tolerance === 0 ? "" : ` || abs(<${XSD_NS}double>(?o) - ${double(value)}) <= ${double(tolerance)}`;
	const g = graphOf(api, w.endpoint);
	const triple = w.inverse ? `?o ${w.predicate} ?s` : `?s ${w.predicate} ?o`;
	const body = [ `${triple} .`, ...(w.item.restrictions ?? []) ].join("\n");
	const where = [ `VALUES ?s { ${iriTerm(iri)} }`, g == null ? body : `GRAPH ${g} {\n${body}\n}`,
		`FILTER (isNumeric(?o) && (?o = ${text}${close}))` ].join("\n");
	const template = g == null ? `${triple} .` : `GRAPH ${g} { ${triple} }`;
	return `DELETE { ${template} }\nWHERE {\n${where}\n}`;
}
// inserción de unos valores de una etiqueta (con sus embebidos) en ops
function insertItemValues(api, item, iri, values, ops, resp, objcache) {
	embeddedReplaceOps(api, [ item ], { [item.label]: values }, ops, objcache);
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

function applyPatch(iri, objr, pe, mel, api, objcache, ops, resp, stored) {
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
			deleteItemValues(api, w, iri, ops, resp, objcache, current, list[pind], stored);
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
	writableItems,
	REPLACE
}