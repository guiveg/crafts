// dic-26: PLANTILLAS DE CONSULTAS (queryTemplates), iguales para SPARQL y SQL
//
// Una plantilla usa la sintaxis de Mustache con un significado propio:
// - {{x}}: el valor del parámetro x como término completo, según su tipo
//     SPARQL: iri -> <http://...>, string -> "..." (escapada), integer y number -> 12, -3.5,
//             boolean -> true o false, listas -> los términos separados por espacios (para VALUES)
//     SQL:    parámetro enlazado ($x), también las listas (LIST); nunca se pega en el texto
//   Dentro de una IRI de SPARQL (<.../{{x}}/...>) va el valor codificado como trozo de IRI
//   (sólo string, integer, number y boolean). Dentro de un literal o de un identificador
//   entre comillas no se admite: hay que usar CONCAT o || con el hueco fuera.
//   Un parámetro opcional sin valor deja el hueco vacío en SPARQL y vale NULL en SQL.
// - {{#x}}...{{/x}}: el trozo sólo se incluye si x tiene valor (dado o por defecto; un boolean
//   que vale true; una lista no vacía); {{^x}}...{{/x}}: sólo si no lo tiene. No hay iteración.
// - {{! comentario }}
// No se admiten {{{x}}}, {{&x}}, {{.}}, parciales ({{>x}}), cambios de delimitadores ni nombres que
// no sean parámetros de la plantilla.
const mustache = require('mustache');
const util = require('./util');

const MARK_OPEN = '';
const MARK_CLOSE = '';
const MARK_PATTERN = /(\d+)/g;

class TemplateError extends Error {}

// árbol de tokens comprobado (con caché por plantilla)
const parsed = new Map();
function parse(template) {
	let entry = parsed.get(template);
	if (entry == null) {
		try {
			if (template.includes(MARK_OPEN) || template.includes(MARK_CLOSE))
				throw new TemplateError('the template contains reserved characters (U+E000, U+E001)');
			const tokens = mustache.parse(template);
			checkTokens(tokens);
			entry = { tokens };
		} catch (err) {
			entry = { error: err instanceof TemplateError ? err.message : `wrong Mustache syntax: ${err.message}` };
		}
		if (parsed.size > 1000)
			parsed.clear();
		parsed.set(template, entry);
	}
	if (entry.error)
		throw new TemplateError(entry.error);
	return entry.tokens;
}
function checkTokens(tokens) {
	for (const token of tokens) {
		const [type, name] = token;
		switch (type) {
			case 'text':
			case '!':
				break;
			case 'name':
				if (name === '.')
					throw new TemplateError('"{{.}}" is not allowed: sections do not iterate; use {{name}} (a list gives all its values)');
				break;
			case '#':
			case '^':
				if (name === '.')
					throw new TemplateError('sections must name a parameter');
				checkTokens(token[4]);
				break;
			case '&':
				throw new TemplateError(`"{{{${name}}}}" and "{{&${name}}}" are not allowed; use {{${name}}}`);
			case '>':
				throw new TemplateError(`partials ("{{>${name}}}") are not allowed`);
			case '=':
				throw new TemplateError('changing the delimiters is not allowed');
			default:
				throw new TemplateError(`unsupported Mustache tag "${type}"`);
		}
	}
}

// nombres que usa la plantilla (huecos y secciones)
function names(template) {
	const out = new Set();
	const walk = tokens => {
		for (const token of tokens) {
			if (token[0] === 'name' || token[0] === '#' || token[0] === '^')
				out.add(token[1]);
			if (token[0] === '#' || token[0] === '^')
				walk(token[4]);
		}
	};
	walk(parse(template));
	return out;
}

// un parámetro tiene valor si viene (o tiene valor por defecto), salvo false, "" o una lista vacía
function hasValue(value) {
	return value !== undefined && value !== null && value !== false && value !== ''
		&& !(Array.isArray(value) && value.length === 0);
}

// texto con marcas en los huecos, con las secciones resueltas
function expand(tokens, values, parameters, slots) {
	let out = '';
	for (const token of tokens) {
		const [type, name] = token;
		if (type === 'text')
			out += token[1];
		else if (type === 'name') {
			if (!parameters.has(name))
				throw new TemplateError(`"{{${name}}}" is not a parameter of the template`);
			slots.push(name);
			out += `${MARK_OPEN}${slots.length - 1}${MARK_CLOSE}`;
		} else if (type === '#' || type === '^') {
			if (!parameters.has(name))
				throw new TemplateError(`the section "{{${type}${name}}}" does not refer to a parameter of the template`);
			if (hasValue(values[name]) === (type === '#'))
				out += expand(token[4], values, parameters, slots);
		}
	}
	return out;
}

// --- SPARQL -------------------------------------------------------------------------------
// contexto de cada marca: "iri" (dentro de <...>), "literal" (dentro de una cadena), "comment" o "term"
const IRIREF = /<[^<>"{}|^`\\\u0000- ]*>/y;
function sparqlContexts(text) {
	const contexts = new Map();
	const mark = (from, to, context) => {
		for (const m of text.slice(from, to).matchAll(MARK_PATTERN))
			contexts.set(Number(m[1]), context);
	};
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === '#') {
			const end = text.indexOf('\n', i);
			const stop = end === -1 ? text.length : end;
			mark(i, stop, 'comment');
			i = stop;
		} else if (c === '"' || c === "'") {
			const quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
			let j = i + quote.length;
			while (j < text.length && !text.startsWith(quote, j))
				j += text[j] === '\\' ? 2 : 1;
			const stop = Math.min(text.length, j + quote.length);
			mark(i, stop, 'literal');
			i = stop;
		} else if (c === '<') {
			IRIREF.lastIndex = i;
			const m = IRIREF.exec(text);
			if (m != null) {
				mark(i, i + m[0].length, 'iri');
				i += m[0].length;
			} else
				i++;
		} else if (c === MARK_OPEN) {
			const end = text.indexOf(MARK_CLOSE, i);
			contexts.set(Number(text.slice(i + 1, end)), 'term');
			i = end + 1;
		} else
			i++;
	}
	return contexts;
}
function sparqlTerm(value, type) {
	switch (type) {
		case 'iri':
			return `<${value}>`;
		case 'string':
			return util.sparqlLiteral(value);
		case 'boolean':
			return value ? 'true' : 'false';
		default: // integer, number
			return String(value);
	}
}
function renderSparql(template, parameters, values) {
	const slots = [];
	const text = expand(parse(template), values, parameters, slots);
	const contexts = sparqlContexts(text);
	return text.replace(MARK_PATTERN, (_, n) => {
		const name = slots[Number(n)];
		const type = parameters.get(name);
		const isList = type.endsWith('[]');
		const base = isList ? type.slice(0, -2) : type;
		const context = contexts.get(Number(n));
		const value = values[name];
		if (context === 'literal')
			throw new TemplateError(`"{{${name}}}" is inside a literal; write it outside, e.g. CONCAT("...", {{${name}}})`);
		if (context === 'iri') {
			if (base === 'iri' && !isList)
				throw new TemplateError(`"{{${name}}}" is an IRI: write {{${name}}} without "<" and ">"`);
			if (isList)
				throw new TemplateError(`"{{${name}}}" is a list and cannot be part of an IRI`);
			return value == null ? '' : encodeURIComponent(String(value));
		}
		if (value == null)
			return '';
		return isList ? value.map(v => sparqlTerm(v, base)).join(' ') : sparqlTerm(value, base);
	});
}

// --- SQL ------------------------------------------------------------------------------------
// contexto de cada marca: "literal" ('...'), "identifier" ("..."), "comment" o "term"
function sqlContexts(text) {
	const contexts = new Map();
	const mark = (from, to, context) => {
		for (const m of text.slice(from, to).matchAll(MARK_PATTERN))
			contexts.set(Number(m[1]), context);
	};
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === "'" || c === '"') {
			let j = i + 1;
			while (j < text.length) {
				if (text[j] === c) {
					if (text[j + 1] === c) {
						j += 2;
						continue;
					}
					break;
				}
				j++;
			}
			mark(i, j + 1, c === "'" ? 'literal' : 'identifier');
			i = j + 1;
		} else if (text.startsWith('--', i)) {
			const end = text.indexOf('\n', i);
			const stop = end === -1 ? text.length : end;
			mark(i, stop, 'comment');
			i = stop;
		} else if (text.startsWith('/*', i)) {
			const end = text.indexOf('*/', i + 2);
			const stop = end === -1 ? text.length : end + 2;
			mark(i, stop, 'comment');
			i = stop;
		} else if (c === MARK_OPEN) {
			const end = text.indexOf(MARK_CLOSE, i);
			contexts.set(Number(text.slice(i + 1, end)), 'term');
			i = end + 1;
		} else
			i++;
	}
	return contexts;
}
// devuelve { sql, params }: los huecos pasan a $nombre y los valores van aparte
function renderSql(template, parameters, values) {
	const slots = [];
	const text = expand(parse(template), values, parameters, slots);
	if (/\$[A-Za-z_]/.test(text.replace(MARK_PATTERN, '')))
		checkNoDollarParameters(text, parameters);
	const contexts = sqlContexts(text);
	const params = {};
	const sql = text.replace(MARK_PATTERN, (_, n) => {
		const name = slots[Number(n)];
		const context = contexts.get(Number(n));
		if (context === 'literal')
			throw new TemplateError(`"{{${name}}}" is inside a string literal; write it outside, e.g. 'abc' || {{${name}}}`);
		if (context === 'identifier')
			throw new TemplateError(`"{{${name}}}" is inside a quoted identifier; parameters are values, not names`);
		params[name] = values[name] ?? null;
		return `$${name}`;
	});
	return { sql, params };
}
// $x escrito a mano (formato anterior): no se admite, para que sólo haya una forma de hacerlo
function checkNoDollarParameters(text, parameters) {
	const code = text.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
	for (const [, name] of code.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
		throw new TemplateError(parameters.has(name)
			? `"$${name}" is not allowed; write {{${name}}}`
			: `"$${name}" is not a parameter of the template`);
	}
}

// contexto de cada hueco de una plantilla SPARQL con todas las secciones {{#x}} incluidas:
// [{ name, context }] con context "iri", "literal", "comment" o "term" (para la migración)
function sparqlSlotContexts(template, parameterNames) {
	const slots = [];
	const values = Object.fromEntries([...parameterNames].map(name => [name, true]));
	const text = expand(parse(template), values, new Set(parameterNames), slots);
	const contexts = sparqlContexts(text);
	return slots.map((name, n) => ({ name, context: contexts.get(n) }));
}

// --- REST (dic-26, fase 4) -----------------------------------------------------------------
// Cada campo de una petición ("path", los valores de "query" y de "body.form", y las cadenas de
// "body.json") es una plantilla. Un hueco que es todo el campo va tal cual, con su tipo; uno dentro
// de un texto sólo admite valores que no pueden cambiar un lenguaje de consulta ajeno (Overpass…):
// números, booleanos y cadenas de letras, cifras, espacios y "_:.-". Una lista se une con separator.
// Los valores pueden ser listas aunque el tipo declarado no lo sea (los lotes de los extractores)
const SAFE_TEXT = /^[\p{L}\p{N}_:. -]*$/u;
const isEmptyValue = value => value === undefined || value === null || value === ''
	|| (Array.isArray(value) && value.length === 0);
function textItem(name, value) {
	if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean')
		return String(value);
	if (typeof value === 'string' && SAFE_TEXT.test(value))
		return value;
	throw new TemplateError(`the value of "{{${name}}}" cannot go inside a text (only numbers, booleans and strings of letters, digits, spaces and "_:.-"); make it the whole field`);
}
// dic-26 (R5): un valor "." o ".." en la ruta no se codifica (ni lo cambia %2E) y, al formar la URL,
// sube un nivel desde baseURL; no se admite
function pathItem(name, value) {
	const text = String(value);
	if (text === '.' || text === '..')
		throw new TemplateError(`the value of "{{${name}}}" cannot be "${text}" in a path`);
	return encodeURIComponent(text);
}
// campo de una petición: { omit: true } si es un hueco sin valor, o { value }
// context: "path" (cada valor codificado como trozo de la ruta), "query" (texto que se codifica
// después) o "json" (un hueco que es todo el campo da su valor JSON)
function renderRestField(template, parameters, values, context, separator = ',') {
	const slots = [];
	const text = expand(parse(template), values, parameters, slots);
	const whole = slots.length === 1 && text === `${MARK_OPEN}0${MARK_CLOSE}`;
	if (whole && context !== 'path') {
		const value = values[slots[0]];
		if (isEmptyValue(value))
			return { omit: true };
		if (context === 'json')
			return { value: Array.isArray(value) ? value.map(jsonValue) : jsonValue(value) };
		return { value: Array.isArray(value) ? value.map(String).join(separator) : String(value) };
	}
	const out = text.replace(MARK_PATTERN, (_, n) => {
		const name = slots[Number(n)];
		const value = values[name];
		if (isEmptyValue(value))
			return '';
		const items = Array.isArray(value) ? value : [value];
		if (context === 'path')
			return items.map(item => pathItem(name, item)).join(separator);
		return items.map(item => textItem(name, item)).join(separator);
	});
	return { value: out };
}
function jsonValue(value) {
	return typeof value === 'bigint' ? Number(value) : value;
}
// petición completa: { method, path, query: [[nombre, valor]], body: { form | json } | null }
function renderRequest(request, parameters, values) {
	const separator = request.separator ?? ',';
	const field = (template, context) => renderRestField(template, parameters, values, context, separator);
	const out = { method: request.method ?? (request.body != null ? 'POST' : 'GET'), path: '', query: [], body: null };
	if (request.path != null)
		out.path = field(request.path, 'path').value;
	for (const [name, template] of Object.entries(request.query ?? {})) {
		const r = field(template, 'query');
		if (!r.omit)
			out.query.push([name, r.value]);
	}
	if (request.body?.form != null) {
		out.body = { form: [] };
		for (const [name, template] of Object.entries(request.body.form)) {
			const r = field(template, 'query');
			if (!r.omit)
				out.body.form.push([name, r.value]);
		}
	} else if (request.body != null && 'json' in request.body) {
		const walk = node => {
			if (typeof node === 'string') {
				const r = field(node, 'json');
				return r.omit ? undefined : r.value;
			}
			if (Array.isArray(node))
				return node.map(walk).filter(item => item !== undefined);
			if (node != null && typeof node === 'object')
				return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]).filter(([, v]) => v !== undefined));
			return node;
		};
		out.body = { json: walk(request.body.json) };
	}
	return out;
}
// plantillas de una petición (para validarlas): [[dónde, plantilla]]
function requestTemplates(request) {
	const out = [];
	if (request.path != null)
		out.push(['path', request.path]);
	for (const [name, template] of Object.entries(request.query ?? {}))
		out.push([`query.${name}`, template]);
	for (const [name, template] of Object.entries(request.body?.form ?? {}))
		out.push([`body.form.${name}`, template]);
	const walk = (node, where) => {
		if (typeof node === 'string')
			out.push([where, node]);
		else if (Array.isArray(node))
			node.forEach((item, k) => walk(item, `${where}[${k}]`));
		else if (node != null && typeof node === 'object')
			for (const [k, v] of Object.entries(node))
				walk(v, `${where}.${k}`);
	};
	if (request.body != null && 'json' in request.body)
		walk(request.body.json, 'body.json');
	return out;
}

// --- interfaz -------------------------------------------------------------------------------
function parameterTypes(qtemp) {
	return new Map((qtemp.parameters ?? []).map(par => [par.label, par.type]));
}
// SPARQL: texto de la consulta
function toSparql(qtemp, values) {
	return renderSparql(qtemp.template, parameterTypes(qtemp), values);
}
// SQL: { sql, params }
function toSql(qtemp, values) {
	return renderSql(qtemp.template, parameterTypes(qtemp), values);
}
// SQL de una plantilla con los parámetros que se digan (Map nombre -> tipo): extractores REST
function toSqlWith(template, parameters, values) {
	return renderSql(template, parameters, values);
}

module.exports = {
	TemplateError,
	parse,
	names,
	hasValue,
	toSparql,
	toSql,
	toSqlWith,
	renderRequest,
	requestTemplates,
	parameterTypes,
	sparqlSlotContexts
};
