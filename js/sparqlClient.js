const config = require('./config');
const pLimit = require('p-limit').default;
const DigestClient = require('digest-fetch').default;
const mustache = require('mustache');
const telemetry = require('./telemetry');
const secretStore = require('./secretStore');
const netGuard = require('./netGuard');
const { RAW_MUSTACHE } = require('./util');
const { version } = require('../package.json');

// sept-26: límites a la concurrencia (dic-26: por punto SPARQL)
const limits = new Map();

// extracción concurrencia
function getConc(endpoint) {
	const { min, max, defaultValue } = config.defaultOptions.endpoints.maxConcurrentQueries;
	const econc = endpoint.maxConcurrentQueries;
	return econc != null && econc >= min && econc <= max
		? econc
		: defaultValue;
}

// sept-26: incluyo reintentos para RETRY_CODES
const MAX_RETRIES = 4;
const INITIAL_DELAY = 1000; // 1 segundo
const MAX_RETRY_DELAY = 8000; // 8 segundos
const RETRY_CODES = new Set([429, 502, 503, 504]);
// errores de una conexión que el servidor cerró (undici y node)
const CONNECTION_CLOSED = new Set(['UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'ECONNRESET', 'EPIPE']);
const MAX_REDIRECTS = 3;
const USER_AGENT = `CRAFTS/${version} (https://crafts.gsic.uva.es/; crafts@gsic.uva.es)`;

// dic-26 (fase 1): un limitador por punto SPARQL (sparqlURI), compartido por todas las APIs y
// endpoints que lo usan (antes uno por api:endpoint, así que varias APIs sobre el mismo Virtuoso
// sumaban sus concurrencias). La concurrencia es la mayor de las configuradas por sus usuarios.
function getLimiter(apiId, endpoint) {
	const uri = endpoint.sparqlURI;
	let entry = limits.get(uri);
	if (entry == null) {
		entry = { limit: pLimit(1), users: new Map() };
		limits.set(uri, entry);
	}
	const user = `${apiId}:${endpoint.id}`;
	if (!entry.users.has(user)) {
		entry.users.set(user, getConc(endpoint));
		updateConcurrency(uri, entry);
	}
	return entry.limit;
}
function updateConcurrency(uri, entry) {
	const conc = Math.max(...entry.users.values());
	if (entry.limit.concurrency !== conc) {
		telemetry.log().info(`Limiter for ${uri}: concurrency ${conc}`, { event: 'sparql' });
		entry.limit.concurrency = conc;
	}
}
function removeLimiters(apiId) {
	for (const [uri, entry] of limits) {
		for (const user of [...entry.users.keys()]) {
			if (user.startsWith(`${apiId}:`))
				entry.users.delete(user);
		}
		if (entry.users.size === 0) {
			// sin usuarios: se elimina cuando no le queden consultas
			if (entry.limit.activeCount === 0 && entry.limit.pendingCount === 0)
				limits.delete(uri);
		}
		else
			updateConcurrency(uri, entry);
	}
}

// dic-26 (fase 5, paso 3): una petición de actualización (una o varias operaciones separadas por ";") a un endpoint
// de actualización (sparqlUpdate): siempre por POST (los datos no van en la URL, que queda en los registros), con el
// parámetro "query" (Virtuoso) o "update" (SPARQL 1.1, sparqlUpdate.parameter), sin default-graph-uri (el grafo va en
// las operaciones) y sin esperar JSON en la respuesta
async function updateEndpoint(endpoint, update, qinfo) {
	const limit = getLimiter(qinfo.apiId, endpoint);
	const detail = { endpoint: endpoint.id };
	return limit(() => telemetry.measure(qinfo, 'sparql', detail,
		() => sendQuery(endpoint, update, null, null, qinfo, detail, { update: true })));
}

// dic-26: cada consulta se cuenta y se mide en la telemetría de la petición (sin la espera en la cola)
async function queryEndpoint(endpoint, querytemp, pars, define, qinfo) {
	const limit = getLimiter(qinfo.apiId, endpoint);
	if (limit.pendingCount > 0)
		telemetry.log(qinfo).debug({ event: 'sparql', endpoint: endpoint.id, active: limit.activeCount,
			concurrency: limit.concurrency, queued: limit.pendingCount, message: 'queued query' });
	const detail = { endpoint: endpoint.id };
	return limit(() => telemetry.measure(qinfo, 'sparql', detail,
		() => sendQuery(endpoint, querytemp, pars, define, qinfo, detail)));
}


function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

// dic-26: Retry-After puede ser un número de segundos o una fecha HTTP
function getRetryDelay(retryAfter, attempt) {
	let delay = INITIAL_DELAY * Math.pow(2, attempt);
	if (retryAfter) {
		const seconds = Number(retryAfter);
		const date = Date.parse(retryAfter);
		if (Number.isFinite(seconds))
			delay = seconds * 1000;
		else if (!Number.isNaN(date))
			delay = date - Date.now();
	}
	delay = Math.min(Math.max(delay, 0), MAX_RETRY_DELAY);
	// jitter aleatorio (0-400 ms)
	return delay + Math.floor(Math.random() * 400);
}

// dic-26: petición HTTP con timeout, guardia de red (endpoints de usuarios) y redirecciones comprobadas
async function doFetch(endpoint, url, options) {
	const guarded = endpoint._netGuard === true;
	let currentUrl = url;
	let currentOptions = { ...options };
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const fetchOptions = {
			...currentOptions,
			redirect: 'manual',
			signal: AbortSignal.timeout(config.defaultOptions.endpoints.timeoutMs)
		};
		if (guarded) {
			const { trusted } = netGuard.assertUrlAllowed(currentUrl);
			if (!trusted)
				fetchOptions.dispatcher = netGuard.guardedAgent;
		}
		// dic-26 (fase 3): las credenciales sólo van a las URLs de su secreto (también tras una redirección)
		if (endpoint.authInfo != null && !secretStore.urlAllowed(endpoint.authInfo.urls, currentUrl)) {
			const error = new Error(`Endpoint "${endpoint.id}" redirected to a URL that is not in the urls of its secret`);
			error.code = 502;
			throw error;
		}
		let response;
		if (endpoint.authInfo?.type === "bearer") {
			fetchOptions.headers = { ...fetchOptions.headers, Authorization: `Bearer ${endpoint.authInfo.token}` };
			response = await fetch(currentUrl, fetchOptions);
		}
		else if (endpoint.authInfo) {
			const client = new DigestClient(endpoint.authInfo.user, endpoint.authInfo.password,
				{ basic: endpoint.authInfo.type === "basic" });
			response = await client.fetch(currentUrl, fetchOptions);
		}
		else
			response = await fetch(currentUrl, fetchOptions);
		// redirecciones
		if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
			const next = new URL(response.headers.get('location'), currentUrl).toString();
			const keepsMethod = response.status === 307 || response.status === 308;
			if (currentOptions.method === 'POST' && !keepsMethod) {
				const error = new Error(`Endpoint "${endpoint.id}" redirected a POST request (HTTP ${response.status})`);
				error.code = 502;
				throw error;
			}
			await response.body?.cancel();
			currentUrl = next;
			continue;
		}
		return response;
	}
	const error = new Error(`Too many redirects from endpoint "${endpoint.id}"`);
	error.code = 502;
	throw error;
}

async function sendQuery(endpoint, querytemp, pars, define, qinfo, detail = {}, { update = false } = {}) {
	const log = telemetry.log(qinfo);
	// preparo consulta
	// dic-26: sin escapado HTML; los parámetros llegan validados y escapados para SPARQL
	// con pars null, la consulta ya viene hecha (plantillas de las APIs, ver queryTemplate.js)
	let	query = pars == null ? querytemp : mustache.render(querytemp, pars, {}, RAW_MUSTACHE);
	// preparo los prefijos
	// (las actualizaciones van tal cual: resourceUpdater las escribe con IRIs completas y sin prólogo)
	if (!update)
		query = includePrefixes(query);
	// oct-26: si hay define en la plantilla, lo incluyo al principio de la consulta
	if (define != null)
		query = `${define}\n${query}`;
	detail.query = query; // para el aviso de consulta lenta

	// preparo URL de la consulta
	const pdata = {};
	if (endpoint.graphURI && !update)
		pdata["default-graph-uri"] = endpoint.graphURI;
	pdata[update ? (endpoint.parameter ?? "query") : "query"] = query;

	// preparo opciones de la consulta (método HTTP y cabeceras Accept y User-Agent)
	const options = {};
	// oct-26: si la consulta supera un threshold, hago petición POST
	options.method = update || Buffer.byteLength(query, "utf8") > config.defaultOptions.endpoints.queryPostThreshold
    	? "POST"
	    : (endpoint.httpMethod || "GET");
	options.headers = {
		"Accept": 'application/sparql-results+json',
		"User-Agent": USER_AGENT
	};

	let url = endpoint.sparqlURI;
	if (options.method === "POST") {
		options.headers['Content-Type'] = 'application/x-www-form-urlencoded';
		options.body = new URLSearchParams(pdata).toString();
	}
	else
		url += '?' + new URLSearchParams(pdata).toString();

	// bucle de reintentos
	for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
		const start = Date.now();
		let response;
		try {
			response = await doFetch(endpoint, url, options);
		} catch (err) {
			// guardia de red, timeout o error de conexión: no se reintenta, salvo una vez si el servidor cerró la conexión
			// (dic-26: una conexión reutilizada que el servidor ya había cerrado; las lecturas y las actualizaciones de
			// CRAFTS se pueden repetir sin cambiar el resultado)
			const cause = err.cause ?? err;
			log.warn({ event: 'sparql', endpoint: endpoint.id, query, error: err.message, cause: cause.message, code: cause.code,
				message: 'query failed before getting a response' });
			if (CONNECTION_CLOSED.has(cause.code) && attempt === 0) {
				log.warn({ event: 'sparql', endpoint: endpoint.id, code: cause.code, message: 'retrying after the connection was closed' });
				continue;
			}
			if (err instanceof netGuard.BlockedDestinationError || err.cause instanceof netGuard.BlockedDestinationError) {
				const error = new Error(`Endpoint "${endpoint.id}" is not allowed: ${(err.cause ?? err).message}`);
				error.code = 403;
				throw error;
			}
			const timeout = err.name === 'TimeoutError' || err.cause?.name === 'TimeoutError';
			const error = new Error(timeout
				? `Endpoint "${endpoint.id}" did not answer in time`
				: `Endpoint "${endpoint.id}" could not be reached${cause.code != null ? ` (${cause.code})` : ''}`);
			error.code = timeout ? 504 : 502;
			throw error;
		}
		const elapsed = Date.now() - start;

		if (response.ok) {
			log.debug({ event: 'sparql', endpoint: endpoint.id, query, attempt, ms: elapsed });
			// una actualización no tiene por qué responder JSON (Fuseki o GraphDB responden texto o nada)
			if (update) {
				await response.text();
				return { query };
			}
			const json = await response.json();
			json.query = query;
			// dic-26 (revisión de lecturas): Virtuoso recorta los resultados en ResultSetMaxRows y lo avisa con esta
			// cabecera; las lecturas paginadas siguen con la página siguiente (no va en la respuesta de /query)
			if (response.headers.get('x-sparql-maxrows') != null)
				Object.defineProperty(json, 'truncated', { value: true });
			return json;
		}

		// Reintento sólo para RETRY_CODES
		if (RETRY_CODES.has(response.status) && attempt < MAX_RETRIES) {
			const retryAfter = response.headers.get('retry-after');
			const delay = getRetryDelay(retryAfter, attempt);
			await response.body?.cancel();
			log.warn({ event: 'sparql', endpoint: endpoint.id, status: response.status, attempt, delay,
				message: `retrying after HTTP ${response.status}` });
			await sleep(delay);
			continue;
		}

		// cualquier otro error (la consulta y el principio de la respuesta van al log, no al mensaje que llega al cliente)
		const answer = await response.text().then(text => text.slice(0, 500), () => undefined);
		log.warn({ event: 'sparql', endpoint: endpoint.id, status: response.status, query, answer,
			message: 'HTTP error from endpoint' });
		const error = new Error(`HTTP error from endpoint "${endpoint.id}" of API "${qinfo.apiId}" (code ${response.status})`);
		error.code = response.status;
		error.upstream = true; // error del servidor remoto, no de CRAFTS
		throw error;
	}

	// si se superan los reintentos...
	const error = new Error(`Maximum retries exceeded for API "${qinfo.apiId}" endpoint "${endpoint.id}"`);
	error.code = 429;
	throw error;
}

// sept-26: revisión prefijos
const KNOWN_PREFIXES = {
	'http://www.bigdata.com/rdf#': 'bd',
	'http://creativecommons.org/ns#': 'cc',
	'http://purl.org/dc/terms/': 'dct',
	'http://www.opengis.net/ont/geosparql#': 'geo',
	'https://www.mediawiki.org/ontology#API/': 'mwapi',
	'http://www.w3.org/ns/lemon/ontolex#': 'ontolex',

	'http://www.wikidata.org/entity/': 'wd',
	'http://www.wikidata.org/wiki/Special:EntityData/': 'wdata',
	'http://www.wikidata.org/entity/statement/': 'wds',
	'http://www.wikidata.org/reference/': 'wdref',
	'http://www.wikidata.org/value/': 'wdv',

	'http://www.wikidata.org/prop/': 'p',
	'http://www.wikidata.org/prop/direct/': 'wdt',
	'http://www.wikidata.org/prop/direct-normalized/': 'wdtn',
	'http://www.wikidata.org/prop/statement/': 'ps',
	'http://www.wikidata.org/prop/statement/value/': 'psv',
	'http://www.wikidata.org/prop/statement/value-normalized/': 'psn',
	'http://www.wikidata.org/prop/qualifier/': 'pq',
	'http://www.wikidata.org/prop/qualifier/value/': 'pqv',
	'http://www.wikidata.org/prop/qualifier/value-normalized/': 'pqn',
	'http://www.wikidata.org/prop/reference/': 'pr',
	'http://www.wikidata.org/prop/reference/value/': 'prv',
	'http://www.wikidata.org/prop/reference/value-normalized/': 'prn',
	'http://www.wikidata.org/prop/novalue/': 'wdno',

	'http://wikiba.se/ontology#': 'wikibase',
	'https://query.wikidata.org/subgraph/': 'wdsubgraph',

	'http://www.w3.org/ns/prov#': 'prov',
	'http://schema.org/': 'schema',

	'http://www.w3.org/1999/02/22-rdf-syntax-ns#': 'rdf',
	'http://www.w3.org/2000/01/rdf-schema#': 'rdfs',
	'http://www.w3.org/2002/07/owl#': 'owl',
	'http://www.w3.org/2001/XMLSchema#': 'xsd',
	'http://www.w3.org/2004/02/skos/core#': 'skos'
};

// dic-26: sólo se abrevian IRIs cuyo nombre local sea un PN_LOCAL sencillo y válido
// (antes se generaban cosas como n0:page?id=3 o n0:v1.) y nunca dentro de literales
const SAFE_LOCAL_NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?$/;
const IRIREF = /<[^<>"{}|^`\\\u0000- ]+>/g;
const STRING_LITERALS = /("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n\r]|\\.)*"|'(?:[^'\\\n\r]|\\.)*')/;

function includePrefixes(query) {
	const namespaces = new Map();
	const replacements = new Map();
	let prefixes = '';
	let nsIndex = 0;

	// trozos fuera de literales (posiciones pares tras el split con grupo de captura)
	const parts = query.split(STRING_LITERALS);
	for (let i = 0; i < parts.length; i += 2) {
		for (const iri of parts[i].match(IRIREF) ?? []) {
			if (replacements.has(iri))
				continue;
			const inner = iri.slice(1, -1);
			const splitIndex = Math.max(inner.lastIndexOf('/'), inner.lastIndexOf('#'));
			if (splitIndex <= 7)
				continue;
			const namespace = inner.substring(0, splitIndex + 1);
			const localName = inner.substring(splitIndex + 1);
			if (!SAFE_LOCAL_NAME.test(localName) || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(namespace))
				continue;
			let prefix = namespaces.get(namespace);
			if (!prefix) {
				prefix = KNOWN_PREFIXES[namespace] ?? `n${nsIndex++}`;
				namespaces.set(namespace, prefix);
				prefixes += `PREFIX ${prefix}: <${namespace}>\n`;
			}
			replacements.set(iri, `${prefix}:${localName}`);
		}
	}
	if (replacements.size === 0)
		return query;
	for (let i = 0; i < parts.length; i += 2)
		parts[i] = parts[i].replace(IRIREF, iri => replacements.get(iri) ?? iri);
	return prefixes + parts.join('');
}


// dic-26: espacio de nombres de un prefijo conocido (wd -> http://www.wikidata.org/entity/), o null
const PREFIX_NAMESPACES = Object.fromEntries(Object.entries(KNOWN_PREFIXES).map(([ns, prefix]) => [ prefix, ns ]));
function namespaceOf(prefix) {
	return PREFIX_NAMESPACES[prefix] ?? null;
}

module.exports = {
	queryEndpoint,
	updateEndpoint,
	removeLimiters,
	includePrefixes,
	namespaceOf
}
