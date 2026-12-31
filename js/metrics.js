// dic-26: métricas del servicio para /health: peticiones por API y tipo, llamadas a cada endpoint (con sus errores y
// latencias) y la caché. Las alimentan las hojas de la telemetría (telemetry.measure y telemetry.cacheLookup) y el
// registro de peticiones (requestLog), así que el resto del código no las toca.
// Las latencias son de las últimas RECENT llamadas (percentiles) y de todas (media y máximo). Sólo se guardan APIs que
// existen (la apiId de una URL cualquiera no crea entradas) y endpoints de su configuración.
// dic-26: se guardan en dataPath/metrics.file (config.metrics) cada saveMs y al parar, y se cargan al arrancar, así que
// las cifras son desde el primer arranque (since), no desde el último. Además, por API y día (UTC), las peticiones, sus
// errores, las llamadas a endpoints y la caché de los últimos historyDays días. El último fallo de un endpoint que viene
// del fichero se muestra, pero no pone el servicio en "degraded" hasta que vuelva a fallar en este proceso.
const fs = require('node:fs');
const path = require('node:path');

const RECENT = 256;
const FORMAT = 1;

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
		this.loaded = false; // el último fallo viene del fichero (de un proceso anterior)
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
		else {
			this.lastOk = new Date().toISOString();
			this.loaded = false;
		}
	}
	// un fallo que no fue una excepción (p. ej., un HTTP 500 de una API REST), sin contar otra llamada
	fail(error) {
		this.errors++;
		this.lastError = { at: new Date().toISOString(), message: String(error?.message ?? error).slice(0, 300) };
		this.loaded = false;
	}
	// las últimas llamadas, de la más antigua a la más reciente
	recentValues() {
		const n = Math.min(this.next, RECENT);
		const start = this.next > RECENT ? this.next % RECENT : 0;
		return Array.from({ length: n }, (_, i) => this.recent[(start + i) % RECENT]);
	}
	summary() {
		const sorted = this.recentValues().sort((a, b) => a - b);
		const n = sorted.length;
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
	// ¿falló la última llamada (de este proceso)?
	failing() {
		return !this.loaded && this.lastError != null && (this.lastOk == null || this.lastError.at > this.lastOk);
	}
	toJSON() {
		return { count: this.count, errors: this.errors, sumMs: this.sumMs, maxMs: this.maxMs,
			recent: this.recentValues().map(ms => Math.round(ms * 10) / 10), lastOk: this.lastOk, lastError: this.lastError };
	}
	static from(json) {
		const s = new Series();
		const num = v => Number.isFinite(v) && v >= 0 ? v : 0;
		s.count = num(json?.count);
		s.errors = num(json?.errors);
		s.sumMs = num(json?.sumMs);
		s.maxMs = num(json?.maxMs);
		for (const ms of (Array.isArray(json?.recent) ? json.recent : []).slice(-RECENT))
			s.recent[s.next++ % RECENT] = num(ms);
		s.lastOk = typeof json?.lastOk === 'string' ? json.lastOk : null;
		s.lastError = typeof json?.lastError?.at === 'string'
			? { at: json.lastError.at, message: String(json.lastError.message ?? '').slice(0, 300) } : null;
		s.loaded = s.lastError != null;
		return s;
	}
}

const startedAt = new Date();
let since = startedAt; // primer arranque de las cifras guardadas (o último reinicio de las cifras)
let restarts = 0; // arranques del servicio desde since, sin contar el primero
let requests = new Map(); // apiId -> Map(tipo -> { series, status4xx })
let endpoints = new Map(); // apiId -> Map(endpointId -> { source, series })
let cacheCounts = { hits: 0, misses: 0 };
let apiCache = new Map(); // apiId -> { hits, misses }
let daily = new Map(); // 'AAAA-MM-DD' (UTC) -> Map(apiId -> contadores del día)

const apiRegistry = () => require('./apiRegistry');
const known = apiId => apiId != null && apiRegistry().get(apiId) != null;
const settings = () => require('./config').metrics ?? {};

const DAY_FIELDS = ['requests', 'errors', 'status4xx', 'calls', 'callErrors', 'cacheHits', 'cacheMisses'];
function today(apiId) {
	const date = new Date().toISOString().slice(0, 10);
	let perApi = daily.get(date);
	if (perApi == null)
		daily.set(date, perApi = new Map());
	let counts = perApi.get(apiId);
	if (counts == null)
		perApi.set(apiId, counts = Object.fromEntries(DAY_FIELDS.map(f => [f, 0])));
	return counts;
}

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
	const series = endpointSeries(apiId, source, endpointId);
	if (series == null)
		return;
	series.record(ms, error);
	const day = today(apiId);
	day.calls++;
	if (error != null)
		day.callErrors++;
}
// la respuesta de una llamada que no lanzó una excepción pero falló (de restClient y composition)
function endpointFailure(apiId, source, endpointId, error) {
	const series = endpointSeries(apiId, source, endpointId);
	if (series == null)
		return;
	series.fail(error);
	today(apiId).callErrors++;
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
	today(apiId)[hit ? 'cacheHits' : 'cacheMisses']++;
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
	const day = today(apiId);
	day.requests++;
	if (status >= 500)
		day.errors++;
	if (status >= 400 && status < 500) {
		entry.status4xx++;
		day.status4xx++;
	}
}

const hitRate = ({ hits, misses }) => hits + misses === 0 ? null : Math.round(1000 * hits / (hits + misses)) / 1000;

// los días de una API, del más reciente al más antiguo (como mucho los days últimos)
function apiDays(apiId, days) {
	const out = [];
	for (const date of [...daily.keys()].sort().reverse().slice(0, days)) {
		const counts = daily.get(date).get(apiId);
		if (counts != null)
			out.push({ date, ...counts });
	}
	return out;
}

// resumen de una API: sus endpoints (todos los de la configuración, también los que no se han usado), peticiones,
// caché y, si se piden (days), sus últimos días
function apiSummary(api, { days } = {}) {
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
	const summary = { endpoints: eps, requests: reqs, cache: { ...cache, hitRate: hitRate(cache) } };
	if (days > 0)
		summary.days = apiDays(apiId, days);
	return summary;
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

// PERSISTENCIA
function filePath() {
	const { file } = settings();
	if (file == null || file === false)
		return null;
	const config = require('./config');
	return path.isAbsolute(file) ? file : path.join(config.dataPath ?? 'data', file);
}
const mapOf = (obj, fn) => new Map(Object.entries(obj != null && typeof obj === 'object' ? obj : {}).map(([k, v]) => [k, fn(v)]));
const plain = (map, fn) => Object.fromEntries([...map].map(([k, v]) => [k, fn(v)]));
const counter = v => Number.isFinite(v) && v >= 0 ? v : 0;

// lo que se guarda; sin las APIs que ya no existen ni los días de más de historyDays
function snapshot() {
	const keep = apiId => known(apiId);
	const filter = map => new Map([...map].filter(([apiId]) => keep(apiId)));
	const historyDays = settings().historyDays ?? 90;
	const oldest = new Date(Date.now() - (historyDays - 1) * 86400000).toISOString().slice(0, 10);
	const days = {};
	for (const [date, perApi] of [...daily].sort(([a], [b]) => a < b ? -1 : 1))
		if (date >= oldest) {
			const apis = plain(filter(perApi), c => ({ ...c }));
			if (Object.keys(apis).length > 0)
				days[date] = apis;
		}
	return {
		format: FORMAT,
		since: since.toISOString(),
		restarts,
		savedAt: new Date().toISOString(),
		cache: { ...cacheCounts },
		apis: Object.fromEntries([...new Set([...requests.keys(), ...endpoints.keys(), ...apiCache.keys()])].filter(keep).map(apiId => [apiId, {
			requests: plain(requests.get(apiId) ?? new Map(), e => ({ ...e.series.toJSON(), status4xx: e.status4xx })),
			endpoints: plain(endpoints.get(apiId) ?? new Map(), e => ({ source: e.source, ...e.series.toJSON() })),
			cache: { ...(apiCache.get(apiId) ?? { hits: 0, misses: 0 }) }
		}])),
		days
	};
}

// carga las cifras guardadas (al arrancar, antes de las APIs); un fichero ilegible se aparta como .bad y se empieza de cero
function load() {
	const file = filePath();
	if (file == null || !fs.existsSync(file))
		return { loaded: false };
	const logger = require('./logger');
	try {
		const data = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (data?.format !== FORMAT || Number.isNaN(Date.parse(data.since)))
			throw new Error(`unknown format ${data?.format}`);
		since = new Date(data.since);
		restarts = counter(data.restarts) + 1;
		cacheCounts = { hits: counter(data.cache?.hits), misses: counter(data.cache?.misses) };
		requests = new Map();
		endpoints = new Map();
		apiCache = new Map();
		for (const [apiId, api] of Object.entries(data.apis ?? {})) {
			requests.set(apiId, mapOf(api.requests, e => ({ series: Series.from(e), status4xx: counter(e?.status4xx) })));
			endpoints.set(apiId, mapOf(api.endpoints, e => ({ source: e?.source ?? null, series: Series.from(e) })));
			apiCache.set(apiId, { hits: counter(api.cache?.hits), misses: counter(api.cache?.misses) });
		}
		daily = mapOf(data.days, perApi => mapOf(perApi, c => Object.fromEntries(DAY_FIELDS.map(f => [f, counter(c?.[f])]))));
		return { loaded: true, since: data.since, restarts };
	} catch (error) {
		const bad = `${file}.bad-${Date.now()}`;
		try {
			fs.renameSync(file, bad);
		} catch { /* si no se puede apartar, se sobrescribirá al guardar */ }
		logger.warn(`Could not read the saved metrics (${error.message}); starting from zero, the file was moved to ${path.basename(bad)}`, { event: 'startup' });
		return { loaded: false, error: error.message };
	}
}

let saving = null;
// guarda las cifras (escritura atómica de util.saveFile); los fallos van al log
async function save() {
	const file = filePath();
	if (file == null)
		return;
	try {
		await require('./util').saveFile(file, snapshot());
	} catch (error) {
		require('./logger').error('Could not save the metrics', { event: 'metrics', error: error.message });
	}
}
// guardado periódico (no retiene el proceso)
function startSaving() {
	const { saveMs } = settings();
	if (filePath() == null || !(saveMs > 0) || saving != null)
		return;
	saving = setInterval(() => void save(), saveMs);
	saving.unref();
}
async function stopSaving() {
	if (saving != null) {
		clearInterval(saving);
		saving = null;
	}
	await save();
}
// vuelve a poner las cifras a cero (POST /health/reset)
async function reset() {
	since = new Date();
	restarts = 0;
	requests = new Map();
	endpoints = new Map();
	cacheCounts = { hits: 0, misses: 0 };
	apiCache = new Map();
	daily = new Map();
	await save();
}

module.exports = {
	startedAt,
	since: () => since,
	restarts: () => restarts,
	persistent: () => filePath() != null,
	endpointCall,
	endpointFailure,
	cacheLookup,
	request,
	apiSummary,
	failingEndpoints,
	cacheCounts: () => ({ ...cacheCounts, hitRate: hitRate(cacheCounts) }),
	load,
	save,
	startSaving,
	stopSaving,
	reset
};
