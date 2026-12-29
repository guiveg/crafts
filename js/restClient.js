// dic-26 (fase 4): CLIENTE DE FUENTES REST DE TERCEROS (endpoints "rest")
// - la petición ya viene hecha (queryTemplate.renderRequest): aquí se forma la URL con baseURL, la
//   consulta y el cuerpo, y se añaden el User-Agent del servidor, las cabeceras fijas del endpoint y
//   las credenciales de su secreto (sólo hacia las URLs del secreto)
// - límites: los del servidor por host (config.rest.hostLimits: peticiones por ventana y simultáneas,
//   para todas las APIs) y los de cada endpoint (rateLimit y maxConcurrentQueries)
// - guardia de red y hosts permitidos (config.rest.allowedHosts) para las APIs que no son de root,
//   también en cada redirección (como mucho MAX_REDIRECTS)
// - tiempo máximo y tamaño máximo de la respuesta (los del endpoint, sin pasar de los del servidor);
//   dic-26: el tiempo máximo cuenta desde que la petición sale (no la espera en los límites), y la
//   espera tiene su propio máximo (config.rest.queueTimeoutMs): pasado, la petición no se hace
// - un 404 es "sin datos" (null); con 429 o 503 se respeta Retry-After (hasta MAX_RETRY_WAIT_MS) y
//   se reintenta una vez; el resto de errores son RestError (transient: si puede ir bien más tarde)
// - dic-26 (R2): como mucho maxRequestsPerCall peticiones a un endpoint en una llamada a la API
// - dic-26 (R3): con errorWhen (SQL sobre la respuesta), un 200 que la cumple es un fallo transitorio
//   (Overpass responde 200 con un "remark" cuando la consulta no termina)
// - dic-26 (R4): los hosts que no están en config.rest.hostLimits tienen config.rest.defaultHostLimit
const DigestClient = require('digest-fetch').default ?? require('digest-fetch');
const pLimit = require('p-limit').default;
const { performance } = require('node:perf_hooks');
const config = require('./config');
const secretStore = require('./secretStore');
const netGuard = require('./netGuard');
const telemetry = require('./telemetry');
const metrics = require('./metrics');

const DEFAULT_CONCURRENCY = 4;
const MAX_REDIRECTS = 3;
const MAX_RETRY_WAIT_MS = 10 * 1000;
const DEFAULT_RETRY_WAIT_MS = 1000;
// cabeceras que no se pueden fijar en un endpoint
const RESERVED_HEADERS = new Set(['user-agent', 'authorization', 'cookie', 'host', 'content-length']);

class RestError extends Error {
	constructor(message, { status = 502, transient = false } = {}) {
		super(message);
		this.name = 'RestError';
		this.status = status;
		this.transient = transient;
	}
}

// --- límites -------------------------------------------------------------------------------
// ventana deslizante: como mucho "requests" comienzos cada "perMs" ms, en orden de llegada
class RateWindow {
	constructor(requests, perMs) {
		this.requests = requests;
		this.perMs = perMs;
		this.starts = [];
		this.queue = Promise.resolve();
	}
	acquire() {
		const turn = this.queue.then(async () => {
			for (;;) {
				const now = Date.now();
				this.starts = this.starts.filter(t => t > now - this.perMs);
				if (this.starts.length < this.requests) {
					this.starts.push(now);
					return;
				}
				await sleep(this.starts[0] + this.perMs - now);
			}
		});
		this.queue = turn.catch(() => {});
		return turn;
	}
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

// límites del servidor por host (compartidos por todas las APIs)
const hostLimiters = new Map();
function hostLimiter(host) {
	let limiter = hostLimiters.get(host);
	if (limiter == null) {
		// dic-26 (R4): sin límites propios, los de cualquier host (config.rest.defaultHostLimit)
		const policy = config.rest.hostLimits?.[host] ?? config.rest.defaultHostLimit ?? {};
		limiter = {
			window: policy.requests != null && policy.perMs != null ? new RateWindow(policy.requests, policy.perMs) : null,
			limit: policy.concurrency != null ? pLimit(policy.concurrency) : null
		};
		hostLimiters.set(host, limiter);
	}
	return limiter;
}
// límites de un endpoint desplegado (el objeto de ejecución es el mismo mientras dure la API)
const endpointLimiters = new WeakMap();
function endpointLimiter(endpoint) {
	let limiter = endpointLimiters.get(endpoint);
	if (limiter == null) {
		limiter = {
			window: endpoint.rateLimit != null ? new RateWindow(endpoint.rateLimit.requests, endpoint.rateLimit.perMs) : null,
			limit: pLimit(endpoint.maxConcurrentQueries ?? DEFAULT_CONCURRENCY)
		};
		endpointLimiters.set(endpoint, limiter);
	}
	return limiter;
}
// ejecuta fn dentro de los límites del endpoint y del host
// dic-26: si la espera en los límites pasa de maxWaitMs, no se hace la petición (fallo transitorio);
// se comprueba antes de cada ventana para no gastar un hueco de la ventana en una petición que no sale
async function withLimits(endpoint, host, fn, maxWaitMs = Infinity) {
	const ep = endpointLimiter(endpoint);
	const hl = hostLimiter(host);
	const queued = Date.now();
	const checkWait = () => {
		const waited = Date.now() - queued;
		if (waited > maxWaitMs)
			throw new RestError(`Endpoint "${endpoint.id}": the request waited ${waited} ms for its turn and was not sent`, { status: 503, transient: true });
	};
	const inHost = async () => {
		checkWait();
		if (hl.window != null)
			await hl.window.acquire();
		checkWait();
		return fn();
	};
	return ep.limit(async () => {
		checkWait();
		if (ep.window != null)
			await ep.window.acquire();
		return hl.limit != null ? hl.limit(inHost) : inHost();
	});
}

// --- hosts ---------------------------------------------------------------------------------
// host en config.rest.allowedHosts ("host" o "*.dominio"); sin lista, cualquiera
function hostAllowed(host) {
	const list = config.rest.allowedHosts;
	if (list == null)
		return true;
	const h = host.toLowerCase();
	return list.some(entry => {
		const e = String(entry).toLowerCase();
		return e.startsWith('*.') ? h.endsWith(e.slice(1)) && h.length > e.length - 1 : h === e;
	});
}
// comprobación de una URL para un endpoint: hosts permitidos y guardia de red (APIs que no son de root)
function checkUrl(endpoint, url) {
	if (endpoint._netGuard !== true)
		return { guarded: false };
	const u = new URL(url);
	if (!hostAllowed(u.hostname))
		throw new RestError(`Endpoint "${endpoint.id}": the host ${u.hostname} is not allowed on this server`, { status: 403 });
	try {
		const { trusted } = netGuard.assertUrlAllowed(u);
		return { guarded: !trusted };
	} catch (err) {
		throw new RestError(`Endpoint "${endpoint.id}" is not allowed: ${err.message}`, { status: 403 });
	}
}

// --- petición ------------------------------------------------------------------------------
function buildUrl(endpoint, rendered) {
	const url = new URL(endpoint.baseURL.replace(/\/+$/, '') + (rendered.path ?? ''));
	for (const [name, value] of rendered.query ?? [])
		url.searchParams.append(name, value);
	return url;
}
function logUrl(url) {
	const text = String(url);
	return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

// dic-26 (R2): peticiones de una llamada a la API a cada endpoint (en qinfo, que es de la llamada)
function takeRequest(endpoint, qinfo) {
	if (qinfo == null)
		return;
	const max = Math.min(endpoint.maxRequestsPerCall ?? config.rest.maxRequestsPerCall ?? Infinity,
		config.rest.maxRequestsPerCall ?? Infinity);
	qinfo.restRequests ??= new Map();
	const used = qinfo.restRequests.get(endpoint) ?? 0;
	if (used >= max)
		throw new RestError(`Endpoint "${endpoint.id}": more than ${max} requests in one call; the rest were not sent`, { status: 503, transient: true });
	qinfo.restRequests.set(endpoint, used + 1);
}

// JSON de la respuesta (null si es 404) o RestError
// dic-26 (R7, de paso): con { text: true } devuelve también el texto, para no volver a serializarlo
async function fetchJson(endpoint, rendered, qinfo, { text: wantText = false } = {}) {
	takeRequest(endpoint, qinfo);
	const url = buildUrl(endpoint, rendered);
	const auth = endpoint.authInfo;
	const apiKey = endpoint.apiKey;
	if (auth != null && apiKey?.in === 'query')
		url.searchParams.set(apiKey.name, auth.token);
	const headers = { Accept: 'application/json' };
	for (const [name, value] of Object.entries(endpoint.headers ?? {})) {
		if (!RESERVED_HEADERS.has(name.toLowerCase()))
			headers[name] = value;
	}
	headers['User-Agent'] = config.rest.userAgent;
	if (auth?.type === 'bearer') {
		if (apiKey?.in === 'header')
			headers[apiKey.name] = auth.token;
		else if (apiKey == null)
			headers.Authorization = `Bearer ${auth.token}`;
	}
	let body;
	if (rendered.body?.form != null) {
		body = new URLSearchParams(rendered.body.form).toString();
		headers['Content-Type'] = 'application/x-www-form-urlencoded';
	} else if (rendered.body != null && 'json' in rendered.body) {
		body = JSON.stringify(rendered.body.json);
		headers['Content-Type'] = 'application/json';
	}
	const detail = { endpoint: endpoint.id, method: rendered.method, url: logUrl(url) };
	const log = telemetry.log(qinfo);
	const start = performance.now();
	try {
		const answer = await send(endpoint, url, { method: rendered.method, headers, body }, qinfo, detail);
		if (answer != null && endpoint.errorWhen != null && await failsErrorWhen(endpoint, answer.text)) {
			detail.errorWhen = true;
			throw new RestError(`Endpoint "${endpoint.id}" answered with an error (errorWhen)`, { status: 502, transient: true });
		}
		log.debug({ event: 'http', ...detail, status: detail.status, ms: Math.round(performance.now() - start) });
		if (answer == null)
			return null;
		return wantText ? answer : answer.json;
	} catch (err) {
		log.warn({ event: 'http', ...detail, status: detail.status, error: err.message, ms: Math.round(performance.now() - start) });
		throw err;
	}
}

async function send(endpoint, startUrl, init, qinfo, detail) {
	const timeoutMs = Math.min(endpoint.timeoutMs ?? config.rest.timeoutMs, config.rest.timeoutMs);
	const maxBytes = Math.min(endpoint.maxResponseBytes ?? config.rest.maxResponseBytes, config.rest.maxResponseBytes);
	const queueTimeoutMs = config.rest.queueTimeoutMs ?? Infinity;
	const auth = endpoint.authInfo;
	let url = startUrl;
	let method = init.method;
	let body = init.body;
	let retried = false;
	for (let hops = 0; ; ) {
		// las credenciales sólo van a las URLs de su secreto (también tras una redirección)
		if (auth != null && !secretStore.urlAllowed(auth.urls, url.toString()))
			throw new RestError(`Endpoint "${endpoint.id}": ${url} is not in the urls of its secret`);
		const { guarded } = checkUrl(endpoint, url);
		const options = { method, headers: init.headers, body, redirect: 'manual' };
		if (guarded)
			options.dispatcher = netGuard.guardedAgent;
		let response;
		try {
			// dic-26: el tiempo máximo empieza al salir la petición, ya dentro de los límites
			response = await withLimits(endpoint, url.host, () => telemetry.measure(qinfo, 'http', detail, () => {
				const sent = { ...options, signal: AbortSignal.timeout(timeoutMs) };
				return auth != null && auth.type !== 'bearer'
					? new DigestClient(auth.user, auth.password, { basic: auth.type === 'basic' }).fetch(url.toString(), sent)
					: fetch(url, sent);
			}), queueTimeoutMs);
		} catch (err) {
			if (err instanceof RestError)
				throw err;
			const blocked = err instanceof netGuard.BlockedDestinationError || err.cause instanceof netGuard.BlockedDestinationError;
			if (blocked)
				throw new RestError(`Endpoint "${endpoint.id}" is not allowed: ${(err.cause ?? err).message}`, { status: 403 });
			throw new RestError(`Endpoint "${endpoint.id}" did not answer (${err.name === 'TimeoutError' ? 'timeout' : err.message})`, { transient: true });
		}
		detail.status = response.status;
		// redirección
		if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location') != null) {
			await response.body?.cancel();
			if (++hops > MAX_REDIRECTS)
				throw new RestError(`Endpoint "${endpoint.id}": too many redirections`);
			url = new URL(response.headers.get('location'), url);
			if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
				method = 'GET';
				body = undefined;
			}
			continue;
		}
		// demasiadas peticiones o servicio no disponible: un reintento, si la espera es razonable
		if ((response.status === 429 || response.status === 503) && !retried) {
			const wait = retryAfterMs(response.headers.get('retry-after'));
			await response.body?.cancel();
			if (wait != null && wait <= MAX_RETRY_WAIT_MS) {
				retried = true;
				await sleep(wait);
				continue;
			}
			metrics.endpointFailure(qinfo?.apiId, 'http', endpoint.id, `HTTP ${response.status}`);
			throw new RestError(`Endpoint "${endpoint.id}" answered ${response.status}`, { transient: true });
		}
		if (response.status === 404) {
			await response.body?.cancel();
			return null;
		}
		const text = await readText(response, maxBytes, endpoint);
		if (!response.ok && (response.status >= 500 || response.status === 429))
			metrics.endpointFailure(qinfo?.apiId, 'http', endpoint.id, `HTTP ${response.status}`);
		if (!response.ok)
			throw new RestError(`Endpoint "${endpoint.id}" answered ${response.status}`,
				{ transient: response.status >= 500 || response.status === 429 });
		if (text === '')
			return null;
		try {
			return { json: JSON.parse(text), text };
		} catch {
			throw new RestError(`Endpoint "${endpoint.id}" did not answer with JSON`);
		}
	}
}
// dic-26 (R3): condición de error del endpoint sobre la respuesta (en la instancia JSON aislada)
async function failsErrorWhen(endpoint, text) {
	const duckdbManager = require('./duckdbManager');
	let rows;
	try {
		rows = await duckdbManager.queryJson(text, errorWhenSql(endpoint.errorWhen));
	} catch (err) {
		throw new RestError(`Endpoint "${endpoint.id}": its errorWhen condition failed (${err.message})`);
	}
	return rows[0]?.failed === true;
}
function errorWhenSql(condition) {
	return `SELECT coalesce((${condition}), false) AS failed FROM response`;
}

// Retry-After en segundos o como fecha HTTP
function retryAfterMs(value) {
	if (value == null || value === '')
		return DEFAULT_RETRY_WAIT_MS;
	if (/^\d+$/.test(value.trim()))
		return Number(value.trim()) * 1000;
	const date = Date.parse(value);
	return Number.isNaN(date) ? DEFAULT_RETRY_WAIT_MS : Math.max(0, date - Date.now());
}
// cuerpo como texto sin pasar de maxBytes
async function readText(response, maxBytes, endpoint) {
	const declared = Number(response.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > maxBytes) {
		await response.body?.cancel();
		throw new RestError(`Endpoint "${endpoint.id}": the response is larger than ${maxBytes} bytes`);
	}
	if (response.body == null)
		return '';
	const chunks = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.length;
		if (size > maxBytes) {
			await response.body.cancel?.().catch(() => {});
			throw new RestError(`Endpoint "${endpoint.id}": the response is larger than ${maxBytes} bytes`);
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString('utf8');
}

module.exports = {
	RestError,
	RESERVED_HEADERS,
	errorWhenSql,
	fetchJson,
	hostAllowed,
	buildUrl
};
