// dic-26: métricas del servicio para /health, en memoria desde que arrancó: peticiones por API y tipo, llamadas a cada
// endpoint (con sus errores y latencias) y la caché. Las alimentan las hojas de la telemetría (telemetry.measure y
// telemetry.cacheLookup) y el registro de peticiones (requestLog), así que el resto del código no las toca.
// Las latencias son de las últimas RECENT llamadas (percentiles) y de todas (media y máximo). Sólo se guardan APIs que
// existen (la apiId de una URL cualquiera no crea entradas) y endpoints de su configuración.
const RECENT = 256;

class Series {
	constructor() {
		this.count = 0;
		this.errors = 0;
		this.sumMs = 0;
		this.maxMs = 0;
		this.recent = new Float64Array(RECENT);
		this.next = 0;
		this.lastOk = null;
		this.lastError = null;
	}
	record(ms, error) {
		this.count++;
		this.sumMs += ms;
		if (ms > this.maxMs)
			this.maxMs = ms;
		this.recent[this.next % RECENT] = ms;
		this.next++;
		if (error != null)
			this.fail(error);
		else
			this.lastOk = new Date().toISOString();
	}
	// un fallo que no fue una excepción (p. ej., un HTTP 500 de una API REST), sin contar otra llamada
	fail(error) {
		this.errors++;
		this.lastError = { at: new Date().toISOString(), message: String(error?.message ?? error).slice(0, 300) };
	}
	summary() {
		const n = Math.min(this.next, RECENT);
		const sorted = Array.from(this.recent.subarray(0, n)).sort((a, b) => a - b);
		// percentil por rango más cercano: con 4 llamadas, la mediana es la 2.ª y el p95 la 4.ª
		const quantile = q => n === 0 ? null : Math.round(sorted[Math.max(0, Math.ceil(q * n) - 1)]);
		return {
			count: this.count,
			errors: this.errors,
			meanMs: this.count === 0 ? null : Math.round(this.sumMs / this.count),
			p50Ms: quantile(0.5),
			p95Ms: quantile(0.95),
			maxMs: Math.round(this.maxMs),
			lastOk: this.lastOk,
			lastError: this.lastError
		};
	}
	// ¿falló la última llamada?
	failing() {
		return this.lastError != null && (this.lastOk == null || this.lastError.at > this.lastOk);
	}
}

const startedAt = new Date();
const requests = new Map(); // apiId -> Map(tipo -> { series, status4xx })
const endpoints = new Map(); // apiId -> Map(endpointId -> { source, series })
const cacheCounts = { hits: 0, misses: 0 };
const apiCache = new Map(); // apiId -> { hits, misses }

const apiRegistry = () => require('./apiRegistry');
const known = apiId => apiId != null && apiRegistry().get(apiId) != null;

function endpointSeries(apiId, source, endpointId) {
	if (!known(apiId) || endpointId == null || apiRegistry().get(apiId).endpointsById?.[endpointId] == null)
		return null;
	let perApi = endpoints.get(apiId);
	if (perApi == null)
		endpoints.set(apiId, perApi = new Map());
	let entry = perApi.get(endpointId);
	if (entry == null)
		perApi.set(endpointId, entry = { source, series: new Series() });
	return entry.series;
}

// una llamada a un endpoint (de telemetry.measure)
function endpointCall(apiId, source, endpointId, ms, error) {
	endpointSeries(apiId, source, endpointId)?.record(ms, error);
}
// la respuesta de una llamada que no lanzó una excepción pero falló (de restClient y composition)
function endpointFailure(apiId, source, endpointId, error) {
	endpointSeries(apiId, source, endpointId)?.fail(error);
}
// una búsqueda en la caché
function cacheLookup(apiId, hit) {
	cacheCounts[hit ? 'hits' : 'misses']++;
	if (!known(apiId))
		return;
	let counts = apiCache.get(apiId);
	if (counts == null)
		apiCache.set(apiId, counts = { hits: 0, misses: 0 });
	counts[hit ? 'hits' : 'misses']++;
}
// una petición a una API (del registro de peticiones): 5xx cuenta como error
function request(apiId, kind, status, ms) {
	if (!known(apiId) || kind == null)
		return;
	let perApi = requests.get(apiId);
	if (perApi == null)
		requests.set(apiId, perApi = new Map());
	let entry = perApi.get(kind);
	if (entry == null)
		perApi.set(kind, entry = { series: new Series(), status4xx: 0 });
	entry.series.record(ms, status >= 500 ? `HTTP ${status}` : null);
	if (status >= 400 && status < 500)
		entry.status4xx++;
}

const hitRate = ({ hits, misses }) => hits + misses === 0 ? null : Math.round(1000 * hits / (hits + misses)) / 1000;

// resumen de una API: sus endpoints (todos los de la configuración, también los que no se han usado), peticiones y caché
function apiSummary(api) {
	const apiId = api.config.apiId;
	const used = endpoints.get(apiId) ?? new Map();
	const eps = {};
	for (const ep of api.config.endpoints ?? []) {
		const entry = used.get(ep.id);
		eps[ep.id] = { type: ep.type, ...(entry == null ? { count: 0, errors: 0 } : entry.series.summary()) };
		if (entry?.series.failing())
			eps[ep.id].failing = true;
	}
	const reqs = {};
	for (const [kind, entry] of requests.get(apiId) ?? [])
		reqs[kind] = { ...entry.series.summary(), status4xx: entry.status4xx };
	const cache = apiCache.get(apiId) ?? { hits: 0, misses: 0 };
	return { endpoints: eps, requests: reqs, cache: { ...cache, hitRate: hitRate(cache) } };
}
// ¿falla la última llamada de algún endpoint de estas APIs?
function failingEndpoints(apiIds) {
	const out = [];
	for (const apiId of apiIds)
		for (const [endpointId, entry] of endpoints.get(apiId) ?? [])
			if (entry.series.failing())
				out.push(`${apiId}/${endpointId}`);
	return out;
}

module.exports = {
	startedAt,
	endpointCall,
	endpointFailure,
	cacheLookup,
	request,
	apiSummary,
	failingEndpoints,
	cacheCounts: () => ({ ...cacheCounts, hitRate: hitRate(cacheCounts) })
};
