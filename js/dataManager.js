const config = require('./config');
const duckdbManager = require('./duckdbManager');
const sparqlClient = require('./sparqlClient');
const queryTemplates = require('../data/queryTemplates'); // para preparar las consultas
const util = require('./util'); // para el hash de las consultas
const logger = require('./logger'); // para el logging
const mustache = require('mustache');
const { LRUCache } = require('lru-cache');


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
const cache = new LRUCache({
	maxSize: config.defaultOptions.cache.maxSize,
	sizeCalculation: obj =>	obj.__building? 1 : Buffer.byteLength(JSON.stringify(obj), "utf8"), 
	ttl: config.defaultOptions.cache.ttl,
	ttlAutopurge: config.defaultOptions.cache.ttlAutopurge,
	updateAgeOnGet: config.defaultOptions.cache.updateAgeOnGet,
	// mantenimiento del índice con el borrado aquí
	dispose(value, key, reason) {
		const parts = key.split("|");
		// sólo debería habe 3 partes
		if (parts.length !== 3)
	        return;
		if (parts[1] === "__Q__") // consulta parametrizada
			cacheQtempsIndex[parts[0]]?.delete(parts[2]);
		else // recurso
			cacheModelIndex[parts[0]]?.[parts[1]]?.delete(parts[2]);

		/* log de recursos
		if (parts[1] !== "__Q__") {
		logger.debug({
			apiId: parts[0],
			type: parts[1] === "__Q__" ? "query-template" : "resource",
			key,
			reason,
			info: "Cache entry removed and index updated"
		});
		}*/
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
	if (!cacheModelIndex[apiId] && !cacheQtempsIndex[apiId])
	    return;
	//console.log(`Cleaning cache for API ${apiId}`);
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
	logger.debug({
		apiId,
		nents: ne,
		nqueries: nq,
		elapsed,
		info: 'API cache cleaned'
	});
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
		data: qinfo.nocache? null : cache.get(key, getOptions),
		cached : true
	};
	
	// si no está en la caché, hay que hacer la consulta
	if (!salida.data) {
		// recupero los datos
		// dic-26: todo lo que no es un endpoint de ficheros es SPARQL (los endpoints de
		// actualización y las configuraciones v2 no tienen "type"; antes acababan en DuckDB)
		salida.data = endpoint.type === "files"
			? await duckdbManager.queryFile(qtemp, aux, qinfo)
			: await sparqlClient.queryEndpoint(endpoint, qtemp.template, aux, qtemp.define, qinfo);
		// si no devuelve datos hay un problema
		if (!salida.data)
			return null;
		// actualizo la caché
		if (!qinfo.nocache) {
			salida.cached = false;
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
	
	// tipo correcto, pido los datos
	const salida = await extractResources(obj.iris, mel, obj.api, qinfo, writeonlytoo);
		
	// ahora genero la salida deseada
	salida.data = await createRepresentations(obj.iris, mel, obj.api, writeonlytoo);
	
	// devuelvo la salida
	return salida;
}


// FUNCIONES PARA FORMATEAR LA SALIDA
async function createRepresentations(iris, mel, api, writeonlytoo) {
	// preparo objeto con la salida
	const obj = [];
	for (const iri of iris) {
		const ent = formatResource(iri, mel, api, writeonlytoo);
		if (ent != null)
			obj.push( ent );
	}
	return obj;
}
function formatResource(iri, mel, api, writeonlytoo = false) {
	// recupero recurso de la caché
	const getOptions = api.config.options?.cache?.resourceSliding == null
		? {}
		: {	updateAgeOnGet:	api.config.options.cache.resourceSliding };
	const cacheKey = `${api.config.apiId}|${mel.id}|${iri}`;
	const ent = cache.get(cacheKey, getOptions);
	if (!ent)
		return null;
		
	// 2021-11-05 trabajo aquí con melext para manejar bien las herencias
	const melext = getExtendedMel(api, mel);
	
	// ajuste de colapsar arrays singleton
	const collapse = (api.config.options?.singletonArrays 
		?? config.defaultOptions.singletonArrays) === "collapse";
	const collapseIfNeeded = values =>
		collapse && values.length === 1 ? values[0] : values;
		
	// inicializo objeto a devolver
	const obj = { iri };

	// helpers
	const formatValues = (values, item) => {
		if (!item?.embed)
			return collapseIfNeeded([...values]);
		const targetMel = api.modelById[item.targetId];
		const formatted = values.map(value =>
			formatResource(value, targetMel, api, writeonlytoo)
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
			if (writeonlytoo || !item.writeonly)
				addValues(item.label, ent[item.label], item);
		}
	}

	// extractors
	for (const item of melext.extractors ?? []) {
		// preparo mapa de targets
		const targets = new Map((item.targets ?? []).map(target => [target.label, target]));
		// caso del container (el complicado)
		if (item.container && ent[item.container]?.length) {
			const rows = ent[item.container].map(row => ({ ...row }));
			for (const row of rows) {
				for (const label of item.labels ?? []) {
					const target = targets.get(label);
					if (!target?.embed || row[label] == null)
						continue;
					const targetMel = api.modelById[target.targetId];
					const embedded = formatResource(
						row[label],
						targetMel,
						api,
						writeonlytoo
					);
					if (embedded)
						row[label] = embedded;
				}
			}
			obj[item.container] = collapseIfNeeded(rows);
		}
		else {
			for (const label of item.labels ?? [])
				addValues(label, ent[label], targets.get(label));
		}
	}

	return obj;
}


/* TODO: previo
function formatResource(iri, mel, api, writeonlytoo) {
	// recupero recurso de la caché
	const getOptions = api.config.options?.cache?.resourceSliding == null 
		? {}
		: { updateAgeOnGet: api.config.options.cache.resourceSliding };
	const key = `${api.config.apiId}|${mel.id}|${iri}`;
	const ent = cache.get(key, getOptions);
	if (!ent)
		return null;

	// preparo objeto a devolver
	const obj = { iri: iri };	
	
	// 2021-11-05 trabajo aquí con melext para manejar bien las herencias
	const melext = getExtendedMel(api, mel);
	
	// ajuste de colapsar arrays singleton
	const singletonArrays =	api.config.options?.singletonArrays ?? config.defaultOptions.singletonArrays;
	const collapse = singletonArrays === "collapse";
	
	// itero sobre todos los elementos sin distinción
	for (const collection of [melext.types, melext.props, melext.joins]) {
		for (const item of collection) {
			// incluyo según writeonlytoo (global) o por elemento
			if (writeonlytoo || !item.writeonly) {
				//console.log(` -> reading value for key "${item.label}"`);
				// siempre existirá ent[item.label] salvo en un caso muy raro:
				// propiedad writeonly no recuperada que se pide formatear luego
				if ( ent[item.label] && ent[item.label].length > 0 ) { // incluyo sólo si hay algo
					// si no hay targetId y embed, me quedo simplemente con la lista
					if (item.targetId == null || !item.embed)
						obj[item.label] = [...ent[item.label]];
					else {	// construyo la lista de elementos a incluir
						obj[item.label] = [];
						const evmel = api.modelById[item.targetId];
						for (const eviri of ent[item.label]) {
							const evobj = formatResource(eviri, evmel, api, writeonlytoo);
							if (evobj != null)
								obj[item.label].push(evobj);
							else // no existe el recurso destino, simplemente preparo un objeto con la iri
								obj[item.label].push( { "iri": eviri} );
						}			
					}
					// tratamiento de singletonArrays según la API
					// refinamiento: si el resultado es una lista con un objeto, quito la lista y me quedo con el objeto
					if (collapse) {
						if (obj[item.label].length === 1)
							obj[item.label] = obj[item.label][0];
					}
				}
			}
		}
	}
	
	// 2026-11: especial para extractors
	// se podría incluir con cierta dificultad en lo anterior, pero de momento ad hoc
	for (const item of melext.extractors) {
		if (item.container && ent[item.container]?.length > 0) {
			obj[item.container] = [...ent[item.container]];
			// trato el embed en el container
			for (const label of item.labels) {
				let targel = null;
				if (item.targets)
					targel = item.targets.find( tel => tel.label === label );
				if (targel == null || !targel.embed)
					continue;
				// hay que hacer el embedding fila a fila
				const evmel = api.modelById[targel.targetId];
				for (const row of obj[item.container]) {
					if (row[label] == null)
						continue;
					// si existe el objeto, lo sustituyo
					const evobj = formatResource(row[label], evmel, api, writeonlytoo);
					if (evobj != null)
						row[label] = evobj;
				}
			}
			// tratamiento de singletonArrays según la API
			// refinamiento: si el resultado es una lista con un objeto, quito la lista y me quedo con el objeto
			if (collapse) {
				if (obj[item.container].length === 1)
					obj[item.container] = obj[item.container][0];
			}
		}
		else {
			for (const label of item.labels) {
				if ( ent[label] && ent[label].length > 0 ) { // incluyo sólo si hay algo
					let targel = null;
					if (item.targets)
						targel = item.targets.find( tel => tel.label === label );
					// si no hay targetId y embed, me quedo simplemente con la lista
					if (targel == null || !targel.embed)
						obj[label] = [...ent[label]];
					else {	// construyo la lista de elementos a incluir
						obj[label] = [];
						const evmel = api.modelById[targel.targetId];
						for (const eviri of ent[label]) {
							const evobj = formatResource(eviri, evmel, api, writeonlytoo);
							if (evobj != null)
								obj[label].push(evobj);
							else // no existe el recurso destino, simplemente preparo un objeto con la iri
								obj[label].push( { "iri": eviri} );
						}			
					}
					// tratamiento de singletonArrays según la API
					// refinamiento: si el resultado es una lista con un objeto, quito la lista y me quedo con el objeto
					if (collapse) {
						if (obj[label].length === 1)
							obj[label] = obj[label][0];
					}
				}
			}		
		}
	}
	
	return obj;
}*/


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
// (si no están en la caché de la API se piden al cliente SPARQL)
// VARIANTE UNIONS
async function extractResources(iris, mel, api, qinfo, writeonlytoo) {	
	// dic-26: sólo IRIs válidas (las de los targets pueden venir de los datos o de transformaciones)
	iris = iris.filter(iri => util.isValidIri(iri, config.maxIriLength));
	// inicializo recursos en la caché
	const getOptions = api.config.options?.cache?.resourceSliding == null ? 
		{} : { updateAgeOnGet: api.config.options.cache.resourceSliding };
	const setOptions = api.config.options?.cache?.resourceTTL == null ? 
		{} : { ttl: api.config.options.cache.resourceTTL };
	const keypref = `${api.config.apiId}|${mel.id}|`;
	const newents = new Set(); // para purgar al final (estado __building)
	for (const iri of iris) {
		const key = keypref + iri;
		const ent = cache.get(key, getOptions);
		if (!ent) {
			cache.set(key, { iri, __building: true }, setOptions);
			newents.add(iri);
		}
		else if (ent?.__building)
			newents.add(iri);
	}
	
	// array de promesas para obtener los datos (en cascada)
	const promesas = [];
		
	// 2021-11-05 trabajo aquí con melext para manejar bien las herencias
	const melext = getExtendedMel(api, mel);	
	
	// oct-26: rehago para el refinamiento del modelo hecho en CRAFTSv2
	
	// primero detecto si hay que compactar o no
	const compact = api.config.options?.compactQueries ?? config.defaultOptions.compactQueries;
	
	// extraigo los tipos y props procesables
	const types = melext.types.filter(el => writeonlytoo || !el.writeonly);
	const props = melext.props.filter(el => writeonlytoo || !el.writeonly);

	// divido en singles y groups (por endpoint)
	const singles = [];
	const groups = Object.create(null); // una clave por endpoint
	for (const el of [...types, ...props]) {
		if (!compact || (el.altResult || el.orderBy || el.limit || el.offset))
			singles.push(el);
		else { // agrupable
			groups[el.endpoint] ??= Object.create(null);
			groups[el.endpoint][el.label] = el;
		}
	}
	// si un grupo es de un solo elemento, lo paso a un single
	for (const ep in groups) {
		const els = Object.values(groups[ep]);
		if (els.length === 1) {
			singles.push(els[0]);
			delete groups[ep];
		}
	}
	
	// singles se procesan de uno en uno
	for (const el of singles) 
		promesas.push( extractSingleElement(iris, mel.id, el, api, qinfo) );
		
	// los grupos van en una promesa por endpint
	for (const ep in groups)
		promesas.push( extractMultipleElements(iris, mel.id, groups[ep], api, qinfo) );
	
	// nov-26: extractors
	for (const ext of melext.extractors)
		promesas.push( processExtractors(iris, mel.id, ext, api, qinfo) );
	
	// espero a que terminen todas...
	const resps = await Promise.all(promesas);
	

	// extracción de joins una vez terminada la extracción de tipos y props
	const promesasJoins = [];
	for (const join of melext.joins)
		promesasJoins.push( extractJoin(iris, mel.id, join, api, qinfo) );
		
		
	// espero a que terminen todas...
	const respJoins = await Promise.all(promesasJoins);
	
	
	// a falta de los retargets, los objetos están completos
	// quito __building y actualizo la caché para el cálculo del tamaño
	// además, incluyo en el índice de la caché
	if (newents.size > 0) {
		// inicializo cacheModelIndex
		cacheModelIndex[api.config.apiId] ??= Object.create(null);
		cacheModelIndex[api.config.apiId][mel.id] ??= new Set();
		for (const iri of newents) {
			const key = keypref + iri;
			const ent = cache.get(key, getOptions);
			if (!ent)
				continue;
			delete ent.__building;
			cache.set(key, ent, setOptions);
			// actualizo índice
			cacheModelIndex[api.config.apiId][mel.id].add(iri);
		}
	}
	
	// cálculo de los retargets
	// agrupo por modelo destino los recursos que será necesario extraer
	const retargets = new Map();
	const candels = [];
	const addCandel = (el, container = null) => {
		if (el.targetId == null || !el.embed)
			return;
		let target = retargets.get(el.targetId);
		if (!target) {
			target = {
				mel: api.modelById[el.targetId],
				iris: new Set()
			};
			retargets.set(el.targetId, target);
		}
		candels.push({
			label: el.label,
			container,
			iris: target.iris
		});
	};

	// types, props y joins
	for (const collection of [types, props, melext.joins]) {
		for (const el of collection)
			addCandel(el);
	}

	// targets de los extractors
	for (const ext of melext.extractors) {
		for (const el of ext.targets ?? [])
			addCandel(el, ext.container);
	}

	// recojo los retargets de las entidades existentes
	for (const iri of iris) {
		const ent = cache.get(keypref + iri, getOptions);
		if (!ent || ent.__building)
			continue;
		// tenemos entidad, vamos sobre cada candel para incluir los retargets
		for (const { label, container, iris: targetIris } of candels) {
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

	// pido ahora la extracción de retargets
	const promesasRetargets = [];
	for (const { mel, iris: targetIris } of retargets.values()) {
		if (targetIris.size > 0) {
			promesasRetargets.push(
				extractResources(
					[...targetIris],
					mel,
					api,
					qinfo,
					writeonlytoo
				)
			);
		}
	}
	
	
	/* TODO previo
	
	// proceso los retargets si hay targetId y embed para cada tipo/prop
	// (en principio sólo pueden ser IRIs por la restricción de type === "uri" con targetId)
	// intento combinar los retargets si es posible
	const remels = Object.create(null);
	const retargets = Object.create(null);
	const candels = []; // los types/props a evaluar
	// extraigo los candels y remels
	// y aprovecho para inicializar los retargets
	for (const collection of [types, props, melext.joins]) {
		for (const candel of collection) {
			if (candel.targetId != null && candel.embed) {
				candels.push(candel);
				remels[candel.targetId] ??= api.modelById[candel.targetId];
				retargets[candel.targetId] ??= [];
			}
		}
	}
	
	// nov-26: retargets de los transforms
	for (const ext of melext.extractors) {
		if (ext.targets == null)
			continue;
		for (const targel of ext.targets) {
			if (!targel.embed)
				continue;
			// incluyo, con una modificación por el container de los webs
			const candel = {
				...targel,
				container: ext.container			
			};
			candels.push(candel);
			remels[candel.targetId] ??= api.modelById[candel.targetId];
			retargets[candel.targetId] ??= [];
		}
	}
	
	// itero sobre cada entidad y luego sobre los candels
	for (const iri of iris) {
		const ent = cache.get(keypref + iri, getOptions);
		if (!ent || ent.__building)
			continue;		
		// tenemos entidad, vamos sobre cada candel para incluir los retargets
		for (const candel of candels) {
			//if (ent[candel.label]?.length > 0)
			//	retargets[candel.targetId].push(...ent[candel.label]);
			// rehecho por el container
			if (!candel.container) {
				if (ent[candel.label]?.length > 0)
					retargets[candel.targetId].push(...ent[candel.label]);			
			}
			else {
				if (ent[candel.container]?.length > 0) {
					for (const subel of ent[candel.container]) {
						if (subel[candel.label] != null)
							retargets[candel.targetId].push(subel[candel.label]);	
					}
				}
			}
		}
	}
	
	// pido ahora la extracción de retargets
	const promesasRetargets = [];
	for (const reid in retargets) {
		if (retargets[reid].length > 0) {
			const reiris = [ ...new Set(retargets[reid]) ];
			promesasRetargets.push( extractResources(reiris, remels[reid], api, qinfo, writeonlytoo) );
		}
	}*/
	
	// espero a que terminen todas...
	const respRetargets = await Promise.all(promesasRetargets);

	// inicializo el conteo de consultas	
	const nc = {
		numberOfQueries: 0,
		allQueries: 0
	};
	// cuento todas las consultas hechas
	for (const resp of [...resps, ...respJoins, ...respRetargets]) {
		nc.numberOfQueries += resp.numberOfQueries;
		nc.allQueries += resp.allQueries;
	}
		
	// devuelvo el objeto con las consultas
	return nc;
}


async function extractSingleElement(iris, id, el, api, qinfo) {
	const getOptions = api.config.options?.cache?.resourceSliding == null ? 
		{} : { updateAgeOnGet: api.config.options.cache.resourceSliding };
	const keypref = `${api.config.apiId}|${id}|`;
	
	// obtengo los recursos sin info del elemento
	const eviris = [];
	for (const iri of iris) {
		const ent = cache.get(keypref + iri, getOptions);
		// me quedo con las entidades en construcción
		if (ent?.__building)
			eviris.push(iri);
	}
	
	// 16/12/21 soporte a bindings alternativos
	const outvar = el.altVariable != null? el.altVariable : "o";
	
	// extraigo endpoint para las consultas
	const endpoint = api.endpointsById[el.endpoint];
	
	// obtengo el tamaño de la página
	const pagina = getResourcePage(endpoint);
	
	// inicializo respuesta
	const nc = {
		numberOfQueries: 0,
		allQueries: Math.ceil(iris.length / pagina)
	};
	
	// obtengo las plantillas
	const qtpred = queryTemplates.queryTemplates.find(qt => qt.id === "genPredicate");
	const qtemp = queryTemplates.queryTemplates.find( qt => qt.id === "objects" );
	
	// inicializo el objeto auxiliar para la consulta
	const aux = {
		limit: getLimit(endpoint),
		...el, // si hay límite, lo pisará
		predicate: mustache.render(qtpred.template, el)
	};
	
	// no itero si hay límite u offset
	const iterar = el.limit == null && el.offset == null;

	// solouri es para limitar los valores a extraer a uris
	//const solouri = el.targetId != null || el.proptype === "object";
	// ya no me puedo fiar sólo de el.targetId != null 
	// simplemente sólo admito uris si es un type o un object property
	const solouri = el.proptype == null || el.proptype === "object";
	
	// hago peticiones con páginas de iris en secuencia
	while (eviris.length > 0) {
		const loteiris = eviris.splice(0, pagina);
		
		// guardo los resultados en un objeto local y actualizo al final
		const objaux = Object.create(null);
		// inicializo para cada iri un array
		for (const iri of loteiris)
			objaux[iri] = [];
			
		// ajusto el offset por lote
		aux.offset = el.offset;		
		// incluyo subjects para la consulta
		aux.subjects = loteiris.map(iri => `<${iri}>`);
		
		// iteramos mientras no hayamos llegado al límite
		let datos;
		do {
			// espero a tener los resultados...
			datos = await sparqlClient.queryEndpoint(endpoint, qtemp.template, aux, null, qinfo);		

			// proceso los resultados en objaux
			for (const row of datos.results.bindings) {
				// recupero datos
				const miiri = row.s.value;
				// sólo guardo si es una de las iris de loteiris
				if (!(miiri in objaux))
					continue;
				const value = extractSPARQLValue(row[outvar], solouri);
				if (value != null) 
					objaux[miiri].push(value);			
			}		
			// incremento consultas
			nc.numberOfQueries++;			
			// pongo el offset
			aux.offset = (aux.offset ?? 0) + aux.limit;		
		} while (iterar && datos.results.bindings.length === aux.limit);
		
		
		// NUEVO: aplico los transforms
		if (el.transforms != null) {
			for (const iri of loteiris) {
				if (!objaux[iri])
					continue;
				for (const transform of el.transforms) {
					objaux[iri] = objaux[iri].map(value => 
						transformValue(transform, value, {
							[el.label]: value
						})
					);					
				}
			}
		}
		
		// actualizo la caché tras recuperar todos los datos
		for (const iri of loteiris) {
			const ent = cache.get(keypref + iri, getOptions);
			ent[el.label] = objaux[iri];
		}
	}
	
	// devuelvo objeto con las consultas hechas y las totales sin cacheo
	return nc;
}


async function extractMultipleElements(iris, id, multiel, api, qinfo) {
	const getOptions = api.config.options?.cache?.resourceSliding == null ? 
		{} : { updateAgeOnGet: api.config.options.cache.resourceSliding };
	const keypref = `${api.config.apiId}|${id}|`;
	
	// obtengo lista de recursos sin info del elemento
	const eviris = [];
	for (const iri of iris) {
		const ent = cache.get(keypref + iri, getOptions);
		// me quedo con las entidades en construcción
		if (ent?.__building)
			eviris.push(iri);
	}
	
	// extraigo todos los elementos del grupo
	const allels = Object.values(multiel);
	
	// extraigo endpoint para las consultas (me basta con coger cualquier elemento de multiel)
	const endpoint = api.endpointsById[allels[0].endpoint];
	
	// obtengo el tamaño de la página
	const pagina = getResourcePage(endpoint);
	
	// inicializo respuesta
	const nc = {
		numberOfQueries: 0,
		allQueries: Math.ceil(iris.length / pagina)
	};
	
	// obtengo las plantillas
	const qtpred = queryTemplates.queryTemplates.find(qt => qt.id === "genPredicate");
	const qtunion = queryTemplates.queryTemplates.find(qt => qt.id === "genUnionItem");
	const qtemp = queryTemplates.queryTemplates.find( qt => qt.id === "multipredobjs" );
	
	// preparo las uniones que incluiré en mi plantilla final
	const unions = [];
	for (const el of allels) {
		const auxel = { 
			...el,
			predicate: mustache.render(qtpred.template, el)
		};
		const unitem = mustache.render(qtunion.template, auxel);
		unions.push(unitem);
	}
	
	// con las uniones preparo el objeto auxiliar para la consulta de verdad
	const aux = {
		unionsblock: unions.join("\nUNION "),
		limit: getLimit(endpoint)
	};
	
	// hago peticiones con páginas de iris en secuencia
	while (eviris.length > 0) {
		const loteiris = eviris.splice(0, pagina);
		
		// para evitar problemas de concurrencia guardo los resultados en un objeto local y luego actualizo
		const objaux = Object.create(null);
		
		// inicialización para cada iri
		for (const iri of loteiris) {
			objaux[iri] = Object.create(null);
			for (const el of allels)
				objaux[iri][el.label] = [];
		}
		
		// incluyo subjects para la consulta
		aux.subjects = loteiris.map(iri => `<${iri}>`);
		// inicialmente sin offset este lote
		delete aux.offset;
		
		// iteramos mientras no hayamos llegado al límite
		let datos;
		do {
			datos = await sparqlClient.queryEndpoint(endpoint, qtemp.template, aux, null, qinfo);
			
			// proceso los resultados en objaux
			for (const row of datos.results.bindings) {
				// recupero datos
				const miiri = row.s.value;
				const pl = row.pl.value;
				// sólo continúo si es una de las iris de loteiris
				if (!(miiri in objaux))
					continue;
				// extraigo el a partir de pl
				const el = multiel[pl];
				// protección defensiva
				if (!el)
					continue;			
				// compruebo si el valor debe ser una uri
				//const solouri = el.targetId != null || el.proptype === "object";
				// ya no me puedo fiar sólo de el.targetId != null 
				// simplemente sólo admito uris si es un type o un object property
				const solouri = el.proptype == null || el.proptype === "object";
				// uso una función para extraer el valor
				const value = extractSPARQLValue(row.o, solouri);
				if (value != null)
					objaux[miiri][pl].push(value);
			}
	
			// incremento consultas
			nc.numberOfQueries++;
			// pongo el offset
			aux.offset = (aux.offset ?? 0) + aux.limit;			
		} while (datos.results.bindings.length === aux.limit);
		
		
		// NUEVO: aplico los transforms
		for (const el of allels) {
			if (el.transforms != null) {
				for (const iri of loteiris) {
					if (!objaux[iri]?.[el.label])
						continue;
					for (const transform of el.transforms) {
						objaux[iri][el.label] = objaux[iri][el.label].map(value => 
							transformValue(transform, value, {
								[el.label]: value
							})
						);					
					}
				}
			}
		}
		
		
		// actualizo la caché
		for (const iri of loteiris) {
			const ent = cache.get(keypref + iri, getOptions);
			for (const el of allels)
				ent[el.label] = objaux[iri][el.label];
		}
	}
	
	// devuelvo objeto con las consultas hechas y las totales sin cacheo
	return nc;
}


async function extractJoin(iris, id, el, api, qinfo) {
	const getOptions = api.config.options?.cache?.resourceSliding == null ? 
		{} : { updateAgeOnGet: api.config.options.cache.resourceSliding };
	const keypref = `${api.config.apiId}|${id}|`;
	
	// obtengo lista de recursos sin info del elemento
	const eviris = [];
	for (const iri of iris) {
		const ent = cache.get(keypref + iri, getOptions);
		// me quedo con las entidades en construcción
		if (ent?.__building)
			eviris.push(iri);
	}
	
	// preparo las entradas
	const { label: sourceLabel, container } = el.input.source;
	const inputSet = new Set();
	const iriInputsMap = new Map();
	for (const iri of eviris) {
		// inicializo la iri en el mapa
		iriInputsMap.set(iri, new Set());
		
		// extraigo sourcevals
		const cached = cache.get(keypref + iri, getOptions);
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
		const sourcevals = rawvals.map(val => {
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
					});
			}
			// una transformación también podría producir null o undefined
			if (input == null)
				continue;
			// dic-26: la entrada va tal cual a la consulta SPARQL, así que tiene que ser
			// un término seguro (<iri>, literal entre comillas o número)
			if (!util.isSafeSparqlTerm(input, config.maxIriLength)) {
				logger.warn({ reqId: qinfo.quuid, apiId: qinfo.apiId, join: el.label,
					info: 'join input discarded: not a valid SPARQL term' });
				continue;
			}
			// guardo
			inputSet.add(input);
			iriInputsMap.get(iri).add(input);
		}
	}
	const inputs = [...inputSet];
	
	// inicializo el mapa de resultados
	const inputResults = new Map();
	for (const input of inputs)
		inputResults.set(input, new Set());
	
	// extraigo endpoint para las consultas
	const endpoint = api.endpointsById[el.endpoint];
	
	// obtengo el tamaño de la página
	const pagina = getResourcePage(endpoint);			
	
	// inicializo respuesta
	const nc = {
		numberOfQueries: 0,
		allQueries: Math.ceil(inputs.length / pagina)
	};
	
	// no tiene sentido hacer esto para endpoints "files"
	// el extractor ya lo resuelve y de manera más completa
	// así que lo hacemos sólo para el caso "sparql"
	
	// soporte a bindings alternativos
	const outvar = el.altVariable != null? el.altVariable : "o";
			
	// obtengo las plantillas
	const qtpred = queryTemplates.queryTemplates.find(qt => qt.id === "genPredicate");
	const qtemp = queryTemplates.queryTemplates.find( qt => qt.id === "objects" );

	// inicializo el objeto auxiliar para la consulta
	const aux = { 
		limit: getLimit(endpoint),
		...el, // si hay límite, lo pisará
		predicate: mustache.render(qtpred.template, el)
	};

	// inicializo también los tipos numéricos
	const numericTypes = new Set([
		"http://www.w3.org/2001/XMLSchema#decimal",
		"http://www.w3.org/2001/XMLSchema#integer",
		"http://www.w3.org/2001/XMLSchema#double",
		"http://www.w3.org/2001/XMLSchema#float"
	]);

	// no itero si hay límite u offset
	const iterar = el.limit == null && el.offset == null;

	// solouri es para limitar los valores a extraer a uris
	// ya no me puedo fiar sólo de el.targetId != null
	// simplemente sólo admito uris si es un type o un object property
	const solouri = el.proptype == null || el.proptype === "object";

	// hago peticiones con páginas de inputs en secuencia
	while (inputs.length > 0) {
		const loteinputs = inputs.splice(0, pagina);
	
		// ajusto el offset por lote
		aux.offset = el.offset;
		// incluyo subjects para la consulta
		aux.subjects = loteinputs;

		// iteramos mientras no hayamos llegado al límite
		let datos;
		do {
			datos = await sparqlClient.queryEndpoint(endpoint, qtemp.template, aux, null, qinfo);
	
			// incorporo los resultados a inputResults
			for (const row of datos.results.bindings) {
				let miinput = row.s.value;
		
				// reconstruyo miinput según el tipo de dato
				if (row.s.type === "uri")
					miinput = "<" + miinput + ">";
				else if (numericTypes.has(row.s.datatype))
					miinput = Number(miinput);
				else
					miinput = '"' + miinput + '"';
		
				// sólo guardo si es una de las entradas
				if (!inputResults.has(miinput))
					continue;
			
				const value = extractSPARQLValue(row[outvar], solouri);
				if (value != null)
					inputResults.get(miinput).add(value);
			}
	
			// incremento consultas
			nc.numberOfQueries++;
			// pongo el offset
			aux.offset = (aux.offset ?? 0) + aux.limit;		
		} while (iterar && datos.results.bindings.length === aux.limit);
	}
	
	// guardo los resultados y aplico los transforms de salida
	for (const iri of eviris) {
		const iriresults = new Set();
		for (const input of iriInputsMap.get(iri)) {
			if (inputResults.has(input)) {
				for (const result of inputResults.get(input))
					iriresults.add(result);
			}
		}
		let results = [...iriresults];
		// transforms de salida
		for (const transform of el.transforms ?? []) {
			results = results.map(value =>
				transformValue(transform, value, {
					[el.label]: value
				})
			);
		}
		// actualizo la caché
		const ent = cache.get(keypref + iri, getOptions);
		ent[el.label] = results;
	}

	// devuelvo objeto con las consultas hechas y las totales sin cacheo
	return nc;
}



function extractSPARQLValue(val, solouri) {
	if (val == null || val.type === "bnode") // nunca incluyo blank nodes 
		return null;	
	if (val.type === "uri")
		return val.value;
	// si sólo admito uris devuelvo null
	if (solouri)
		return null;
		
	// a partir de aquí los literales
	
	// literal con etiqueta de idioma
	if (val["xml:lang"] != null)
		return { [val["xml:lang"]] : val.value };

	// literales sin datatype
	if (!val.datatype)
		return val.value;

	// fecha
	if (val.datatype === "http://www.w3.org/2001/XMLSchema#dateTime") {
		const d = new Date(val.value);
		return isNaN(d.getTime()) ? val.value : d.toISOString();
	}

	// booleano
	if (val.datatype === "http://www.w3.org/2001/XMLSchema#boolean")
		return ["true", "1"].includes(val.value);

	// números
	const numericTypes = new Set([
		"http://www.w3.org/2001/XMLSchema#decimal",
		"http://www.w3.org/2001/XMLSchema#integer",
		"http://www.w3.org/2001/XMLSchema#double",
		"http://www.w3.org/2001/XMLSchema#float"
	]);
	if (numericTypes.has(val.datatype))
		return Number(val.value);

	// string explícito
	if (val.datatype === "http://www.w3.org/2001/XMLSchema#string")
		return val.value;

	// datatype desconocido:
	// intento convertir a número y, si no puedo, devuelvo el valor textual
	const n = Number(val.value);
	if (!isNaN(n))
		return n;
	return val.value;
}



// nov-26: EXTRACTORS
async function processExtractors(iris, id, ext, api, qinfo) {
	const getOptions = api.config.options?.cache?.resourceSliding == null ? 
		{} : { updateAgeOnGet: api.config.options.cache.resourceSliding };
	const keypref = `${api.config.apiId}|${id}|`;
	
	// obtengo los recursos sin info
	const eviris = [];
	for (const iri of iris) {
		const ent = cache.get(keypref + iri, getOptions);
		// me quedo con las entidades en construcción
		if (ent?.__building)
			eviris.push(iri);
	}
	
	// preparo expresión regular para las iris del recurso
	const ire = new RegExp(ext.iriRegex);
	const rnames = getNamedGroupNames(ire);
	
	//console.log(rnames);
	
	// inicializo un mapa para cada eviri	
	const mapaux = new Map();
	for (const iri of eviris) {
		// compruebo si pasa iriRegex
		const match = iri.match(ire);
		if (!match)
			continue;			
		// preparo un objeto con los valores para rnames
		const objvals = Object.fromEntries(rnames.map(name => [ name, match.groups?.[name] ]));
		// guardo en el mapa		
		mapaux.set(iri, objvals);
	}
	
	// nada que hacer si no hay ningún resource
	if (mapaux.size === 0)
		return { numberOfQueries: 0, allQueries: 0 };
	
	// parámetros de entrada construidos con plantilla a partir de los regex
	if (ext.inputPars) {
		for (const inputPar of ext.inputPars) {
			for (const [iri, objvals] of mapaux.entries())
				objvals[inputPar.parameter] = mustache.render(inputPar.template, objvals, {}, util.RAW_MUSTACHE);
		}
	}
	
	//console.log(mapaux);
	
	// dic-26: la consulta se construye aquí, sin Mustache: identificadores entre comillas
	// y valores validados según su tipo (antes un grupo de la IRI de tipo number se pegaba
	// sin comprobar, lo que permitía inyectar SQL desde la IRI pedida)
	const q = util.quoteSqlIdentifier;
	// las columnas pueden ser rutas a campos de estructuras o listas (p.ej. geometry.coordinates[1] en un GeoJSON)
	const qpath = util.sqlColumnPath;
	const outputCols = ext.output.map(out => {
		const col = `f.${qpath(out.column)}`;
		const expr = out.datatype === "xsd:date" ? `strftime(${col}, '%Y-%m-%d')` : col;
		return `${expr} AS ${q(out.variable)}`;
	});
	const joinParams = ext.inputJoin.map(join => join.parameter);
	const valueRows = [];
	for (const [iri, values] of mapaux) {
		const cells = [];
		let valid = true;
		for (const join of ext.inputJoin) {
			const literal = toSqlLiteral(values[join.parameter], join.type);
			if (literal === undefined) {
				valid = false;
				break;
			}
			cells.push(literal);
		}
		if (!valid) {
			// valor incompatible con el tipo declarado: el recurso se queda sin estos datos
			mapaux.delete(iri);
			continue;
		}
		cells.push(`'${util.escapeSqlString(iri)}'`);
		valueRows.push(`(${cells.join(", ")})`);
	}
	if (valueRows.length === 0)
		return { numberOfQueries: 0, allQueries: 0 };
	const inputCols = [...joinParams.map(par => q(par)), q("iri")].join(", ");
	const joinCondition = ext.inputJoin
		.map(join => `f.${qpath(join.column)} = i.${q(join.parameter)}`)
		.join("\n  AND ");
	const sql = `SELECT DISTINCT i."iri" AS "iri"${outputCols.map(c => `,\n  ${c}`).join("")}
FROM ${q(ext.file)} AS f
JOIN ( VALUES
${valueRows.join(",\n")}
) AS i( ${inputCols} )
ON ${joinCondition}`;
	logger.debug({ reqId: qinfo.quuid, apiId: qinfo.apiId, endpoint: ext.endpoint, query: sql });
	
	// petición a duckdbManager
	const rows = await duckdbManager.executeQuery(qinfo.apiId, ext.endpoint, sql, { alias: ext.file });
	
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
				if (row[outel.variable] != null)
					rowobj[outel.variable] = row[outel.variable];
			}
			// guardo
			objaux[ext.container].push(rowobj);
		}
		else {
			// incluyo los valores
			for (const outel of ext.output) {
				const value = row[outel.variable];
				if (value == null)
					continue;
				if (!objaux[outel.variable])
					objaux[outel.variable] = [];
				objaux[outel.variable].push(value);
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
				if (applyTransform(transform, ent))
					continue;
				if (!controws)
					continue;
				const entityContext = {
					...ent
				};
				delete entityContext[ext.container];
				for (const controw of controws)
					applyTransform(transform, controw, entityContext);
			}
		}
	}

	// actualizo la caché tras recuperar todos los datos
	for (const iri of eviris) {
		const ent = cache.get(keypref + iri, getOptions);
		const objaux = mapaux.get(iri);
		// dic-26: IRIs que no encajan con este extractor (antes, TypeError si el lote era mixto)
		if (!ent || !objaux)
			continue;
		if (!ext.container) {
			// incluyo los labels
			// la conversión a array es por los parámetros de las expresiones regulares
			for (const label of ext.labels) {
				if (objaux[label] != null)
					ent[label] = Array.isArray(objaux[label])? objaux[label] : [objaux[label]];
			}
		}
		else if (ext.container && objaux[ext.container]) {
			ent[ext.container] = [];
			for (const rowobj of objaux[ext.container]) {
				const rowout = {};			
				for (const label of ext.labels) {
					if (rowobj[label] != null)
						rowout[label] = rowobj[label];
					else if (objaux[label] != null)
						rowout[label] = objaux[label];
				}
				if (Object.keys(rowout).length !== 0)
					ent[ext.container].push(rowout);
			}
		}
	}
		
	return { numberOfQueries: 1, allQueries: 1 };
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
// dic-26: literal SQL de una entrada de extractor; undefined si el valor no encaja con el tipo
function toSqlLiteral(value, type) {
	if (value == null)
		return "NULL";
	if (type === "number") {
		const text = String(value).trim();
		if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text) || !Number.isFinite(Number(text)))
			return undefined;
		return String(Number(text));
	}
	return `'${util.escapeSqlString(value)}'`;
}
function applyTransform(transform, target, baseContext = {}) {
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
		? sourceValue.map(value =>
			transformValue(transform, value, {
				...context,
				[source]: value
			})
		)
		: transformValue(transform, sourceValue, context);
	// la asignación se hace al final, por lo que source === variable es seguro.
	target[variable] = result;
	return true;
}
function transformValue(transform, value, context) {
	if (value == null && transform.operation !== "mustache")
		return value;
	switch (transform.operation) {
		case "mustache":
			return mustache.render(transform.template, context, {}, util.RAW_MUSTACHE);
		case "regex":
			return String(value).replace(
				new RegExp(transform.pattern, transform.flags ?? ""),
				transform.replacement
			);
		case "toNumber": {
			if (typeof value === "string" && value.trim() === "")
				return value;
			const result = Number(value);
			if (!Number.isFinite(result))
				throw new Error(
					`Cannot convert "${transform.source}" to number: ` +
					JSON.stringify(value)
				);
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
function getExtendedMel(api, mel) {
	// sept-26: revisado
    const melext = {
        id: mel.id,
        props: [],
        types: [],
        extractors: [],
        joins: []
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
	
	answerQuery,
	getData,
	
	getExtendedMel,
	
	cleanAPICache,
	deleteResourceCache,
	deleteReferencesCache
}