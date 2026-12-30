// Procedencia de los datos de un recurso (dic-26): con ?provenance=true, GET /resource y /resources añaden a cada
// recurso (y a los que lleva incrustados) "_provenance", con las fuentes de cada una de sus etiquetas:
//
//   "_provenance": { "<etiqueta>": [ { "endpoint": …, "type": "sparql" | "files" | "rest" | "crafts", … } ] }
//
// Las fuentes se deducen del modelo, no se guardan con los datos: son las que dan la etiqueta en el elemento (y en
// los que extiende), y de los extractores sólo los que encajan con la IRI del recurso (match.iriRegex), como al
// extraer. Así no cambia la caché, y la misma petición sin provenance da lo de siempre. Cada fuente lleva:
//   - sparql: url y graph del punto, y property (propiri) o path (propexpr); "computed" con altResult; input en los
//     joins (la etiqueta de la que salen sus entradas)
//   - files: file (alias), updatedAt (cuándo se subió) y, si la etiqueta es una columna, column; si sale de una
//     transformación, transform (la operación) y from (la variable de partida)
//   - rest: url (baseURL del endpoint)
//   - crafts: api (de este servidor) o url (de otro), element y, si se renombró con "as", label (la original); en las
//     APIs de este servidor, además, "sources": las fuentes de esa etiqueta en la otra API, con su IRI
// Sólo en JSON: en JSON-LD, Turtle y N-Triples no hay sitio para ella (400).
const mustache = require('mustache');

const util = require('./util');
const config = require('./config');
const duckdbManager = require('./duckdbManager');

const KEY = '_provenance';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
// otras APIs de este servidor, como mucho a esta profundidad (la composición tiene su propio límite)
const MAX_DEPTH = 8;

const dataManager = () => require('./dataManager');
const registry = () => require('./apiRegistry');
const asArray = value => value == null ? [] : Array.isArray(value) ? value : [value];
const isObject = value => value != null && typeof value === 'object' && !Array.isArray(value);

const regexes = new Map();
function regexOf(pattern) {
	let re = regexes.get(pattern);
	if (re == null) {
		re = new RegExp(pattern);
		regexes.set(pattern, re);
	}
	return re;
}
const applies = (ext, iri) => ext.match == null || regexOf(ext.match.iriRegex).test(iri);

// la IRI del recurso de la otra API (la misma, o la que forma source.iri con los grupos y las inputs)
function remoteIriOf(ext, iri) {
	if (ext.source.iri == null)
		return iri;
	const values = {};
	if (ext.match != null) {
		const m = iri.match(regexOf(ext.match.iriRegex));
		Object.assign(values, m?.groups ?? {});
	}
	for (const input of ext.inputs ?? [])
		values[input.name] = mustache.render(input.template, values, {}, util.RAW_MUSTACHE);
	const remote = mustache.render(ext.source.iri, { iri, ...values }, {}, util.RAW_MUSTACHE);
	return util.isValidIri(remote, config.maxIriLength) ? remote : null;
}

// la descripción de un endpoint (las fechas de los ficheros se ponen después, ver annotate)
function endpointOf(api, endpointId, state) {
	const ep = api.endpointsById[endpointId];
	const out = { endpoint: endpointId, type: ep?.type ?? 'sparql' };
	if (ep == null)
		return out;
	if (out.type === 'sparql') {
		out.url = ep.sparqlURI;
		if (ep.graphURI != null)
			out.graph = ep.graphURI;
	}
	else if (out.type === 'rest')
		out.url = ep.baseURL;
	else if (out.type === 'crafts') {
		if (ep.baseURL != null)
			out.url = ep.baseURL;
		else
			out.api = ep.api;
	}
	return out;
}
function fileSource(api, endpointId, file, state) {
	const out = { ...endpointOf(api, endpointId, state), file };
	state.files.push({ out, apiId: api.config.apiId, endpointId, alias: file });
	return out;
}

// la otra API de este servidor de un endpoint "crafts" (null si es de otro servidor o no está)
function localTarget(api, endpointId) {
	const ep = api.endpointsById[endpointId];
	if (ep?.type !== 'crafts' || ep.baseURL != null)
		return null;
	return registry().get(ep.api) ?? null;
}
function nested(api, endpointId, element, iri, label, state, depth) {
	const target = localTarget(api, endpointId);
	if (target == null || iri == null || target.modelById[element] == null || depth >= MAX_DEPTH)
		return null;
	return sourcesOf(target, element, iri, state, depth + 1).get(label) ?? null;
}
function craftsSource(api, endpointId, element, iri, label, original, state, depth) {
	const out = { ...endpointOf(api, endpointId, state), element };
	if (original != null && original !== label)
		out.label = original;
	const sources = nested(api, endpointId, element, iri, original ?? label, state, depth);
	if (sources != null) {
		out.iri = iri;
		out.sources = sources;
	}
	return out;
}

// etiqueta -> fuentes del recurso iri de un elemento
function sourcesOf(api, melId, iri, state, depth = 0) {
	const mel = api.modelById[melId];
	const map = new Map();
	if (mel == null)
		return map;
	const melext = dataManager().getExtendedMel(api, mel);
	const add = (label, source) => {
		if (!map.has(label))
			map.set(label, []);
		map.get(label).push(source);
	};
	const sparql = (item, extra = {}) => {
		const out = { ...endpointOf(api, item.endpoint, state) };
		if (item.propiri != null)
			out.property = item.propiri;
		else if (item.propexpr != null)
			out.path = item.propexpr;
		if (item.altResult != null)
			out.computed = true;
		return { ...out, ...extra };
	};
	for (const item of melext.types)
		add(item.label, sparql(item, { property: RDF_TYPE }));
	for (const item of melext.props)
		if (!item.writeonly)
			add(item.label, sparql(item));
	for (const item of melext.joins)
		add(item.label, sparql(item, { input: item.input?.source?.label }));
	for (const ext of melext.extractors) {
		if (!applies(ext, iri))
			continue;
		const type = api.endpointsById[ext.source.endpoint]?.type;
		if (type === 'crafts') {
			const remote = remoteIriOf(ext, iri);
			for (const out of ext.output ?? []) {
				const label = out.as ?? out.label;
				add(label, craftsSource(api, ext.source.endpoint, ext.source.element, remote, label, out.label, state, depth));
			}
			continue;
		}
		const base = () => type === 'files'
			? fileSource(api, ext.source.endpoint, ext.source.file, state)
			: endpointOf(api, ext.source.endpoint, state);
		if (ext.container != null) {
			add(ext.container, base());
			continue;
		}
		const columns = new Map((ext.output ?? []).map(out => [out.label, out.column]));
		const transforms = new Map((ext.transforms ?? []).map(t => [t.variable, t]));
		for (const label of ext.labels ?? (ext.output ?? []).map(out => out.as ?? out.label)) {
			const source = base();
			const transform = transforms.get(label);
			if (transform != null) {
				source.transform = transform.operation;
				if (transform.source != null)
					source.from = columns.get(transform.source) ?? transform.source;
			}
			else if (columns.has(label) && columns.get(label) != null)
				source.column = columns.get(label);
			add(label, source);
		}
	}
	// elemento delegado: lo que no sale de lo propio viene de la otra API (si es de este servidor, con sus fuentes)
	if (melext.source != null) {
		const remoteMap = (() => {
			const target = localTarget(api, melext.source.endpoint);
			if (target == null || target.modelById[melext.source.element] == null || depth >= MAX_DEPTH)
				return null;
			return sourcesOf(target, melext.source.element, iri, state, depth + 1);
		})();
		map.set(DELEGATED, { endpoint: melext.source.endpoint, element: melext.source.element, remoteMap });
	}
	return map;
}
const DELEGATED = Symbol('delegated');

// etiqueta (o container) -> elemento incrustado, para seguir a los recursos que lleva el recurso
function embedsOf(api, melId) {
	const mel = api.modelById[melId];
	const labels = new Map();
	const fields = new Map();
	if (mel == null)
		return { labels, fields };
	const melext = dataManager().getExtendedMel(api, mel);
	const field = (container, label, targetId) => {
		if (!fields.has(container))
			fields.set(container, new Map());
		fields.get(container).set(label, targetId);
	};
	for (const item of [...melext.types, ...melext.props, ...melext.joins]) {
		if (item.embed && item.targetId != null)
			labels.set(item.label, item.targetId);
		for (const f of item.rows ?? [])
			if (f.embed && f.targetId != null)
				field(item.label, f.label, f.targetId);
	}
	for (const ext of melext.extractors)
		for (const t of ext.targets ?? [])
			if (t.embed && t.targetId != null) {
				if (ext.container != null)
					field(ext.container, t.label, t.targetId);
				else
					labels.set(t.label, t.targetId);
			}
	for (const t of melext.targets)
		if (t.embed && t.targetId != null) {
			if (t.container != null)
				field(t.container, t.label, t.targetId);
			else
				labels.set(t.label, t.targetId);
		}
	return { labels, fields };
}

// una copia del recurso con su procedencia (y la de los recursos incrustados), sin tocar el original (sus valores
// pueden ser los de la caché)
function withProvenance(api, melId, obj, state, depth = 0) {
	if (!isObject(obj) || typeof obj.iri !== 'string')
		return obj;
	const sources = sourcesOf(api, melId, obj.iri, state);
	const delegated = sources.get(DELEGATED);
	const { labels: embedded, fields } = embedsOf(api, melId);
	const out = {};
	const provenance = {};
	const embedOne = (value, targetId) => isObject(value) && typeof value.iri === 'string' && depth < MAX_DEPTH
		? withProvenance(api, targetId, value, state, depth + 1) : value;
	for (const [label, value] of Object.entries(obj)) {
		if (label === 'iri' || label === KEY) {
			out[label] = value;
			continue;
		}
		let list = sources.get(label);
		if (list == null && delegated != null) {
			const remoteList = delegated.remoteMap?.get(label);
			const src = { ...endpointOf(api, delegated.endpoint, state), element: delegated.element };
			if (remoteList != null) {
				src.iri = obj.iri;
				src.sources = remoteList;
			}
			list = [src];
		}
		if (list != null)
			provenance[label] = list;
		// los recursos incrustados, cada uno con la suya
		if (embedded.has(label))
			out[label] = Array.isArray(value) ? value.map(v => embedOne(v, embedded.get(label))) : embedOne(value, embedded.get(label));
		else if (fields.has(label)) {
			const rowFields = fields.get(label);
			const row = r => {
				if (!isObject(r))
					return r;
				const copy = { ...r };
				for (const [f, targetId] of rowFields)
					if (copy[f] != null)
						copy[f] = Array.isArray(copy[f]) ? copy[f].map(v => embedOne(v, targetId)) : embedOne(copy[f], targetId);
				return copy;
			};
			out[label] = Array.isArray(value) ? value.map(row) : row(value);
		}
		else
			out[label] = value;
	}
	out[KEY] = provenance;
	return out;
}

// los recursos (de getData) con su procedencia; las fechas de los ficheros, de sus endpoints (una vez cada uno)
async function annotate(api, melId, objs) {
	const state = { files: [] };
	const result = objs.map(obj => withProvenance(api, melId, obj, state));
	const lists = new Map();
	for (const { apiId, endpointId } of state.files) {
		const key = `${apiId}|${endpointId}`;
		if (!lists.has(key))
			lists.set(key, duckdbManager.listFiles(apiId, endpointId).catch(() => []));
	}
	const files = new Map();
	for (const [key, promise] of lists)
		files.set(key, new Map((await promise).map(f => [f.alias, f])));
	for (const { out, apiId, endpointId, alias } of state.files) {
		const f = files.get(`${apiId}|${endpointId}`)?.get(alias);
		if (f?.updatedAt != null)
			out.updatedAt = f.updatedAt;
	}
	return result;
}

// ?provenance=true (también "1"); con otro valor, sin ella
function wanted(req) {
	const value = req.query.provenance;
	return value === true || value === 'true' || value === '1';
}

module.exports = { KEY, annotate, wanted };
