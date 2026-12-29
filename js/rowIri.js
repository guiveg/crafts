// dic-26: IRIs de las filas de los containers ("rowIri"): skolemización (RDF 1.1, 3.5), para que una fila tenga una
// IRI estable en lugar de ser un nodo en blanco. Vale para los containers de los extractores de ficheros y REST y
// para las filas de nodos en blanco de una prop SPARQL ("rows").
// - una plantilla Mustache: {{nombre}} es un valor de la fila o del recurso (en ficheros y REST, los grupos de
//   match.iriRegex y las inputs; en todos, {{iri}} es la IRI del recurso), codificado como parte de una ruta
//   ({{{nombre}}} va sin codificar). Si no da una IRI absoluta, cuelga del espacio de la API,
//   {scheme}://{authority}{prepath}/apis/{apiId}/id/
// - { "hash": [nombres], "base": IRI }: un SHA-256 (base64url, 22 caracteres) del JSON canónico (RFC 8785) de la IRI
//   del recurso y de esos valores (por defecto, todos los de la fila), tras "base" o, sin ella,
//   {scheme}://{authority}/.well-known/genid/{apiId}/. Es opaca: no se puede pedir como recurso
// Si falta un valor de la plantilla o del hash, la fila se queda sin IRI (no se inventa una que podría repetirse).
const crypto = require('node:crypto');
const mustache = require('mustache');
const config = require('./config');
const util = require('./util');

const PATH_ESCAPE = Object.freeze({ escape: value => encodeURIComponent(String(value)) });
const ABSOLUTE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const HASH_LENGTH = 22;

const defaultBase = apiId => `${config.scheme}://${config.authority}${config.prepath ?? ''}/apis/${encodeURIComponent(apiId)}/id/`;
const genidBase = apiId => `${config.scheme}://${config.authority}/.well-known/genid/${encodeURIComponent(apiId)}/`;

// nombres que usa una plantilla (de primer nivel y de sus secciones)
const namesCache = new Map();
function templateNames(template) {
	let names = namesCache.get(template);
	if (names == null) {
		names = new Set();
		const walk = tokens => {
			for (const token of tokens) {
				if (['name', '&', '#', '^'].includes(token[0]) && token[1] !== '.')
					names.add(token[1].split('.')[0]);
				if (Array.isArray(token[4]))
					walk(token[4]);
			}
		};
		walk(mustache.parse(template));
		namesCache.set(template, names);
	}
	return names;
}
// nombres de los que depende la IRI (para comprobarlos al publicar); null en un hash sin lista (todos los de la fila)
function namesOf(spec) {
	if (typeof spec === 'string')
		return templateNames(spec);
	return spec.hash == null ? null : new Set(spec.hash);
}

const present = v => v != null && v !== '' && !(Array.isArray(v) && v.length === 0);
const scalar = v => Array.isArray(v) && v.length === 1 ? v[0] : v;

// IRI de una fila; context: valores de la fila y del recurso, con "iri" (la del recurso); fields: los campos de la fila
function rowIriOf(spec, apiId, context, fields) {
	if (spec == null)
		return null;
	let iri;
	if (typeof spec === 'string') {
		const view = {};
		for (const name of templateNames(spec)) {
			const value = scalar(context[name]);
			if (!present(value) || typeof value === 'object')
				return null;
			view[name] = value;
		}
		const rendered = mustache.render(spec, view, {}, PATH_ESCAPE);
		iri = ABSOLUTE.test(rendered) ? rendered : defaultBase(apiId) + rendered.replace(/^\/+/, '');
	}
	else {
		const names = spec.hash ?? fields;
		const values = {};
		for (const name of names) {
			const value = context[name];
			if (value === undefined && spec.hash != null)
				return null;
			values[name] = value ?? null;
		}
		let canonical;
		try {
			canonical = require('./fileWriter').canonicalJson({ iri: context.iri, values });
		} catch {
			return null;
		}
		iri = (spec.base ?? genidBase(apiId)) + crypto.createHash('sha256').update(canonical).digest('base64url').slice(0, HASH_LENGTH);
	}
	return util.isValidIri(iri, config.maxIriLength) ? iri : null;
}

module.exports = { rowIriOf, namesOf, templateNames, defaultBase, genidBase };
