// dic-26 (fase 3): COMPOSICIÓN DE APIS
// Un endpoint "crafts" usa otra API del mismo servidor como fuente. Se llama en proceso, sin
// HTTP: sus recursos se piden por lotes con getData y sus plantillas con answerQuery, así que
// la otra API usa su propia caché, sus límites y sus endpoints.
// - dependencias: una API depende de las que nombran sus endpoints "crafts"; al publicar se
//   rechazan los ciclos y las cadenas de más de MAX_DEPTH saltos
// - caché: al limpiar la caché de una API se limpian también las de las APIs que dependen de ella
const util = require('./util');
const config = require('./config');

const MAX_DEPTH = 3;
const DEFAULT_RESOURCE_PAGE = 100;

// carga diferida: apiRegistry y dataManager dependen de este módulo
const registry = () => require('./apiRegistry');
const dataManager = () => require('./dataManager');

class CompositionError extends Error {
	constructor(message, status = 502) {
		super(message);
		this.name = 'CompositionError';
		this.status = status;
	}
}

// APIs de las que depende una configuración (por sus endpoints "crafts")
function dependenciesOf(apiConfig) {
	return new Set((apiConfig?.endpoints ?? []).filter(ep => ep.type === 'crafts').map(ep => ep.api));
}

// comprobación al publicar: las APIs existen, ninguna es la propia, no hay ciclos y la cadena más
// larga no pasa de MAX_DEPTH saltos (con la configuración nueva en lugar de la desplegada)
function checkDependencies(apiConfig) {
	const apiId = apiConfig.apiId.replace(/_testing$/, '');
	for (const ep of apiConfig.endpoints.filter(e => e.type === 'crafts')) {
		if (ep.api === apiId)
			throw new Error(`endpoint "${ep.id}": an API cannot use itself`);
		if (registry().get(ep.api) == null)
			throw new Error(`endpoint "${ep.id}": the API "${ep.api}" does not exist on this server`);
	}
	const depsOf = id => id === apiId ? dependenciesOf(apiConfig) : dependenciesOf(registry().get(id)?.config);
	// profundidad máxima desde apiId, detectando ciclos
	const visit = (id, path) => {
		if (path.includes(id))
			throw new Error(`cycle between APIs: ${[...path, id].join(' -> ')}`);
		let depth = 0;
		for (const dep of depsOf(id))
			depth = Math.max(depth, 1 + visit(dep, [...path, id]));
		return depth;
	};
	const depth = visit(apiId, []);
	if (depth > MAX_DEPTH)
		throw new Error(`the chain of APIs used by "${apiId}" is ${depth} levels deep (at most ${MAX_DEPTH})`);
}

// APIs que dependen, directa o indirectamente, de una dada
function dependentsOf(apiId) {
	const out = new Set();
	const pending = [apiId];
	while (pending.length > 0) {
		const current = pending.pop();
		for (const id of registry().ids()) {
			if (out.has(id) || id === apiId)
				continue;
			if (dependenciesOf(registry().get(id)?.config).has(current)) {
				out.add(id);
				pending.push(id);
			}
		}
	}
	return [...out];
}

// API y elemento de destino de un endpoint "crafts"
function targetOf(api, endpointId) {
	const endpoint = api.endpointsById[endpointId];
	if (endpoint?.type !== 'crafts')
		throw new CompositionError(`"${endpointId}" is not a "crafts" endpoint`, 500);
	const target = registry().get(endpoint.api);
	if (target == null)
		throw new CompositionError(`The API "${endpoint.api}" used by the endpoint "${endpointId}" is not available`);
	return { endpoint, target };
}
function nestedInfo(qinfo, target) {
	const depth = (qinfo.depth ?? 0) + 1;
	if (depth > MAX_DEPTH)
		throw new CompositionError(`Too many nested API calls (at most ${MAX_DEPTH})`, 508);
	return { ...qinfo, apiId: target.config.apiId, depth };
}

// recursos de un elemento de otra API, por lotes: Map iri -> recurso (con el formato de esa API)
async function fetchResources(api, endpointId, elementId, iris, qinfo) {
	const { endpoint, target } = targetOf(api, endpointId);
	if (target.modelById[elementId] == null)
		throw new CompositionError(`The element "${elementId}" does not exist in the API "${endpoint.api}"`);
	const valid = [...new Set(iris)].filter(iri => util.isValidIri(iri, config.maxIriLength));
	const size = endpoint.resourcePage ?? DEFAULT_RESOURCE_PAGE;
	const subinfo = nestedInfo(qinfo, target);
	const resources = new Map();
	const counts = { numberOfQueries: 0, allQueries: 0 };
	const batches = [];
	for (let i = 0; i < valid.length; i += size)
		batches.push(valid.slice(i, i + size));
	const results = await Promise.all(batches.map(batch =>
		dataManager().getData({ api: target, id: elementId, iris: batch }, subinfo)));
	for (const result of results) {
		counts.numberOfQueries += result.numberOfQueries;
		counts.allQueries += result.allQueries;
		for (const resource of result.data)
			resources.set(resource.iri, resource);
	}
	return { resources, ...counts };
}

// filas de una plantilla de otra API (formato de resultados SPARQL en JSON)
async function runQuery(api, endpointId, queryId, args, qinfo) {
	const { endpoint, target } = targetOf(api, endpointId);
	const qtemp = target.qtempsById[queryId];
	if (qtemp == null)
		throw new CompositionError(`The query "${queryId}" does not exist in the API "${endpoint.api}"`);
	const values = { ...args };
	try {
		require('./modelValidator').validateQuery(qtemp, values);
	} catch (err) {
		throw new CompositionError(`Call to "${endpoint.api}/${queryId}": ${err.message}`, 400);
	}
	const answer = await dataManager().answerQuery(target, qtemp, values, nestedInfo(qinfo, target));
	if (answer == null)
		throw new CompositionError(`The query "${endpoint.api}/${queryId}" returned no data`);
	return answer.data;
}

// argumentos de una llamada: "{{x}}" es el valor del parámetro x (se omite si no tiene valor); el
// resto de valores se pasan tal cual
const ARG_SLOT = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/;
function callArguments(call, values) {
	const args = {};
	for (const [name, value] of Object.entries(call.args ?? {})) {
		const slot = typeof value === 'string' ? value.match(ARG_SLOT) : null;
		if (slot == null)
			args[name] = value;
		else if (values[slot[1]] !== undefined && values[slot[1]] !== null)
			args[name] = values[slot[1]];
	}
	return args;
}

// plantilla con "calls": une las filas de las llamadas, cada una con la variable "source"
async function answerCalls(api, qtemp, values, qinfo) {
	const answers = await Promise.all(qtemp.calls.map(call =>
		runQuery(api, call.endpoint, call.query, callArguments(call, values), qinfo)));
	const vars = (qtemp.variables ?? []).map(v => v.label);
	const bindings = [];
	answers.forEach((data, k) => {
		for (const binding of data?.results?.bindings ?? [])
			bindings.push({ ...binding, source: { type: 'literal', value: qtemp.calls[k].endpoint } });
	});
	return {
		head: { link: [], vars: vars.includes('source') ? vars : [...vars, 'source'] },
		results: { distinct: false, ordered: false, bindings },
		query: qtemp.calls.map((call, k) => `${call.endpoint}: ${answers[k]?.query ?? call.query}`).join('\n')
	};
}

module.exports = {
	MAX_DEPTH,
	CompositionError,
	ARG_SLOT,
	dependenciesOf,
	checkDependencies,
	dependentsOf,
	fetchResources,
	runQuery,
	answerCalls
};
