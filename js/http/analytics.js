// Analíticas en GA4 (Measurement Protocol), por lotes (dic-26)
// Un evento "api_call" por petición. Los eventos se agrupan por client_id y se mandan cada
// FLUSH_MS o al juntar MAX_EVENTS (el máximo del protocolo), con la hora de cada uno; nunca
// afectan al servicio: sin respuesta en 2 s se abandonan, y si la cola se llena se descartan
const config = require('../config');

const MAX_EVENTS = 25;
const FLUSH_MS = 5000; // (config.gaFlushMs lo cambia, p. ej. en las pruebas)
const MAX_QUEUED = 5000;
const TIMEOUT_MS = 2000;

const queues = new Map(); // client_id -> eventos
let queued = 0;
let timer = null;
let dropped = 0;

function enabled() {
	return config.gaMeasurementId != null && config.gaApiSecret != null;
}

// encola un evento (params ya en el formato de GA4)
function track(clientId, params, name = 'api_call') {
	if (!enabled() || clientId == null)
		return;
	if (queued >= MAX_QUEUED) {
		dropped++;
		return;
	}
	let events = queues.get(clientId);
	if (events == null) {
		events = [];
		queues.set(clientId, events);
	}
	events.push({ name, timestamp_micros: Date.now() * 1000, params });
	queued++;
	if (events.length >= MAX_EVENTS) {
		queues.delete(clientId);
		queued -= events.length;
		send(clientId, events);
	}
	if (timer == null && queued > 0) {
		timer = setTimeout(flush, config.gaFlushMs ?? FLUSH_MS);
		timer.unref?.();
	}
}

// manda todo lo encolado (también al parar el servidor)
function flush() {
	if (timer != null) {
		clearTimeout(timer);
		timer = null;
	}
	const pending = [];
	for (const [clientId, events] of queues) {
		for (let i = 0; i < events.length; i += MAX_EVENTS)
			pending.push(send(clientId, events.slice(i, i + MAX_EVENTS)));
	}
	queues.clear();
	queued = 0;
	return Promise.allSettled(pending);
}

function send(clientId, events) {
	const url = `${config.gaURLbase ?? 'https://www.google-analytics.com/mp/collect'}` +
		`?measurement_id=${encodeURIComponent(config.gaMeasurementId)}&api_secret=${encodeURIComponent(config.gaApiSecret)}`;
	return fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ client_id: clientId, events }),
		signal: AbortSignal.timeout(TIMEOUT_MS)
	}).then(response => response.body?.cancel()).catch(() => {
		// las analíticas nunca afectan al servicio
	});
}

// eventos descartados por cola llena (desde la última consulta)
function takeDropped() {
	const n = dropped;
	dropped = 0;
	return n;
}

module.exports = { track, flush, enabled, takeDropped, MAX_EVENTS, FLUSH_MS };
