// dic-26: ESTADO DEL SERVICIO
// - GET /health: público y mínimo, para monitores (va antes del registro de peticiones: no llena los logs); dice si
//   el servicio responde y si la última llamada de algún endpoint falló ("degraded"), sin nombrar APIs ni endpoints
// - GET /health/details (root) y GET /apis/{apiId}/health (su dueño y root): por API, cada endpoint (llamadas, errores,
//   latencias, último acierto y último fallo), las peticiones por tipo y la caché; además, la caché global, los
//   ficheros (DuckDB) y el proceso. Con ?probe=true se prueba cada endpoint SPARQL (ASK {}) y de ficheros (SELECT 1);
//   los REST y los de otro CRAFTS sólo tienen lo observado (no se llama a terceros por probar)
// Las cifras son desde since: el primer arranque, si se guardan (config.metrics.file), o el de este proceso; con ?days=N
// (30 por defecto, 0 para ninguno), además los N últimos días de cada API. POST /health/reset (root) las pone a cero
// (véase metrics.js)
const express = require('express');
const { performance } = require('node:perf_hooks');

const apiRegistry = require('../apiRegistry');
const dataManager = require('../dataManager');
const duckdbManager = require('../duckdbManager');
const sparqlClient = require('../sparqlClient');
const telemetry = require('../telemetry');
const userStore = require('../userStore');
const metrics = require('../metrics');
const { route } = require('../http/errors');
const { requireRoot, requireApiAdmin, loadApi } = require('../http/access');
const { version } = require('../../package.json');

const router = express.Router();

const uptimeSeconds = () => Math.round((Date.now() - metrics.startedAt.getTime()) / 1000);
const base = status => ({ status, version, startedAt: metrics.startedAt.toISOString(), uptimeSeconds: uptimeSeconds() });
// lo que las vistas de detalle añaden: desde cuándo son las cifras y cuántos reinicios llevan
const figures = () => ({ since: metrics.since().toISOString(), restarts: metrics.restarts(), persistent: metrics.persistent() });

// la ruta pública (se registra en app.js antes del registro de peticiones y del validador)
function publicHealth(req, res) {
	res.set('Cache-Control', 'no-store');
	res.json(base(metrics.failingEndpoints(apiRegistry.ids()).length > 0 ? 'degraded' : 'ok'));
}

// prueba de los endpoints de una API: { endpointId: { ok, ms, error } } (o { probed: false })
async function probe(api) {
	const apiId = api.config.apiId;
	const out = {};
	await Promise.all((api.config.endpoints ?? []).map(async ep => {
		if (ep.type !== 'sparql' && ep.type !== 'files') {
			out[ep.id] = { probed: false };
			return;
		}
		const qinfo = { quuid: 'health', apiId, depth: 0, stats: telemetry.newStats(), nocache: true };
		const start = performance.now();
		try {
			if (ep.type === 'sparql')
				await sparqlClient.queryEndpoint(api.endpointsById[ep.id], 'ASK {}', {}, null, qinfo);
			else
				await duckdbManager.executeQuery(apiId, ep.id, 'SELECT 1 AS ok', { qinfo });
			out[ep.id] = { ok: true, ms: Math.round(performance.now() - start) };
		} catch (error) {
			out[ep.id] = { ok: false, ms: Math.round(performance.now() - start), error: String(error.message).slice(0, 300) };
		}
	}));
	return out;
}
async function apiHealth(api, withProbe, days) {
	const summary = { owner: userStore.ownerOf(api.config.apiId) ?? null, ...metrics.apiSummary(api, { days }) };
	if (withProbe)
		summary.probe = await probe(api);
	const failing = Object.values(summary.endpoints).some(ep => ep.failing)
		|| Object.values(summary.probe ?? {}).some(p => p.ok === false);
	return { status: failing ? 'degraded' : 'ok', ...summary };
}
const wantsProbe = req => req.query.probe === 'true' || req.query.probe === '1';
// ?days=N: cuántos días del histórico (30 por defecto; como mucho los que se guardan)
function wantedDays(req) {
	const max = require('../config').metrics?.historyDays ?? 90;
	const n = req.query.days == null ? 30 : Number(req.query.days);
	return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : 30;
}

router.get('/health/details', requireRoot, route('Health error', async (req, res) => {
	const apis = {};
	for (const apiId of apiRegistry.ids()) {
		const api = apiRegistry.get(apiId);
		if (api != null)
			apis[apiId] = await apiHealth(api, wantsProbe(req), wantedDays(req));
	}
	const degraded = Object.values(apis).some(api => api.status !== 'ok');
	const memory = process.memoryUsage();
	const pool = duckdbManager.poolStatus();
	res.set('Cache-Control', 'no-store');
	res.json({
		...base(degraded ? 'degraded' : 'ok'),
		...figures(),
		process: { node: process.version, rssMB: Math.round(memory.rss / 2 ** 20), heapUsedMB: Math.round(memory.heapUsed / 2 ** 20) },
		cache: { ...dataManager.cacheStatus(), ...metrics.cacheCounts() },
		files: { registeredEndpoints: pool.registered, databases: pool.storages, openDatabases: pool.open.length,
			activeQueries: pool.open.reduce((n, c) => n + c.active, 0) },
		apis
	});
}));

router.get('/apis/:apiId/health', requireApiAdmin, loadApi, route('Health error', async (req, res) => {
	res.set('Cache-Control', 'no-store');
	res.json({ apiId: req.params.apiId, ...figures(), ...await apiHealth(res.locals.api, wantsProbe(req), wantedDays(req)) });
}));

// dic-26: cifras a cero (root); con fichero, se guarda en el momento
router.post('/health/reset', requireRoot, route('Health reset error', async (req, res) => {
	await metrics.reset();
	res.json({ status: 200, message: 'The metrics have been reset', since: metrics.since().toISOString() });
}));

module.exports = router;
module.exports.publicHealth = publicHealth;
