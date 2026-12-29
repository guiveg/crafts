// dic-26 (fase 3): COMPOSICIÓN DE APIS
// Un endpoint "crafts" usa otra API CRAFTS o SCRAPI como fuente:
// - local ("api"): una API del mismo servidor, llamada en proceso, sin HTTP: sus recursos se piden
//   por lotes con getData y sus plantillas con answerQuery, con su propia caché, límites y endpoints
// - remota ("baseURL"): la URL de una API de otro servidor (…/apis/{apiId}), llamada por HTTP con
//   GET /resources?id=…&iris=… y GET /query?id=…, con secreto opcional (basic, digest o bearer),
//   guardia de red para las APIs que no son de root, tiempo máximo y peticiones simultáneas limitadas.
//   Las cadenas de APIs remotas se cortan con la cabecera X-Crafts-Depth
// - dependencias: una API depende de las que nombran sus endpoints "crafts"; al publicar se
//   rechazan los ciclos y las cadenas de más de MAX_DEPTH saltos
// - caché: al limpiar la caché de una API se limpian también las de las APIs que dependen de ella
const DigestClient = require('digest-fetch').default ?? require('digest-fetch');
const pLimit = require('p-limit').default;
const util = require('./util');
const config = require('./config');
const secretStore = require('./secretStore');
const netGuard = require('./netGuard');
const { version } = require('../package.json');

const MAX_DEPTH = 3;
const DEFAULT_RESOURCE_PAGE = 100;
const DEFAULT_REMOTE_PAGE = 50; // IRIs por petición a una API remota (la URL lleva todas)
const DEFAULT_REMOTE_CONCURRENCY = 4;
const telemetry = require('./telemetry');
const { performance } = require('node:perf_hooks');
const { DEPTH_HEADER } = telemetry;
const USER_AGENT = `CRAFTS/${version} (https://crafts.gsic.uva.es/; crafts@gsic.uva.es)`;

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
	return new Set((apiConfig?.endpoints ?? []).filter(ep => ep.type === 'crafts' && ep.api != null).map(ep => ep.api));
}

// dic-26 (revisión): ¿puede una API de "owner" usar la API "target"? Su dueño y root siempre; los demás, si están
// en su composableBy (o hay "*")
function mayCompose(owner, target) {
	if (target == null)
		return false;
	if (owner === 'root' || owner === target.owner)
		return true;
	const allowed = target.config.composableBy ?? [];
	return allowed.includes('*') || (owner != null && allowed.includes(owner));
}

// comprobación al publicar: las APIs existen, ninguna es la propia, su dueño deja usarlas (composableBy), no hay
// ciclos y la cadena más larga no pasa de MAX_DEPTH saltos (con la configuración nueva en lugar de la desplegada)
function checkDependencies(apiConfig, owner) {
	const apiId = apiConfig.apiId.replace(/_testing$/, '');
	for (const ep of apiConfig.endpoints.filter(e => e.type === 'crafts' && e.api != null)) {
		if (ep.api === apiId)
			throw new Error(`endpoint "${ep.id}": an API cannot use itself`);
		const target = registry().get(ep.api);
		if (target == null)
			throw new Error(`endpoint "${ep.id}": the API "${ep.api}" does not exist on this server`);
		if (!mayCompose(owner, target))
			throw new Error(`endpoint "${ep.id}": the owner of the API "${ep.api}" does not let your APIs use it (composableBy)`);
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

// --- APIs remotas -----------------------------------------------------------------------------
const remoteLimits = new Map();
function remoteLimit(endpoint) {
	const key = `${new URL(endpoint.baseURL).host}|${endpoint.maxConcurrentQueries ?? DEFAULT_REMOTE_CONCURRENCY}`;
	let limit = remoteLimits.get(key);
	if (limit == null) {
		limit = pLimit(endpoint.maxConcurrentQueries ?? DEFAULT_REMOTE_CONCURRENCY);
		remoteLimits.set(key, limit);
	}
	return limit;
}
function remoteUrl(endpoint, path, params) {
	const url = new URL(endpoint.baseURL.replace(/\/+$/, '') + path);
	for (const [name, value] of params) {
		for (const item of Array.isArray(value) ? value : [value])
			url.searchParams.append(name, String(item));
	}
	return url.toString();
}
// GET a una API remota: JSON de la respuesta o CompositionError (502) con su mensaje
// dic-26: cada llamada se cuenta y se mide en la telemetría de la petición (sin la espera en la cola)
async function remoteGet(endpoint, url, qinfo) {
	const detail = { endpoint: endpoint.id, url: logUrl(url) };
	const log = telemetry.log(qinfo);
	const start = performance.now();
	try {
		const body = await sendRemote(endpoint, url, qinfo, detail);
		log.debug({ event: 'remote', ...detail, ms: Math.round(performance.now() - start) });
		return body;
	} catch (err) {
		log.warn({ event: 'remote', ...detail, error: err.message, ms: Math.round(performance.now() - start) });
		throw err;
	}
}
// URL para el registro: sin la consulta si es larga (listas de IRIs)
function logUrl(url) {
	return url.length > 300 ? `${url.slice(0, 300)}…` : url;
}
async function sendRemote(endpoint, url, qinfo, detail) {
	const headers = { 'Accept': 'application/json', 'User-Agent': USER_AGENT, [DEPTH_HEADER]: String((qinfo.depth ?? 0) + 1) };
	const auth = endpoint.authInfo;
	// dic-26: las credenciales sólo van a las URLs de su secreto
	if (auth != null && !secretStore.urlAllowed(auth.urls, url))
		throw new CompositionError(`Endpoint "${endpoint.id}": ${url} is not in the urls of its secret`);
	if (auth?.type === 'bearer')
		headers.Authorization = `Bearer ${auth.token}`;
	const options = { headers, redirect: 'manual', signal: AbortSignal.timeout(endpoint.timeoutMs ?? config.defaultOptions.endpoints.timeoutMs) };
	if (endpoint._netGuard === true) {
		const { trusted } = netGuard.assertUrlAllowed(url);
		if (!trusted)
			options.dispatcher = netGuard.guardedAgent;
	}
	let response;
	try {
		response = await remoteLimit(endpoint)(() => telemetry.measure(qinfo, 'remote', detail, () =>
			auth != null && auth.type !== 'bearer'
				? new DigestClient(auth.user, auth.password, { basic: auth.type === 'basic' }).fetch(url, options)
				: fetch(url, options)));
	} catch (err) {
		const blocked = err instanceof netGuard.BlockedDestinationError || err.cause instanceof netGuard.BlockedDestinationError;
		throw new CompositionError(blocked
			? `Endpoint "${endpoint.id}" is not allowed: ${(err.cause ?? err).message}`
			: `Endpoint "${endpoint.id}" did not answer (${err.name === 'TimeoutError' ? 'timeout' : err.message})`);
	}
	const text = await response.text();
	let body;
	try {
		body = text === '' ? null : JSON.parse(text);
	} catch {
		body = null;
	}
	if (!response.ok && response.status >= 500)
		require('./metrics').endpointFailure(qinfo?.apiId, 'remote', endpoint.id, `HTTP ${response.status}`);
	if (!response.ok)
		throw new CompositionError(`Endpoint "${endpoint.id}" answered ${response.status}${body?.message ? `: ${body.message}` : ''}`);
	if (body == null)
		throw new CompositionError(`Endpoint "${endpoint.id}" did not answer with JSON`);
	return body;
}
// elementos y plantillas de una API remota, para comprobarlos al publicar: { model, queryTemplates }
// con sus ids, sacados de su OpenAPI (CRAFTS 3, pública) o de su configuración (con credenciales);
// null si el servidor responde pero no da ninguna de las dos (p. ej. SCRAPI sin credenciales)
async function remoteConfig(endpoint) {
	try {
		const spec = await remoteGet(endpoint, remoteUrl(endpoint, '/openapi.json', []), { depth: 0 });
		const ids = prefix => Object.keys(spec?.paths ?? {}).filter(path => path.startsWith(prefix))
			.map(path => ({ id: decodeURIComponent(path.slice(prefix.length)) }));
		if (spec?.paths != null)
			return { model: ids('/resource/'), queryTemplates: ids('/query/') };
	} catch (err) {
		if (!/answered \d+/.test(err.message))
			throw err;
	}
	try {
		return await remoteGet(endpoint, remoteUrl(endpoint, '', []), { depth: 0 });
	} catch (err) {
		if (/answered (401|403)/.test(err.message))
			return null;
		throw err;
	}
}

// API y elemento de destino de un endpoint "crafts" local
function targetOf(api, endpointId) {
	const endpoint = api.endpointsById[endpointId];
	if (endpoint?.type !== 'crafts')
		throw new CompositionError(`"${endpointId}" is not a "crafts" endpoint`, 500);
	if (endpoint.baseURL != null)
		return { endpoint, target: null };
	const target = registry().get(endpoint.api);
	if (target == null)
		throw new CompositionError(`The API "${endpoint.api}" used by the endpoint "${endpointId}" is not available`);
	// dic-26 (revisión): el permiso se comprueba también en cada llamada (su dueño puede retirarlo, o borrarla y otro
	// publicar una con el mismo nombre)
	if (!mayCompose(api.owner, target))
		throw new CompositionError(`The API "${endpoint.api}" used by the endpoint "${endpointId}" does not let this API use it`, 403);
	return { endpoint, target };
}
function nestedInfo(qinfo, target) {
	const depth = (qinfo.depth ?? 0) + 1;
	if (depth > MAX_DEPTH)
		throw new CompositionError(`Too many nested API calls (at most ${MAX_DEPTH})`, 508);
	// (comparte los contadores de la petición; el registro lleva el apiId de la otra API)
	return { ...qinfo, apiId: target.config.apiId, depth, log: undefined };
}

// recursos de un elemento de otra API, por lotes: Map iri -> recurso (con el formato de esa API)
async function fetchResources(api, endpointId, elementId, iris, qinfo) {
	const { endpoint, target } = targetOf(api, endpointId);
	if (target == null)
		return fetchRemoteResources(endpoint, elementId, iris, qinfo);
	if (target.modelById[elementId] == null)
		throw new CompositionError(`The element "${elementId}" does not exist in the API "${endpoint.api}"`);
	const valid = [...new Set(iris)].filter(iri => util.isValidIri(iri, config.maxIriLength));
	const size = endpoint.resourcePage ?? DEFAULT_RESOURCE_PAGE;
	const subinfo = nestedInfo(qinfo, target);
	const resources = new Map();
	const batches = [];
	for (let i = 0; i < valid.length; i += size)
		batches.push(valid.slice(i, i + size));
	const results = await Promise.all(batches.map(batch => telemetry.measureLocal(qinfo, endpointId,
		() => dataManager().getData({ api: target, id: elementId, iris: batch }, subinfo))));
	for (const result of results) {
		for (const resource of result.data)
			resources.set(resource.iri, resource);
	}
	return resources;
}

async function fetchRemoteResources(endpoint, elementId, iris, qinfo) {
	if ((qinfo.depth ?? 0) + 1 > MAX_DEPTH)
		throw new CompositionError(`Too many nested API calls (at most ${MAX_DEPTH})`, 508);
	const valid = [...new Set(iris)].filter(iri => util.isValidIri(iri, config.maxIriLength));
	const size = endpoint.resourcePage ?? DEFAULT_REMOTE_PAGE;
	const batches = [];
	for (let i = 0; i < valid.length; i += size)
		batches.push(valid.slice(i, i + size));
	const results = await Promise.all(batches.map(batch =>
		remoteGet(endpoint, remoteUrl(endpoint, '/resources', [['id', elementId], ['iris', batch]]), qinfo)));
	const resources = new Map();
	for (const result of results) {
		for (const resource of Array.isArray(result) ? result : [])
			if (resource?.iri != null)
				resources.set(resource.iri, resource);
	}
	return resources;
}

// filas de una plantilla de otra API (formato de resultados SPARQL en JSON)
async function runQuery(api, endpointId, queryId, args, qinfo) {
	const { endpoint, target } = targetOf(api, endpointId);
	if (target == null) {
		if ((qinfo.depth ?? 0) + 1 > MAX_DEPTH)
			throw new CompositionError(`Too many nested API calls (at most ${MAX_DEPTH})`, 508);
		return remoteGet(endpoint, remoteUrl(endpoint, '/query', [['id', queryId], ...Object.entries(args)]), qinfo);
	}
	const qtemp = target.qtempsById[queryId];
	if (qtemp == null)
		throw new CompositionError(`The query "${queryId}" does not exist in the API "${endpoint.api}"`);
	const values = { ...args };
	try {
		require('./modelValidator').validateQuery(qtemp, values);
	} catch (err) {
		throw new CompositionError(`Call to "${endpoint.api}/${queryId}": ${err.message}`, 400);
	}
	const answer = await telemetry.measureLocal(qinfo, endpointId,
		() => dataManager().answerQuery(target, qtemp, values, nestedInfo(qinfo, target)));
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

// una llamada con "when" sólo se hace si alguno de sus parámetros tiene valor (false no cuenta)
function hasValue(value) {
	if (value === undefined || value === null || value === false || value === "")
		return false;
	if (typeof value === "string" && value.toLowerCase() === "false")
		return false;
	return !(Array.isArray(value) && value.length === 0);
}
function callApplies(call, values) {
	if (call.when == null)
		return true;
	const params = Array.isArray(call.when) ? call.when : [call.when];
	return params.some(param => hasValue(values[param]));
}

// plantilla con "calls": une las filas de las llamadas, cada una con la variable "source"
// (remoteCall, si se da, guarda en caché las llamadas a APIs de otros servidores)
async function answerCalls(api, qtemp, values, qinfo, remoteCall = null) {
	// dic-26: "when" deja fuera las llamadas cuyo parámetro (o todos sus parámetros) no tiene valor
	const calls = qtemp.calls.filter(call => callApplies(call, values));
	const answers = await Promise.all(calls.map(call => {
		const args = callArguments(call, values);
		const run = () => runQuery(api, call.endpoint, call.query, args, qinfo);
		return remoteCall != null && api.endpointsById[call.endpoint]?.baseURL != null
			? remoteCall(call.endpoint, call.query, args, run)
			: run();
	}));
	const vars = (qtemp.variables ?? []).map(v => v.label);
	const bindings = [];
	answers.forEach((data, k) => {
		for (const binding of data?.results?.bindings ?? [])
			bindings.push({ ...binding, source: { type: 'literal', value: calls[k].endpoint } });
	});
	return {
		head: { link: [], vars: vars.includes('source') ? vars : [...vars, 'source'] },
		results: { distinct: false, ordered: false, bindings },
		query: calls.map((call, k) => `${call.endpoint}: ${answers[k]?.query ?? call.query}`).join('\n')
	};
}


module.exports = {
	MAX_DEPTH,
	remoteConfig,
	CompositionError,
	ARG_SLOT,
	dependenciesOf,
	checkDependencies,
	mayCompose,
	dependentsOf,
	fetchResources,
	runQuery,
	answerCalls
};
