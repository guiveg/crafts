// dic-26: representación JSON-LD de los recursos (GET /resource y /resources con Accept: application/ld+json)
//
// El JSON de siempre no cambia: esto es una segunda representación de las mismas URLs, para las APIs con
// "jsonld" en su configuración. Se construye sobre el recurso ya formateado (después de la caché), así que
// vale igual para etiquetas de SPARQL, ficheros, REST u otras APIs. Las claves son las mismas etiquetas; un
// contexto por elemento (GET /apis/{apiId}/context.jsonld?id=..., público) dice qué es cada una. Los
// elementos incrustados llevan el contexto de su elemento (contextos por propiedad de JSON-LD 1.1), así
// que una etiqueta puede tener predicados distintos en dos elementos.
//
// De dónde sale el término de cada etiqueta:
// - types sin altResult: rdf:type (IRIs)
// - props: propiri, o propexpr "<p>" o "^<p>" (@reverse); las IRIs (proptype object o targetId) con
//   @type @id, y los literales con su "datatype" o, sin él, como posibles textos con idioma (@language)
// - extractores de ficheros y REST: el tipo, de output[].datatype (o @id si la etiqueta está en targets);
//   el predicado, de la configuración (las columnas no tienen)
// - extractores "crafts" y elementos delegados de una API de este servidor con "jsonld": su término allí
// - jsonld.terms de la configuración: añade o cambia el predicado y el tipo, o quita la etiqueta (null)
// No se deducen (y se omiten salvo que la configuración los declare): altResult (un valor fabricado, no una
// tripla), props con transforms (el valor ya no es el del punto SPARQL), propexpr con alternativas o
// secuencias, joins (el sujeto es el valor de otra etiqueta, no el recurso) y las etiquetas sin predicado.
// Las etiquetas omitidas se avisan al publicar.
//
// Los valores se convierten para que sus triplas sean correctas: un decimal con @type xsd:decimal va como
// texto (un número JSON con decimales y ese tipo daría "2.35E1"), los textos con idioma de una etiqueta
// se juntan en un mapa de idiomas ({"es": [...], "en": ...}; un array de objetos {idioma: texto} serían
// nodos vacíos), y un objeto que no es un recurso va como literal JSON.
//
// dic-26: un término con "via" pone el valor en un nodo intermedio, como pide GeoSPARQL para las geometrías
// (recurso geo:hasGeometry nodo, nodo geo:asWKT "POINT(…)"^^geo:wktLiteral): en JSON-LD, la etiqueta es un objeto
// { iri?, value } con un contexto propio; sin "viaIri", el nodo es un nodo en blanco. El JSON no cambia.
const mustache = require('mustache');
const config = require('./config');
const util = require('./util');
const dataManager = require('./dataManager');

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const GEO = 'http://www.opengis.net/ont/geosparql#';
const BUILTIN_PREFIXES = Object.freeze({
	xsd: XSD,
	rdf: RDF,
	rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
	owl: 'http://www.w3.org/2002/07/owl#',
	geo: GEO
});
const RDF_TYPE = RDF + 'type';
const OUTPUT_TYPES = { iri: '@id', wkt: GEO + 'wktLiteral', json: '@json' };
// tipos en los que un número JSON entero se escribe bien (JSON-LD lo pasa a la forma de xsd:integer)
const INTEGER_FRIENDLY = new Set(['integer', 'decimal', 'long', 'int', 'short', 'byte', 'nonNegativeInteger', 'positiveInteger',
	'negativeInteger', 'nonPositiveInteger', 'unsignedLong', 'unsignedInt', 'unsignedShort', 'unsignedByte'].map(t => XSD + t));
// tipos en los que cualquier número JSON se escribe bien (forma de xsd:double)
const DOUBLE_FRIENDLY = new Set([XSD + 'double', XSD + 'float']);
const LANG_TAG = /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/;

const MEDIA_TYPE = 'application/ld+json';

class JsonldError extends Error {}

const isPlainObject = v => v != null && typeof v === 'object' && !Array.isArray(v);
const asArray = v => Array.isArray(v) ? v : [v];
const apiRegistry = () => require('./apiRegistry');

// ---------------------------------------------------------------------------------------------
// IRIs de la configuración: absolutas o CURIEs con un prefijo de jsonld.prefixes (o xsd, rdf, rdfs, owl, geo)
function prefixesOf(api) {
	return { ...BUILTIN_PREFIXES, ...(api.config.jsonld?.prefixes ?? {}) };
}
function resolveIri(value, prefixes, where) {
	if (typeof value !== 'string' || value.length === 0)
		throw new JsonldError(`${where}: an IRI or a CURIE is needed`);
	const m = /^([A-Za-z][A-Za-z0-9_.-]*):(.*)$/.exec(value);
	if (m != null && !m[2].startsWith('//') && Object.hasOwn(prefixes, m[1]))
		return prefixes[m[1]] + m[2];
	if (/^(?:https?:\/\/[^\s<>"{}|\\^`]+|urn:[^\s<>"{}|\\^`]+)$/.test(value))
		return value;
	if (m != null && !m[2].startsWith('//'))
		throw new JsonldError(`${where}: unknown prefix "${m[1]}" in "${value}" (declare it in jsonld.prefixes)`);
	throw new JsonldError(`${where}: "${value}" is not an absolute IRI nor a CURIE`);
}
function resolveType(value, prefixes, where) {
	if (value === '@id' || value === '@json')
		return value;
	return resolveIri(value, prefixes, where);
}

// predicado de una propexpr sencilla: "<p>" o "^<p>"
function simplePath(expr) {
	const m = /^\s*(\^?)\s*<([^<>\s]+)>\s*$/.exec(expr ?? '');
	return m == null ? null : { reverse: m[1] === '^', iri: m[2] };
}

// ---------------------------------------------------------------------------------------------
// TÉRMINOS DE UN ELEMENTO
// def: { id | reverse, type ('@id', '@json' o un datatype), container ('@language'), element ({ apiId, melId }:
// los recursos de ese elemento, incrustados o por su IRI), fields (Map, en las etiquetas que son containers) }
// Un def sin id ni reverse no tiene predicado: la etiqueta se omite (reasons dice por qué).
const termsCache = new WeakMap();

function termsOf(api, melId) {
	let perApi = termsCache.get(api);
	if (perApi == null) {
		perApi = new Map();
		termsCache.set(api, perApi);
	}
	const cached = perApi.get(melId);
	// lo heredado de otras APIs vale mientras sean las mismas (una API publicada de nuevo es otro objeto)
	if (cached != null && [...cached.deps].every(([id, dep]) => apiRegistry().get(id) === dep))
		return cached;
	const computed = computeTerms(api, melId, new Set());
	perApi.set(melId, computed);
	return computed;
}

// API y elemento de otra API de este servidor (endpoint "crafts" con "api"), si tiene "jsonld"
function otherElement(api, endpointId, elementId) {
	const ep = api.endpointsById[endpointId];
	if (ep?.type !== 'crafts' || ep.api == null)
		return null;
	const other = apiRegistry().get(ep.api);
	if (other?.config.jsonld == null || other.modelById[elementId] == null)
		return null;
	return other;
}

function computeTerms(api, melId, visiting) {
	const key = `${api.config.apiId}|${melId}`;
	const result = { defs: new Map(), reasons: new Map(), deps: new Map(), labels: new Set() };
	if (visiting.has(key))
		return result;
	visiting.add(key);
	const mel = api.modelById[melId];
	if (mel == null)
		return result;
	const melext = dataManager.getExtendedMel(api, mel);
	const local = targetId => targetId == null ? undefined : { apiId: api.config.apiId, melId: targetId };
	const omit = (label, reason) => {
		result.labels.add(label);
		if (!result.defs.has(label) && !result.reasons.has(label))
			result.reasons.set(label, reason);
	};
	const put = (label, def) => {
		result.labels.add(label);
		result.reasons.delete(label);
		if (!result.defs.has(label))
			result.defs.set(label, def);
	};
	const inherit = (other, otherMelId) => {
		result.deps.set(other.config.apiId, other);
		const sub = other === api ? computeTerms(api, otherMelId, visiting) : termsOfVisiting(other, otherMelId, visiting);
		for (const [id, dep] of sub.deps)
			result.deps.set(id, dep);
		return sub;
	};

	for (const item of melext.types) {
		if (item.writeonly)
			continue;
		if (item.altResult != null)
			omit(item.label, 'altResult');
		else if (item.transforms?.length)
			omit(item.label, 'transforms');
		else
			put(item.label, { id: RDF_TYPE, type: '@id', element: local(item.targetId) });
	}
	for (const item of melext.props) {
		if (item.writeonly)
			continue;
		if (item.altResult != null) {
			omit(item.label, 'altResult');
			continue;
		}
		if (item.transforms?.length) {
			omit(item.label, 'transforms');
			continue;
		}
		const def = item.rows != null ? { fields: new Map(item.rows.map(field => [field.label, fieldTerm(field, local)])) }
			: valueTerm(item, local);
		if (item.propiri != null)
			def.id = item.propiri;
		else {
			const path = simplePath(item.propexpr);
			if (path == null || (path.reverse && def.type !== '@id' && def.fields == null)) {
				result.defs.set(item.label, def);
				result.labels.add(item.label);
				result.reasons.set(item.label, 'propexpr');
				continue;
			}
			def[path.reverse ? 'reverse' : 'id'] = path.iri;
		}
		put(item.label, def);
	}
	for (const item of melext.joins)
		omit(item.label, 'join');

	for (const ext of melext.extractors) {
		const ep = api.endpointsById[ext.source?.endpoint];
		if (ep?.type === 'crafts') {
			const other = otherElement(api, ext.source.endpoint, ext.source.element);
			const sub = other == null ? null : inherit(other, ext.source.element);
			for (const out of ext.output ?? []) {
				const label = out.as ?? out.label;
				const def = sub?.defs.get(out.label);
				if (def != null && (def.id != null || def.reverse != null))
					put(label, def);
				else
					// dic-26: la otra API la deja fuera a propósito (término null): aquí también, sin aviso
					omit(label, other == null ? 'other API without jsonld'
						: sub.reasons.get(out.label) === 'omitted' ? 'omitted' : 'no term in the other API');
			}
			continue;
		}
		// ficheros y REST: el tipo, de las salidas; el predicado, de la configuración
		const labels = ext.labels ?? (ext.output ?? []).map(out => out.as ?? out.label);
		const outputs = new Map((ext.output ?? []).map(out => [out.label, out]));
		const transformed = new Set((ext.transforms ?? []).map(t => t.variable));
		const targets = new Map((ext.targets ?? []).map(t => [t.label, t]));
		const typed = label => {
			const target = targets.get(label);
			if (target != null)
				return { type: '@id', element: local(target.targetId) };
			if (transformed.has(label))
				return {};
			const datatype = outputs.get(label)?.datatype;
			if (datatype == null)
				return {};
			return { type: OUTPUT_TYPES[datatype] ?? resolveIri(datatype, BUILTIN_PREFIXES, `"${label}"`) };
		};
		if (ext.container != null) {
			let def = result.defs.get(ext.container);
			if (def == null) {
				def = { fields: new Map() };
				result.defs.set(ext.container, def);
				result.labels.add(ext.container);
				result.reasons.set(ext.container, 'no predicate');
			}
			def.fields ??= new Map();
			for (const label of labels)
				if (!def.fields.has(label))
					def.fields.set(label, typed(label));
			continue;
		}
		for (const label of labels) {
			if (result.defs.has(label))
				continue;
			result.defs.set(label, typed(label));
			result.labels.add(label);
			result.reasons.set(label, 'no predicate');
		}
	}

	// elemento delegado en otra API de este servidor: sus términos, con los targets de este
	if (melext.source != null) {
		const other = otherElement(api, melext.source.endpoint, melext.source.element);
		if (other != null) {
			const sub = inherit(other, melext.source.element);
			for (const [label, def] of sub.defs)
				if (def.id != null || def.reverse != null)
					put(label, cloneDef(def));
			for (const label of sub.labels)
				if (!result.defs.has(label))
					omit(label, sub.reasons.get(label) === 'omitted' ? 'omitted' : 'no term in the other API');
		}
		for (const tgt of melext.targets ?? []) {
			if (tgt.container == null) {
				const def = result.defs.get(tgt.label) ?? {};
				result.defs.set(tgt.label, { ...def, type: '@id', element: local(tgt.targetId) });
				result.labels.add(tgt.label);
				if (def.id == null && def.reverse == null && !result.reasons.has(tgt.label))
					result.reasons.set(tgt.label, 'no predicate');
				continue;
			}
			const cdef = result.defs.get(tgt.container) ?? { fields: new Map() };
			cdef.fields ??= new Map();
			cdef.fields.set(tgt.label, { ...(cdef.fields.get(tgt.label) ?? {}), type: '@id', element: local(tgt.targetId) });
			result.defs.set(tgt.container, cdef);
			result.labels.add(tgt.container);
			if (cdef.id == null && !result.reasons.has(tgt.container))
				result.reasons.set(tgt.container, 'no predicate');
		}
	}

	// la configuración (de los ancestros a este elemento) manda
	applyConfiguredTerms(api, mel, result);
	visiting.delete(key);
	return result;
}
// término de una prop (o de un campo de sus filas) por su proptype, targetId y datatype, sin el predicado
function valueTerm(item, local) {
	const isIri = item.proptype === 'object' || item.targetId != null;
	const type = isIri ? '@id' : item.datatype != null ? resolveIri(item.datatype, BUILTIN_PREFIXES, `"${item.label}"`) : undefined;
	const def = { type, element: local(item.targetId) };
	if (type == null)
		def.container = '@language';
	return def;
}
// campo de las filas de nodos en blanco de una prop ("rows"): su término, con el predicado si es sencillo
function fieldTerm(field, local) {
	const def = valueTerm(field, local);
	if (field.propiri != null)
		def.id = field.propiri;
	else {
		const path = simplePath(field.propexpr);
		if (path != null && (!path.reverse || def.type === '@id'))
			def[path.reverse ? 'reverse' : 'id'] = path.iri;
	}
	return def;
}
function termsOfVisiting(api, melId, visiting) {
	// otra API: con caché si no hay un ciclo en curso
	if (visiting.size === 0)
		return termsOf(api, melId);
	return computeTerms(api, melId, visiting);
}
function cloneDef(def) {
	const out = { ...def };
	if (def.fields != null)
		out.fields = new Map([...def.fields].map(([k, v]) => [k, cloneDef(v)]));
	return out;
}

function ancestry(api, mel) {
	const chain = [];
	const seen = new Set();
	for (let m = mel; m != null && !seen.has(m.id); m = m.extends == null ? null : api.modelById[m.extends]) {
		seen.add(m.id);
		chain.unshift(m.id);
	}
	return chain;
}
function overlay(def, value, prefixes, where) {
	if (typeof value === 'string') {
		const out = { ...(def ?? {}), id: resolveIri(value, prefixes, where) };
		delete out.reverse;
		return out;
	}
	const out = { ...(def ?? {}) };
	if (value['@id'] != null && value['@reverse'] != null)
		throw new JsonldError(`${where}: "@id" and "@reverse" cannot go together`);
	if (value['@id'] != null) {
		out.id = resolveIri(value['@id'], prefixes, where);
		delete out.reverse;
	}
	if (value['@reverse'] != null) {
		out.reverse = resolveIri(value['@reverse'], prefixes, where);
		delete out.id;
	}
	if (value['@type'] !== undefined) {
		if (value['@type'] === null)
			delete out.type;
		else
			out.type = resolveType(value['@type'], prefixes, where);
	}
	if (value['@container'] !== undefined) {
		if (value['@container'] === null)
			delete out.container;
		else
			out.container = value['@container'];
	}
	// dic-26: idioma de los textos sin idioma de la etiqueta (labelEs, vulgarNameEn…), como "@language" de JSON-LD
	if (value['@language'] !== undefined) {
		if (value['@language'] === null)
			delete out.language;
		else if (typeof value['@language'] !== 'string' || !LANG_TAG.test(value['@language']))
			throw new JsonldError(`${where}: "@language" must be a language tag, such as "es"`);
		else
			out.language = value['@language'];
	}
	if (out.language != null && (out.type != null || out.container != null || out.fields != null))
		throw new JsonldError(`${where}: "@language" is for texts: not with "@type", "@container" or "fields"`);
	if (out.reverse != null) {
		if (out.type != null && out.type !== '@id')
			throw new JsonldError(`${where}: a "@reverse" term only takes IRIs ("@type": "@id")`);
		out.type = '@id';
		delete out.container;
	}
	// dic-26: nodo intermedio (GeoSPARQL: geo:hasGeometry/geo:asWKT): el valor va en un nodo propio, enlazado al
	// recurso con "via"; con "viaIri", el nodo tiene IRI (una plantilla Mustache con {{{iri}}}, la del recurso)
	if (value.via !== undefined || value.viaIri !== undefined) {
		if (where.includes('.fields.'))
			throw new JsonldError(`${where}: "via" is not for the fields of a container`);
		if (value.via === null) {
			delete out.via;
			delete out.viaIri;
		} else {
			if (value.via != null)
				out.via = resolveIri(value.via, prefixes, `${where}.via`);
			if (out.via == null)
				throw new JsonldError(`${where}: "viaIri" needs "via"`);
			if (value.viaIri != null) {
				if (typeof value.viaIri !== 'string' || !/{{{?\s*iri\s*}}}?/.test(value.viaIri))
					throw new JsonldError(`${where}.viaIri: a template with the IRI of the resource ({{{iri}}}), such as "{{{iri}}}/geometry"`);
				try {
					mustache.parse(value.viaIri);
				} catch (error) {
					throw new JsonldError(`${where}.viaIri: ${error.message}`);
				}
				out.viaIri = value.viaIri;
			}
		}
	}
	if (out.via != null && (out.reverse != null || out.fields != null))
		throw new JsonldError(`${where}: "via" is not for "@reverse" terms or containers`);
	if (value.fields != null) {
		if (def?.fields == null)
			throw new JsonldError(`${where}: "fields" is only for labels that are containers`);
		out.fields = new Map(def.fields);
		for (const [field, fvalue] of Object.entries(value.fields)) {
			const fwhere = `${where}.fields.${field}`;
			if (!out.fields.has(field))
				throw new JsonldError(`${fwhere}: the container has no field "${field}"`);
			out.fields.set(field, fvalue === null ? { omitted: true } : overlay(out.fields.get(field), fvalue, prefixes, fwhere));
		}
	}
	return out;
}
function applyConfiguredTerms(api, mel, result) {
	const terms = api.config.jsonld?.terms;
	if (terms == null)
		return;
	const prefixes = prefixesOf(api);
	// las etiquetas de un elemento delegado en una API de otro servidor (o sin jsonld) no se conocen aquí
	const source = dataManager.getExtendedMel(api, mel).source;
	const unknownLabels = source != null && otherElement(api, source.endpoint, source.element) == null;
	for (const elementId of ancestry(api, mel)) {
		for (const [label, value] of Object.entries(terms[elementId] ?? {})) {
			const where = `jsonld.terms.${elementId}.${label}`;
			if (!result.labels.has(label) && !unknownLabels)
				throw new JsonldError(`${where}: the element "${mel.id}" has no label "${label}"`);
			result.labels.add(label);
			if (value === null) {
				result.defs.delete(label);
				result.reasons.set(label, 'omitted');
				continue;
			}
			const def = overlay(result.defs.get(label), value, prefixes, where);
			result.defs.set(label, def);
			if (def.id != null || def.reverse != null)
				result.reasons.delete(label);
		}
	}
}

const mapped = def => def != null && !def.omitted && (def.id != null || def.reverse != null);

// ---------------------------------------------------------------------------------------------
// CONTEXTO
function contextUrl(apiId, melId) {
	return `${config.scheme}://${config.authority}${config.prepath ?? ''}/apis/${encodeURIComponent(apiId)}/context.jsonld?id=${encodeURIComponent(melId)}`;
}
// la etiqueta de un nodo intermedio, sin "via": la del valor dentro del nodo
const VIA_KEY = 'value';
const innerOf = def => {
	const { via, viaIri, ...inner } = def;
	return inner;
};
function termDefinition(def) {
	if (def.via != null)
		return { '@id': def.via, '@context': { [VIA_KEY]: termDefinition(innerOf(def)) } };
	const out = def.reverse != null ? { '@reverse': def.reverse } : { '@id': def.id };
	if (def.fields != null) {
		const fields = {};
		for (const [field, fdef] of def.fields)
			if (mapped(fdef))
				fields[field] = termDefinition(fdef);
		out['@context'] = fields;
		// los valores sueltos de la etiqueta (no filas) toman su "@type"
		if (def.type != null)
			out['@type'] = def.type;
		return out;
	}
	if (def.type != null)
		out['@type'] = def.type;
	if (def.container != null)
		out['@container'] = def.container;
	if (def.language != null)
		out['@language'] = def.language;
	if (def.element != null)
		out['@context'] = contextUrl(def.element.apiId, def.element.melId);
	return out;
}
// contexto del elemento: { "@context": { ... } }
function contextOf(api, melId) {
	const { defs } = termsOf(api, melId);
	const ctx = { '@version': 1.1, iri: '@id' };
	for (const [label, def] of defs)
		if (mapped(def))
			ctx[label] = termDefinition(def);
	return { '@context': ctx };
}

// ---------------------------------------------------------------------------------------------
// REPRESENTACIÓN DE UN RECURSO
function apiOf(apiId, fallback) {
	return apiId === fallback.config.apiId ? fallback : apiRegistry().get(apiId);
}
// número como texto sin exponente (para xsd:decimal y demás)
function lexical(n) {
	const s = String(n);
	if (!/e/i.test(s))
		return s;
	return n.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 100 });
}
function typedValue(type, v) {
	if (isPlainObject(v) || Array.isArray(v))
		return JSON.stringify(v);
	if (typeof v === 'number') {
		if (DOUBLE_FRIENDLY.has(type) || (Number.isInteger(v) && INTEGER_FRIENDLY.has(type)))
			return v;
		return lexical(v);
	}
	if (typeof v === 'boolean')
		return type === XSD + 'boolean' ? v : String(v);
	return v;
}
// objeto {idioma: texto o [textos]}
function isLanguageMap(v) {
	if (!isPlainObject(v))
		return false;
	const entries = Object.entries(v);
	return entries.length > 0 && entries.every(([k, val]) => LANG_TAG.test(k)
		&& (typeof val === 'string' || (Array.isArray(val) && val.every(x => typeof x === 'string'))));
}
const languageObjects = map => Object.entries(map).flatMap(([lang, val]) => asArray(val).map(text => ({ '@value': text, '@language': lang })));
function untypedValue(v) {
	if (isPlainObject(v) || Array.isArray(v))
		return { '@value': v, '@type': '@json' };
	return v;
}
function languageValues(value) {
	const items = asArray(value);
	if (items.every(isLanguageMap)) {
		const merged = {};
		for (const map of items)
			for (const [lang, val] of Object.entries(map))
				(merged[lang] ??= []).push(...asArray(val));
		for (const lang of Object.keys(merged))
			if (merged[lang].length === 1)
				merged[lang] = merged[lang][0];
		return merged;
	}
	// mezcla de textos con idioma y sin él: objetos de valor
	const out = items.flatMap(v => isLanguageMap(v) ? languageObjects(v) : [untypedValue(v)]);
	return out.length === 1 ? out[0] : out;
}
function renderValue(api, def, value) {
	const keepShape = vals => Array.isArray(value) ? vals : vals[0];
	if (def.fields != null) {
		// dic-26: una etiqueta que es container en un extractor y valores sueltos en otro (las especies de una tesela original
		// y las de una agregada): los valores sueltos van con el predicado y el "@type" del término
		const items = asArray(value);
		const rows = items.filter(isPlainObject).map(row => renderRow(api, def.fields, row));
		const loose = items.filter(v => !isPlainObject(v));
		if (loose.length > 0) {
			const plain = renderValue(api, { ...def, fields: null }, loose);
			rows.push(...asArray(plain ?? []));
		}
		return rows.length === 0 ? undefined : keepShape(rows);
	}
	if (def.type === '@json')
		return value;
	if (def.type === '@id' || def.element != null) {
		const vals = asArray(value).map(v => {
			if (!isPlainObject(v))
				return v;
			if (def.element != null) {
				const target = apiOf(def.element.apiId, api);
				return target == null ? (v.iri ?? null) : renderNode(target, def.element.melId, v);
			}
			return v.iri ?? null;
		}).filter(v => v != null);
		return vals.length === 0 ? undefined : keepShape(vals);
	}
	if (def.container === '@language')
		return languageValues(value);
	if (def.type != null)
		return keepShape(asArray(value).map(v => typedValue(def.type, v)));
	return keepShape(asArray(value).map(untypedValue));
}
function renderRow(api, fields, row) {
	const out = {};
	if (typeof row.iri === 'string')
		out.iri = row.iri;
	for (const [field, value] of Object.entries(row)) {
		if (field === 'iri' || value == null)
			continue;
		const fdef = fields.get(field);
		if (!mapped(fdef))
			continue;
		const v = renderValue(api, fdef, value);
		if (v !== undefined)
			out[field] = v;
	}
	return out;
}
// nodo JSON-LD de un recurso (sin @context): las etiquetas con término, con sus valores convertidos
function renderNode(api, melId, obj) {
	const { defs } = termsOf(api, melId);
	const out = {};
	if (obj.iri != null)
		out.iri = obj.iri;
	for (const [label, value] of Object.entries(obj)) {
		if (label === 'iri' || value == null)
			continue;
		const def = defs.get(label);
		if (!mapped(def))
			continue;
		if (def.via != null) {
			// todos los valores de la etiqueta, en un nodo: { iri?, value }
			const v = renderValue(api, innerOf(def), value);
			if (v === undefined)
				continue;
			const node = {};
			const iri = def.viaIri != null && typeof obj.iri === 'string'
				? mustache.render(def.viaIri, { iri: obj.iri }, {}, { escape: x => String(x) }) : null;
			if (iri != null && util.isValidIri(iri, config.maxIriLength))
				node.iri = iri;
			node[VIA_KEY] = v;
			out[label] = node;
			continue;
		}
		const v = renderValue(api, def, value);
		if (v !== undefined)
			out[label] = v;
	}
	return out;
}
// documento de un recurso y de varios
function resourceDocument(api, melId, obj) {
	return { '@context': contextUrl(api.config.apiId, melId), ...renderNode(api, melId, obj) };
}
function resourcesDocument(api, melId, objs) {
	return { '@context': contextUrl(api.config.apiId, melId), '@graph': objs.map(obj => renderNode(api, melId, obj)) };
}

// ---------------------------------------------------------------------------------------------
// NEGOCIACIÓN: ?format=json|jsonld|ttl|nt manda; si no, Accept (con empate o */*, el JSON de siempre).
// Turtle y N-Triples (rdf.js) salen de los mismos términos que JSON-LD
const FORMATS = { json: 'application/json', jsonld: MEDIA_TYPE, ttl: 'text/turtle', nt: 'application/n-triples' };
function formatOf(req) {
	const asked = req.query?.format;
	if (typeof asked === 'string' && FORMATS[asked] != null)
		return asked;
	const type = req.accepts(Object.values(FORMATS));
	return Object.keys(FORMATS).find(f => FORMATS[f] === type) ?? 'json';
}
const wantsJsonld = req => formatOf(req) === 'jsonld';

// ---------------------------------------------------------------------------------------------
// VALIDACIÓN AL PUBLICAR: errores (lanza) y avisos (las etiquetas que se omiten)
const REASONS = {
	altResult: 'a value made with altResult',
	transforms: 'values changed by transforms',
	propexpr: 'a property path with no single predicate: give it one in jsonld.terms',
	join: 'a join (its subject is another label)',
	'no predicate': 'no predicate (add it to jsonld.terms)',
	'other API without jsonld': 'from an API without jsonld',
	'no term in the other API': 'no term in the other API'
};
function validate(api) {
	const jsonld = api.config.jsonld;
	if (jsonld == null)
		return [];
	for (const [prefix, iri] of Object.entries(jsonld.prefixes ?? {}))
		resolveIri(iri, {}, `jsonld.prefixes.${prefix}`);
	for (const elementId of Object.keys(jsonld.terms ?? {}))
		if (api.modelById[elementId] == null)
			throw new JsonldError(`jsonld.terms.${elementId}: the model has no element "${elementId}"`);
	const warnings = [];
	for (const mel of api.config.model) {
		let result;
		try {
			result = computeTerms(api, mel.id, new Set());
		} catch (err) {
			if (err instanceof JsonldError)
				throw err;
			throw new JsonldError(`jsonld (element "${mel.id}"): ${err.message}`);
		}
		for (const label of result.labels)
			if (label.startsWith('@'))
				throw new JsonldError(`Element "${mel.id}": the label "${label}" cannot be a JSON-LD term (it starts with "@")`);
		const left = [];
		for (const label of result.labels) {
			const def = result.defs.get(label);
			const reason = result.reasons.get(label);
			if (reason === 'omitted')
				continue;
			if (!mapped(def)) {
				left.push(`${label} (${REASONS[reason] ?? reason ?? 'no predicate'})`);
				continue;
			}
			for (const [field, fdef] of def.fields ?? [])
				if (!mapped(fdef) && !fdef.omitted)
					left.push(`${label}.${field} (no predicate)`);
		}
		if (left.length > 0)
			warnings.push(`JSON-LD of "${mel.id}" leaves out: ${left.join(', ')}`);
	}
	return warnings;
}

module.exports = {
	MEDIA_TYPE,
	VIA_KEY,
	innerOf,
	isPlainObject,
	FORMATS,
	BUILTIN_PREFIXES,
	JsonldError,
	termsOf,
	contextOf,
	contextUrl,
	renderNode,
	resourceDocument,
	resourcesDocument,
	wantsJsonld,
	formatOf,
	validate
};
