// Recursos escribibles sobre ficheros (dic-26, fase 5, paso 1)
// Un elemento del modelo con "write" se escribe en el fichero de su extractor si la correspondencia es invertible:
// - un solo extractor, de ficheros, sobre un fichero declarado con "writable": true, sin "inputs", "container" ni
//   "transforms";
// - match.iriRegex con grupos con nombre y match.iriTemplate, que construye la IRI con ellos;
// - "join" lleva cada grupo a una columna y esas columnas son exactamente la clave primaria del fichero;
// - cada salida es una columna directa (sin rutas a campos), y cada columna sale como mucho una vez.
// Operaciones: create (POST, clave del servidor; o PUT de una IRI que no existe), replace (PUT de una que existe),
// update (PATCH) y delete (DELETE); "write.operations" limita las que se admiten (por defecto, todas)
const mustache = require('mustache');
const { LRUCache } = require('lru-cache');

const util = require('./util');
const duckdbManager = require('./duckdbManager');
const fileWriter = require('./fileWriter');
const writeAuth = require('./writeAuth');
const { WriteError } = fileWriter;

const OPERATIONS = ['create', 'replace', 'update', 'delete'];

// CORRESPONDENCIA
const mappings = new WeakMap();
// problemas de la correspondencia de un elemento con "write" (vacío si es invertible)
function mappingProblems(api, mel) {
	try {
		buildMapping(api, mel);
		return [];
	} catch (error) {
		return [error.message];
	}
}
function mappingOf(api, mel) {
	let mapping = mappings.get(mel);
	if (mapping == null) {
		mapping = buildMapping(api, mel);
		mappings.set(mel, mapping);
	}
	return mapping;
}
function buildMapping(api, mel) {
	const fail = message => { throw new Error(`the element "${mel.id}" cannot be written: ${message}`); };
	if (mel.extends != null || (mel.types ?? []).length || (mel.props ?? []).length || (mel.joins ?? []).length || mel.source != null)
		fail('a writable element only has one extractor (no "extends", "types", "props", "joins" or "source")');
	if ((mel.extractors ?? []).length !== 1)
		fail('it needs exactly one extractor');
	const ext = mel.extractors[0];
	const ep = api.endpointsById[ext.source?.endpoint];
	if (ep?.type !== 'files' || ext.source.file == null)
		fail('its extractor must read a file of a "files" endpoint');
	const decl = (api.config.endpoints.find(e => e.id === ep.id)?.files ?? []).find(f => f.alias === ext.source.file);
	if (decl?.writable !== true)
		fail(`the file "${ext.source.file}" is not declared as "writable"`);
	if ((ext.inputs ?? []).length || ext.container != null || ext.transforms != null)
		fail('its extractor cannot have "inputs", "container" or "transforms"');
	if (ext.match?.iriTemplate == null)
		fail('its extractor needs "match.iriTemplate" (the IRI built from the named groups)');
	let regex;
	try {
		regex = new RegExp(ext.match.iriRegex);
	} catch (error) {
		fail(`wrong "match.iriRegex": ${error.message}`);
	}
	const groups = Object.keys(new RegExp(`${regex.source}|`).exec('')?.groups ?? {});
	const slots = new Set([...mustache.parse(ext.match.iriTemplate)].filter(t => t[0] === 'name' || t[0] === '&').map(t => t[1]));
	if (groups.length === 0 || groups.some(g => !slots.has(g)) || [...slots].some(s => !groups.includes(s)))
		fail('"match.iriTemplate" must use exactly the named groups of "match.iriRegex"');
	const groupToColumn = new Map();
	for (const join of ext.source.join) {
		if (!groups.includes(join.input))
			fail(`"source.join" uses "${join.input}", which is not a named group`);
		if (join.column.includes('.') || join.column.includes('['))
			fail(`"source.join" uses a field path ("${join.column}"), not a column`);
		groupToColumn.set(join.input, join.column);
	}
	const keyColumns = [...groupToColumn.values()];
	if (groups.some(g => !groupToColumn.has(g)) || keyColumns.length !== decl.primaryKey.length
			|| decl.primaryKey.some(col => !keyColumns.includes(col)))
		fail(`the named groups must be joined to exactly the primary key of "${decl.alias}" (${decl.primaryKey.join(', ')})`);
	const labelToColumn = new Map();
	const columnToLabel = new Map();
	for (const out of ext.output) {
		if (!Object.hasOwn(decl.columns, out.column))
			fail(`the output "${out.label}" uses "${out.column}", which is not a declared column`);
		if (columnToLabel.has(out.column))
			fail(`the column "${out.column}" is the output of two labels`);
		// una columna JSON sale como JSON, para que lo que se lee sea lo que se escribió
		if (fileWriter.parseType(decl.columns[out.column]).base === 'JSON' && out.datatype !== 'json')
			fail(`the output "${out.label}" of the JSON column "${out.column}" needs "datatype": "json"`);
		labelToColumn.set(out.label, out.column);
		columnToLabel.set(out.column, out.label);
	}
	const generated = decl.generated ?? {};
	const operations = new Set(mel.write?.operations ?? OPERATIONS);
	return {
		apiId: api.config.apiId, endpoint: ep.id, decl, ext, regex, groups, groupToColumn, labelToColumn, columnToLabel,
		operations,
		// la clave la pone el servidor (POST): todas sus columnas son generadas
		serverKey: decl.primaryKey.every(col => generated[col] != null),
		writableLabels: new Set([...labelToColumn].filter(([, col]) => generated[col] == null || typeof generated[col] === 'object').map(([label]) => label))
	};
}

// IRI <-> CLAVE
function keyFromIri(mapping, iri) {
	const m = mapping.regex.exec(iri);
	if (m == null)
		throw new WriteError(`The IRI does not match the pattern of the element: ${mapping.ext.match.iriRegex}`);
	const key = {};
	for (const [group, col] of mapping.groupToColumn) {
		const text = m.groups[group];
		const { base } = fileWriter.parseType(mapping.decl.columns[col]);
		// los grupos son texto; las columnas numéricas o lógicas, con su tipo
		if (/INT|DOUBLE|FLOAT|REAL|DECIMAL|NUMERIC/.test(base)) {
			const n = Number(text);
			if (text === '' || !Number.isFinite(n))
				throw new WriteError(`The IRI does not have a valid "${group}"`);
			key[col] = n;
		}
		else if (base === 'BOOLEAN')
			key[col] = text === 'true';
		else
			key[col] = text;
	}
	return key;
}
function iriOf(mapping, values) {
	const view = {};
	for (const [group, col] of mapping.groupToColumn)
		view[group] = String(values[col]);
	const iri = mustache.render(mapping.ext.match.iriTemplate, view, {}, util.RAW_MUSTACHE);
	if (!mapping.regex.test(iri))
		throw new WriteError(`The IRI built for the resource does not match "match.iriRegex": ${iri}`, 500);
	return iri;
}

// CUERPO -> COLUMNAS
function columnsFromBody(mapping, body, iri) {
	if (body == null || typeof body !== 'object' || Array.isArray(body))
		throw new WriteError('The body must be a JSON object with the labels of the resource');
	const input = {};
	for (const [label, value] of Object.entries(body)) {
		if (label === 'iri') {
			if (iri != null && value !== iri)
				throw new WriteError('The "iri" of the body is not the one of the request');
			continue;
		}
		if (!mapping.labelToColumn.has(label))
			throw new WriteError(`Unknown label "${label}"`);
		if (!mapping.writableLabels.has(label))
			throw new WriteError(`The label "${label}" is set by the server`);
		const col = mapping.labelToColumn.get(label);
		// la clave sale de la IRI, no del cuerpo
		if (mapping.decl.primaryKey.includes(col) && typeof mapping.decl.generated?.[col] !== 'object')
			throw new WriteError(`The label "${label}" is part of the IRI`);
		input[col] = value;
	}
	return input;
}
function labelsFromRow(mapping, row) {
	const out = {};
	for (const [label, col] of mapping.labelToColumn)
		out[label] = row[col];
	return out;
}

// JSON Patch (RFC 6902) sobre las etiquetas del recurso: add, replace y remove de etiquetas completas ("/etiqueta")
function applyPatch(mapping, labels, patch) {
	if (!Array.isArray(patch) || patch.length === 0)
		throw new WriteError('The body must be a JSON Patch (a non-empty array of operations)');
	const out = { ...labels };
	const changed = new Set();
	for (const op of patch) {
		const m = typeof op?.path === 'string' ? /^\/([^/]+)$/.exec(op.path) : null;
		if (m == null)
			throw new WriteError('Each operation needs a "path" with a label ("/label")');
		const label = m[1].replaceAll('~1', '/').replaceAll('~0', '~');
		if (!mapping.labelToColumn.has(label))
			throw new WriteError(`Unknown label "${label}"`);
		if (!mapping.writableLabels.has(label) || mapping.decl.primaryKey.includes(mapping.labelToColumn.get(label)))
			throw new WriteError(`The label "${label}" cannot be changed`);
		switch (op.op) {
			case 'add':
			case 'replace':
				if (!('value' in op))
					throw new WriteError(`The operation "${op.op}" needs a "value"`);
				out[label] = op.value;
				break;
			case 'remove':
				out[label] = null;
				break;
			default:
				throw new WriteError(`Unsupported operation "${op.op}" (add, replace or remove)`);
		}
		changed.add(label);
	}
	const input = {};
	for (const label of changed)
		input[mapping.labelToColumn.get(label)] = out[label];
	return input;
}

// POLÍTICA
function requireOperation(mapping, operation) {
	if (!mapping.operations.has(operation))
		throw new WriteError(`Operation not allowed on this element: ${operation}`, 405);
}
// límite por IP de cada elemento (write.rateLimit: { windowMs, max })
const counters = new LRUCache({ max: 100000, ttlAutopurge: true, ttl: 24 * 3600 * 1000 });
// dic-26 (paso 2): con "per": "subject", por usuario (seudónimo) cuando escribe con su JWT
function checkRateLimit(mel, apiId, ip, subject = null) {
	const limit = mel.write?.rateLimit;
	if (limit == null)
		return;
	const who = limit.per === 'subject' && subject != null ? `s:${subject}` : `ip:${ip}`;
	const key = `${apiId}|${mel.id}|${who}`;
	const now = Date.now();
	let entry = counters.get(key);
	if (entry == null || now - entry.start >= limit.windowMs) {
		entry = { start: now, count: 0 };
		counters.set(key, entry, { ttl: limit.windowMs });
	}
	if (++entry.count > limit.max) {
		const error = new WriteError(who.startsWith('s:') ? 'Too many writes from this user. Please try again later'
			: 'Too many writes from this address. Please try again later', 429);
		error.retryAfter = Math.ceil((entry.start + limit.windowMs - now) / 1000);
		throw error;
	}
}
function checkBodySize(mel, body) {
	const max = mel.write?.maxBodyBytes;
	if (max != null && Buffer.byteLength(JSON.stringify(body ?? null)) > max)
		throw new WriteError(`The body is too large (max. ${max} bytes)`, 413);
}

// OPERACIONES
async function currentRow(mapping, key) {
	const [ row ] = await duckdbManager.readRowsByKey(mapping.apiId, mapping.endpoint, mapping.decl, [ key ]);
	return row ?? null;
}
// dic-26 (paso 2): identity es quien escribe (writeAuth.identify); sin ella, administración (dueño, root o token)
async function authorize(identity, api, mel, mapping, operation, current) {
	if (identity == null || identity.admin)
		return;
	try {
		await writeAuth.check(identity, api, mel, mapping, operation, current);
	} catch (error) {
		throw new WriteError(error.message, error.status ?? 403);
	}
}
const subjectOf = identity => identity?.user?.subject ?? null;

// POST: crea un recurso con la clave del servidor; { iri, created }
async function create(api, mel, body, { identity } = {}) {
	const mapping = mappingOf(api, mel);
	requireOperation(mapping, 'create');
	if (!mapping.serverKey)
		throw new WriteError(`The element "${mel.id}" has no key set by the server: create its resources with PUT and their IRI`, 405);
	await authorize(identity, api, mel, mapping, 'create', null);
	checkBodySize(mel, body);
	const prepared = fileWriter.prepareRow(mapping.decl, columnsFromBody(mapping, body, null), { mode: 'create', subject: subjectOf(identity) });
	const result = await duckdbManager.writeRows(mapping.apiId, mapping.endpoint, mapping.decl, { insert: [ prepared ] });
	return { iri: iriOf(mapping, prepared.values), created: result.inserted > 0 };
}
// dic-26 (revisión): las escrituras de un mismo recurso, de una en una (leer la fila, decidir y escribir sin otra
// escritura en medio: dos PATCH a la vez perdían uno de los cambios)
const withRowLock = (mapping, key, operation) =>
	util.withLock(`files|${mapping.apiId}|${mapping.endpoint}|${mapping.decl.alias}|${fileWriter.canonicalJson(key)}`, operation);

// PUT: crea o reemplaza el recurso de una IRI; con ifNoneMatch ("*"), sólo crear; { created }
async function put(api, mel, iri, body, options = {}) {
	const mapping = mappingOf(api, mel);
	return withRowLock(mapping, keyFromIri(mapping, iri), () => putLocked(api, mel, iri, body, options));
}
async function putLocked(api, mel, iri, body, { ifNoneMatch = false, identity, precondition } = {}) {
	const mapping = mappingOf(api, mel);
	checkBodySize(mel, body);
	const key = keyFromIri(mapping, iri);
	const current = await currentRow(mapping, key);
	if (current != null && ifNoneMatch)
		throw new WriteError('Precondition failed: the resource already exists', 412);
	requireOperation(mapping, current == null ? 'create' : 'replace');
	await authorize(identity, api, mel, mapping, current == null ? 'create' : 'replace', current);
	// dic-26: If-Match (routes/resources.js), dentro del bloqueo y tras las reglas
	await precondition?.();
	const prepared = fileWriter.prepareRow(mapping.decl, columnsFromBody(mapping, body, iri),
		{ mode: current == null ? 'create' : 'replace', current, keyFromIri: key, subject: subjectOf(identity) });
	const changes = current == null ? { insert: [ prepared ] } : { upsert: [ prepared ] };
	const result = await duckdbManager.writeRows(mapping.apiId, mapping.endpoint, mapping.decl, changes);
	if (current == null && result.inserted === 0)
		throw new WriteError('Precondition failed: the resource already exists', 412);
	return { created: current == null };
}
// PATCH: JSON Patch sobre las etiquetas del recurso
async function patch(api, mel, iri, operations, options = {}) {
	const mapping = mappingOf(api, mel);
	return withRowLock(mapping, keyFromIri(mapping, iri), () => patchLocked(api, mel, iri, operations, options));
}
async function patchLocked(api, mel, iri, operations, { identity, precondition } = {}) {
	const mapping = mappingOf(api, mel);
	requireOperation(mapping, 'update');
	checkBodySize(mel, operations);
	const key = keyFromIri(mapping, iri);
	const current = await currentRow(mapping, key);
	if (current == null)
		throw new WriteError('Resource not found', 404);
	await authorize(identity, api, mel, mapping, 'update', current);
	await precondition?.();
	const input = applyPatch(mapping, labelsFromRow(mapping, current), operations);
	const prepared = fileWriter.prepareRow(mapping.decl, input, { mode: 'update', current, keyFromIri: key, subject: subjectOf(identity) });
	await duckdbManager.writeRows(mapping.apiId, mapping.endpoint, mapping.decl, { upsert: [ prepared ] });
}
// DELETE
async function remove(api, mel, iri, options = {}) {
	const mapping = mappingOf(api, mel);
	return withRowLock(mapping, keyFromIri(mapping, iri), () => removeLocked(api, mel, iri, options));
}
async function removeLocked(api, mel, iri, { identity, precondition } = {}) {
	const mapping = mappingOf(api, mel);
	requireOperation(mapping, 'delete');
	if (identity != null && !identity.admin) {
		// con reglas, hace falta la fila para decidir (owner) y para no decir si existe a quien no puede borrarla
		const current = await currentRow(mapping, keyFromIri(mapping, iri));
		if (current == null && writeAuth.ruleOf(mel, 'delete')?.some(r => r === 'anyone' || r === 'user'))
			throw new WriteError('Resource not found', 404);
		await authorize(identity, api, mel, mapping, 'delete', current);
		if (current == null)
			throw new WriteError('Resource not found', 404);
	}
	await precondition?.();
	const key = fileWriter.prepareKey(mapping.decl, keyFromIri(mapping, iri));
	const result = await duckdbManager.writeRows(mapping.apiId, mapping.endpoint, mapping.decl, { delete: [ key ] });
	if (result.deleted === 0)
		throw new WriteError('Resource not found', 404);
}

// ¿se escribe en ficheros? (elementos con "write" y extractores; sin extractores, en SPARQL: sparqlResources.js)
const isFileWritable = mel => mel?.write != null && (mel.extractors ?? []).length > 0;

module.exports = { authorize, OPERATIONS, mappingProblems, mappingOf, isFileWritable, checkRateLimit, create, put, patch, remove };
