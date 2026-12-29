const config = require('./config');
const duckdbManager = require('./duckdbManager');
const sparqlClient = require('./sparqlClient');
const queryTemplates = require('../data/queryTemplates'); // para preparar las consultas
const util = require('./util'); // para el hash de las consultas
const logger = require('./logger'); // para el logging
const telemetry = require('./telemetry');
const mustache = require('mustache');
const queryTemplate = require('./queryTemplate');
const composition = require('./composition');
const restClient = require('./restClient');
const { LRUCache } = require('lru-cache');
const rowIri = require('./rowIri');


// nov-26: revisión muy importante
// - inclusión de extractors con ficheros csv, json, parquet
// - inclusión de transforms en props y types del modelo
// - se reformulan los joins, reutilizando el modelo de transforms


// oct-26: revisión muy importante
// - nueva caché basada en lru-cache
// - inclusión de índice para evitar recorrer las claves de la caché
// - gestión de la caché unificada aquí
// - adaptación al nuevo modelo de recursos: fusión de oprops y dprops
// - agrupo propiedades si son sencillas para reducir consultas
// - soporte a joins en el modelo
// - cacheo de las consultas por API
// - actualizaciones de las consultas no se cachean
// - nuevas opciones de configuración por API (singletonArrays) y endpoint (resourcePage)


// CACHÉ
// inicializo la caché => global para todo CRAFTS
// dic-26 (fase 1): la caché sólo guarda recursos completos (se construyen fuera, ver extractResources)
// y una entrada no puede ocupar más de maxEntrySize (por defecto, 1/20 del total)
const cache = new LRUCache({
	maxSize: config.defaultOptions.cache.maxSize,
	maxEntrySize: Math.max(1, config.defaultOptions.cache.maxEntrySize ?? Math.floor(config.defaultOptions.cache.maxSize / 20)),
	// (un recurso delegado guarda los datos de la otra API aparte, con una clave Symbol)
	sizeCalculation: obj => Math.max(1, Buffer.byteLength(JSON.stringify(obj), "utf8")
		+ (obj?.[REMOTE] != null ? Buffer.byteLength(JSON.stringify(obj[REMOTE]), "utf8") : 0)),
	ttl: config.defaultOptions.cache.ttl,
	ttlAutopurge: config.defaultOptions.cache.ttlAutopurge,
	updateAgeOnGet: config.defaultOptions.cache.updateAgeOnGet,
	// mantenimiento del índice con el borrado aquí
	dispose(value, key, reason) {
		// la clave es apiId|melId|iri o apiId|__Q__|hash; la IRI puede contener "|"
		const first = key.indexOf("|");
		const second = key.indexOf("|", first + 1);
		if (first < 0 || second < 0)
			return;
		const apiId = key.slice(0, first);
		const middle = key.slice(first + 1, second);
		const rest = key.slice(second + 1);
		if (middle === "__Q__") // consulta parametrizada
			cacheQtempsIndex[apiId]?.delete(rest);
		else // recurso
			cacheModelIndex[apiId]?.[middle]?.delete(rest);
	}
});

// ÍNDICE CACHÉ
// inicializo cacheModelIndex y cacheQtempsIndex => global para todo CRAFTS
const cacheModelIndex = Object.create(null);
const cacheQtempsIndex = Object.create(null);


// LIMPIEZA DE LA CACHÉ POR API
function cleanAPICache(apiId, onlyQT) {
	// onlyQT se usa tras las actualizaciones de recursos
	if (apiId == null)
		return;
	// dic-26 (fase 3): las APIs que usan esta no guardan copias de sus datos (los leen en cada
	// petición), así que no hay que limpiar las suyas
	cleanOwnCache(apiId, onlyQT);
}
function cleanOwnCache(apiId, onlyQT) {
	if (!cacheModelIndex[apiId] && !cacheQtempsIndex[apiId])
	    return;
	const start = Date.now();
	let ne = 0;
	let nq = 0;
	// primero vacío los recursos de la caché, usando el índice
	if (!onlyQT && cacheModelIndex[apiId]) {
		for (const melId in cacheModelIndex[apiId]) {
			for (const iri of [...cacheModelIndex[apiId][melId]]) {
				const key = `${apiId}|${melId}|${iri}`;
				cache.delete(key);
				ne++;
			}
		}
		// borro el índice de recursos de la api
		delete cacheModelIndex[apiId];
	}
	// en todos casos vacío las consultas parametrizadas
	if (cacheQtempsIndex[apiId]) {
		for (const hash of [...cacheQtempsIndex[apiId]]) {		
			const key = `${apiId}|__Q__|${hash}`;
			cache.delete(key);
			nq++;
		}
		// borro el índice de consultas de la api
		delete cacheQtempsIndex[apiId];
	}
	// log
	const elapsed = Date.now() - start;
	logger.debug({ event: 'cache', apiId, resources: ne, queries: nq, ms: elapsed, message: 'API cache cleaned' });
}

// USO DE LA CACHÉ POR API (recursos y consultas guardados, y su tamaño)
// dic-26: estado de la caché global (para /health/details)
function cacheStatus() {
	return { entries: cache.size, bytes: cache.calculatedSize, maxBytes: cache.maxSize };
}
function cacheUsage(apiId) {
	const out = { apiId, resources: 0, queries: 0, bytes: 0, elements: {} };
	const sizeOf = key => {
		const size = cache.has(key) ? cache.info(key)?.size : null;
		return size ?? 0;
	};
	for (const [melId, iris] of Object.entries(cacheModelIndex[apiId] ?? {})) {
		let n = 0;
		for (const iri of iris) {
			const key = `${apiId}|${melId}|${iri}`;
			if (!cache.has(key))
				continue;
			n++;
			out.bytes += sizeOf(key);
		}
		if (n > 0)
			out.elements[melId] = n;
		out.resources += n;
	}
	for (const hash of cacheQtempsIndex[apiId] ?? []) {
		const key = `${apiId}|__Q__|${hash}`;
		if (!cache.has(key))
			continue;
		out.queries++;
		out.bytes += sizeOf(key);
	}
	return out;
}

// BORRADO RECURSO CACHÉ
function deleteResourceCache(api, melid, iri) {
	const key = `${api.config.apiId}|${melid}|${iri}`;
	cache.delete(key);
}


// BORRADO RECURSOS REFERENCIADOS CACHÉ
function deleteReferencesCache(api, objcache) {
	// obtengo el índice para esta api
	const apiIndex = cacheModelIndex[api.config.apiId];
	if (!apiIndex)
		return;
		
	// no hago trato diferenciado a objcache.mods y objcache.refs
	// (al menos en esta versión)
	const modrefs = [...objcache.mods, ...objcache.refs];
	if (modrefs.length === 0)
		return;
	// inicializo borrados caché
	const borradosCache = Object.create(null); // iris por modelo
	
	// analizo el índice para cada modelo
	for (const melid in apiIndex) {
		// detecto cacheos en modrefs
		const iris = modrefs.filter(iri => apiIndex[melid].has(iri));
		// si no hay nada, al siguiente
		if (iris.length === 0)
			continue;			
		// a borrar lo que haya
		borradosCache[melid] = new Set();
		for (const iri of iris)
			borradosCache[melid].add(iri);
	}
	
    // borro las referencias encontradas de la caché
    for (const melid in borradosCache) {
    	for (const iri of borradosCache[melid]) {
			const key = `${api.config.apiId}|${melid}|${iri}`;
			cache.delete(key);
    	}
    }
}



// FUNCIÓN PARA PROBAR QUE FUNCIONA EL ENDPOINT
async function testEndpoint(endpoint, qtid, qinfo) {
	// hago consulta de prueba
	const qtemp = queryTemplates.queryTemplates.find( el => el.id === qtid );
	await sparqlClient.queryEndpoint(endpoint, qtemp.template, {}, null, qinfo);	
	// fue todo bien
	return;
}

// FUNCIÓN PARA RESPONDER A UNA CONSULTA PARAMETRIZADA
async function answerQuery(api, qtemp, aux, qinfo) {
	// 2021-02-02: cacheo consultas
	// 2021-07-12: reajusto el cacheo de consultas, agrupando por cada uri del punto sparql (esuri)
	// oct-26: cacheo por api
		
	// dic-26 (fase 3): una plantilla con "calls" no se guarda entera: las APIs de este servidor ya
	// guardan sus filas, y sólo se guardan aquí las de las llamadas a APIs de otros servidores
	if (qtemp.calls != null)
		return answerCallsQuery(api, qtemp, aux, qinfo);

	// recupero el endpoint
	const endpoint = api.endpointsById[qtemp.endpoint];

	// obtengo el hash de la consulta
	const objaux = {
		ep: endpoint,
		qt: qtemp,
		au: aux
	}
	const hash = util.getHash(objaux);
	
	// preparo la clave con el id de la api y el hash
	const key = `${api.config.apiId}|__Q__|${hash}`;
	
	// recupero de la caché
	const getOptions = api.config.options?.cache?.querySliding == null ? 
		{} : { updateAgeOnGet: api.config.options.cache.querySliding };
	const salida = {
		data: qinfo.nocache ? null : cache.get(key, getOptions)
	};
	if (!qinfo.nocache)
		telemetry.cacheLookup(qinfo, salida.data != null);
	
	// si no está en la caché, hay que hacer la consulta
	if (!salida.data) {
		// recupero los datos
		// dic-26: todo lo que no es un endpoint de ficheros es SPARQL (los endpoints de
		// actualización y las configuraciones v2 no tienen "type"; antes acababan en DuckDB)
		// dic-26: la plantilla se rellena aquí (queryTemplate): cada hueco {{x}} es un término SPARQL
		// completo, y la consulta ya hecha se manda sin pasar otra vez por Mustache (pars null); las
		// actualizaciones de resourceUpdater (sin parámetros) ya vienen hechas y van tal cual
		salida.data = endpoint.type === "files"
			? await duckdbManager.queryFile(qtemp, aux, qinfo)
			: endpoint.type === "rest"
			? await answerRestQuery(endpoint, qtemp, aux, qinfo)
			: await sparqlClient.queryEndpoint(endpoint,
				qtemp.parameters == null ? qtemp.template : queryTemplate.toSparql(qtemp, aux),
				null, qtemp.define, qinfo);
		// si no devuelve datos hay un problema
		if (!salida.data)
			return null;
		// actualizo la caché
		if (!qinfo.nocache) {
			const setOptions = api.config.options?.cache?.queryTTL == null 
				? {}
				: { ttl: api.config.options.cache.queryTTL };
			cache.set(key, salida.data, setOptions);
			// actualizo el índice
			cacheQtempsIndex[api.config.apiId] ??= new Set();
			cacheQtempsIndex[api.config.apiId].add(hash);
		}
	}
	
	return salida;
}


// dic-26 (fase 4): plantilla sobre un endpoint REST: la petición, la respuesta en la tabla "response"
// y el SQL de la plantilla; un 404 no da filas
async function answerRestQuery(endpoint, qtemp, aux, qinfo) {
	const parameters = queryTemplate.parameterTypes(qtemp);
	let rendered;
	try {
		rendered = queryTemplate.renderRequest(qtemp.request, parameters, aux);
	} catch (err) {
		throw Object.assign(new Error(err.message), { status: 400 });
	}
	const answer = await restClient.fetchJson(endpoint, rendered, qinfo, { text: true });
	const { sql, params } = queryTemplate.toSql(qtemp, aux);
	const rows = answer == null ? [] : await duckdbManager.queryJson(answer.text, sql, params);
	return duckdbManager.toBindings(qtemp, rows, sql);
}


// plantilla con "calls": cada llamada a una API de otro servidor se guarda en la caché de esta API
// (con su clave y en su índice, así que se limpia con ella); las locales, en la de la API llamada
async function answerCallsQuery(api, qtemp, aux, qinfo) {
	const getOptions = api.config.options?.cache?.querySliding == null ?
		{} : { updateAgeOnGet: api.config.options.cache.querySliding };
	const setOptions = api.config.options?.cache?.queryTTL == null
		? {}
		: { ttl: api.config.options.cache.queryTTL };
	const remoteCall = async (endpointId, queryId, args, run) => {
		const hash = util.getHash({ ep: api.endpointsById[endpointId], call: queryId, args });
		const key = `${api.config.apiId}|__Q__|${hash}`;
		const cached = qinfo.nocache ? null : cache.get(key, getOptions);
		if (!qinfo.nocache)
			telemetry.cacheLookup(qinfo, cached != null);
		if (cached)
			return cached;
		const data = await run();
		if (data != null && !qinfo.nocache) {
			cache.set(key, data, setOptions);
			cacheQtempsIndex[api.config.apiId] ??= new Set();
			cacheQtempsIndex[api.config.apiId].add(hash);
		}
		return data;
	};
	const data = await composition.answerCalls(api, qtemp, aux, qinfo, remoteCall);
	return data == null ? null : { data };
}


// FUNCIÓN GENERAL PARA OBTENER DATOS
// obtengo datos de un conjunto de iris de un determinado tipo
// se utiliza el modelo de la caché para ver qué datos extraer
async function getData(obj, qinfo, writeonlytoo) {
	// 2021-mar modificación para tipos de elementos writeonly
	if (writeonlytoo == null)
		writeonlytoo = false;

	// compruebo si el tipo de datos existe en el modelo
	const mel = obj.api.modelById[obj.id];
	if (mel == null)
		throw Error("Check your model, incorrect data type => " + obj.id);
	
	// dic-26 (fase 1): contexto de la petición con todas las entidades usadas (de la caché o
	// construidas ahora); la representación se hace desde aquí, no desde la caché, así que no le
	// afecta que el LRU expulse entradas entre la extracción y el formateo (F7)
	const ctx = { ents: new Map(), views: new Map() };
	await extractResources(obj.iris, mel, obj.api, qinfo, writeonlytoo, ctx);
	const data = [];
	for (const iri of obj.iris) {
		const ent = formatResource(iri, mel, obj.api, writeonlytoo, ctx);
		if (ent != null)
			data.push(ent);
	}
	return { data };
}


// FUNCIONES PARA FORMATEAR LA SALIDA
function resourceKey(api, melId, iri) {
	return `${api.config.apiId}|${melId}|${iri}`;
}
function formatResource(iri, mel, api, writeonlytoo = false, ctx = null) {
	const ent = entData(ctx, resourceKey(api, mel.id, iri));
	if (!ent)
		return null;
		
	// 2021-11-05 trabajo aquí con melext para manejar bien las herencias
	const melext = getExtendedMel(api, mel);
	
	// ajuste de colapsar arrays singleton
	const collapse = (api.config.options?.singletonArrays 
		?? config.defaultOptions.singletonArrays) === "collapse";
	const collapseIfNeeded = values =>
		collapse && values.length === 1 ? values[0] : values;
		
	// inicializo objeto a devolver (con los datos de la otra API si el elemento está delegado)
	const { iri: _remoteIri, ...remote } = ent[REMOTE] ?? {};
	const obj = { iri, ...remote };

	// helpers
	const embedRowFields = (row, fields) => {
		const out = { ...row };
		for (const field of fields) {
			if (!field.embed || out[field.label] == null)
				continue;
			out[field.label] = formatResource(out[field.label], api.modelById[field.targetId], api, writeonlytoo, ctx) ?? { iri: out[field.label] };
		}
		return out;
	};
	const formatValues = (values, item) => {
		if (!item?.embed)
			return collapseIfNeeded([...values]);
		const targetMel = api.modelById[item.targetId];
		const formatted = values.map(value =>
			formatResource(value, targetMel, api, writeonlytoo, ctx)
			?? { iri: value }
		);
		return collapseIfNeeded(formatted);
	};
	const addValues = (label, values, item) => {
		if (values?.length)
			obj[label] = formatValues(values, item);
	};

	// itero sobre types, props y joins
	for (const collection of [
		melext.types ?? [],
		melext.props ?? [],
		melext.joins ?? []
	]) {
		for (const item of collection) {
			// dic-26: las filas de nodos en blanco de una prop, con sus campos incrustados
			if (item.rows != null) {
				if (ent[item.label]?.length)
					obj[item.label] = collapseIfNeeded(ent[item.label].map(row => embedRowFields(row, item.rows)));
				continue;
			}
			if (writeonlytoo || !item.writeonly)
				addValues(item.label, ent[item.label], item);
		}
	}

	// extractors
	const containersDone = new Set();
	for (const item of melext.extractors ?? []) {
		// dic-26: sólo los extractores cuya iriRegex encaja con la IRI aportan datos a este recurso. Si no, una etiqueta
		// que es un container en un extractor y un valor en otro (species de las teselas y de las teselas agregadas
		// del MCA) se mezclaba: los valores de uno se formateaban como filas del otro (una IRI, letra a letra)
		if (!extractorApplies(item, iri))
			continue;
		// preparo mapa de targets
		const targets = new Map((item.targets ?? []).map(target => [target.label, target]));
		// caso del container (el complicado)
		if (item.container && ent[item.container]?.length) {
			// dic-26: las filas de varios extractores con el mismo container (juntas en ent), una vez y con los
			// targets de todos ellos
			if (containersDone.has(item.container))
				continue;
			containersDone.add(item.container);
			for (const other of melext.extractors)
				if (other !== item && other.container === item.container && extractorApplies(other, iri))
					for (const target of other.targets ?? [])
						if (!targets.has(target.label))
							targets.set(target.label, target);
			const rows = ent[item.container].map(row => ({ ...row }));
			for (const row of rows) {
				for (const label of Object.keys(row)) {
					const target = targets.get(label);
					if (!target?.embed || row[label] == null)
						continue;
					const targetMel = api.modelById[target.targetId];
					const embedded = formatResource(
						row[label],
						targetMel,
						api,
						writeonlytoo,
						ctx
					);
					if (embedded)
						row[label] = embedded;
				}
			}
			obj[item.container] = collapseIfNeeded(rows);
		}
		else {
			for (const label of extractorLabels(item))
				addValues(label, ent[label], targets.get(label));
		}
	}

	// dic-26 (fase 3): targets de un elemento delegado (IRIs en los datos remotos)
	for (const tgt of melext.targets) {
		if (tgt.container == null) {
			if (Array.isArray(obj[tgt.label])) {
				if (obj[tgt.label].length > 0)
					obj[tgt.label] = formatValues(obj[tgt.label], tgt);
				else
					delete obj[tgt.label];
			}
			continue;
		}
		if (obj[tgt.container] == null)
			continue;
		const embedOne = value => {
			if (!tgt.embed || typeof value !== "string")
				return value;
			return formatResource(value, api.modelById[tgt.targetId], api, writeonlytoo, ctx) ?? { iri: value };
		};
		const rows = Array.isArray(obj[tgt.container]) ? obj[tgt.container] : [obj[tgt.container]];
		obj[tgt.container] = collapseIfNeeded(rows.map(row => {
			if (row == null || typeof row !== "object" || row[tgt.label] == null)
				return row;
			const value = row[tgt.label];
			return { ...row, [tgt.label]: Array.isArray(value) ? value.map(embedOne) : embedOne(value) };
		}));
	}

	return obj;
}




// extracción resourcePage
function getResourcePage(endpoint) {
	const { min, max, defaultValue } = config.defaultOptions.endpoints.resourcePage;
	const erp = endpoint.resourcePage;
	return erp != null && erp >= min && erp <= max
		? erp
		: defaultValue;
}

// extracción limit
function getLimit(endpoint) {
	const { min, max, defaultValue } = config.defaultOptions.endpoints.limit;
	const elimit = endpoint.limit;
	return elimit != null && elimit >= min && elimit <= max
		? elimit
		: defaultValue;
}


// FUNCIONES DE EXTRACCIÓN DE DATOS
// (si no están en la caché de la API se piden al cliente SPARQL o a DuckDB)
// dic-26 (fase 1): los recursos que faltan se construyen en un espacio de trabajo propio de la
// petición y sólo se guardan en la caché al final, completos y si tienen algún dato. Antes se
// metían en la caché "en construcción": si el LRU los expulsaba a mitad, fallaba la asignación
// (F7), y si fallaba la extracción quedaban a medias y se servían a otras peticiones (F8)
// dic-26 (fase 3): datos de un elemento delegado en otra API (el recurso tal como lo da esa API)
const REMOTE = Symbol('remote');
function hasData(ent) {
	if (ent[REMOTE] != null && Object.keys(ent[REMOTE]).some(key => key !== "iri"))
		return true;
	for (const [key, value] of Object.entries(ent)) {
		if (key === "iri" || value == null)
			continue;
		if (!Array.isArray(value) || value.length > 0)
			return true;
	}
	return false;
}

// datos de un recurso en la petición: los de la caché de su API más los de su vista (fuentes locales)
function entData(ctx, key) {
	const ent = ctx?.ents.get(key);
	const view = ctx?.views?.get(key);
	return ent && view ? { ...ent, ...view } : ent;
}

async function extractResources(iris, mel, api, qinfo, writeonlytoo, ctx) {
	// sólo IRIs válidas (las de los targets pueden venir de los datos o de transformaciones)
	iris = [...new Set(iris)].filter(iri => util.isValidIri(iri, config.maxIriLength));
	const getOptions = api.config.options?.cache?.resourceSliding == null ?
		{} : { updateAgeOnGet: api.config.options.cache.resourceSliding };
	const setOptions = api.config.options?.cache?.resourceTTL == null ?
		{} : { ttl: api.config.options.cache.resourceTTL };

	const melext = getExtendedMel(api, mel);
	// dic-26 (fase 3): las fuentes que son otra API de este servidor (elemento delegado y extractores
	// "crafts" locales) no se copian en la caché de esta API: se leen en cada petición de la caché de
	// la otra (vista de la petición, ctx.views). En la caché de esta API sólo queda lo de sus fuentes
	// propias (SPARQL, ficheros y APIs de otros servidores), así que cada dato se guarda una vez
	const isLocalCrafts = endpointId => {
		const endpoint = api.endpointsById[endpointId];
		return endpoint?.type === "crafts" && endpoint.baseURL == null;
	};
	const localDelegation = melext.source != null && isLocalCrafts(melext.source.endpoint);
	const localExtractors = melext.extractors.filter(ext => isLocalCrafts(ext.source.endpoint));
	const ownExtractors = melext.extractors.filter(ext => !isLocalCrafts(ext.source.endpoint));
	const hasOwnSources = melext.types.length > 0 || melext.props.length > 0 || melext.joins.length > 0
		|| ownExtractors.length > 0 || (melext.source != null && !localDelegation);

	// entidades de la caché o nuevas (las ya resueltas en esta petición no se repiten)
	const pending = [];
	const building = new Map();
	for (const iri of iris) {
		const key = resourceKey(api, mel.id, iri);
		if (ctx.ents.has(key))
			continue;
		// sin fuentes propias no hay nada que guardar
		if (!hasOwnSources) {
			ctx.ents.set(key, { iri });
			continue;
		}
		const cached = cache.get(key, getOptions);
		telemetry.cacheLookup(qinfo, cached != null);
		if (cached) {
			ctx.ents.set(key, cached);
			continue;
		}
		const ent = { iri };
		ctx.ents.set(key, ent);
		building.set(iri, ent);
		pending.push(iri);
	}
	// espacio de trabajo de los extractores: IRIs a construir y sus entidades
	const work = {
		iris: pending,
		allCount: iris.length,
		apiId: api.config.apiId,
		get: iri => building.get(iri)
	};
	// vistas de las fuentes locales: todas las IRIs, estén o no en la caché (una vez por petición)
	const views = new Map();
	if (localDelegation || localExtractors.length > 0) {
		for (const iri of iris) {
			const key = resourceKey(api, mel.id, iri);
			if (ctx.views.has(key))
				continue;
			const view = {};
			ctx.views.set(key, view);
			views.set(iri, view);
		}
	}
	const viewWork = {
		iris: [...views.keys()],
		allCount: views.size,
		apiId: api.config.apiId,
		get: iri => views.get(iri)
	};
	const compact = api.config.options?.compactQueries ?? config.defaultOptions.compactQueries;
	const types = melext.types.filter(el => writeonlytoo || !el.writeonly);
	// dic-26: las props con "rows" (nodos en blanco como filas) van con su propia consulta
	const rowProps = melext.props.filter(el => el.rows != null);
	const props = melext.props.filter(el => el.rows == null && (writeonlytoo || !el.writeonly));

	{
		// divido en singles y groups (por endpoint)
		const singles = [];
		const groups = Object.create(null);
		for (const el of [...types, ...props]) {
			if (!compact || (el.altResult || el.orderBy || el.limit || el.offset))
				singles.push(el);
			else {
				groups[el.endpoint] ??= Object.create(null);
				groups[el.endpoint][el.label] = el;
			}
		}
		// un grupo de un solo elemento pasa a single
		for (const ep in groups) {
			const els = Object.values(groups[ep]);
			if (els.length === 1) {
				singles.push(els[0]);
				delete groups[ep];
			}
		}
		const promesas = [];
		for (const el of singles)
			promesas.push(extractSingleElement(work, el, api, qinfo));
		for (const ep in groups)
			promesas.push(extractMultipleElements(work, groups[ep], api, qinfo));
		for (const el of rowProps)
			promesas.push(extractRows(work, el, api, qinfo));
		// dic-26 (fase 4): los extractores con entradas de etiquetas, después de las demás fuentes
		for (const ext of ownExtractors.filter(ext => !hasLabelInputs(ext)))
			promesas.push(processExtractors(work, ext, api, qinfo));
		if (melext.source != null && !localDelegation)
			promesas.push(processDelegation(work, melext.source, melext.targets, api, qinfo));
		for (const ext of localExtractors)
			promesas.push(processExtractors(viewWork, ext, api, qinfo));
		if (localDelegation)
			promesas.push(processDelegation(viewWork, melext.source, melext.targets, api, qinfo));
		await Promise.all(promesas);

		// los joins, una vez extraídos tipos y props (pueden usar sus valores como entrada)
		await Promise.all(melext.joins.map(join => extractJoin(work, join, api, qinfo, melext)));
		await Promise.all(ownExtractors.filter(hasLabelInputs).map(ext => processExtractors(work, ext, api, qinfo)));

		// a la caché sólo los recursos con datos (los vacíos devuelven {iri} sin ocupar la caché),
		// salvo que la API pida guardarlos también (options.cache.storeEmpty)
		const storeEmpty = api.config.options?.cache?.storeEmpty === true;
		cacheModelIndex[api.config.apiId] ??= Object.create(null);
		cacheModelIndex[api.config.apiId][mel.id] ??= new Set();
		for (const [iri, ent] of building) {
			if (!storeEmpty && !hasData(ent))
				continue;
			// dic-26 (fase 4): no se guarda lo que salió incompleto porque falló una fuente REST
			if (ent[INCOMPLETE])
				continue;
			cache.set(resourceKey(api, mel.id, iri), ent, setOptions);
			cacheModelIndex[api.config.apiId][mel.id].add(iri);
		}
	}

	// recursos embebidos (retargets): agrupo por modelo destino las IRIs a extraer
	const retargets = new Map();
	const candels = [];
	const addCandel = (el, container = null, ext = null) => {
		if (el.targetId == null || !el.embed)
			return;
		let target = retargets.get(el.targetId);
		if (!target) {
			target = { mel: api.modelById[el.targetId], iris: new Set() };
			retargets.set(el.targetId, target);
		}
		candels.push({ label: el.label, container, ext, iris: target.iris });
	};
	for (const collection of [types, props, melext.joins]) {
		for (const el of collection)
			addCandel(el);
	}
	for (const el of rowProps) {
		for (const field of el.rows)
			addCandel(field, el.label);
	}
	for (const ext of melext.extractors) {
		for (const el of ext.targets ?? [])
			addCandel(el, ext.container, ext);
	}
	// dic-26 (fase 3): targets de un elemento delegado (sus valores están en los datos remotos)
	for (const el of melext.targets) {
		if (el.targetId == null || !el.embed)
			continue;
		let target = retargets.get(el.targetId);
		if (!target) {
			target = { mel: api.modelById[el.targetId], iris: new Set() };
			retargets.set(el.targetId, target);
		}
		for (const iri of iris) {
			const remote = entData(ctx, resourceKey(api, mel.id, iri))?.[REMOTE];
			for (const value of delegatedTargetValues(remote, el))
				target.iris.add(value);
		}
	}
	if (candels.length > 0) {
		for (const iri of iris) {
			const ent = entData(ctx, resourceKey(api, mel.id, iri));
			if (!ent)
				continue;
			for (const { label, container, ext, iris: targetIris } of candels) {
				// los targets de un extractor, sólo en las IRIs en las que encaja (ver formatResource)
				if (ext != null && !extractorApplies(ext, iri))
					continue;
				if (container == null) {
					for (const value of ent[label] ?? [])
						targetIris.add(value);
				}
				else {
					for (const row of ent[container] ?? []) {
						if (row[label] != null)
							targetIris.add(row[label]);
					}
				}
			}
		}
	}
	await Promise.all([...retargets.values()]
		.filter(({ iris: targetIris }) => targetIris.size > 0)
		.map(({ mel: targetMel, iris: targetIris }) =>
			extractResources([...targetIris], targetMel, api, qinfo, writeonlytoo, ctx)));
}

// páginas de IRIs (o de entradas) que se piden en paralelo; el limitador del punto SPARQL
// controla la concurrencia real (antes se pedían en serie)
function pages(items, size) {
	const result = [];
	for (let i = 0; i < items.length; i += size)
		result.push(items.slice(i, i + size));
	return result;
}

// dic-26 (revisión de lecturas): todas las filas de una consulta paginada (LIMIT/OFFSET) a un punto SPARQL
// - se pasa a la página siguiente cuando una viene llena o cuando el punto avisa de que la ha recortado (Virtuoso
//   corta en ResultSetMaxRows y lo dice con la cabecera X-SPARQL-MaxRows); antes, un punto que recortaba por debajo
//   de "limit" hacía que se perdieran filas sin aviso
// - el OFFSET avanza lo que ha llegado, no lo pedido
// - sin ORDER BY, SPARQL no garantiza el mismo orden en cada página, así que, si hace falta más de una, se vuelve a
//   empezar ordenando (order: la expresión de ORDER BY); con un orderBy del modelo ya está ordenada
// iterate false: sólo la primera página (con limit u offset del modelo)
async function sparqlPages(endpoint, template, aux, qinfo, { iterate = true, order } = {}) {
	let current = { ...aux };
	let offset = current.offset ?? 0;
	let rows = [];
	for (;;) {
		const datos = await sparqlClient.queryEndpoint(endpoint, template, { ...current, offset: offset || undefined }, null, qinfo);
		const page = datos.results.bindings;
		const more = page.length > 0 && (page.length >= current.limit || datos.truncated === true);
		if (iterate && more && current.orderBy == null && order != null) {
			// hay más de una página y no estaba ordenada: se vuelve a empezar con orden
			current = { ...current, orderBy: order };
			offset = current.offset ?? 0;
			rows = [];
			continue;
		}
		rows.push(...page);
		if (!iterate || !more)
			return rows;
		offset += page.length;
	}
}

async function extractSingleElement(work, el, api, qinfo) {
	// soporte a bindings alternativos
	const outvar = el.altVariable != null ? el.altVariable : "o";
	const endpoint = api.endpointsById[el.endpoint];
	// dic-26 (fase 1): con limit u offset, una consulta por sujeto; en una consulta con varios
	// sujetos el LIMIT se aplicaba al conjunto (p.ej. "created" con limit 1 sólo llegaba a uno
	// de los recursos de la página)
	const perSubject = el.limit != null || el.offset != null;
	const pagina = perSubject ? 1 : getResourcePage(endpoint);
	const qtpred = queryTemplates.queryTemplates.find(qt => qt.id === "genPredicate");
	const qtemp = queryTemplates.queryTemplates.find(qt => qt.id === "objects");
	const baseAux = {
		limit: getLimit(endpoint),
		...el, // si hay límite, lo pisará
		predicate: mustache.render(qtpred.template, el),
		valueFilter: valueFilter(el)
	};
	// no itero si hay límite u offset
	const iterar = el.limit == null && el.offset == null;
	// sólo admito IRIs si es un type o una object property
	const solouri = uriOnly(el);

	await Promise.all(pages(work.iris, pagina).map(async loteiris => {
		const objaux = Object.create(null);
		for (const iri of loteiris)
			objaux[iri] = [];
		const aux = { ...baseAux, offset: el.offset, subjects: loteiris.map(iri => `<${iri}>`) };
		const rows = await sparqlPages(endpoint, qtemp.template, aux, qinfo, { iterate: iterar, order: `?s ?${outvar}` });
		for (const row of rows) {
			const miiri = row.s.value;
			if (!(miiri in objaux))
				continue;
			const value = extractSPARQLValue(row[outvar], solouri);
			if (value != null)
				objaux[miiri].push(value);
		}

		for (const iri of loteiris) {
			let values = objaux[iri];
			for (const transform of el.transforms ?? [])
				values = transformValues(transform, values, value => ({ [el.label]: value }), qinfo);
			work.get(iri)[el.label] = values;
		}
	}));
}


async function extractMultipleElements(work, multiel, api, qinfo) {
	const allels = Object.values(multiel);
	// todos los elementos del grupo son del mismo endpoint
	const endpoint = api.endpointsById[allels[0].endpoint];
	const pagina = getResourcePage(endpoint);
	const qtpred = queryTemplates.queryTemplates.find(qt => qt.id === "genPredicate");
	const qtunion = queryTemplates.queryTemplates.find(qt => qt.id === "genUnionItem");
	const qtemp = queryTemplates.queryTemplates.find(qt => qt.id === "multipredobjs");
	// uniones de la plantilla final
	// dic-26: sin el filtro de valores (valueFilter) en las ramas: Virtuoso falla al compilar una UNION con un FILTER
	// en cada rama ("SP031 ... sparp_gp_deprecate(): equiv replaces filter but under deprecation"). Aquí no hace falta:
	// en estas consultas no entran las etiquetas con limit, offset u orderBy, y los nodos en blanco se descartan al leer
	const unions = allels.map(el => mustache.render(qtunion.template, {
		...el,
		predicate: mustache.render(qtpred.template, el)
	}));
	const baseAux = {
		unionsblock: unions.join("\nUNION "),
		limit: getLimit(endpoint)
	};

	await Promise.all(pages(work.iris, pagina).map(async loteiris => {
		const objaux = Object.create(null);
		for (const iri of loteiris) {
			objaux[iri] = Object.create(null);
			for (const el of allels)
				objaux[iri][el.label] = [];
		}
		const aux = { ...baseAux, subjects: loteiris.map(iri => `<${iri}>`) };
		const rows = await sparqlPages(endpoint, qtemp.template, aux, qinfo, { order: "?s ?crafts_label ?o" });
		for (const row of rows) {
			const miiri = row.s.value;
			const pl = row.crafts_label.value;
			if (!(miiri in objaux))
				continue;
			const el = multiel[pl];
			if (!el)
				continue;
			// sólo admito IRIs si es un type o una object property
			const solouri = uriOnly(el);
			const value = extractSPARQLValue(row.o, solouri);
			if (value != null)
				objaux[miiri][pl].push(value);
		}

		for (const iri of loteiris) {
			const ent = work.get(iri);
			for (const el of allels) {
				let values = objaux[iri][el.label];
				for (const transform of el.transforms ?? [])
					values = transformValues(transform, values, value => ({ [el.label]: value }), qinfo);
				ent[el.label] = values;
			}
		}
	}));
}


// dic-26: FILAS DE NODOS EN BLANCO (una prop con "rows"): cada nodo en blanco que da la prop es una fila, con un valor
// de cada campo. Un nivel y sólo lectura. Cada nodo sale entero en una fila de la respuesta (GROUP BY y SAMPLE), porque
// su etiqueta no vale entre consultas ni entre páginas; las páginas se ordenan por el sujeto y los valores
async function extractRows(work, el, api, qinfo) {
	const endpoint = api.endpointsById[el.endpoint];
	const qtpred = queryTemplates.queryTemplates.find(qt => qt.id === "genPredicate");
	const qtemp = queryTemplates.queryTemplates.find(qt => qt.id === "rows");
	const fields = el.rows.map((field, k) => ({
		var: `crafts_f${k}`,
		predicate: mustache.render(qtpred.template, field),
		valueFilter: uriOnly(field) ? `isIRI(?crafts_f${k})` : `!isBlank(?crafts_f${k})`
	}));
	const baseAux = {
		limit: getLimit(endpoint),
		predicate: mustache.render(qtpred.template, el),
		restrictions: el.restrictions,
		fields
	};
	const order = ["?s", ...fields.map(field => `?${field.var}v`)].join(" ");
	const labels = el.rows.map(field => field.label);
	await Promise.all(pages(work.iris, getResourcePage(endpoint)).map(async loteiris => {
		const out = Object.create(null);
		for (const iri of loteiris)
			out[iri] = [];
		const aux = { ...baseAux, subjects: loteiris.map(iri => `<${iri}>`) };
		const rows = await sparqlPages(endpoint, qtemp.template, aux, qinfo, { order });
		for (const row of rows) {
			const iri = row.s?.value;
			if (iri == null || !(iri in out))
				continue;
			const obj = {};
			el.rows.forEach((field, k) => {
				const value = extractSPARQLValue(row[`crafts_f${k}v`], uriOnly(field));
				if (value != null)
					obj[field.label] = value;
			});
			if (Object.keys(obj).length === 0)
				continue;
			const id = rowIri.rowIriOf(el.rowIri, api.config.apiId, { ...obj, iri }, labels);
			out[iri].push(id == null ? obj : { iri: id, ...obj });
		}
		for (const iri of loteiris)
			work.get(iri)[el.label] = out[iri];
	}));
}


async function extractJoin(work, el, api, qinfo, melext) {
	const eviris = work.iris;
	
	// preparo las entradas
	const { label: sourceLabel, container } = el.input.source;
	const sourceIsIri = joinSourceIsIri(melext, sourceLabel, container);
	const inputSet = new Set();
	const iriInputsMap = new Map();
	for (const iri of eviris) {
		// inicializo la iri en el mapa
		iriInputsMap.set(iri, new Set());
		
		// extraigo sourcevals de la entidad en construcción
		const cached = work.get(iri);
		const rawvals = sourceLabel === "iri"
			? [iri] // "iri" es un caso especial
			: container
				? (cached?.[container] ?? []).flatMap(row => {
					if (!Object.hasOwn(row, sourceLabel))
						return [];
					const val = row[sourceLabel];
					return Array.isArray(val) ? val : [val];
				})
				: cached?.[sourceLabel] ?? [];
		// dic-26 (revisión de la extracción): sin transforms, cada valor pasa a su término SPARQL (una IRI, un literal
		// con su idioma, un número...); antes había que escribirlo con un mustache ("<{{{iri}}}>"), y sin él la entrada
		// se descartaba, y un texto con idioma perdía su etiqueta
		const sourcevals = !(el.input.transforms?.length)
			? rawvals.flatMap(val => joinTerms(val, sourceIsIri))
			: rawvals.map(val => {
				// si es un objeto, simplemente me quedo con el primer valor de sus miembros
				if (val && typeof val === "object")
					return Object.values(val)[0] ?? null;
				return val;
			})
			.filter(value => value != null);
		
		// preparo los inputs, aplicando transformaciones si hace falta
		for (const sv of sourcevals) {
			let input = sv;
			// aplico los transforms, si hay
			for (const transform of el.input.transforms ?? []) {
				input = transformValue(transform, input, {
						[sourceLabel]: input
					}, qinfo);
			}
			// una transformación también podría producir null o undefined
			if (input == null)
				continue;
			// dic-26: la entrada va tal cual a la consulta SPARQL, así que tiene que ser
			// un término seguro (<iri>, literal entre comillas o número)
			if (!util.isSafeSparqlTerm(input, config.maxIriLength)) {
				telemetry.log(qinfo).warn({ event: 'data', join: el.label,
					message: 'join input discarded: not a valid SPARQL term' });
				continue;
			}
			// guardo
			inputSet.add(input);
			iriInputsMap.get(iri).add(input);
		}
	}
	const inputs = [...inputSet];
	
	// inicializo el mapa de resultados, por la clave del término RDF de cada entrada (ver termKey)
	const inputResults = new Map();
	for (const input of inputs)
		inputResults.set(termKey(input), new Set());
	
	// extraigo endpoint para las consultas
	const endpoint = api.endpointsById[el.endpoint];
	
	// tamaño de la página (con limit u offset, una consulta por entrada, como en extractSingleElement)
	const pagina = el.limit != null || el.offset != null ? 1 : getResourcePage(endpoint);
	
	// (sin entradas no hay nada que pedir)
	
	// no tiene sentido hacer esto para endpoints "files"
	// el extractor ya lo resuelve y de manera más completa
	// así que lo hacemos sólo para el caso "sparql"
	
	// soporte a bindings alternativos
	const outvar = el.altVariable != null? el.altVariable : "o";
			
	// obtengo las plantillas
	const qtpred = queryTemplates.queryTemplates.find(qt => qt.id === "genPredicate");
	const qtemp = queryTemplates.queryTemplates.find( qt => qt.id === "objects" );

	// objeto auxiliar base para las consultas (cada página usa su copia)
	const baseAux = {
		limit: getLimit(endpoint),
		...el, // si hay límite, lo pisará
		predicate: mustache.render(qtpred.template, el),
		valueFilter: valueFilter(el)
	};

	// no itero si hay límite u offset
	const iterar = el.limit == null && el.offset == null;

	// solouri es para limitar los valores a extraer a uris
	// ya no me puedo fiar sólo de el.targetId != null
	// simplemente sólo admito uris si es un type o un object property
	const solouri = uriOnly(el);

	// páginas de entradas en paralelo (bajo el limitador del punto SPARQL)
	await Promise.all(pages(inputs, pagina).map(async loteinputs => {
		const aux = { ...baseAux, offset: el.offset, subjects: loteinputs };

		// todas las páginas
		const rows = await sparqlPages(endpoint, qtemp.template, aux, qinfo, { iterate: iterar, order: `?s ?${outvar}` });
		{
			// incorporo los resultados a inputResults
			for (const row of rows) {
				// dic-26 (lecturas): la entrada de cada fila se reconoce por su término RDF (valor, idioma y datatype),
				// no rehaciendo su texto; antes, una entrada con etiqueta de idioma ("Pino"@es), datatype, comillas
				// escapadas o un nombre con prefijo (wd:Q42) no casaba con lo que devolvía el punto y se perdía
				const key = bindingKey(row.s);
				if (key == null || !inputResults.has(key))
					continue;
			
				const value = extractSPARQLValue(row[outvar], solouri);
				if (value != null)
					inputResults.get(key).add(value);
			}

		}
	}));
	
	// guardo los resultados y aplico los transforms de salida
	for (const iri of eviris) {
		const iriresults = new Set();
		for (const input of iriInputsMap.get(iri)) {
			const key = termKey(input);
			if (inputResults.has(key)) {
				for (const result of inputResults.get(key))
					iriresults.add(result);
			}
		}
		let results = [...iriresults];
		// transforms de salida
		for (const transform of el.transforms ?? [])
			results = transformValues(transform, results, value => ({ [el.label]: value }), qinfo);
		work.get(iri)[el.label] = results;
	}
}



// dic-26 (revisión de la extracción): ¿son IRIs los valores de la etiqueta de entrada de un join? true, false, o null
// si no se sabe (entonces, un texto que es una IRI absoluta se toma como IRI)
function joinSourceIsIri(melext, label, container) {
	if (label === "iri" && container == null)
		return true;
	if (container == null) {
		const item = [...(melext?.types ?? []), ...(melext?.props ?? [])].find(el => el.label === label);
		if (item != null)
			return item.altResult != null ? null : uriOnly(item);
	}
	for (const ext of melext?.extractors ?? []) {
		if ((ext.container ?? null) !== (container ?? null))
			continue;
		if ((ext.targets ?? []).some(t => t.label === label))
			return true;
		const out = (ext.output ?? []).find(o => (o.as ?? o.label) === label);
		if (out?.datatype != null)
			return out.datatype === "iri";
	}
	return null;
}
// términos SPARQL de un valor de entrada de un join (sin transforms)
function joinTerms(value, isIri) {
	if (value == null)
		return [];
	if (typeof value === "number")
		return Number.isFinite(value) ? [value] : [];
	if (typeof value === "boolean")
		return [util.sparqlLiteral(String(value), { datatype: XSD_NS + "boolean" })];
	if (typeof value === "object") {
		// un texto con idioma ({"es": "Pino"} o {"es": ["Pino", "Pino albar"]})
		if (!Array.isArray(value) && Object.keys(value).length > 0 && Object.keys(value).every(util.isValidLangTag))
			return Object.entries(value).flatMap(([lang, texts]) => (Array.isArray(texts) ? texts : [texts])
				.filter(text => typeof text === "string").map(text => util.sparqlLiteral(text, { lang })));
		return [];
	}
	if (typeof value !== "string")
		return [];
	const asIri = isIri ?? /^(?:https?|urn):/i.test(value);
	if (asIri)
		return util.isValidIri(value, config.maxIriLength) ? [`<${value}>`] : [];
	return [util.sparqlLiteral(value)];
}

// dic-26 (lecturas): clave de un término RDF, igual para la entrada que se manda en la consulta (texto SPARQL o
// número) y para lo que devuelve el punto (término de los resultados JSON): IRI, literal (valor, idioma en
// minúsculas o datatype) o número (por su valor: 5, "5"^^xsd:integer y 5.0 son la misma entrada numérica)
const XSD_STRING = "http://www.w3.org/2001/XMLSchema#string";
const isNumericDatatype = dt => XSD_INTEGER_TYPES.has(dt) || XSD_DECIMAL_TYPES.has(dt);
function literalKey(value, lang, datatype) {
	if (lang)
		return `l|${lang.toLowerCase()}|${value}`;
	if (datatype == null || datatype === XSD_STRING)
		return `l||${value}`;
	if (isNumericDatatype(datatype)) {
		const n = Number(value);
		return Number.isFinite(n) ? `n|${n}` : `d|${datatype}|${value}`;
	}
	return `d|${datatype}|${value}`;
}
const SPARQL_ESCAPES = { t: "\t", b: "\b", n: "\n", r: "\r", f: "\f", '"': '"', "'": "'", "\\": "\\" };
function unescapeSparql(body) {
	return body.replace(/\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|(.))/g, (m, u4, u8, c) =>
		u4 ? String.fromCodePoint(parseInt(u4, 16)) : u8 ? String.fromCodePoint(parseInt(u8, 16)) : (SPARQL_ESCAPES[c] ?? m));
}
function termKey(term) {
	if (typeof term === "number")
		return `n|${term}`;
	if (term.startsWith("<"))
		return `u|${term.slice(1, -1)}`;
	const literal = /^"((?:[^"\\]|\\.)*)"(?:@([A-Za-z0-9-]+)|\^\^<([^>]+)>)?$/s.exec(term);
	if (literal)
		return literalKey(unescapeSparql(literal[1]), literal[2], literal[3]);
	// nombre con prefijo (wd:Q42): con un prefijo conocido, su IRI; si no, se queda como está y no casará
	const colon = term.indexOf(":");
	const namespace = colon > 0 ? sparqlClient.namespaceOf(term.slice(0, colon)) : null;
	return namespace != null ? `u|${namespace}${term.slice(colon + 1)}` : `?|${term}`;
}
function bindingKey(binding) {
	if (binding == null)
		return null;
	if (binding.type === "uri")
		return `u|${binding.value}`;
	if (binding.type === "literal" || binding.type === "typed-literal")
		return literalKey(binding.value, binding["xml:lang"], binding.datatype);
	return null;
}

// dic-26 (revisión de la extracción): los valores que no se van a usar se quitan en la propia consulta de una etiqueta
// (y de un join, y en los borrados): los nodos en blanco (no tienen una identidad que valga fuera de la respuesta) y,
// en los types y las object properties, los literales. Antes se quitaban sólo al recibirlos, así que contaban en el
// LIMIT de cada página y, con "limit" en el modelo, un recurso cuyo primer valor era un nodo en blanco se quedaba sin
// ninguno. En las consultas compactadas (UNION) no va: ver extractMultipleElements. Con altResult no se filtra: el valor es
// lo que diga la expresión (p. ej. "(true as ?hasGeometry)" sobre una geometría que es un nodo en blanco)
function valueFilter(el) {
	if (el.altResult != null)
		return undefined;
	return uriOnly(el) ? "isIRI(?o)" : "!isBlank(?o)";
}

// sólo se admiten IRIs en un type o una object property; con altResult el valor es lo que diga la
// expresión (p. ej. "(true as ?isSpecies)"), así que se admiten literales salvo si hay targetId
// (dic-26: en la v3 se perdían los literales de los types con altResult)
function uriOnly(el) {
	if (el.altResult != null)
		return el.targetId != null;
	return el.proptype == null || el.proptype === "object";
}

// dic-26 (revisión de lecturas): valor JSON de un término SPARQL, según su datatype
// - números: sólo los tipos numéricos de XSD (también los derivados: xsd:int, xsd:long, xsd:nonNegativeInteger…) y
//   sólo si su texto es un número válido; un entero que no cabe en un número de JavaScript va como texto, igual que
//   en los ficheros. Antes, cualquier datatype desconocido se convertía a número si se podía, así que un código
//   "007" con datatype propio salía 7 y un literal vacío salía 0
// - xsd:dateTime: instante ISO 8601 en UTC; sin zona se toma como UTC (antes se tomaba la hora local del servidor)
// - xsd:boolean: true o false ("1" y "0" incluidos); un texto no válido queda como texto
// - los demás (xsd:string, xsd:date, otros datatypes, sin datatype): su texto, tal cual
const XSD_NS = "http://www.w3.org/2001/XMLSchema#";
const XSD_INTEGER_TYPES = new Set([ "integer", "long", "int", "short", "byte", "nonNegativeInteger", "positiveInteger",
	"negativeInteger", "nonPositiveInteger", "unsignedLong", "unsignedInt", "unsignedShort", "unsignedByte" ].map(t => XSD_NS + t));
const XSD_DECIMAL_TYPES = new Set([ "decimal", "double", "float" ].map(t => XSD_NS + t));
const XSD_DATETIME_TYPES = new Set([ "dateTime", "dateTimeStamp" ].map(t => XSD_NS + t));
const SPARQL_DATETIME = /^(-?\d{4,}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?)(Z|[+-]\d\d:\d\d)?$/;
function extractSPARQLValue(val, solouri) {
	if (val == null || val.type === "bnode") // nunca incluyo blank nodes 
		return null;	
	if (val.type === "uri")
		return val.value;
	// si sólo admito uris devuelvo null
	if (solouri)
		return null;
		
	// a partir de aquí los literales
	const text = val.value;
	
	// literal con etiqueta de idioma
	if (val["xml:lang"] != null)
		return { [val["xml:lang"]] : text };

	// literales sin datatype
	if (!val.datatype)
		return text;

	// enteros
	if (XSD_INTEGER_TYPES.has(val.datatype)) {
		const t = text.trim();
		if (!/^[+-]?\d+$/.test(t))
			return text;
		const n = Number(t);
		return Number.isSafeInteger(n) ? n : BigInt(t).toString();
	}

	// decimales y coma flotante (INF, -INF y NaN no caben en JSON: se omiten)
	if (XSD_DECIMAL_TYPES.has(val.datatype)) {
		const t = text.trim();
		if (/^(?:[+-]?INF|NaN)$/.test(t))
			return null;
		if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t))
			return text;
		return Number(t);
	}

	// fecha y hora
	if (XSD_DATETIME_TYPES.has(val.datatype)) {
		const m = SPARQL_DATETIME.exec(text.trim());
		if (!m)
			return text;
		const d = new Date(m[1] + (m[2] ?? "Z"));
		return isNaN(d.getTime()) ? text : d.toISOString();
	}

	// booleano
	if (val.datatype === XSD_NS + "boolean") {
		const t = text.trim();
		if (t === "true" || t === "1")
			return true;
		if (t === "false" || t === "0")
			return false;
		return text;
	}

	// xsd:string, xsd:date, rdf:langString sin etiqueta, geo:wktLiteral, datatypes propios…: el texto
	return text;
}



// nov-26: EXTRACTORS
// dic-26 (fase 2): extractores generalizados
// match: IRIs que encajan con iriRegex; cada grupo con nombre tiene un tipo (string por defecto)
// inputs: valores construidos con plantillas a partir de los grupos
// source: endpoint de ficheros, fichero y unión de entradas con columnas
// Los valores se comprueban contra su tipo antes de consultar y van como parámetros enlazados
const OUTPUT_EXPRESSIONS = {
	"xsd:string": col => `TRY_CAST(${col} AS VARCHAR)`,
	"xsd:date": col => `strftime(TRY_CAST(${col} AS DATE), '%Y-%m-%d')`,
	// dic-26 (revisión de lecturas): como instante (TIMESTAMPTZ), que sale en ISO 8601 en UTC con milisegundos, igual
	// que sin datatype; antes se quitaban los milisegundos
	"xsd:dateTime": col => `TRY_CAST(${col} AS TIMESTAMPTZ)`,
	"xsd:integer": col => `TRY_CAST(${col} AS BIGINT)`,
	"xsd:decimal": col => `TRY_CAST(${col} AS DOUBLE)`,
	"xsd:boolean": col => `TRY_CAST(${col} AS BOOLEAN)`,
	"iri": col => `TRY_CAST(${col} AS VARCHAR)`,
	"wkt": col => `TRY_CAST(${col} AS VARCHAR)`,
	"json": col => `TRY_CAST(${col} AS JSON)`
};
// valor de una salida: las de tipo json llegan de DuckDB como texto JSON válido (TRY_CAST da NULL
// si no lo es) y se devuelven como el valor JSON (objeto, array, texto, número…)
function outputValue(outel, value) {
	return outel.datatype === 'json' && typeof value === 'string' ? JSON.parse(value) : value;
}
// valor de una entrada según su tipo; undefined si no encaja
function typedInput(value, type) {
	if (value == null)
		return null;
	const text = String(value).trim();
	switch (type) {
		case "integer":
			return /^[+-]?\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : undefined;
		case "number":
			return /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text) && Number.isFinite(Number(text)) ? Number(text) : undefined;
		default:
			return String(value);
	}
}
// etiquetas de un extractor: las declaradas o, en uno sobre "crafts", las de su salida
// dic-26: si un extractor se aplica a una IRI (sin match, a todas)
function extractorApplies(ext, iri) {
	return ext.match == null || compiledRegex(ext.match.iriRegex).test(iri);
}

function extractorLabels(ext) {
	return ext.labels ?? (ext.output ?? []).map(out => out.as ?? out.label);
}

// valores de los grupos de match.iriRegex y de las inputs de cada IRI que encaja (todas, sin match)
function matchedValues(iris, ext) {
	const out = new Map();
	if (ext.match == null) {
		for (const iri of iris)
			out.set(iri, {});
		return out;
	}
	const ire = compiledRegex(ext.match.iriRegex);
	const rnames = namedGroups(ire);
	for (const iri of iris) {
		const match = iri.match(ire);
		if (!match)
			continue;
		const objvals = Object.fromEntries(rnames.map(name => [ name, match.groups?.[name] ]));
		for (const input of ext.inputs ?? [])
			objvals[input.name] = mustache.render(input.template, objvals, {}, util.RAW_MUSTACHE);
		out.set(iri, objvals);
	}
	return out;
}

// dic-26 (fase 3): extractor sobre otra API (endpoint "crafts"): pide los recursos de su elemento
// (la misma IRI o la que forme source.iri) y copia las etiquetas de output, renombradas con "as"
async function processCraftsExtractor(work, ext, api, qinfo) {
	const remoteIriOf = new Map();
	for (const [iri, values] of matchedValues(work.iris, ext)) {
		const remoteIri = ext.source.iri == null
			? iri
			: mustache.render(ext.source.iri, { iri, ...values }, {}, util.RAW_MUSTACHE);
		if (util.isValidIri(remoteIri, config.maxIriLength))
			remoteIriOf.set(iri, remoteIri);
	}
	if (remoteIriOf.size === 0)
		return;
	const resources = await composition.fetchResources(
		api, ext.source.endpoint, ext.source.element, [...new Set(remoteIriOf.values())], qinfo);
	const targets = new Set((ext.targets ?? []).map(target => target.label));
	for (const [iri, remoteIri] of remoteIriOf) {
		const ent = work.get(iri);
		const resource = resources.get(remoteIri);
		if (!ent || !resource)
			continue;
		for (const out of ext.output) {
			const value = resource[out.label];
			if (value == null)
				continue;
			let values = Array.isArray(value) ? value : [value];
			// una etiqueta que apunta a otro elemento de esta API guarda IRIs (de un recurso embebido, su iri)
			if (targets.has(out.as ?? out.label))
				values = values.map(v => v != null && typeof v === "object" ? v.iri : v).filter(v => v != null);
			if (values.length > 0)
				ent[out.as ?? out.label] = values;
		}
	}
}

// dic-26 (fase 3): elemento delegado en otro elemento de otra API: su recurso, tal cual
async function processDelegation(work, source, targets, api, qinfo) {
	if (work.iris.length === 0)
		return;
	const resources = await composition.fetchResources(
		api, source.endpoint, source.element, work.iris, qinfo);
	for (const iri of work.iris) {
		const ent = work.get(iri);
		const resource = resources.get(iri);
		if (ent && resource)
			ent[REMOTE] = targets.length > 0 ? remoteWithTargets(resource, targets) : resource;
	}
}
// IRIs de un target de un elemento delegado en sus datos remotos (ya normalizados)
function delegatedTargetValues(remote, tgt) {
	if (remote == null)
		return [];
	const flat = value => value == null ? [] : Array.isArray(value) ? value : [value];
	if (tgt.container == null)
		return flat(remote[tgt.label]).filter(value => typeof value === "string");
	return flat(remote[tgt.container])
		.flatMap(row => row != null && typeof row === "object" ? flat(row[tgt.label]) : [])
		.filter(value => typeof value === "string");
}
// dic-26 (fase 3): en las etiquetas de los targets de un elemento delegado se guardan IRIs
// (de un recurso que la otra API ya embebe, su iri): un array en una etiqueta y, en las filas
// de un container, un valor o un array como venga
function remoteWithTargets(resource, targets) {
	const toIri = value => value != null && typeof value === "object" ? value.iri : value;
	const iriOf = value => {
		const iri = toIri(value);
		return typeof iri === "string" && util.isValidIri(iri, config.maxIriLength) ? iri : null;
	};
	const iris = value => (Array.isArray(value) ? value : [value]).map(iriOf).filter(iri => iri != null);
	const out = { ...resource };
	for (const tgt of targets) {
		if (tgt.container == null) {
			if (out[tgt.label] != null)
				out[tgt.label] = iris(out[tgt.label]);
			continue;
		}
		if (out[tgt.container] == null)
			continue;
		const rows = Array.isArray(out[tgt.container]) ? out[tgt.container] : [out[tgt.container]];
		out[tgt.container] = rows.map(row => {
			if (row == null || typeof row !== "object" || row[tgt.label] == null)
				return row;
			const value = Array.isArray(row[tgt.label]) ? iris(row[tgt.label]) : iriOf(row[tgt.label]);
			return { ...row, [tgt.label]: value };
		});
	}
	return out;
}

async function processExtractors(work, ext, api, qinfo) {
	if (api.endpointsById[ext.source.endpoint]?.type === "crafts")
		return processCraftsExtractor(work, ext, api, qinfo);
	if (api.endpointsById[ext.source.endpoint]?.type === "rest")
		return processRestExtractor(work, ext, api, qinfo);
	const eviris = work.iris;
	// expresión regular de las IRIs del recurso (compilada una sola vez)
	const ire = compiledRegex(ext.match.iriRegex);
	const rnames = namedGroups(ire);
	const groupTypes = ext.match.groups ?? {};
	const inputTypes = Object.fromEntries((ext.inputs ?? []).map(input => [input.name, input.type ?? "string"]));
	const typeOf = name => inputTypes[name] ?? groupTypes[name] ?? "string";

	// valores de los grupos y de las entradas de cada IRI que encaja
	const mapaux = new Map();
	for (const iri of eviris) {
		const match = iri.match(ire);
		if (!match)
			continue;
		const objvals = Object.fromEntries(rnames.map(name => [ name, match.groups?.[name] ]));
		for (const input of ext.inputs ?? [])
			objvals[input.name] = mustache.render(input.template, objvals, {}, util.RAW_MUSTACHE);
		mapaux.set(iri, objvals);
	}
	if (mapaux.size === 0)
		return;

	// filas de entrada: los valores de la unión, tipados, y la IRI
	const joins = ext.source.join;
	const params = [];
	const valueRows = [];
	for (const [iri, values] of mapaux) {
		const row = [];
		for (const join of joins) {
			const value = typedInput(values[join.input], typeOf(join.input));
			if (value === undefined)
				break;
			row.push(value);
		}
		if (row.length < joins.length) {
			// valor incompatible con el tipo declarado: el recurso se queda sin estos datos
			mapaux.delete(iri);
			continue;
		}
		row.push(iri);
		valueRows.push(`(${row.map(value => { params.push(value); return `$${params.length}`; }).join(", ")})`);
	}
	if (valueRows.length === 0)
		return;

	const q = util.quoteSqlIdentifier;
	// las columnas pueden ser rutas a campos de estructuras o listas (p.ej. geometry.coordinates[1] en un GeoJSON)
	const qpath = util.sqlColumnPath;
	const outputCols = ext.output.map(out => {
		const col = `f.${qpath(out.column)}`;
		const expr = out.datatype != null ? OUTPUT_EXPRESSIONS[out.datatype](col) : col;
		return `${expr} AS ${q(out.label)}`;
	});
	const inputCols = [...joins.map((join, k) => q(`in${k}`)), q("iri")].join(", ");
	// la comparación sigue el tipo de la entrada: texto con texto ("01" no es 1) o número con número
	// dic-26 (lecturas): si la columna ya es de ese tipo (VARCHAR para texto, numérica para números), se compara tal
	// cual y, además, se filtra la tabla por los valores pedidos (WHERE col IN (...)), que DuckDB aplica antes de unir;
	// con 100 o 500 IRIs, de 4 a 7 veces más rápido en una tabla de 3 millones de filas. Si no (otro tipo, o una ruta
	// dentro de una estructura), se convierte la columna, como antes
	const columnTypes = await duckdbManager.fileColumnTypes(qinfo.apiId, ext.source.endpoint, ext.source.file).catch(() => null);
	const direct = joins.map(join => {
		const type = columnTypes?.[join.column];
		if (type == null)
			return false;
		return typeOf(join.input) === "string"
			? type === "VARCHAR"
			: /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|DECIMAL(\(\d+,\d+\))?)$/.test(type);
	});
	const joinCondition = joins
		.map((join, k) => direct[k]
			? `f.${q(join.column)} = i.${q(`in${k}`)}`
			: typeOf(join.input) === "string"
			? `CAST(f.${qpath(join.column)} AS VARCHAR) = i.${q(`in${k}`)}`
			: `TRY_CAST(f.${qpath(join.column)} AS DOUBLE) = i.${q(`in${k}`)}`)
		.join("\n  AND ");
	// filtro previo con los valores distintos de cada columna que se compara tal cual
	const filters = [];
	joins.forEach((join, k) => {
		if (!direct[k])
			return;
		const distinct = [...new Set(valueRows.map((_, r) => params[r * (joins.length + 1) + k]))];
		const placeholders = distinct.map(value => { params.push(value); return `$${params.length}`; });
		filters.push(`f.${q(join.column)} IN (${placeholders.join(", ")})`);
	});
	const sql = `SELECT DISTINCT i."iri" AS "iri"${outputCols.map(c => `,\n  ${c}`).join("")}
FROM ${q(ext.source.file)} AS f
JOIN ( VALUES
${valueRows.join(",\n")}
) AS i( ${inputCols} )
ON ${joinCondition}${filters.length > 0 ? `\nWHERE ${filters.join("\n  AND ")}` : ""}`;
	const rows = await duckdbManager.executeQuery(qinfo.apiId, ext.source.endpoint, sql, { params, alias: ext.source.file, qinfo });

	applyExtractorRows(work, ext, mapaux, rows, qinfo);
}

// dic-26 (fase 4): filas de un extractor (de ficheros o REST, con su "iri") a las entidades:
// salidas a etiquetas o filas de un container, transformaciones y etiquetas declaradas
// mapaux: IRI -> valores de los grupos y entradas (la base de cada entidad)
function applyExtractorRows(work, ext, mapaux, rows, qinfo) {
	const eviris = work.iris;
	// proceso cada fila
	for (const row of rows) {
		// sólo guardo si es una de las iris en cuestión
		const iri = row.iri;
		const objaux = mapaux.get(iri);
		if (objaux == null)
			continue;		
		if (ext.container) {
			// inicializo
			if (!objaux[ext.container])
				objaux[ext.container] = [];
			// un objeto por fila
			const rowobj = {};
			for (const outel of ext.output) {
				if (row[outel.label] != null)
					rowobj[outel.label] = outputValue(outel, row[outel.label]);
			}
			// guardo
			objaux[ext.container].push(rowobj);
		}
		else {
			// incluyo los valores
			for (const outel of ext.output) {
				const value = outputValue(outel, row[outel.label]);
				if (value == null)
					continue;
				// dic-26 (fase 4): una salida con el nombre de un grupo o una entrada la sustituye
				if (!Array.isArray(objaux[outel.label]))
					objaux[outel.label] = [];
				objaux[outel.label].push(value);
			}
		}
	}
	
	// aplico las transformaciones
	if (ext.transforms?.length) {
		for (const iri of eviris) {
			const ent = mapaux.get(iri);
			if (!ent)
				continue;
			const controws = ext.container && Array.isArray(ent[ext.container])
				? ent[ext.container]
				: null;
			for (const transform of ext.transforms) {
				// si source pertenece a la entidad, se transforma ahí
				// si no, se intenta transformar en cada fila del container
				if (applyTransform(transform, ent, {}, qinfo))
					continue;
				if (!controws)
					continue;
				const entityContext = {
					...ent
				};
				delete entityContext[ext.container];
				for (const controw of controws)
					applyTransform(transform, controw, entityContext, qinfo);
			}
		}
	}

	// paso los datos a las entidades en construcción
	for (const iri of eviris) {
		const ent = work.get(iri);
		const objaux = mapaux.get(iri);
		// dic-26: IRIs que no encajan con este extractor (antes, TypeError si el lote era mixto)
		if (!ent || !objaux)
			continue;
		if (!ext.container) {
			// incluyo los labels
			// la conversión a array es por los parámetros de las expresiones regulares
			// dic-26: si otro extractor que encaja con la IRI ya dio la etiqueta, se juntan sus valores (antes, el
			// último en terminar pisaba al otro)
			for (const label of ext.labels) {
				if (objaux[label] == null)
					continue;
				const values = Array.isArray(objaux[label])? objaux[label] : [objaux[label]];
				ent[label] = ent[label] == null ? values : mergeValues(ent[label], values);
			}
		}
		else if (ext.container && objaux[ext.container]) {
			// dic-26: las filas de otro extractor con el mismo container que encaja con la IRI se conservan
			ent[ext.container] ??= [];
			// dic-26: IRI de cada fila (rowIri), con los valores de la fila, los grupos y entradas, y la IRI del recurso
			const base = ext.rowIri != null ? { ...objaux, iri } : null;
			if (base != null)
				delete base[ext.container];
			for (const rowobj of objaux[ext.container]) {
				const rowout = {};			
				for (const label of ext.labels) {
					if (rowobj[label] != null)
						rowout[label] = rowobj[label];
					else if (objaux[label] != null)
						rowout[label] = objaux[label];
				}
				if (Object.keys(rowout).length === 0)
					continue;
				const id = base == null ? null : rowIri.rowIriOf(ext.rowIri, work.apiId, { ...base, ...rowobj, iri }, ext.labels);
				ent[ext.container].push(id == null ? rowout : { iri: id, ...rowout });
			}
		}
	}
}

// valores de dos fuentes de una etiqueta, sin repetir
function mergeValues(a, b) {
	const seen = new Set(a.map(v => JSON.stringify(v)));
	return [...a, ...b.filter(v => !seen.has(JSON.stringify(v)))];
}

// dic-26 (fase 4): EXTRACTOR REST
// recurso que no se guarda en la caché porque alguna fuente REST falló (puede ir bien más tarde)
const INCOMPLETE = Symbol('incomplete');
// ¿tiene el extractor entradas que salen de etiquetas del recurso? (se ejecuta después)
function hasLabelInputs(ext) {
	return (ext.inputs ?? []).some(input => input.label != null);
}
// valores escalares de una etiqueta del recurso (de un recurso embebido o un objeto, su iri)
function labelValues(ent, label) {
	const value = ent?.[label];
	const items = value == null ? [] : Array.isArray(value) ? value : [value];
	return items.map(v => v != null && typeof v === "object" ? v.iri : v).filter(v => v != null);
}
const decodeGroup = value => {
	if (value == null)
		return value;
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
};
async function processRestExtractor(work, ext, api, qinfo) {
	const endpoint = api.endpointsById[ext.source.endpoint];
	const ire = ext.match != null ? compiledRegex(ext.match.iriRegex) : null;
	const rnames = ire != null ? namedGroups(ire) : [];
	const groupTypes = ext.match?.groups ?? {};
	const inputTypes = Object.fromEntries((ext.inputs ?? []).map(input => [input.name, input.type ?? "string"]));
	const typeOf = name => inputTypes[name] ?? groupTypes[name] ?? "string";
	// valores de cada IRI: grupos (descodificados), entradas de plantilla y de etiquetas, con su tipo
	const mapaux = new Map();
	for (const iri of work.iris) {
		let groups = {};
		if (ire != null) {
			const match = iri.match(ire);
			if (!match)
				continue;
			groups = Object.fromEntries(rnames.map(name => [name, decodeGroup(match.groups?.[name])]));
		}
		const values = { ...groups };
		for (const input of ext.inputs ?? []) {
			if (input.template != null)
				values[input.name] = mustache.render(input.template, values, {}, util.RAW_MUSTACHE);
			else {
				const items = labelValues(work.get(iri), input.label);
				values[input.name] = items.length === 0 ? null : items.length === 1 ? items[0] : items;
			}
		}
		let ok = true;
		for (const name of Object.keys(values)) {
			const v = values[name];
			const typed = Array.isArray(v) ? v.map(item => typedInput(item, typeOf(name))) : typedInput(v, typeOf(name));
			if (typed === undefined || (Array.isArray(typed) && typed.includes(undefined)) || typed == null || (Array.isArray(typed) && typed.length === 0)) {
				ok = false;
				break;
			}
			values[name] = typed;
		}
		if (ok)
			mapaux.set(iri, values);
	}
	if (mapaux.size === 0)
		return;
	const names = new Map([...rnames, ...(ext.inputs ?? []).map(input => input.name)].map(name => [name, typeOf(name)]));
	// SQL final: el de la plantilla y, por fuera, las salidas tipadas como en los ficheros
	const q = util.quoteSqlIdentifier;
	const qpath = util.sqlColumnPath;
	const outputCols = ext.output.map(out => {
		const col = `f.${qpath(out.column)}`;
		const expr = out.datatype != null ? OUTPUT_EXPRESSIONS[out.datatype](col) : col;
		return `${expr} AS ${q(out.label)}`;
	});
	const keyCol = ext.batch != null ? `CAST(f.${qpath(ext.batch.key)} AS VARCHAR) AS "__key", ` : "";
	const wrap = sql => `SELECT ${keyCol}${outputCols.join(", ")}\nFROM (\n${sql}\n) AS f`;

	// peticiones: una por IRI o una por lote; las iguales se hacen una vez
	const groups = [];
	const iris = [...mapaux.keys()];
	if (ext.batch == null) {
		for (const iri of iris)
			groups.push({ iris: [iri], values: mapaux.get(iri) });
	} else {
		for (let i = 0; i < iris.length; i += ext.batch.size) {
			const chunk = iris.slice(i, i + ext.batch.size);
			const values = {};
			for (const name of names.keys()) {
				const seen = new Set();
				values[name] = [];
				for (const iri of chunk) {
					const v = mapaux.get(iri)[name];
					for (const item of Array.isArray(v) ? v : [v]) {
						if (!seen.has(item)) {
							seen.add(item);
							values[name].push(item);
						}
					}
				}
			}
			groups.push({ iris: chunk, values });
		}
	}
	const rows = [];
	const pendingRequests = new Map();
	await Promise.all(groups.map(async group => {
		let rendered;
		try {
			rendered = queryTemplate.renderRequest(ext.request, names, group.values);
		} catch (err) {
			// un valor que no puede ir en la petición: esos recursos se quedan sin estos datos
			telemetry.log(qinfo).warn({ event: 'http', endpoint: ext.source.endpoint, error: err.message });
			return;
		}
		const requestKey = JSON.stringify(rendered);
		let promise = pendingRequests.get(requestKey);
		if (promise == null) {
			promise = restClient.fetchJson(endpoint, rendered, qinfo, { text: true });
			pendingRequests.set(requestKey, promise);
		}
		let answer;
		try {
			answer = await promise;
		} catch (err) {
			if (!(err instanceof restClient.RestError))
				throw err;
			// la fuente falló: sin estos datos y sin guardar estos recursos en la caché
			for (const iri of group.iris) {
				const ent = work.get(iri);
				if (ent)
					ent[INCOMPLETE] = true;
			}
			return;
		}
		if (answer == null)
			return;
		const { sql, params } = queryTemplate.toSqlWith(ext.template, names, group.values);
		const result = await duckdbManager.queryJson(answer.text, wrap(sql), params);
		if (ext.batch == null) {
			for (const row of result)
				rows.push({ ...row, iri: group.iris[0] });
			return;
		}
		// reparto por la columna key: la IRI o el valor de la entrada batch.input
		const owners = new Map();
		for (const iri of group.iris) {
			const keys = ext.batch.input == null ? [iri] : [mapaux.get(iri)[ext.batch.input]].flat();
			for (const key of keys) {
				const k = String(key);
				if (!owners.has(k))
					owners.set(k, []);
				owners.get(k).push(iri);
			}
		}
		for (const row of result) {
			for (const iri of owners.get(row.__key) ?? [])
				rows.push({ ...row, iri });
		}
	}));
	// sólo los recursos con filas reciben datos (sin filas, tampoco los valores de sus grupos)
	const withRows = new Set(rows.map(row => row.iri));
	for (const iri of [...mapaux.keys()]) {
		if (!withRows.has(iri))
			mapaux.delete(iri);
	}
	applyExtractorRows(work, ext, mapaux, rows, qinfo);
}

function getNamedGroupNames(regex) {
  const source = regex instanceof RegExp ? regex.source : String(regex);
  const names = [];
  let escaped = false;
  let insideCharacterClass = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "[") {
      insideCharacterClass = true;
      continue;
    }
    if (char === "]") {
      insideCharacterClass = false;
      continue;
    }
    if (!insideCharacterClass && char === "(" && source.startsWith("?<", i + 1)) {
      const nameStart = i + 3;
      const nextChar = source[nameStart];
      // Descarta lookbehind positivo (?<=...) y negativo (?<!...)
      if (nextChar === "=" || nextChar === "!")
        continue;
      const nameEnd = source.indexOf(">", nameStart);
      if (nameEnd !== -1) {
        names.push(source.slice(nameStart, nameEnd));
        i = nameEnd;
      }
    }
  }
  return names;
}
function applyTransform(transform, target, baseContext = {}, qinfo = null) {
	const { source, variable } = transform;
	// source debe pertenecer al objeto transformado, no solo al contexto.
	if (!Object.hasOwn(target, source))
		return false;
	const context = {
		...baseContext,
		...target
	};
	const sourceValue = target[source];
	const result = Array.isArray(sourceValue)
		? transformValues(transform, sourceValue, value => ({ ...context, [source]: value }), qinfo)
		: transformValue(transform, sourceValue, context, qinfo);
	// la asignación se hace al final, por lo que source === variable es seguro.
	target[variable] = result;
	return true;
}
// dic-26 (fase 1): las expresiones regulares de modelos y transformaciones se compilan una vez
// (antes, una por cada valor transformado); vienen de las configuraciones, así que son pocas
const regexCache = new LRUCache({ max: 2000 });
function compiledRegex(pattern, flags = "") {
	const key = `${flags}/${pattern}`;
	let re = regexCache.get(key);
	if (re == null) {
		re = new RegExp(pattern, flags);
		re.namedGroups = getNamedGroupNames(re);
		regexCache.set(key, re);
	}
	return re;
}
function namedGroups(re) {
	return re.namedGroups ?? getNamedGroupNames(re);
}

// avisos que se repetirían por cada valor: uno por API y transformación cada hora
const warned = new LRUCache({ max: 5000, ttl: 60 * 60 * 1000 });
function warnOnce(key, qinfo, details) {
	if (warned.has(key))
		return;
	warned.set(key, true);
	telemetry.log(qinfo).warn({ event: 'data', ...details });
}

// transforma los valores de una lista; los que dan null (p.ej. un toNumber que no encaja) se quitan
function transformValues(transform, values, contextFor, qinfo) {
	return values
		.map(value => transformValue(transform, value, contextFor(value), qinfo))
		.filter(value => value != null);
}
function transformValue(transform, value, context, qinfo = null) {
	if (value == null && transform.operation !== "mustache")
		return value;
	switch (transform.operation) {
		case "mustache":
			return mustache.render(transform.template, context, {}, util.RAW_MUSTACHE);
		case "map": {
			// las claves son el texto del valor; sin correspondencia se queda igual y null lo quita
			const key = String(value);
			return Object.hasOwn(transform.mappings, key)
				? transform.mappings[key]
				: value;
		}
		case "regex":
			return String(value).replace(compiledRegex(transform.pattern, transform.flags ?? ""), transform.replacement);
		case "toNumber": {
			if (typeof value === "string" && value.trim() === "")
				return value;
			const result = Number(value);
			if (!Number.isFinite(result)) {
				// dic-26 (fase 1): un valor raro ya no tumba la petición entera; se descarta con un aviso
				warnOnce(`${qinfo?.apiId}|${transform.source}|toNumber`, qinfo, {
					source: transform.source, value: String(value).slice(0, 100),
					message: 'toNumber transform: value discarded (not a number)'
				});
				return null;
			}
			return result;
		}
		case "toString":
			return String(value);
		case "lowercase":
			return String(value).toLowerCase();
		case "uppercase":
			return String(value).toUpperCase();
		case "trim":
			return String(value).trim();
		default:
			throw new Error(
				`Unknown transform operation: ${transform.operation}`
			);
	}
}



// 2021-11-05 soporte a herencias
// devuelvo un mel extendido a partir de las herencias
// dic-26 (fase 1): se calcula una vez por API desplegada y elemento del modelo
// (al redesplegar se crea otro objeto api, así que la memoria vieja desaparece sola)
const extendedMels = new WeakMap();
function getExtendedMel(api, mel) {
	let perApi = extendedMels.get(api);
	if (perApi == null) {
		perApi = new Map();
		extendedMels.set(api, perApi);
	}
	let melext = perApi.get(mel.id);
	if (melext == null) {
		melext = computeExtendedMel(api, mel);
		perApi.set(mel.id, melext);
	}
	return melext;
}
function computeExtendedMel(api, mel) {
	// sept-26: revisado
    const melext = {
        id: mel.id,
        props: [],
        types: [],
        extractors: [],
        joins: [],
        targets: []
    };

    const visited = new Set();
    let melev = mel;

    while (melev) {
        if (visited.has(melev.id))
            throw new Error(
                `Inheritance cycle detected for ${melev.id}`
            );

        visited.add(melev.id);

        melext.props.push(...(melev.props || []));
        melext.types.push(...(melev.types || []));
        melext.extractors.push(...(melev.extractors || []));
        melext.joins.push(...(melev.joins || []));
        melext.targets.push(...(melev.targets || []));
        // dic-26 (fase 3): el elemento delegado más cercano en la herencia
        melext.source ??= melev.source;

        if (melev.extends == null)
            break;

        melev = api.modelById[melev.extends];
        if (!melev)
            throw new Error(`Parent model not found`);
    }

    return melext;
}

module.exports = {
	testEndpoint,
	// dic-26 (fase 5, paso 3): para quitar un valor concreto de una etiqueta (resourceUpdater)
	extractSPARQLValue,
	uriOnly,
	// dic-26 (revisión de la extracción): el filtro de valores de las lecturas, también para los borrados
	valueFilter,
	
	answerQuery,
	getData,
	
	getExtendedMel,
	
	cleanAPICache,
	cacheUsage,
	cacheStatus,
	deleteResourceCache,
	deleteReferencesCache
}