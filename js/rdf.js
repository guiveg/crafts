// dic-26: Turtle y N-Triples de los recursos (GET /resource y /resources con Accept: text/turtle o
// application/n-triples, o ?format=ttl|nt), en las APIs con "jsonld" en su configuración.
//
// Las triplas son las mismas que da el JSON-LD de los recursos (jsonld.js): se recorre el nodo JSON-LD que
// ya se calcula (renderNode, con los valores convertidos) con los términos de cada etiqueta, así que las
// tres representaciones dan el mismo grafo. Sin librerías: los términos ya dicen el predicado, si es
// inverso, el tipo, el idioma y los campos de las filas.
//
// - Un recurso sin "iri" (una fila de un container o de "rows" sin rowIri, un recurso embebido sin IRI) es un
//   nodo en blanco, con etiquetas _:b0, _:b1… en cada documento; en Turtle, si sólo se usa una vez como
//   objeto, va dentro de [ … ].
// - Los literales siguen las reglas de JSON-LD a RDF: un número entero sin tipo es xsd:integer, uno con
//   decimales xsd:double en su forma canónica (2.35E1), y un valor @json es un literal rdf:JSON en JSON
//   canónico (JCS, RFC 8785).
// - En Turtle, las IRIs se abrevian con los prefijos de jsonld.prefixes y los de siempre (xsd, rdf, rdfs, owl,
//   geo), y sólo se declaran los que se usan.
const jsonld = require('./jsonld');
const { canonicalJson } = require('./fileWriter');

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDF_TYPE = RDF + 'type';
const XSD_STRING = XSD + 'string';
const XSD_INTEGER = XSD + 'integer';
const XSD_DOUBLE = XSD + 'double';
const XSD_BOOLEAN = XSD + 'boolean';
const RDF_JSON = RDF + 'JSON';
const RDF_LANG_STRING = RDF + 'langString';

const TURTLE = 'text/turtle';
const NTRIPLES = 'application/n-triples';

const isPlainObject = v => v != null && typeof v === 'object' && !Array.isArray(v);
const asArray = v => Array.isArray(v) ? v : [v];

// ---------------------------------------------------------------------------------------------
// TÉRMINOS: { iri } | { bnode } | { value, datatype, language? }
// una IRI absoluta sin caracteres prohibidos; otra cosa (una IRI con espacios, un texto) no da tripla, como en los
// procesadores de JSON-LD, que también dejan fuera las IRIs no válidas
const VALID_IRI = /^[A-Za-z][A-Za-z0-9+.-]*:[^\u0000-\u0020<>"{}|^`\\\u007f]*$/;
const iriTerm = iri => VALID_IRI.test(iri) ? { iri } : null;
const literal = (value, datatype, language) => language != null
	? { value, datatype: RDF_LANG_STRING, language }
	: { value, datatype: datatype ?? XSD_STRING };

// número en la forma canónica de xsd:double de JSON-LD (como jsonld.js: 23.5 -> 2.35E1, 1 -> 1.0E0)
function canonicalDouble(n) {
	if (!Number.isFinite(n))
		return n > 0 ? 'INF' : n < 0 ? '-INF' : 'NaN';
	// dic-26: con los dígitos justos para volver al mismo número (toExponential sin argumento), no con los 15 decimales
	// de JSON-LD a RDF (%1.15E), que pierden el último dígito de muchos dobles (104.98500061035156 → 1.049850006103516E2)
	let [mantissa, exponent] = n.toExponential().split('e');
	if (!mantissa.includes('.'))
		mantissa += '.0';
	return `${mantissa}E${Number(exponent)}`;
}
// literal de un valor primitivo según JSON-LD a RDF: datatype el del término (o ninguno)
function primitiveLiteral(v, datatype) {
	if (typeof v === 'boolean')
		return literal(String(v), datatype ?? XSD_BOOLEAN);
	if (typeof v === 'number') {
		if (!Number.isInteger(v) || datatype === XSD_DOUBLE)
			return literal(canonicalDouble(v), datatype ?? XSD_DOUBLE);
		return literal(v.toFixed(0), datatype ?? XSD_INTEGER);
	}
	return literal(String(v), datatype);
}
const jsonLiteral = v => literal(canonicalJson(v), RDF_JSON);

// ---------------------------------------------------------------------------------------------
// TRIPLAS DE LOS RECURSOS
class Graph {
	constructor() {
		this.triples = [];
		this.next = 0;
	}
	bnode() {
		return { bnode: `b${this.next++}` };
	}
	add(s, p, o) {
		this.triples.push([s, p, o]);
	}
}

// valor (ya convertido por renderNode) de una etiqueta con su término: los objetos que da
function objectsOf(graph, api, def, value) {
	if (def.fields != null) {
		// filas (nodos en blanco o con rowIri) y valores sueltos, que van como los de una etiqueta sin "fields"
		const items = asArray(value);
		const loose = items.filter(v => !isPlainObject(v));
		return [...items.filter(isPlainObject).map(row => nodeOf(graph, api, def.fields, row)),
			...(loose.length > 0 ? objectsOf(graph, api, { ...def, fields: null }, loose) : [])];
	}
	if (def.type === '@json')
		return [jsonLiteral(value)];
	if (def.type === '@id' || def.element != null) {
		return asArray(value).map(v => {
			if (typeof v === 'string')
				return iriTerm(v);
			if (!isPlainObject(v))
				return null;
			// recurso embebido: con los términos de su elemento (puede ser de otra API)
			const target = def.element == null ? null : (def.element.apiId === api.config.apiId ? api : require('./apiRegistry').get(def.element.apiId));
			if (target == null)
				return typeof v.iri === 'string' ? iriTerm(v.iri) : null;
			return nodeOf(graph, target, jsonld.termsOf(target, def.element.melId).defs, v);
		}).filter(o => o != null);
	}
	const datatype = def.type ?? null;
	const out = [];
	for (const v of asArray(value)) {
		if (v == null)
			continue;
		if (isPlainObject(v) && '@value' in v) {
			// objeto de valor: texto con idioma o literal JSON (de languageValues)
			if (v['@type'] === '@json')
				out.push(jsonLiteral(v['@value']));
			else if (v['@language'] != null)
				out.push(literal(String(v['@value']), null, v['@language']));
			else
				out.push(primitiveLiteral(v['@value'], datatype));
		} else if (isPlainObject(v) && def.container === '@language') {
			// mapa de idiomas
			for (const [lang, texts] of Object.entries(v))
				for (const text of asArray(texts))
					if (text != null)
						out.push(literal(String(text), null, lang));
		} else if (isPlainObject(v) || Array.isArray(v))
			out.push(jsonLiteral(v));
		else if (typeof v === 'string' && def.language != null)
			out.push(literal(v, null, def.language));
		else
			out.push(primitiveLiteral(v, datatype));
	}
	return out;
}
// un nodo (recurso o fila): su sujeto, tras añadir sus triplas
function nodeOf(graph, api, defs, node) {
	const subject = (typeof node.iri === 'string' ? iriTerm(node.iri) : null) ?? graph.bnode();
	for (const [label, value] of Object.entries(node)) {
		if (label === 'iri' || value == null)
			continue;
		const def = defs.get(label);
		if (def == null || (def.id == null && def.reverse == null))
			continue;
		// dic-26: nodo intermedio ("via"): el recurso -via-> nodo, y el nodo -predicado-> valores
		if (def.via != null) {
			const predicate = iriTerm(def.via);
			if (predicate != null && jsonld.isPlainObject(value))
				graph.add(subject, predicate, nodeOf(graph, api, new Map([[ jsonld.VIA_KEY, jsonld.innerOf(def) ]]), value));
			continue;
		}
		const predicate = iriTerm(def.reverse ?? def.id);
		if (predicate == null)
			continue;
		for (const o of objectsOf(graph, api, def, value)) {
			if (def.reverse != null) {
				// inverso: sólo con recursos (un literal no puede ser sujeto)
				if (o.iri != null || o.bnode != null)
					graph.add(o, predicate, subject);
			} else
				graph.add(subject, predicate, o);
		}
	}
	return subject;
}
// grafo de unos recursos de un elemento (los objetos del JSON de siempre)
function graphOf(api, melId, objs) {
	const graph = new Graph();
	const { defs } = jsonld.termsOf(api, melId);
	for (const obj of objs)
		nodeOf(graph, api, defs, jsonld.renderNode(api, melId, obj));
	return graph;
}

// ---------------------------------------------------------------------------------------------
// ESCRITURA
// ECHAR y UCHAR de N-Triples y Turtle
function escapeString(s) {
	return s.replace(/[\\"\n\r\t\b\f]|[\u0000-\u001f\u007f]/g, c => {
		switch (c) {
			case '\\': return '\\\\';
			case '"': return '\\"';
			case '\n': return '\\n';
			case '\r': return '\\r';
			case '\t': return '\\t';
			case '\b': return '\\b';
			case '\f': return '\\f';
			default: return '\\u' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
		}
	});
}
// las IRIs ya son válidas (iriTerm): sólo las de los prefijos de la configuración podrían no serlo
const escapeIri = iri => iri.replace(/[\u0000-\u0020<>"{}|^`\\\u007f]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));

// N-TRIPLES: una tripla por línea
function ntTerm(t) {
	if (t.iri != null)
		return `<${escapeIri(t.iri)}>`;
	if (t.bnode != null)
		return `_:${t.bnode}`;
	const lex = `"${escapeString(t.value)}"`;
	if (t.language != null)
		return `${lex}@${t.language}`;
	return t.datatype === XSD_STRING ? lex : `${lex}^^<${escapeIri(t.datatype)}>`;
}
function ntriples(graph) {
	return graph.triples.map(([s, p, o]) => `${ntTerm(s)} ${ntTerm(p)} ${ntTerm(o)} .\n`).join('');
}

// TURTLE: prefijos, triplas agrupadas por sujeto (; y ,), y los nodos en blanco usados una sola vez dentro de [ ]
const LOCAL_NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?$/;
const PREFIX_NAME = /^[A-Za-z](?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?$/;
const BARE = {
	[XSD_INTEGER]: /^[+-]?\d+$/,
	[XSD + 'decimal']: /^[+-]?\d*\.\d+$/,
	[XSD_DOUBLE]: /^[+-]?(?:\d+\.\d*|\.?\d+)[eE][+-]?\d+$/,
	[XSD_BOOLEAN]: /^(?:true|false)$/
};

function turtle(graph, prefixes) {
	// prefijos de más largo a más corto, para que gane el espacio de nombres más concreto
	const candidates = Object.entries(prefixes).filter(([p, ns]) => PREFIX_NAME.test(p) && typeof ns === 'string')
		.sort((a, b) => b[1].length - a[1].length);
	const used = new Set();
	const name = iri => {
		for (const [prefix, ns] of candidates) {
			if (iri.startsWith(ns) && LOCAL_NAME.test(iri.slice(ns.length))) {
				used.add(prefix);
				return `${prefix}:${iri.slice(ns.length)}`;
			}
		}
		return `<${escapeIri(iri)}>`;
	};
	const key = t => t.iri != null ? `<${t.iri}>` : `_:${t.bnode}`;

	// sujetos en orden de aparición, con sus predicados y objetos
	const subjects = new Map();
	const uses = new Map(); // nodo en blanco -> veces que aparece como objeto
	for (const [s, p, o] of graph.triples) {
		const k = key(s);
		let entry = subjects.get(k);
		if (entry == null)
			subjects.set(k, entry = { term: s, preds: new Map() });
		let objs = entry.preds.get(p.iri);
		if (objs == null)
			entry.preds.set(p.iri, objs = []);
		objs.push(o);
		if (o.bnode != null)
			uses.set(o.bnode, (uses.get(o.bnode) ?? 0) + 1);
	}
	const inline = t => t.bnode != null && uses.get(t.bnode) === 1;

	const object = (t, indent) => {
		if (t.iri != null)
			return name(t.iri);
		if (t.bnode != null) {
			if (!inline(t))
				return `_:${t.bnode}`;
			const entry = subjects.get(key(t));
			return entry == null ? '[]' : `[\n${body(entry, indent + '\t')}\n${indent}]`;
		}
		if (t.language != null)
			return `"${escapeString(t.value)}"@${t.language}`;
		const bare = BARE[t.datatype];
		if (bare != null && bare.test(t.value))
			return t.value;
		const lex = `"${escapeString(t.value)}"`;
		return t.datatype === XSD_STRING ? lex : `${lex}^^${name(t.datatype)}`;
	};
	const body = (entry, indent) => [...entry.preds].map(([p, objs]) =>
		`${indent}${p === RDF_TYPE ? 'a' : name(p)} ${objs.map(o => object(o, indent)).join(', ')}`).join(' ;\n');

	const blocks = [];
	for (const entry of subjects.values()) {
		// los nodos en blanco que van dentro de otro no se escriben aparte
		if (inline(entry.term))
			continue;
		const s = entry.term.iri != null ? name(entry.term.iri) : `_:${entry.term.bnode}`;
		blocks.push(`${s}\n${body(entry, '\t')} .`);
	}
	const header = [...used].sort().map(p => `@prefix ${p}: <${escapeIri(prefixes[p])}> .`).join('\n');
	return (header.length > 0 ? header + '\n\n' : '') + blocks.join('\n\n') + (blocks.length > 0 ? '\n' : '');
}

// ---------------------------------------------------------------------------------------------
// DOCUMENTOS
function prefixesOf(api) {
	return { ...jsonld.BUILTIN_PREFIXES, ...(api.config.jsonld?.prefixes ?? {}) };
}
// format: 'ttl' | 'nt'
function serialize(api, melId, objs, format) {
	const graph = graphOf(api, melId, objs);
	return format === 'nt' ? ntriples(graph) : turtle(graph, prefixesOf(api));
}

module.exports = {
	TURTLE,
	NTRIPLES,
	graphOf,
	serialize,
	canonicalDouble
};
