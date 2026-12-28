// Escritura en ficheros declarados (dic-26, fase 5, paso 1): preparación de filas
// Un fichero declarado con "writable": true se puede escribir fila a fila (PATCH .../files/{alias}) y a través de
// los recursos de los elementos cuya correspondencia es invertible (ver fileResources.js). Aquí, lo que no depende
// de DuckDB: tipos de las columnas, comprobaciones ("checks"), valores que pone el servidor ("generated") y el hash
// - generated: { columna: "uuid" | "createdAt" | "modifiedAt" | "subject" | "modifiedBy" | { hash: [columnas], length } }
//   (subject y modifiedBy, paso 2: el seudónimo del usuario que crea la fila y del último que la cambia)
// - checks: { columna: { geojson: { types, maxVertices, bbox, precision } } }
// - limits: { maxRows, maxRowBytes }
const crypto = require('node:crypto');

class WriteError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.name = 'WriteError';
		this.status = status;
	}
}

// TIPOS
// tipos de DuckDB que admite una columna escribible (y sus listas, con [])
const INTEGER_TYPES = new Set(['TINYINT', 'SMALLINT', 'INTEGER', 'INT', 'BIGINT', 'UTINYINT', 'USMALLINT', 'UINTEGER', 'UBIGINT']);
const NUMBER_TYPES = new Set(['DOUBLE', 'FLOAT', 'REAL', 'DECIMAL', 'NUMERIC']);
const STRING_TYPES = new Set(['VARCHAR', 'TEXT', 'STRING']);
const OTHER_TYPES = new Set(['BOOLEAN', 'DATE', 'TIMESTAMP', 'TIMESTAMPTZ', 'JSON', 'UUID']);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// { base, list } de un tipo declarado ("DECIMAL(10,2)[]" -> { base: "DECIMAL", list: true })
function parseType(type) {
	const text = String(type).trim().toUpperCase();
	const list = text.endsWith('[]');
	const base = (list ? text.slice(0, -2) : text).replace(/\(.*\)$/, '');
	return { base, list };
}
function supportedType(type) {
	const { base } = parseType(type);
	return INTEGER_TYPES.has(base) || NUMBER_TYPES.has(base) || STRING_TYPES.has(base) || OTHER_TYPES.has(base);
}

// valor de una columna validado contra su tipo; devuelve el texto que se enlaza en la sentencia (null para NULL)
function checkScalar(value, base, column) {
	const fail = what => { throw new WriteError(`The value of "${column}" must be ${what}`); };
	if (INTEGER_TYPES.has(base)) {
		if (!Number.isSafeInteger(value))
			fail('an integer');
		if (base.startsWith('U') && value < 0)
			fail('a non-negative integer');
		return value;
	}
	if (NUMBER_TYPES.has(base)) {
		if (typeof value !== 'number' || !Number.isFinite(value))
			fail('a number');
		return value;
	}
	if (STRING_TYPES.has(base)) {
		if (typeof value !== 'string')
			fail('a string');
		return value;
	}
	switch (base) {
		case 'BOOLEAN':
			if (typeof value !== 'boolean')
				fail('true or false');
			return value;
		case 'DATE':
			if (typeof value !== 'string' || !DATE_PATTERN.test(value) || Number.isNaN(Date.parse(value)))
				fail('a date (YYYY-MM-DD)');
			return value;
		case 'TIMESTAMP':
		case 'TIMESTAMPTZ':
			if (typeof value !== 'string' || !TIMESTAMP_PATTERN.test(value) || Number.isNaN(Date.parse(value)))
				fail('a date and time (ISO 8601)');
			return value;
		case 'UUID':
			if (typeof value !== 'string' || !UUID_PATTERN.test(value))
				fail('a UUID');
			return value;
		case 'JSON':
			return value;
	}
	fail(`of a supported type (not ${base})`);
}
function checkValue(value, type, column) {
	if (value === null)
		return null;
	if (value === undefined)
		throw new WriteError(`The value of "${column}" is missing`);
	const { base, list } = parseType(type);
	if (!list)
		return checkScalar(value, base, column);
	if (!Array.isArray(value))
		throw new WriteError(`The value of "${column}" must be a list`);
	return value.map(item => item === null ? null : checkScalar(item, base, column));
}

// expresión SQL que convierte el parámetro $n (siempre texto) al tipo de la columna
function castExpression(n, type) {
	const { base, list } = parseType(type);
	const declared = String(type).trim();
	if (list || base === 'JSON')
		return base === 'JSON' && !list ? `CAST($${n} AS JSON)` : `CAST(CAST($${n} AS JSON) AS ${declared})`;
	return `CAST($${n} AS ${declared})`;
}
// texto que se enlaza para un valor ya comprobado
function bindText(value, type) {
	if (value === null)
		return null;
	const { base, list } = parseType(type);
	if (list || base === 'JSON')
		return JSON.stringify(value);
	return typeof value === 'string' ? value : String(value);
}

// JSON CANÓNICO (JCS, RFC 8785) Y HASH
function canonicalJson(value) {
	if (value === null || typeof value === 'boolean')
		return JSON.stringify(value);
	if (typeof value === 'number') {
		if (!Number.isFinite(value))
			throw new WriteError('Numbers must be finite');
		return JSON.stringify(value);
	}
	if (typeof value === 'string')
		return JSON.stringify(value);
	if (Array.isArray(value))
		return '[' + value.map(canonicalJson).join(',') + ']';
	if (typeof value === 'object') {
		// orden de las claves por unidades UTF-16, como pide el RFC
		const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
		return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
	}
	throw new WriteError('Only JSON values can be hashed');
}
const DEFAULT_HASH_LENGTH = 22; // 132 bits en base64url
function hashOf(values, length = DEFAULT_HASH_LENGTH) {
	return crypto.createHash('sha256').update(canonicalJson(values)).digest('base64url').slice(0, length);
}

// GEOJSON
const GEOJSON_TYPES = ['Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon'];
const GEOJSON_DEFAULTS = Object.freeze({ maxVertices: 10000 });
// geometría canónica: sin Feature, coordenadas [x, y] redondeadas (precision: decimales), anillos cerrados;
// WriteError si no es válida o no cumple los límites
function checkGeojson(input, options, column) {
	const opts = { ...GEOJSON_DEFAULTS, ...(options ?? {}) };
	const types = opts.types ?? GEOJSON_TYPES;
	const fail = message => { throw new WriteError(`The value of "${column}": ${message}`); };
	let g = input;
	if (g != null && typeof g === 'object' && g.type === 'Feature')
		g = g.geometry;
	if (g == null || typeof g !== 'object' || !types.includes(g.type))
		fail(`it must be a GeoJSON geometry of type ${types.join(', ')} (or a Feature with one)`);
	const factor = opts.precision != null ? 10 ** opts.precision : null;
	const round = v => factor != null ? Math.round(v * factor) / factor : v;
	let vertices = 0;
	const position = p => {
		if (!Array.isArray(p) || p.length < 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]))
			fail('each position must be a pair of numbers [longitude, latitude]');
		if (++vertices > opts.maxVertices)
			fail(`too many vertices (max. ${opts.maxVertices})`);
		const x = round(p[0]), y = round(p[1]);
		if (opts.bbox != null) {
			const [ west, south, east, north ] = opts.bbox;
			if (x < west || x > east || y < south || y > north)
				fail(`it falls outside the allowed area [${opts.bbox.join(', ')}]`);
		}
		return [ x, y ];
	};
	const list = (value, what) => {
		if (!Array.isArray(value) || value.length === 0)
			fail(`${what} must be a non-empty list`);
		return value;
	};
	const line = coords => {
		const r = list(coords, 'a line').map(position);
		if (r.length < 2)
			fail('a line needs at least 2 positions');
		return r;
	};
	const ring = coords => {
		const r = list(coords, 'a ring').map(position);
		const [ a, b ] = [ r[0], r[r.length - 1] ];
		if (a[0] !== b[0] || a[1] !== b[1])
			r.push([ a[0], a[1] ]);
		if (r.length < 4)
			fail('each ring needs at least 4 positions');
		return r;
	};
	const polygon = coords => list(coords, 'a polygon').map(ring);
	const c = g.coordinates;
	switch (g.type) {
		case 'Point': return { type: 'Point', coordinates: position(c) };
		case 'MultiPoint': return { type: 'MultiPoint', coordinates: list(c, 'a MultiPoint').map(position) };
		case 'LineString': return { type: 'LineString', coordinates: line(c) };
		case 'MultiLineString': return { type: 'MultiLineString', coordinates: list(c, 'a MultiLineString').map(line) };
		case 'Polygon': return { type: 'Polygon', coordinates: polygon(c) };
		case 'MultiPolygon': return { type: 'MultiPolygon', coordinates: list(c, 'a MultiPolygon').map(polygon) };
	}
	fail('unsupported geometry');
}

// DECLARACIÓN ESCRIBIBLE
// comprobaciones al publicar; devuelve la lista de problemas (vacía si está bien)
function declarationProblems(decl) {
	const problems = [];
	const columns = decl.columns ?? {};
	const names = Object.keys(columns);
	if (names.length === 0)
		problems.push('a writable file needs "columns"');
	if (!Array.isArray(decl.primaryKey) || decl.primaryKey.length === 0)
		problems.push('a writable file needs a "primaryKey"');
	for (const col of decl.primaryKey ?? [])
		if (!Object.hasOwn(columns, col))
			problems.push(`the primary key column "${col}" is not in "columns"`);
	for (const [col, type] of Object.entries(columns))
		if (!supportedType(type))
			problems.push(`the type "${type}" of "${col}" cannot be written`);
	for (const [col, gen] of Object.entries(decl.generated ?? {})) {
		if (!Object.hasOwn(columns, col)) {
			problems.push(`the generated column "${col}" is not in "columns"`);
			continue;
		}
		const { base, list } = parseType(columns[col]);
		if (typeof gen === 'object') {
			if (list || !STRING_TYPES.has(base))
				problems.push(`the hash column "${col}" must be VARCHAR`);
			for (const src of gen.hash ?? [])
				if (!Object.hasOwn(columns, src) || src === col || typeof decl.generated?.[src] === 'object')
					problems.push(`the hash of "${col}" uses "${src}", which is not a column that can be hashed`);
		}
		else if (gen === 'uuid' && (list || !(STRING_TYPES.has(base) || base === 'UUID')))
			problems.push(`the uuid column "${col}" must be VARCHAR or UUID`);
		else if ((gen === 'createdAt' || gen === 'modifiedAt') && (list || !(base === 'TIMESTAMP' || base === 'TIMESTAMPTZ')))
			problems.push(`the column "${col}" (${gen}) must be TIMESTAMP`);
		else if ((gen === 'subject' || gen === 'modifiedBy') && (list || !STRING_TYPES.has(base)))
			problems.push(`the column "${col}" (${gen}) must be VARCHAR`);
		else if (typeof gen === 'string' && !GENERATED.has(gen))
			problems.push(`unknown generated value "${gen}" of "${col}"`);
	}
	for (const [col, check] of Object.entries(decl.checks ?? {})) {
		if (!Object.hasOwn(columns, col)) {
			problems.push(`the checked column "${col}" is not in "columns"`);
			continue;
		}
		const { base, list } = parseType(columns[col]);
		if (check.geojson != null && (list || !(base === 'JSON' || STRING_TYPES.has(base))))
			problems.push(`the GeoJSON column "${col}" must be JSON or VARCHAR`);
	}
	return problems;
}

// FILAS
// fila lista para escribir a partir de los valores del cliente
// mode: "create" (fila nueva), "replace" (fila completa: lo que no llega queda a NULL) o "update" (fusión con la actual,
// "current"). Devuelve { values: {columna: valor}, columns: [...] }, con los valores comprobados y los del servidor puestos.
// "keyFromIri": valores de la clave que vienen de la IRI (se pueden dar aunque sean generados)
const GENERATED = new Set([ 'uuid', 'createdAt', 'modifiedAt', 'subject', 'modifiedBy' ]);
// subject: seudónimo de quien escribe (null si escribe el dueño, root o el token de la API)
function prepareRow(decl, input, { mode = 'create', current = null, keyFromIri = null, now = new Date(), subject = null } = {}) {
	if (input == null || typeof input !== 'object' || Array.isArray(input))
		throw new WriteError('Each row must be a JSON object');
	const columns = decl.columns;
	const generated = decl.generated ?? {};
	for (const col of Object.keys(input)) {
		if (!Object.hasOwn(columns, col))
			throw new WriteError(`Unknown column "${col}"`);
		const gen = Object.hasOwn(generated, col) ? generated[col] : null;
		// el hash sí se puede mandar (se comprueba más abajo); lo demás que pone el servidor, no
		if (gen != null && typeof gen !== 'object' && !(keyFromIri != null && Object.hasOwn(keyFromIri, col)))
			throw new WriteError(`The column "${col}" is set by the server`);
	}
	// sin prototipo: una clave "__proto__" de la fila no puede dar valores a otras columnas
	const values = Object.create(null);
	// base: la fila actual en una actualización parcial
	if (mode === 'update' && current != null)
		Object.assign(values, current);
	for (const [col, value] of Object.entries(input))
		values[col] = value;
	if (keyFromIri != null)
		Object.assign(values, keyFromIri);
	// comprobaciones (forma canónica de las geometrías)
	for (const [col, check] of Object.entries(decl.checks ?? {}))
		if (values[col] != null && check.geojson != null) {
			const { base } = parseType(columns[col]);
			let value = values[col];
			if (STRING_TYPES.has(base) && typeof value === 'string') {
				try {
					value = JSON.parse(value);
				} catch {
					throw new WriteError(`The value of "${col}" is not valid JSON`);
				}
				values[col] = JSON.stringify(checkGeojson(value, check.geojson, col));
			}
			else
				values[col] = checkGeojson(value, check.geojson, col);
		}
	// valores del servidor
	const stamp = now.toISOString();
	for (const [col, gen] of Object.entries(generated)) {
		if (gen === 'uuid') {
			if (values[col] == null)
				values[col] = crypto.randomUUID();
		}
		else if (gen === 'createdAt') {
			if (mode === 'create' || current == null)
				values[col] = stamp;
			else
				values[col] = current[col] ?? stamp;
		}
		else if (gen === 'modifiedAt')
			values[col] = stamp;
		// el creador no cambia nunca; el último que cambia la fila, sí
		else if (gen === 'subject')
			values[col] = mode === 'create' || current == null ? subject : current[col] ?? null;
		else if (gen === 'modifiedBy')
			values[col] = subject;
	}
	for (const [col, gen] of Object.entries(generated)) {
		if (typeof gen !== 'object')
			continue;
		const hashed = Object.fromEntries(gen.hash.map(src => [src, values[src] ?? null]));
		const hash = hashOf(hashed, gen.length ?? DEFAULT_HASH_LENGTH);
		if (values[col] != null && values[col] !== hash)
			throw new WriteError(`The value of "${col}" does not match the hash of its content (${hash})`, 409);
		values[col] = hash;
	}
	// tipos (todas las columnas: las que faltan quedan a NULL)
	const out = {};
	for (const [col, type] of Object.entries(columns))
		out[col] = checkValue(values[col] ?? null, type, col);
	for (const col of decl.primaryKey)
		if (out[col] == null)
			throw new WriteError(`The key column "${col}" needs a value`);
	const maxRowBytes = decl.limits?.maxRowBytes;
	if (maxRowBytes != null) {
		const bytes = Buffer.byteLength(JSON.stringify(out));
		if (bytes > maxRowBytes)
			throw new WriteError(`The row is too large (${bytes} bytes, max. ${maxRowBytes})`, 413);
	}
	return { values: out, columns: Object.keys(columns) };
}
// clave de una fila a borrar: sólo las columnas de la clave, con sus tipos
function prepareKey(decl, input) {
	if (input == null || typeof input !== 'object' || Array.isArray(input))
		throw new WriteError('Each key must be a JSON object');
	for (const col of Object.keys(input))
		if (!decl.primaryKey.includes(col))
			throw new WriteError(`"${col}" is not a column of the primary key`);
	const key = {};
	for (const col of decl.primaryKey) {
		if (input[col] == null)
			throw new WriteError(`The key column "${col}" needs a value`);
		key[col] = checkValue(input[col], decl.columns[col], col);
	}
	return key;
}

module.exports = {
	WriteError,
	parseType,
	supportedType,
	checkValue,
	castExpression,
	bindText,
	canonicalJson,
	hashOf,
	checkGeojson,
	declarationProblems,
	prepareRow,
	prepareKey,
	DEFAULT_HASH_LENGTH
};
