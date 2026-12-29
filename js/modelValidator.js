const dataManager = require('./dataManager');
const mustache = require('mustache');
const queryTemplate = require('./queryTemplate');
const composition = require('./composition');
const safeRegex = require('safe-regex2');
const config = require('./config');
const util = require('./util');
const logger = require('./logger');

const testiri = 'http://prueba.es';
const testiri2 = 'http://prueba2.es';

// nov-25: meto wtks como cadenas de prueba
// may-26: revierto a otras cadenas de prueba
// oct-26: pongo opción "notest" para un elemento del modelo por si se quiere no probar
const testcad = "string"; //"POINT(0 0)";
const testcad2 = "string2"; //"POINT(20 20)";

// VALIDACIÓN DE LAS CONFIGURACIONES DE APIS
async function validateApi(api, qinfo) {
	// me centro en apiconfig, pero me aprovecho del resto de la api
	const apiconfig = api.config;
	// me aseguro de que haya al menos un endpoint definido (el formato asegurado por openApiValidator)
	if (apiconfig.endpoints.length == 0)
		throw new Error("The configuration has NO endpoint");
		
	// compruebo que funcionen los endpoints definidos
	try {
		let promesas = [];
		const epus = [];		
		// pruebo cada endpoint
		for (let i=0; i<apiconfig.endpoints.length; i++) {
			// comprobación de id no repetido
			for (let j=0; j<i; j++) {
				if (apiconfig.endpoints[i].id === apiconfig.endpoints[j].id)
					throw new Error('Duplicate id in endpoints[' + j + '] and endpoints[' + i + ']');
			}
			
			// dic-26 (fase 4): un endpoint REST no se prueba (no hay una petición neutra), pero se
			// comprueban sus cabeceras y, si la API no es de root, que su host esté permitido
			if (apiconfig.endpoints[i].type === "rest") {
				validateRestEndpoint(api, apiconfig.endpoints[i]);
				continue;
			}
			// si es de tipo files o crafts, no hay test
			if (apiconfig.endpoints[i].type === "files" || apiconfig.endpoints[i].type === "crafts")
				continue;
			
			// e incluyo promesa "test"
			// dic-26: con el endpoint de ejecución, que lleva la guardia de red (antes, el de la configuración)
			promesas.push( dataManager.testEndpoint(api.endpointsById[apiconfig.endpoints[i].id], "test", qinfo) );
			// si hay sparqlUpdate preparo configuración y hago peticiones de inserción y borrado de datos de prueba
			if (apiconfig.endpoints[i].sparqlUpdate != null) {
				// cojo endpoint de sparql update normalizado
				const epu = api.endpointsById[`${apiconfig.endpoints[i].id}_update`];
				// preparo la prueba de inserción
				// dic-26 (fase 5, paso 3): en el grafo del endpoint, como las escrituras
				promesas.push( require('./resourceUpdater').testUpdate(epu, true, qinfo) );
				// guardo epu para el borrado y dejar limpio el endpoint
				epus.push(epu);
			}
		}
		// espero a que terminen todas las promesas
		await Promise.all(promesas);
		// promesas de borrado
		promesas = [];
		for (const epu of epus)	// preparo la prueba de borrado
			promesas.push( require('./resourceUpdater').testUpdate(epu, false, qinfo) );
		// espero a que terminen todas las promesas
		await Promise.all(promesas);
	} catch(err) {
		logger.warn('endpoint test failed', { event: 'publish', apiId: qinfo.apiId, error: err.message });
		throw new Error('Some endpoint is not working: ' + err.message);
	}	
	
	// dic-26 (fase 5): ficheros escribibles: columnas, clave, valores del servidor y comprobaciones coherentes
	for (const ep of apiconfig.endpoints.filter(e => e.type === "files")) {
		for (const decl of (ep.files ?? []).filter(f => f.writable === true)) {
			const problems = require('./fileWriter').declarationProblems(decl);
			if (problems.length > 0)
				throw new Error(`Wrong writable file "${decl.alias}" in endpoint "${ep.id}": ${problems.join('; ')}`);
		}
	}

	// dic-26 (fase 3): APIs usadas por los endpoints "crafts": existen, sin ciclos ni cadenas largas;
	// de las remotas se lee su configuración para comprobar elementos y plantillas
	try {
		composition.checkDependencies(apiconfig, api.owner);
	} catch (err) {
		throw new Error(`Wrong "crafts" endpoints: ${err.message}`);
	}
	const remotes = new Map();
	for (const ep of apiconfig.endpoints.filter(e => e.type === "crafts" && e.baseURL != null)) {
		try {
			remotes.set(ep.id, await composition.remoteConfig(api.endpointsById[ep.id]));
		} catch (err) {
			throw new Error(`Wrong "crafts" endpoint "${ep.id}": cannot read the API at ${ep.baseURL} (${err.message})`);
		}
	}
	remoteConfigs.set(api, remotes);

	// preparo un objeto para consultas de comprobación
	const objr = { api }; // me quedo con la api
		
	// compruebo que cada elemento del modelo sea correcto (el formato asegurado por openApiValidator)
	for (const [i, mel] of apiconfig.model.entries()) {
		// comprobación de id no repetido
		for (let j=0; j<i; j++) {
			if (mel.id === apiconfig.model[j].id)
				throw new Error(`Duplicate id "${mel.id}" in model[${j}] and model[${i}]`);
		}
				
		// 2021-11-05 incluyo soporte a herencias
		// compruebo las herencias de mel
		if (mel.extends != null) {
			// array con todos los elementos heredados
			const melextids = [];
			let melaux = mel; // inicializo con el mel inicial
			do {
				// compruebo si hay ciclo (funcionará incluso si hay un extends sobre sí mismo)
				if (melextids.includes(melaux.id)) // ciclo, aviso en el throw
					throw new Error(`Cycle in the model! Check extends from element "${mel.id}"`);
				// no hay ciclo, incluimos en el array
				melextids.push( melaux.id );
				// si hay extends comprobamos existencia
				if (melaux.extends != null) {
					const melauxext = apiconfig.model.find(el => el.id === melaux.extends);
					if (melauxext == null)
						throw new Error(`Wrong extends value in element "${melaux.id}" of the model`);
					// existe, actualizamos melaux
					melaux = melauxext;	
				}			
			} while (melaux.extends != null);
		}
				
		// obtengo melext a partir de las herencias
		const melext = dataManager.getExtendedMel(api, mel);
		
		// dic-26: validación de extractores y de las expresiones regulares (fase 0)
		validateExtractors(api, mel, i);
		validateRegexes(mel, i);
		// dic-26 (fase 5): un elemento con "write" necesita una correspondencia invertible con su fichero
		if (mel.write != null && require('./sparqlResources').isSparqlWritable(mel)) {
			// dic-26 (fase 5, paso 3): un elemento SPARQL con "write": dueño, fechas y la misma política
			const problems = [ ...require('./sparqlResources').policyProblems(api, mel),
				...require('./writeAuth').policyProblems(mel, null, [], config.issuers, { api, sparql: true }) ];
			if (problems.length > 0)
				throw new Error(`Wrong "write" in model[${i}] (${mel.id}): ${problems.join('; ')}`);
		}
		else if (mel.write != null) {
			const problems = require('./fileResources').mappingProblems(api, mel);
			if (problems.length > 0)
				throw new Error(`Wrong "write" in model[${i}]: ${problems.join('; ')}`);
			// dic-26 (fase 5, paso 2): emisor, reglas y roles
			const source = mel.extractors[0].source;
			const files = api.config.endpoints.find(ep => ep.id === source.endpoint)?.files ?? [];
			const decl = files.find(f => f.alias === source.file) ?? null;
			const policy = require('./writeAuth').policyProblems(mel, decl, files, config.issuers, { api });
			if (policy.length > 0)
				throw new Error(`Wrong "write" in model[${i}] (${mel.id}): ${policy.join('; ')}`);
		}
		// dic-26 (fase 3): elemento delegado y etiquetas que vienen de otras APIs
		validateComposition(api, mel, i, melext);
		
		
		// combino todos los sublabels (2021-11-05 lo hago con melext)
		// comprobación de labels no repetidas
		// comprobación de no existencia de label "iri"
		const sublabels = [
			...melext.props.map(el => el.label),
			...melext.types.map(el => el.label),
			...melext.joins.map(el => el.label)
		];
		const seen = new Set();
		for (const evlab of sublabels) {
			if (seen.has(evlab))
				throw new Error(`Duplicate label "${evlab}" in model[${i}] (${mel.id})`);
			if (evlab === "iri")
				throw new Error(`Wrong label name in model[${i}] (${mel.id}). "iri" is forbidden for a label name`);
			seen.add(evlab);
		}
		
		// comprobación de endpoint existente
		// comprobación de targetId válido
		// comprobación de bindings alternativos
		for (const [collectionName, collection] of [
			["props", mel.props ?? []],
			["types", mel.types ?? []],
			["joins", mel.joins ?? []]
		]) {
			for (const [idx, item] of collection.entries()) {
				// comprobación de endpoint existente
				//if (!apiconfig.endpoints.some(el => el.id === item.endpoint)) {
				if (!api.endpointsById[item.endpoint]) {
					throw new Error(
						`Wrong "endpoint" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label})`
					);
				}
				// dic-26 (fase 3): types, props y joins son consultas SPARQL
				if (["files", "crafts", "rest"].includes(api.endpointsById[item.endpoint].type)) {
					throw new Error(
						`Wrong "endpoint" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label}): it must be a "sparql" endpoint`
					);
				}
				
				/* desactivo: con las transformaciones tiene sentido que haya targetId y embed
				// comprobaciones datatype
				if (item.proptype != null && item.proptype === "datatype") {
					if (item.targetId != null) {
						throw new Error(
							`Forbidden "targetId" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label})`+
							` => "targetId" is not allowed for datatype properties`
						);
					}
					if (item.embed != null) {
						throw new Error(
							`Forbidden "embed" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label})` +
							` => "embed" is not allowed for datatype properties`
						);
					}
				}*/			

				// comprobación de targetId válido
				if (item.targetId != null && !api.modelById[item.targetId]) {
						//!apiconfig.model.some(el => el.id === item.targetId)) {
					throw new Error(
						`Wrong "targetId" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label})` +
						` => "${item.targetId}" does not exist in the model`
					);
				}

				// comprobación de targetId existente en caso de embed
				if (item.embed && item.targetId == null) {
					throw new Error(
						`Use of "embed" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label}), but missing "targetId"`
					);
				}

				// comprobación de bindings alternativos
				if (item.altResult != null && item.altVariable == null) {
					throw new Error(
						`Use of "altResult" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label}), but missing "altVariable"`
						//`Missing "altVariable" in model[${i}].${collectionName}[${idx}]`
					);
				}
				if (item.altResult == null && item.altVariable != null) {
					throw new Error(
						`Use of "altVariable" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label}), but missing "altResult"`
						//`Missing altResult in model[${i}].${collectionName}[${idx}]`
					);
				}
				if (item.altResult != null &&
					item.altVariable != null &&
					!item.altResult.includes(`?${item.altVariable}`)
				) {
					throw new Error(
						`Wrong construction of "altResult" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label})` +
						` => "altVariable" has to be returned`
					);
				}
				
				// comprobaciones adicionales joins
				// source sólo puede ser "iri" o un subelemento en types o props (nunca en joins)
				if (item.source != null && item.source != "iri") {
					if ( ![ ...melext.types, ...melext.props ].find(subel => subel.label === item.source)) {
					throw new Error(
						`Wrong "source" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label})` +
							` => subelement "${item.source}" does not exist in "${mel.id}"`
						);
					}
				}
				// validez inputRegex
				if (item.inputRegex != null) {
					try {
						new RegExp(item.inputRegex);
					}
					catch (err) {
						throw new Error(`Wrong "inputRegex" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label})` +
							` => use a valid regular expression"`
							);
					}
				}
				// validez inputRegexGroup
				if (item.inputRegexGroup != null && item.inputRegexGroup < 1) {
					throw new Error(`Wrong "inputRegexGroup" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label})` +
						` => it must be a positive integer (> 0)"`);
					
				}
				// validez inputTransform
				if (item.inputTransform != null) {
					try {
						mustache.render(item.inputTransform, { input: testcad });
					}
					catch (err) {
						throw new Error(`Wrong "inputTransform" in model[${i}].${collectionName}[${idx}] (${mel.id}.${item.label})` +
							` => use a valid Mustache template"`
							);
					}
				}
				// NOTA: sólo se probarán los joins con source "iri" por falta de datos en source			
			}
		}
		
		// comprobación de ausencia de ciclos
		checkCycles(api, mel);
		
		// oct-26: nuevo, por si no quiero comprobar algún elemento del modelo
		if (mel.notest === true)
			continue;
		
		// comprobación de restricciones con consulta de prueba
		objr.id = mel.id;
		objr.iris = [ testiri ];
		try {
			await dataManager.getData(objr, qinfo);
		} catch(err) {
			
			// fallo en la consulta, casi seguro por las restricciones
			throw new Error(`Error testing the configuration of model[${i}] (${mel.id}). Please check your model, particularly the syntax of included restrictions. This is the message returned from the endpoint: ${err.message}`);
		}
	}	
	
	// dic-26 (fase 4): sintaxis del SQL de los extractores REST
	await checkRestExtractorsSql(api);

	// comprobaciones de las plantillas de consultas
	for (const [i, qt] of apiconfig.queryTemplates.entries()) {	
		// comprobación de id no repetido
		for (let j=0; j<i; j++) {
			if (qt.id === apiconfig.queryTemplates[j].id)
				throw new Error(`Duplicate id "${qt.id}" in queryTemplates[${j}] and queryTemplates[${i}]`);
		}
	
		// comprobación de endpoint existente (las plantillas con "calls" no tienen)
		const ep = api.endpointsById[qt.endpoint];
		if (ep == null && qt.calls == null)
			throw new Error(`Wrong endpoint in queryTemplates[${i}].endpoint`);
		// dic-26 (fase 2): restricciones coherentes en los parámetros
		checkParameters(qt, i);

		// dic-26 (fase 3): plantilla que llama a plantillas de otras APIs
		if (qt.calls != null) {
			validateCalls(api, qt, i);
			continue;
		}
		if (ep.type === "crafts")
			throw new Error(`Wrong queryTemplates[${i}] (${qt.id}): a "crafts" endpoint is used with "calls"`);
		// dic-26 (fase 4): "request" sólo en las plantillas de un endpoint REST, y ahí es obligatorio
		if (ep.type === "rest") {
			if (qt.request == null)
				throw new Error(`Missing "request" in queryTemplates[${i}] (${qt.id}): a "rest" endpoint needs it`);
			checkRequest(qt.request, new Set(qt.parameters.map(par => par.label)), `queryTemplates[${i}] (${qt.id})`, "a parameter of the template");
			// dic-26: sin variables, las filas saldrían vacías (la respuesta son resultados SPARQL con esas variables)
			if (qt.variables.length === 0)
				throw new Error(`Missing "variables" in queryTemplates[${i}] (${qt.id}): REST templates need at least one typed variable`);
			for (const [j, variable] of qt.variables.entries()) {
				if (variable.type == null)
					throw new Error(`Missing "type" in queryTemplates[${i}].variables[${j}] (${qt.id}): REST templates need typed variables`);
			}
			checkTemplate(qt, i, "files");
			await checkSqlTemplate(qt, i);
			continue;
		}
		if (qt.request != null)
			throw new Error(`Wrong queryTemplates[${i}] (${qt.id}): "request" is only for "rest" endpoints`);

		// dic-26: plantilla (SPARQL o SQL) bien formada: huecos y secciones de parámetros declarados,
		// ningún hueco dentro de un literal y, en SPARQL, IRIs sin "<" y ">" alrededor
		checkTemplate(qt, i, ep.type === "files" ? "files" : "sparql");

		// dic-26 (fase 2): plantillas SQL sobre ficheros: sintaxis de una sola sentencia SELECT
		// (sin ejecutarla: los ficheros pueden subirse después)
		if (ep.type === "files") {
			if (qt.variables.length === 0)
				throw new Error(`Missing "variables" in queryTemplates[${i}] (${qt.id}): file templates need at least one typed variable`);
			for (const [j, variable] of qt.variables.entries()) {
				if (variable.type == null)
					throw new Error(`Missing "type" in queryTemplates[${i}].variables[${j}] (${qt.id}): file templates need typed variables`);
			}
			await checkSqlTemplate(qt, i);
			continue;
		}
		if (qt.define != null && typeof qt.define !== "string")
			throw new Error(`Wrong "define" in queryTemplates[${i}] (${qt.id})`);
		
		
		// sept-26: nuevo, por si no quiero comprobar alguna plantilla
		if (qt.notest === true)
			continue;
	
		// preparo consultas de prueba con todos los parámetros y con sólo los obligatorios
		// dic-26 (fase 2): con valores que respetan las restricciones de cada parámetro
		const qobjtodos = {};
		const qobjobli = {};
		let testable = true;
		for (const par of qt.parameters) {
			const value = testValue(par);
			if (value === undefined) {
				testable = false;
				break;
			}
			qobjtodos[par.label] = value;
			if (!isOptional(par))
				qobjobli[par.label] = value;
		}
		if (!testable) {
			logger.warn('template not tested: no test value satisfies the "pattern" of a parameter', { event: 'publish', apiId: qinfo.apiId, template: qt.id });
			continue;
		}
		try {
			validateQuery(qt, qobjtodos);
			validateQuery(qt, qobjobli);
		} catch (err) {
			throw new Error(`Error testing queryTemplates[${i}] (${qt.id}): ${err.message}`);
		}
		
		// lanzo consulta qobjtodos
		let qresp;
		try {
			qresp = await dataManager.answerQuery(api, qt, qobjtodos, qinfo);
		} catch(err) {
			// fallo en la consulta
			throw new Error(`Error testing queryTemplates[${i}] (${qt.id}). Please check the syntax of this template. This is the message returned from the endpoint: ${err.message}`);
		}
		// compruebo que estén las variables definidas
		for (const [j, variable] of qt.variables.entries()) {
		    if (!qresp.data.head.vars.includes(variable.label)) {
        		throw new Error(
    		        `Variable queryTemplates[${i}].variables[${j}] is not defined in the template (${qt.id})`
	        	);
		    }
		}
		
		// lanzo consulta qobjobli (para comprobar que funciona bien la opcionalidad)
		try {
			await dataManager.answerQuery(api, qt, qobjobli, qinfo);
		} catch(err) {
			// fallo en la consulta
			throw new Error(`Error testing queryTemplates[${i}] (${qt.id}). Please check the syntax of this template. This is the message returned from the endpoint: ${err.message}`);
		}
	}
	
	// dic-26: filas de nodos en blanco (rows) e IRIs de las filas (rowIri)
	const warnings = checkRows(api);
	// dic-26: JSON-LD de los recursos: términos bien formados; las etiquetas que se omiten, como avisos
	try {
		warnings.push(...require('./jsonld').validate(api));
	} catch (err) {
		throw new Error(err.message);
	}
	for (const warning of warnings)
		logger.warn(warning, { event: 'publish', apiId: qinfo.apiId });
	return { warnings };
}

function checkCycles(api, mel) {
	// 2011-11-05 rehecho para que funcione con herencias
    const evaluados = new Set();
    const pendientes = [mel];
    while (pendientes.length > 0) {
        // quito primer elemento pendiente
        const evel = pendientes.shift();
        const evelext = dataManager.getExtendedMel(api, evel);

        // sólo sigo si no lo evalué antes
        if (!evaluados.has(evel)) {
            // obtengo targets de evelext y los incluyo en pendientes
            // dic-26: todos los embebidos (props, types, joins y targets de extractores), no sólo props
            const embedded = [
                ...evelext.props,
                ...evelext.types,
                ...evelext.joins,
                ...evelext.extractors.flatMap(ext => ext.targets ?? []),
                ...evelext.targets
            ];
            for (const prop of embedded) {
                if (prop.embed && prop.targetId != null) {
                    const tmel = api.modelById[prop.targetId];
                    if (tmel) {
                        // compruebo si hay ciclo
                        if (tmel === mel) {
                            throw new Error(
                                `Cycle in the model! Check props from element "${mel.id}" to "${evel.id}" and back to "${mel.id}"`
                            );
                        }
                        // incluyo tmel en pendientes (si no lo estaba ya)
                        if (!pendientes.includes(tmel))
                            pendientes.push(tmel);
                    }
                }
            }
            // incluyo evel en evaluados
            evaluados.add(evel);
        }
    }
}


// VALIDACIÓN DE RECURSO
function validateResource(iri, objr, mel, api, source) {
    // validación de la iri del recurso
    if (objr.iri == null)
        throw new Error(`Resource data has NO iri at ${source}`);
    if (objr.iri !== iri) 
        throw new Error(`Resource data has a wrong iri at ${source}`);
    if (!util.isValidIri(iri, config.maxIriLength))
        throw new Error(`The "iri" is not well-formatted at ${source}`);

    // 2021-11-05 trabajo aquí con melext para manejar bien las herencias
    const melext = dataManager.getExtendedMel(api, mel);

    // validación de las keys del recurso
    const sublabels = [
        ...melext.props.map(el => el.label),
        ...melext.types.map(el => el.label),
        "iri"
    ];
    for (const key of Object.keys(objr)) {
        if (!sublabels.includes(key)) {
            throw new Error(
                `Key "${key}" in resource data (${source}) does not exist in the API model`
            );
        }
    }

    // la clave ahora es mirar si hay targetId (resultando en una IRI sin embed o un objeto con embed)
    // y cuidado con los datatypes, que podrían ser objetos en algunos casos

    // validación de types y props
    for (const collection of [melext.types, melext.props]) {
        for (const item of collection) {
            if (objr[item.label] == null)
                continue;

			// existe en objr...
			
			// comprobación de ítem no actualizable. No permito:
			// 1) property path (que no sea un simple ^)	
			// 2) no vale property path inversa ^ con datatype
			// 3) tampoco vale altResult
			// pero permito restricciones (que no se van a procesar al actualizar)
			// 1) property path: sólo valen <iri> y ^iri
			if (item.propexpr && !item.propexpr.match(/^(\^)?<([^>]+)>$/)) {
                throw new Error(
                    `Resource data at ${source}.${item.label} cannot be written due to property paths in "propexpr"`
                );
            }
			// 2) no vale property path inversa ^ con datatype
			if (item.proptype === "datatype" && item.propexpr?.startsWith("^")) {
				throw new Error(
                    `Resource data at ${source}.${item.label} cannot be written due to the inverse property path in "propexpr"`
                );
			}
			
			// 3) tampoco vale altResult
			if (item.altResult) {
                throw new Error(
                    `Resource data at ${source}.${item.label} cannot be written due to "altResult"`
                );
            }
			// 4) dic-26: ni las filas de nodos en blanco ("rows"), que son de sólo lectura
			if (item.rows != null)
				throw new Error(`Resource data at ${source}.${item.label} cannot be written: its rows of blank nodes are read-only`);
			
			// validación de endpoint con soporte a SPARQL update
            const ep = api.endpointsById[item.endpoint];
            if (ep.sparqlUpdate == null) {
                throw new Error(
                    `Updating resource data at ${source}.${item.label} requires SPARQL Update support at endpoint ${ep.id}`
                );
            }
            
            // formateo como array si hace falta
            const valores = Array.isArray(objr[item.label])
                ? objr[item.label]
                : [objr[item.label]];
			// comprobación de cada uno de los valores
            for (const [j, valor] of valores.entries()) {
            	// valor nunca puede ser un array
                if (Array.isArray(valor)) {
                    throw new Error(
                        `Bad format of resource data at ${source}.${item.label}[${j}]`
                    );
                }                
                
                // si no hay targetId, el valor puede ser una IRI o un literal, pero NO un objeto embebido
                if (item.targetId == null) {
                	// para types y object properties sólo puede ser una IRI
                	// (ya que no hay objetos embebidos ni altResult)
                	if (item.proptype == null || item.proptype === "object") {
						if (!util.isValidIri(valor, config.maxIriLength)) {
							throw new Error(
								`Bad format of resource data at ${source}.${item.label}[${j}]: invalid IRI`
							);
						}
						continue;
                	}
                	
                	// caso literal
                	if (typeof valor === "object" && valor != null) {
						// el literal podría ser un objeto con una clave y de valor un literal
						if (Object.keys(valor).length === 1) {
							const key = Object.keys(valor)[0];
							if (typeof valor[key] !== "object")
								continue;
						}
						throw new Error(
							`Bad format of resource data at ${source}.${item.label}[${j}]`
						);
					}
					continue;
                }
                
                
                // hay targetId                
                
                // el valor sólo puede ser una IRI o un objeto embebido
                if (typeof valor !== "object" || valor === null) {
                    if (!util.isValidIri(valor, config.maxIriLength)) {
                        throw new Error(
                            `Bad format of resource data at ${source}.${item.label}[${j}]: invalid IRI`
                        );
                    }
                    continue;
                }
                // es un objeto, compruebo que esté bien
				// 2021-mar permito embeber un recurso en un reemplazo
				// tiene que estar embebido en el modelo
				// hago comprobación del objeto embebido (llamada recursiva)
                const evel = api.modelById[item.targetId];
                if (!evel) {
                    throw new Error(
                        `Bad format of resource data at ${source}.${item.label}[${j}]. Cannot embed an object for this API model element`
                    );
                }
                validateResource(
                    valor.iri,
                    valor,
                    evel,
                    api,
                    `${source}.${item.label}[${j}]`
                );
            }
        }
    }
}



// VALIDACIÓN DE PATCH
function validatePatch(patch, mel, api) {
    // 2021-11-05 trabajo aquí con melext para manejar bien las herencias
	const melext = dataManager.getExtendedMel(api, mel);

	// patch siempre es un array (asegurado por el valor de OpenAPI)
	// itero por cada elemento del patch
	for (let i=0; i<patch.length; i++) {
		const pe = patch[i];
		
		// validación de la operación del patch (ya comprobado por el validador OpenAPI)
		//if (!["add", "replace", "remove"].includes(pe.op))
		//	throw new Error('Unknown operation "' + pe.op + '" in patch[' + i + ']');
		
		// validación de existencia del value (peticiones add y replace)
		if (pe.value == null && pe.op !== "remove")
			throw new Error('Missing value in patch[' + i +']');
		if (pe.value != null && pe.op === "remove")
			throw new Error('Bad format of patch[' + i +']. Remove operations do not have value');
		
		// validación del path: tendrá la forma "/key" o "/key/{ind}" donde "ind" será un entero o "-"
		if (typeof pe.path !== "string")
			throw new Error('Missing path in patch[' + i + ']');
		let tokens = pe.path.split("/");
		// el path debe comenzar por "/"
		if (tokens.length === 1 || tokens[0] !== "")
			throw new Error('Wrong path in patch[' + i +']. Path must begin by "/"');
		// no permito paths con más de tres tokens (y el primer token será "")
		if (tokens.length > 3)
			throw new Error('Wrong path in patch[' + i +']. Only paths with 1 or 2 tokens are valid');
		
		// obtengo la key (a comprobar con mel) y el índice ind (si existe)
		// hay que hacer el escapado de "~" y "/"
		const key = tokens[1].replace(/~1/g, '/').replace(/~0/g, '~');
		const ind = tokens[2] == null? 
			null : tokens[2].replace(/~1/g, '/').replace(/~0/g, '~'); // cuidado, ind es una cadena
		
		// obtengo el subelemento al que aplica key
		const subel = melext.types.find(el => el.label === key) ??
			melext.props.find(el => el.label === key);
		
		// si no existe en el modelo...
		if (subel == null) {
			throw new Error('Wrong path in patch[' + i +']. The element with id "' + mel.id 
				+ '" in the API does not have a member with key "' + key + '"');
		}
		
		// comprobación de subel no actualizable. No permito:
		// 1) property path (que no sea un simple ^)	
		// 2) no vale property path inversa ^ con datatype
		// 3) tampoco vale altResult
		// pero permito restricciones (que no se van a procesar al actualizar)
		// 1) property path: sólo valen <iri> y ^iri
		if (subel.propexpr && !subel.propexpr.match(/^(\^)?<([^>]+)>$/)) {
			throw new Error(
				`Wrong path in patch[${i}]. The member "${key}" of element "${mel.id}" in the API cannot be written due to property paths in "propexpr"`
			);
		}
		// 2) no vale property path inversa ^ con datatype
		if (subel.proptype === "datatype" && subel.propexpr?.startsWith("^")) {
			throw new Error(
				`Wrong path in patch[${i}]. The member "${key}" of element "${mel.id}" in the API cannot be written due to the inverse property path in "propexpr"`
			);
		}
		
		// 3) tampoco vale altResult
		if (subel.altResult) {
			throw new Error(
				`Wrong path in patch[${i}]. The member "${key}" of element "${mel.id}" in the API cannot be written due to "altResult"`
			);
		}
		// dic-26: ni las filas de nodos en blanco ("rows")
		if (subel.rows != null)
			throw new Error(`Wrong path in patch[${i}]. The member "${key}" of element "${mel.id}" in the API cannot be written: its rows of blank nodes are read-only`);
		
		// validamos que soporte sparql update
		const ep = api.endpointsById[subel.endpoint];
		if (ep.sparqlUpdate == null)
			throw new Error('Resource not updatable. Updating resource data at ' 
				+ mel.id + "." + key + ' requires SPARQL Update support at endpoint ' + ep.id);
		
		// validamos que el índice esté bien
		if (ind != null) {
			if (ind === '-') {// sólo válido en peticiones add
				if (pe.op !== "add") 
					throw new Error('Wrong path in patch[' + i +']. "-" is only valid in add operations');
			} else {
				// ind debe ser un entero no negativo
				if (!/^\d+$/.test(ind))
					throw new Error('Wrong path in patch[' + i +']. "' + ind + '" has to be a nonnegative integer');	
			}
		}		
		
		// validación del value
		if (pe.value != null) {
			// formateo como array si hace falta
			let valores = pe.value;
			if (!Array.isArray(valores)) // convierto en array
				valores = [pe.value];			
			// si hay índice no puede haber varios valores
			if (ind != null && valores.length > 1)
				throw new Error('Bad format of value at patch[' + i +']. It cannot be an array');
			// analizo cada valor según el tipo de subelemento
			for (let j=0; j<valores.length; j++) {
				const valor = valores[j];
				// valor no puede ser null
				if (valor == null)
					throw new Error('Bad format of value[' + j + '] at patch[' + i + ']');
				// valor no puede ser un array a su vez
				if (Array.isArray(valor))
					throw new Error('Bad format of value[' + j + '] at patch[' + i +']');
				// validación por tipo de subelemento
				if (subel.proptype === "datatype") {
					if (typeof valor === 'object') {
						// el literal podría ser un objeto con una clave y de valor un literal
						const keys = Object.keys(valor);
						if (keys.length === 1) {
							const mikey = keys[0];
							if (typeof valor[mikey] !== 'object')
								continue; // válido
						}			
						throw new Error('Bad format of value[' + j + '] at patch[' + i +']');
					}
				}
				else { // type o object prop
					// cada valor sólo puede ser una IRI o un objeto si está embebido
					if (typeof valor !== 'object') {
						if (!util.isValidIri(valor, config.maxIriLength))
							throw new Error('Bad format of value[' + j + '] at patch[' + i +']: invalid IRI');
					}
					else { // es un objeto, compruebo que esté bien
						// 2021-mar permito embeber un recurso en una actualización
						// tiene que estar embebido en el modelo
						// hago comprobación del objeto embebido (llamada recursiva)
						const evmel = api.modelById[subel.targetId];
						if (evmel == null)
							throw new Error('Bad format of value[' + j + '] at patch[' + i +']. Cannot embed an object for this API model element');
						const newsource = "value[" + j + "]";
						try {
							validateResource(valor.iri, valor, evmel, api, newsource);
						} catch(err) {
							throw new Error('Bad format of value[' + j + '] at patch[' + i +']: ' + err.message);
						}						
					}				
				}	
			}		
		}
	}
}


// VALIDACIÓN DE LAS CONSULTAS PARAMETRIZADAS
// dic-26: los valores se convierten a su tipo y se comprueban sus restricciones; el escapado lo hace
// queryTemplate al poner cada valor en su hueco ({{x}}): término SPARQL completo o parámetro SQL enlazado
// valor de la petición convertido a su tipo (sin escapar)
function parseParameterValue(valor, tipo) {
	switch (tipo) {
		case "iri":
			if (!util.isValidIri(valor, config.maxIriLength))
				throw new Error("Invalid IRI");
			return valor;
		case "string":
			if (typeof valor !== "string")
				throw new Error("Invalid type");
			return valor;
		case "integer": {
			const n = Number(valor);
			if (typeof valor === "string" && valor.trim() === "" || !Number.isSafeInteger(n))
				throw new Error("Invalid type");
			return n;
		}
		case "number": {
			const n = Number(valor);
			if (typeof valor === "string" && valor.trim() === "" || !Number.isFinite(n))
				throw new Error("Invalid type");
			return n;
		}
		case "boolean": {
			if (typeof valor === "boolean")
				return valor;
			const b = String(valor).trim().toLowerCase();
			if (b !== "true" && b !== "false")
				throw new Error("Invalid type");
			return b === "true";
		}
		default:
			throw new Error("Unknown type");
	}
}
function checkConstraints(par, valor) {
	if (par.enum != null && !par.enum.some(allowed => allowed === valor))
		throw new Error(`not one of the allowed values (${par.enum.join(", ")})`);
	if (typeof valor === "number") {
		if (par.min != null && valor < par.min)
			throw new Error(`lower than ${par.min}`);
		if (par.max != null && valor > par.max)
			throw new Error(`greater than ${par.max}`);
	}
	if (par.pattern != null && typeof valor === "string" && !compiledPattern(par.pattern).test(valor))
		throw new Error(`does not match the pattern ${par.pattern}`);
}
const patterns = new Map();
function compiledPattern(pattern) {
	let re = patterns.get(pattern);
	if (re == null) {
		re = new RegExp(pattern, "u");
		patterns.set(pattern, re);
	}
	return re;
}
const isOptional = par => par.optional === true || par.default !== undefined;

// dic-26 (fase 2): valores convertidos, restricciones (enum, min, max, pattern, maxItems) y valores por
// defecto; modifica objpars con los valores listos para la plantilla (iguales para SPARQL y SQL)
function validateQuery(qtemp, objpars) {
	for (const par of qtemp.parameters) {
		const esArray = par.type.endsWith('[]');
		const tipo = esArray ? par.type.slice(0, -2) : par.type;
		let valor = objpars[par.label];
		if (valor == null) {
			if (par.default === undefined) {
				if (!isOptional(par))
					throw new Error('The query template "' + qtemp.id +
						'" requires query parameter "' + par.label + '"');
				continue;
			}
			valor = par.default;
		}
		if (!esArray && Array.isArray(valor))
			throw new Error('The value of parameter "' + par.label + '" is not of type "' + par.type + '"');
		const valores = esArray ? (Array.isArray(valor) ? valor : [valor]) : [valor];
		if (esArray && par.maxItems != null && valores.length > par.maxItems)
			throw new Error(`The value of parameter "${par.label}" has more than ${par.maxItems} items`);
		const salida = valores.map(v => {
			let parsed;
			try {
				parsed = parseParameterValue(v, tipo);
			} catch (error) {
				throw new Error('The value of parameter "' + par.label + '" is not a valid "' + par.type + '"');
			}
			try {
				checkConstraints(par, parsed);
			} catch (error) {
				throw new Error(`The value of parameter "${par.label}" is ${error.message}`);
			}
			return parsed;
		});
		objpars[par.label] = esArray ? salida : salida[0];
	}
}

// coherencia de las restricciones declaradas
function checkParameters(qt, i) {
	const labels = new Set();
	for (const [j, par] of qt.parameters.entries()) {
		const where = `queryTemplates[${i}].parameters[${j}] (${qt.id}.${par.label})`;
		if (labels.has(par.label))
			throw new Error(`Duplicate parameter in ${where}`);
		labels.add(par.label);
		const tipo = par.type.replace("[]", "");
		if ((par.min != null || par.max != null) && tipo !== "integer" && tipo !== "number")
			throw new Error(`Wrong ${where}: "min" and "max" are only for numbers`);
		if (par.maxItems != null && !par.type.endsWith("[]"))
			throw new Error(`Wrong ${where}: "maxItems" is only for arrays`);
		if (par.pattern != null) {
			if (tipo !== "string" && tipo !== "iri")
				throw new Error(`Wrong ${where}: "pattern" is only for strings and IRIs`);
			checkRegex(par.pattern, "u", `${where}.pattern`);
		}
		if (par.default !== undefined) {
			try {
				validateQuery({ id: qt.id, parameters: [par] }, { [par.label]: par.default });
			} catch (err) {
				throw new Error(`Wrong "default" in ${where}: ${err.message}`);
			}
		}
	}
}

// valor de prueba que cumple las restricciones (undefined si no se encuentra)
function testValue(par) {
	const esArray = par.type.endsWith("[]");
	const tipo = par.type.replace("[]", "");
	let value;
	if (par.default !== undefined)
		return par.default;
	if (par.enum != null)
		value = par.enum[0];
	else switch (tipo) {
		case "iri":
			value = testiri;
			break;
		case "string":
			value = testcad;
			break;
		case "boolean":
			value = true;
			break;
		default: {
			let n = 1;
			if (par.min != null && n < par.min)
				n = par.min;
			if (par.max != null && n > par.max)
				n = par.max;
			value = n;
		}
	}
	if (par.pattern != null && typeof value === "string" && !compiledPattern(par.pattern).test(value))
		return undefined;
	return esArray ? [value] : value;
}

// valores de prueba de una plantilla: con todos los parámetros y sólo con los obligatorios
function templateTestValues(qt) {
	const all = {};
	const required = {};
	for (const par of qt.parameters) {
		const esArray = par.type.endsWith("[]");
		const tipo = par.type.replace("[]", "");
		const fallback = tipo === "iri" ? testiri : tipo === "string" ? testcad : tipo === "boolean" ? true : 1;
		all[par.label] = testValue(par) ?? (esArray ? [fallback] : fallback);
		if (!isOptional(par))
			required[par.label] = all[par.label];
	}
	return [all, required];
}

// dic-26: plantilla bien formada (igual para SPARQL y SQL): se comprueba la sintaxis y se genera la
// consulta con valores de prueba, con todos los parámetros y sólo con los obligatorios
function checkTemplate(qt, i, target) {
	const where = `queryTemplates[${i}] (${qt.id})`;
	const labels = new Set(qt.parameters.map(par => par.label));
	try {
		for (const name of queryTemplate.names(qt.template)) {
			if (!labels.has(name))
				throw new Error(`"${name}" is not a parameter of the template`);
		}
		for (const values of templateTestValues(qt)) {
			if (target === "files")
				queryTemplate.toSql(qt, values);
			else
				queryTemplate.toSparql(qt, values);
		}
	} catch (err) {
		throw new Error(`Wrong template in ${where}: ${err.message}`);
	}
}

// plantilla SQL: sintaxis de una sola sentencia SELECT
async function checkSqlTemplate(qt, i) {
	const duckdbManager = require('./duckdbManager');
	const where = `queryTemplates[${i}] (${qt.id})`;
	for (const values of templateTestValues(qt)) {
		const { sql } = queryTemplate.toSql(qt, values);
		try {
			await duckdbManager.checkSql(sql);
		} catch (err) {
			throw new Error(`Wrong SQL in ${where}: ${err.message}`);
		}
	}
}


// dic-26: FILAS DE NODOS EN BLANCO (props con "rows") E IRIS DE LAS FILAS (rowIri); devuelve los avisos
// - rows: sólo en props con proptype "object", sin lo que no tiene sentido en una fila (altResult, transforms, limit,
//   offset, targetId, embed, writeonly, datatype); campos con nombres distintos (y no "iri"), targetId existente y
//   embed con targetId
// - rowIri: sólo en un container (o una prop con rows), con una plantilla que use nombres que existen; avisa si la IRI
//   no depende de toda la clave primaria del fichero (dos filas podrían tener la misma)
function checkRows(api) {
	const rowIri = require('./rowIri');
	const warnings = [];
	const checkRowIri = (spec, allowed, where) => {
		if (typeof spec !== 'string')
			return;
		let names;
		try {
			names = rowIri.templateNames(spec);
		} catch (err) {
			throw new Error(`Wrong "rowIri" in ${where}: ${err.message}`);
		}
		for (const name of names)
			if (!allowed.has(name))
				throw new Error(`Wrong "rowIri" in ${where}: "${name}" is not a field of the rows, a named group, an input or "iri"`);
	};
	for (const [i, mel] of api.config.model.entries()) {
		// las variables propias de CRAFTS en las consultas (?crafts_label, ?crafts_f0...) no pueden ir en las restricciones
		for (const key of ['types', 'props', 'joins'])
			for (const [k, item] of (mel[key] ?? []).entries())
				for (const restriction of item.restrictions ?? [])
					if (/[?$]crafts_/i.test(restriction))
						throw new Error(`Wrong restriction in model[${i}].${key}[${k}] (${mel.id}.${item.label}): variables that start with "crafts_" are reserved by CRAFTS`);
		for (const [k, prop] of (mel.props ?? []).entries()) {
			const where = `model[${i}].props[${k}] (${mel.id}.${prop.label})`;
			if (prop.rows == null) {
				if (prop.rowIri != null)
					throw new Error(`Wrong "rowIri" in ${where}: it is only for properties with "rows"`);
				continue;
			}
			if (prop.proptype !== 'object')
				throw new Error(`Wrong "rows" in ${where}: the property must have proptype "object" (its values are blank nodes)`);
			for (const key of ['altResult', 'transforms', 'limit', 'offset', 'targetId', 'embed', 'writeonly', 'datatype'])
				if (prop[key] != null)
					throw new Error(`Wrong "rows" in ${where}: "${key}" cannot go with "rows"`);
			const seen = new Set();
			for (const field of prop.rows) {
				if (field.label === 'iri' || seen.has(field.label))
					throw new Error(`Wrong "rows" in ${where}: ${field.label === 'iri' ? '"iri" cannot be a field' : `duplicate field "${field.label}"`}`);
				seen.add(field.label);
				if (field.targetId != null && api.modelById[field.targetId] == null)
					throw new Error(`Wrong "rows" in ${where}: "${field.targetId}" (targetId of "${field.label}") does not exist in the model`);
				if (field.embed && field.targetId == null)
					throw new Error(`Wrong "rows" in ${where}: "embed" in "${field.label}" needs "targetId"`);
				if (field.datatype != null && field.proptype !== 'datatype')
					throw new Error(`Wrong "rows" in ${where}: "datatype" in "${field.label}" is only for proptype "datatype"`);
			}
			checkRowIri(prop.rowIri, new Set(['iri', ...seen]), where);
		}
		for (const [k, ext] of (mel.extractors ?? []).entries()) {
			if (ext.rowIri == null)
				continue;
			const where = `model[${i}].extractors[${k}] (${mel.id})`;
			if (ext.container == null)
				throw new Error(`Wrong "rowIri" in ${where}: it is only for extractors with "container"`);
			let groups = [];
			if (ext.match?.iriRegex != null) {
				try {
					groups = Object.keys(new RegExp(`${ext.match.iriRegex}|`).exec('')?.groups ?? {});
				} catch {
					groups = [];
				}
			}
			const allowed = new Set(['iri', ...groups, ...(ext.inputs ?? []).map(input => input.name), ...(ext.labels ?? []),
				...(ext.output ?? []).flatMap(out => [out.label, out.as].filter(Boolean)), ...(ext.transforms ?? []).map(t => t.variable)]);
			checkRowIri(ext.rowIri, allowed, where);
			// ¿depende la IRI de toda la clave primaria del fichero?
			const ep = api.config.endpoints.find(e => e.id === ext.source?.endpoint);
			const decl = ep?.type === 'files' ? (ep.files ?? []).find(f => f.alias === ext.source.file) : null;
			if (decl?.primaryKey == null)
				continue;
			const names = typeof ext.rowIri === 'string' ? rowIri.templateNames(ext.rowIri)
				: new Set(['iri', ...(ext.rowIri.hash ?? ext.labels ?? [])]);
			const missing = decl.primaryKey.filter(column => {
				const join = (ext.source.join ?? []).find(j => j.column === column);
				if (join != null && (names.has(join.input) || names.has('iri')))
					return false;
				return !(ext.output ?? []).some(out => out.column === column && (names.has(out.label) || names.has(out.as)));
			});
			if (missing.length > 0)
				warnings.push(`The rowIri of the container "${ext.container}" of "${mel.id}" does not depend on the column${missing.length > 1 ? 's' : ''} ${missing.map(c => `"${c}"`).join(', ')} of the primary key of "${decl.alias}": two rows could get the same IRI`);
		}
	}
	return warnings;
}

// dic-26: VALIDACIÓN DE EXTRACTORES (fase 0; formato generalizado en la fase 2)
function validateExtractors(api, mel, i) {
	for (const [k, ext] of (mel.extractors ?? []).entries()) {
		const where = `model[${i}].extractors[${k}] (${mel.id})`;
		const ep = api.endpointsById[ext.source.endpoint];
		if (ext.source.element != null) {
			validateCraftsExtractor(api, ext, where);
			continue;
		}
		if (ext.request != null) {
			validateRestExtractor(api, mel, ext, where);
			continue;
		}
		if (ep == null || ep.type !== "files")
			throw new Error(`Wrong "source.endpoint" in ${where}: it must be a "files" endpoint`);
		try {
			require('./duckdbManager').validateAlias(ext.source.file);
		} catch (err) {
			throw new Error(`Wrong "source.file" in ${where}: ${err.message}`);
		}
		let regex;
		try {
			regex = new RegExp(ext.match.iriRegex);
		} catch (err) {
			throw new Error(`Wrong "match.iriRegex" in ${where}: ${err.message}`);
		}
		const groups = Object.keys(new RegExp(`${regex.source}|`).exec('')?.groups ?? {});
		for (const name of Object.keys(ext.match.groups ?? {})) {
			if (!groups.includes(name))
				throw new Error(`Wrong "match.groups" in ${where}: "${name}" is not a named group of "iriRegex"`);
		}
		const available = new Set([...groups, ...(ext.inputs ?? []).map(input => input.name)]);
		for (const join of ext.source.join) {
			if (!available.has(join.input))
				throw new Error(`Wrong "source.join" in ${where}: "${join.input}" is neither a named group of "iriRegex" nor an input`);
		}
		for (const target of ext.targets ?? []) {
			if (api.modelById[target.targetId] == null)
				throw new Error(`Wrong "targets" in ${where}: "${target.targetId}" does not exist in the model`);
		}
	}
}

// dic-26 (fase 4): FUENTES REST
function validateRestEndpoint(api, ep) {
	const restClient = require('./restClient');
	for (const name of Object.keys(ep.headers ?? {})) {
		if (restClient.RESERVED_HEADERS.has(name.toLowerCase()))
			throw new Error(`Wrong "headers" in endpoint "${ep.id}": "${name}" cannot be set (the server sets it, or it goes in "auth")`);
	}
	if (api.owner !== "root") {
		const host = new URL(ep.baseURL).hostname;
		if (!restClient.hostAllowed(host))
			throw new Error(`Wrong "baseURL" in endpoint "${ep.id}": the host ${host} is not allowed on this server`);
	}
	// dic-26 (R3): errorWhen es una condición; su sintaxis se comprueba en checkRestExtractorsSql
	if (ep.auth?.apiKey != null) {
		const secret = require('./secretStore').resolve(ep.auth, api.owner);
		if (secret != null && secret.type !== "bearer")
			throw new Error(`Wrong "auth" in endpoint "${ep.id}": "apiKey" needs a bearer secret (a token)`);
	}
}
// plantillas de una petición: sintaxis y nombres conocidos (parámetros, o grupos y entradas)
function checkRequest(request, names, where, what) {
	if (request.method === "GET" && request.body != null)
		throw new Error(`Wrong "request" in ${where}: a GET request has no body`);
	for (const [field, template] of queryTemplate.requestTemplates(request)) {
		let used;
		try {
			used = queryTemplate.names(template);
		} catch (err) {
			throw new Error(`Wrong "request.${field}" in ${where}: ${err.message}`);
		}
		for (const name of used) {
			if (!names.has(name))
				throw new Error(`Wrong "request.${field}" in ${where}: "${name}" is not ${what}`);
		}
	}
}
function validateRestExtractor(api, mel, ext, where) {
	const ep = api.endpointsById[ext.source.endpoint];
	if (ep == null || ep.type !== "rest")
		throw new Error(`Wrong "source.endpoint" in ${where}: it must be a "rest" endpoint`);
	const groups = [];
	if (ext.match != null) {
		try {
			groups.push(...Object.keys(new RegExp(`${new RegExp(ext.match.iriRegex).source}|`).exec('')?.groups ?? {}));
		} catch (err) {
			throw new Error(`Wrong "match.iriRegex" in ${where}: ${err.message}`);
		}
		for (const name of Object.keys(ext.match.groups ?? {})) {
			if (!groups.includes(name))
				throw new Error(`Wrong "match.groups" in ${where}: "${name}" is not a named group of "iriRegex"`);
		}
	}
	// entradas: de una plantilla sobre los grupos o de una etiqueta de este elemento que no salga de
	// otro extractor con entradas de etiquetas (esos van después) ni de otra API de este servidor
	const names = new Set(groups);
	const melext = dataManager.getExtendedMel(api, mel);
	const isLocalCrafts = e => api.endpointsById[e.source.endpoint]?.type === "crafts" && api.endpointsById[e.source.endpoint]?.baseURL == null;
	const firstPass = new Set([...melext.types, ...melext.props, ...melext.joins].map(item => item.label));
	for (const other of melext.extractors) {
		if (isLocalCrafts(other) || (other.inputs ?? []).some(input => input.label != null))
			continue;
		if (other.container != null)
			firstPass.add(other.container);
		else
			for (const label of other.labels ?? other.output.map(out => out.as ?? out.label))
				firstPass.add(label);
	}
	for (const [k, input] of (ext.inputs ?? []).entries()) {
		if (names.has(input.name))
			throw new Error(`Wrong "inputs[${k}]" in ${where}: "${input.name}" is repeated (or is a named group of "iriRegex")`);
		if ((input.template == null) === (input.label == null))
			throw new Error(`Wrong "inputs[${k}]" in ${where}: it needs either "template" or "label"`);
		if (input.template != null) {
			let tokens;
			try {
				tokens = mustache.parse(input.template);
			} catch (err) {
				throw new Error(`Wrong "inputs[${k}].template" in ${where}: ${err.message}`);
			}
			for (const token of tokens) {
				if (token[0] !== "text" && !names.has(token[1]))
					throw new Error(`Wrong "inputs[${k}].template" in ${where}: "${token[1]}" is neither a named group of "iriRegex" nor a previous input`);
			}
		} else if (!firstPass.has(input.label))
			throw new Error(`Wrong "inputs[${k}].label" in ${where}: "${input.label}" is not a label of ${mel.id} from its types, props, joins or extractors without inputs from labels`);
		names.add(input.name);
	}
	checkRequest(ext.request, names, where, "a named group of \"iriRegex\" nor an input");
	if (ext.batch?.input != null && !names.has(ext.batch.input))
		throw new Error(`Wrong "batch.input" in ${where}: "${ext.batch.input}" is neither a named group of "iriRegex" nor an input`);
	// SQL: nombres conocidos, huecos fuera de literales e identificadores
	const types = new Map([...names].map(name => [name, "string"]));
	try {
		for (const name of queryTemplate.names(ext.template)) {
			if (!names.has(name))
				throw new Error(`"${name}" is neither a named group of "iriRegex" nor an input`);
		}
		queryTemplate.toSqlWith(ext.template, types, Object.fromEntries([...names].map(name => [name, "x"])));
	} catch (err) {
		throw new Error(`Wrong "template" in ${where}: ${err.message}`);
	}
	validateTargets(api, ext, where);
}
// sintaxis del SQL de los extractores REST (aparte: es asíncrona)
async function checkRestExtractorsSql(api) {
	const duckdbManager = require('./duckdbManager');
	// dic-26 (R3): condición de error de los endpoints REST
	for (const ep of api.config.endpoints) {
		if (ep.type !== "rest" || ep.errorWhen == null)
			continue;
		try {
			await duckdbManager.checkSql(require('./restClient').errorWhenSql(ep.errorWhen));
		} catch (err) {
			throw new Error(`Wrong "errorWhen" in endpoint "${ep.id}": ${err.message}`);
		}
	}
	for (const [i, mel] of api.config.model.entries()) {
		for (const [k, ext] of (mel.extractors ?? []).entries()) {
			if (ext.request == null)
				continue;
			const names = new Set([...Object.keys(ext.match != null ? (new RegExp(`${new RegExp(ext.match.iriRegex).source}|`).exec('')?.groups ?? {}) : {}),
				...(ext.inputs ?? []).map(input => input.name)]);
			const { sql } = queryTemplate.toSqlWith(ext.template, new Map([...names].map(name => [name, "string"])),
				Object.fromEntries([...names].map(name => [name, "x"])));
			try {
				await duckdbManager.checkSql(sql);
			} catch (err) {
				throw new Error(`Wrong SQL in model[${i}].extractors[${k}] (${mel.id}): ${err.message}`);
			}
		}
	}
}

// dic-26 (fase 3): COMPOSICIÓN
// configuraciones de las APIs remotas leídas al publicar (por API en validación y endpoint)
const remoteConfigs = new WeakMap();
// identificadores de elementos o plantillas de una configuración remota (null si no los da)
const remoteIds = (conf, key) => Array.isArray(conf?.[key]) ? new Set(conf[key].map(item => item?.id)) : null;
// elemento de otra API al que apunta un endpoint "crafts": la API local (desplegada) o, si es
// remota, { remote: configuración }
function craftsTarget(api, endpointId, elementId, where) {
	const ep = api.endpointsById[endpointId];
	if (ep == null || ep.type !== "crafts")
		throw new Error(`Wrong "endpoint" in ${where}: it must be a "crafts" endpoint`);
	if (ep.baseURL != null) {
		const conf = remoteConfigs.get(api)?.get(endpointId);
		const ids = remoteIds(conf, "model");
		if (elementId != null && ids != null && !ids.has(elementId))
			throw new Error(`Wrong "element" in ${where}: "${elementId}" does not exist in the API at ${ep.baseURL}`);
		return { remote: conf ?? {} };
	}
	const target = require('./apiRegistry').get(ep.api);
	if (target == null)
		throw new Error(`Wrong "endpoint" in ${where}: the API "${ep.api}" does not exist on this server`);
	if (elementId != null && target.modelById[elementId] == null)
		throw new Error(`Wrong "element" in ${where}: "${elementId}" does not exist in the API "${ep.api}"`);
	return target;
}
// etiquetas de un elemento (para detectar etiquetas repetidas al componer)
function labelsOf(api, mel) {
	const melext = dataManager.getExtendedMel(api, mel);
	const labels = [...melext.types, ...melext.props, ...melext.joins].map(item => item.label);
	for (const ext of melext.extractors) {
		if (ext.container != null)
			labels.push(ext.container);
		else
			labels.push(...(ext.labels ?? ext.output.map(out => out.as ?? out.label)));
	}
	// de un elemento delegado en una API remota no se conocen las etiquetas
	if (melext.source != null && api.endpointsById[melext.source.endpoint]?.baseURL == null) {
		const target = require('./apiRegistry').get(api.endpointsById[melext.source.endpoint]?.api);
		const targetMel = target?.modelById[melext.source.element];
		if (targetMel != null)
			labels.push(...labelsOf(target, targetMel));
	}
	return labels;
}
function validateCraftsExtractor(api, ext, where) {
	const target = craftsTarget(api, ext.source.endpoint, ext.source.element, `${where}.source`);
	const names = new Set(["iri", ...(ext.inputs ?? []).map(input => input.name)]);
	if (ext.match != null) {
		try {
			for (const name of Object.keys(new RegExp(`${new RegExp(ext.match.iriRegex).source}|`).exec('')?.groups ?? {}))
				names.add(name);
		} catch (err) {
			throw new Error(`Wrong "match.iriRegex" in ${where}: ${err.message}`);
		}
	}
	if (ext.source.iri != null) {
		let tokens;
		try {
			tokens = mustache.parse(ext.source.iri);
		} catch (err) {
			throw new Error(`Wrong "source.iri" in ${where}: ${err.message}`);
		}
		for (const token of tokens) {
			if (token[0] !== "text" && !names.has(token[1]))
				throw new Error(`Wrong "source.iri" in ${where}: "${token[1]}" is neither "iri", a named group of "iriRegex" nor an input`);
		}
	}
	if (target.remote != null)
		return validateTargets(api, ext, where);
	const remoteLabels = new Set(labelsOf(target, target.modelById[ext.source.element]));
	for (const out of ext.output) {
		if (!remoteLabels.has(out.label))
			throw new Error(`Wrong "output" in ${where}: "${out.label}" is not a label of ${ext.source.element} in the API "${target.config.apiId.replace(/_testing$/, "")}"`);
	}
	validateTargets(api, ext, where);
}
function validateTargets(api, ext, where) {
	for (const tgt of ext.targets ?? []) {
		if (api.modelById[tgt.targetId] == null)
			throw new Error(`Wrong "targets" in ${where}: "${tgt.targetId}" does not exist in the model`);
	}
}
function validateComposition(api, mel, i, melext) {
	const where = `model[${i}] (${mel.id})`;
	if (mel.source != null)
		craftsTarget(api, mel.source.endpoint, mel.source.element, `${where}.source`);
	validateDelegatedTargets(api, melext, where);
	// sin etiquetas repetidas entre fuentes (hay que renombrar con "as")
	const usesOtherApis = melext.source != null || melext.extractors.some(ext => ext.source.element != null);
	if (!usesOtherApis)
		return;
	// dic-26: se comparan las fuentes, no los extractores. Una etiqueta puede repetirse dentro de una
	// misma fuente (p. ej. los extractores de un elemento remoto para IRIs distintos, o los heredados
	// con extends), porque esa fuente ya junta sus valores; solo choca si la dan dos fuentes distintas
	const owner = new Map(); // etiqueta -> fuente que la da
	const add = (source, labels) => {
		for (const label of new Set(labels)) {
			if (label === "iri")
				throw new Error(`Wrong label name in ${where}: "iri" is forbidden for a label name`);
			if (owner.has(label) && owner.get(label) !== source)
				throw new Error(`Duplicate label "${label}" in ${where}: rename it with "as"`);
			owner.set(label, source);
		}
	};
	// lo local del elemento: tipos, propiedades, joins y extractores sobre sus propios endpoints
	add("local", [...melext.types, ...melext.props, ...melext.joins].map(item => item.label));
	for (const ext of melext.extractors) {
		const labels = ext.container != null ? [ext.container] : (ext.labels ?? ext.output.map(out => out.as ?? out.label));
		add(ext.source.element != null ? `${ext.source.endpoint}/${ext.source.element}` : "local", labels);
	}
	// el elemento delegado (de una API remota de otro servidor no se conocen las etiquetas)
	if (melext.source != null && api.endpointsById[melext.source.endpoint]?.baseURL == null) {
		const target = require('./apiRegistry').get(api.endpointsById[melext.source.endpoint]?.api);
		const targetMel = target?.modelById[melext.source.element];
		if (targetMel != null)
			add(`${melext.source.endpoint}/${melext.source.element}`, labelsOf(target, targetMel));
	}
}
// dic-26 (fase 3): targets de un elemento delegado: etiquetas del elemento de la otra API
// (o campos de uno de sus containers) que guardan recursos de un elemento de esta API
function validateDelegatedTargets(api, melext, where) {
	if (melext.targets.length === 0)
		return;
	if (melext.source == null)
		throw new Error(`Wrong "targets" in ${where}: only for a delegated element (with "source")`);
	const target = craftsTarget(api, melext.source.endpoint, melext.source.element, `${where}.source`);
	const local = target.remote == null;
	const remoteMel = local ? target.modelById[melext.source.element] : null;
	const remoteName = local ? `${melext.source.element} in the API "${target.config.apiId.replace(/_testing$/, "")}"` : null;
	const remoteLabels = local ? new Set(labelsOf(target, remoteMel)) : null;
	const seen = new Set();
	for (const tgt of melext.targets) {
		const key = `${tgt.container ?? ""}/${tgt.label}`;
		const name = tgt.container == null ? `"${tgt.label}"` : `"${tgt.container}.${tgt.label}"`;
		if (seen.has(key))
			throw new Error(`Wrong "targets" in ${where}: ${name} is repeated`);
		seen.add(key);
		if (api.modelById[tgt.targetId] == null)
			throw new Error(`Wrong "targets" in ${where}: "${tgt.targetId}" does not exist in the model`);
		if (!local)
			continue; // de una API de otro servidor no se conocen las etiquetas
		if (tgt.container == null) {
			if (!remoteLabels.has(tgt.label))
				throw new Error(`Wrong "targets" in ${where}: "${tgt.label}" is not a label of ${remoteName}`);
			continue;
		}
		const fields = containerFields(target, remoteMel, tgt.container);
		if (fields == null)
			throw new Error(`Wrong "targets" in ${where}: "${tgt.container}" is not a container of ${remoteName}`);
		if (!fields.has(tgt.label))
			throw new Error(`Wrong "targets" in ${where}: "${tgt.label}" is not a label of the container "${tgt.container}" of ${remoteName}`);
	}
}
// etiquetas de las filas de un container de un elemento (null si no lo tiene)
function containerFields(api, mel, container) {
	const melext = dataManager.getExtendedMel(api, mel);
	let fields = null;
	for (const ext of melext.extractors) {
		if (ext.container !== container)
			continue;
		fields ??= new Set();
		for (const label of ext.labels ?? ext.output.map(out => out.as ?? out.label))
			fields.add(label);
	}
	if (fields == null && melext.source != null && api.endpointsById[melext.source.endpoint]?.baseURL == null) {
		const target = require('./apiRegistry').get(api.endpointsById[melext.source.endpoint]?.api);
		const targetMel = target?.modelById[melext.source.element];
		if (targetMel != null)
			return containerFields(target, targetMel, container);
	}
	return fields;
}
// plantilla con "calls": endpoints "crafts", plantillas existentes y argumentos con parámetros declarados
function validateCalls(api, qt, i) {
	const declared = new Set(qt.parameters.map(par => par.label));
	for (const [k, call] of qt.calls.entries()) {
		const where = `queryTemplates[${i}].calls[${k}] (${qt.id})`;
		const target = craftsTarget(api, call.endpoint, null, where);
		if (target.remote != null) {
			const ids = remoteIds(target.remote, "queryTemplates");
			if (ids != null && !ids.has(call.query))
				throw new Error(`Wrong "query" in ${where}: "${call.query}" does not exist in the API at ${api.endpointsById[call.endpoint].baseURL}`);
		}
		else if (target.qtempsById[call.query] == null)
			throw new Error(`Wrong "query" in ${where}: "${call.query}" does not exist in the API "${target.config.apiId.replace(/_testing$/, "")}"`);
		for (const param of call.when == null ? [] : [call.when].flat()) {
			if (!declared.has(param))
				throw new Error(`Wrong "when" in ${where}: "${param}" is not a parameter of the template`);
		}
		for (const [name, value] of Object.entries(call.args ?? {})) {
			if (typeof value !== "string" || !value.includes("{{"))
				continue;
			const slot = value.match(composition.ARG_SLOT);
			if (slot == null)
				throw new Error(`Wrong "args.${name}" in ${where}: use "{{parameter}}" alone or a constant value`);
			if (!declared.has(slot[1]))
				throw new Error(`Wrong "args.${name}" in ${where}: "${slot[1]}" is not a parameter of the template`);
		}
	}
}

// dic-26: EXPRESIONES REGULARES (fase 0)
// se ejecutan con IRIs y valores que manda cualquier cliente, así que se rechazan las que
// pueden tardar un tiempo exponencial (retroceso catastrófico)
function checkRegex(pattern, flags, where) {
	try {
		new RegExp(pattern, flags ?? "");
	} catch (err) {
		throw new Error(`Wrong regular expression in ${where}: ${err.message}`);
	}
	if (!safeRegex(pattern))
		throw new Error(`Unsafe regular expression in ${where}: it may take exponential time on some inputs (nested or overlapping repetitions)`);
}
function validateRegexes(mel, i) {
	const checkTransforms = (transforms, where) => {
		for (const [t, tr] of (transforms ?? []).entries()) {
			if (tr.operation === "regex")
				checkRegex(tr.pattern, tr.flags, `${where}.transforms[${t}]`);
		}
	};
	for (const collection of ["types", "props", "joins"]) {
		for (const [k, item] of (mel[collection] ?? []).entries()) {
			const where = `model[${i}].${collection}[${k}] (${mel.id}.${item.label})`;
			checkTransforms(item.transforms, where);
			checkTransforms(item.input?.transforms, `${where}.input`);
		}
	}
	for (const [k, ext] of (mel.extractors ?? []).entries()) {
		const where = `model[${i}].extractors[${k}] (${mel.id})`;
		if (ext.match != null)
			checkRegex(ext.match.iriRegex, "", `${where}.match.iriRegex`);
		checkTransforms(ext.transforms, where);
	}
}


module.exports = {
	validateApi,
	validateResource,
	validatePatch,
	validateQuery
}