const crypto = require('crypto');
const fs = require('fs');
const fsPromises = fs.promises;
const path = require('path');

async function checkFile(path) {
	try {
		await fsPromises.access(path, fs.constants.F_OK);
		return true;
	} catch(err) {
		return false;
	}
}

async function loadFile(path) {
	// leemos los datos
	let fh = null;
	try {
		fh = await fsPromises.open(path, 'r');
		let data = await fh.readFile('utf8');
		await fh.close();
		// parseamos y devolvemos
		let datos = JSON.parse(data);
		return datos;
	}  catch(err) {
		// cierro el fichero si hace falta
		if (fh)
			await fh.close();
		// y terminamos lanzando un error
		throw new Error("Error loading the file with path " + path + ": " + err.message);
	}
}

// dic-26: guardado atómico y en serie por fichero
// se escribe en un temporal del mismo directorio y se renombra; si algo falla,
// el fichero anterior se conserva intacto (antes se borraba)
const saveQueues = new Map();
function saveFile(filePath, data) {
	const key = path.resolve(filePath);
	const previous = saveQueues.get(key) ?? Promise.resolve();
	const current = previous
		.catch(() => undefined)
		.then(() => writeAtomically(filePath, JSON.stringify(data, undefined, 2)));
	saveQueues.set(key, current);
	current.finally(() => {
		if (saveQueues.get(key) === current)
			saveQueues.delete(key);
	}).catch(() => undefined);
	return current;
}
async function writeAtomically(filePath, content) {
	const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
	try {
		const fh = await fsPromises.open(tmpPath, 'w');
		try {
			await fh.writeFile(content, 'utf8');
			await fh.sync();
		} finally {
			await fh.close();
		}
		await fsPromises.rename(tmpPath, filePath);
	} catch(err) {
		await fsPromises.rm(tmpPath, { force: true }).catch(() => undefined);
		throw new Error("Error writing the file with path " + filePath + ": " + err.message);
	}
}

async function deleteFile(path) {
	const existe = await checkFile(path);
	if (existe)
		await fsPromises.unlink(path);
}

function getHash(obj) {
	// serializo el objeto
	const cadena = JSON.stringify(obj);
	// devuelvo el hash
	return crypto.createHash('md5').update(cadena).digest('hex');
}


// dic-26: VALIDACIONES Y ESCAPADOS (fase 0)

// identificadores que acaban en rutas de ficheros (apiId, endpoints)
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
function isSafeId(value) {
	return typeof value === 'string' && SAFE_ID_PATTERN.test(value);
}

// IRIs: se rechazan los caracteres que no pueden aparecer en un IRIREF de SPARQL
// (RFC 3987 y gramática de SPARQL 1.1), además de exigir un esquema y que la URL sea analizable
const FORBIDDEN_IRI_CHARS = /[\u0000- <>"{}|\\^`\u007f-\u009f]/;
const IRI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
function isValidIri(value, maxLength = 2048) {
	if (typeof value !== 'string' || value.length === 0 || value.length > maxLength)
		return false;
	if (FORBIDDEN_IRI_CHARS.test(value) || !IRI_SCHEME.test(value))
		return false;
	try {
		new URL(value);
		return true;
	} catch {
		return false;
	}
}

// etiqueta de idioma (BCP 47, forma de SPARQL: LANGTAG)
const LANGTAG_PATTERN = /^[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*$/;
function isValidLangTag(value) {
	return typeof value === 'string' && LANGTAG_PATTERN.test(value);
}

// fecha y hora ISO 8601 completa (lo que produce Date.prototype.toISOString, con o sin zona)
const ISO_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?$/;
function isIsoDateTime(value) {
	return typeof value === 'string' && ISO_DATETIME_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

// contenido de un literal de cadena SPARQL (válido entre comillas simples o dobles)
function escapeSparqlString(value) {
	return String(value)
		.replaceAll('\\', '\\\\')
		.replaceAll('"', '\\"')
		.replaceAll("'", "\\'")
		.replaceAll('\n', '\\n')
		.replaceAll('\r', '\\r')
		.replaceAll('\t', '\\t');
}
// literal SPARQL completo
function sparqlLiteral(value, { lang, datatype } = {}) {
	let out = `"${escapeSparqlString(value)}"`;
	if (lang != null)
		out += `@${lang}`;
	else if (datatype != null)
		out += `^^<${datatype}>`;
	return out;
}
// término SPARQL seguro: <iri>, literal entre comillas (con idioma o tipo opcional) o número
const SPARQL_STRING_BODY = String.raw`(?:[^"\\\n\r]|\\[tbnrf"'\\])*`;
const SPARQL_LITERAL_PATTERN = new RegExp(String.raw`^"${SPARQL_STRING_BODY}"(?:@[a-zA-Z]{1,8}(?:-[a-zA-Z0-9]{1,8})*|\^\^<[^\u0000- <>"{}|\\^\x60]+>)?$`);
// nombre con prefijo sencillo (p.ej. wd:Q42)
const PREFIXED_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*:[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?$/;
function isSafeSparqlTerm(value, maxIriLength = 2048) {
	if (typeof value === 'number')
		return Number.isFinite(value);
	if (typeof value !== 'string')
		return false;
	if (value.startsWith('<') && value.endsWith('>'))
		return isValidIri(value.slice(1, -1), maxIriLength);
	return SPARQL_LITERAL_PATTERN.test(value) || PREFIXED_NAME_PATTERN.test(value);
}

// contenido de un literal de cadena SQL (entre comillas simples)
function escapeSqlString(value) {
	const s = String(value);
	if (s.includes('\u0000'))
		throw new TypeError('NUL characters are not allowed');
	return s.replaceAll("'", "''");
}

// identificador SQL entre comillas dobles
// dic-26: ruta a una columna, a un campo de una estructura o a un elemento de una lista
// (p.ej. properties.province o geometry.coordinates[1]); cada nombre va entre comillas
// y los índices sólo pueden ser enteros
function sqlColumnPath(column) {
	return String(column).split(".").map(part => {
		const m = /^(.+?)((?:\[-?\d+\])*)$/s.exec(part);
		if (!m)
			throw new Error(`Invalid column "${column}"`);
		return quoteSqlIdentifier(m[1]) + m[2];
	}).join(".");
}

function quoteSqlIdentifier(identifier) {
	return `"${String(identifier).replaceAll('"', '""')}"`;
}

// copia profunda de un objeto JSON sin prototipo (evita que "toString" o "constructor" pasen por claves)
function toNullProto(value) {
	if (Array.isArray(value))
		return value.map(toNullProto);
	if (value !== null && typeof value === 'object') {
		const out = Object.create(null);
		for (const [k, v] of Object.entries(value))
			out[k] = toNullProto(v);
		return out;
	}
	return value;
}

// comparación de cadenas en tiempo constante
function safeEqual(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string')
		return false;
	const ha = crypto.createHash('sha256').update(a).digest();
	const hb = crypto.createHash('sha256').update(b).digest();
	return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

// CONTRASEÑAS
// dic-26 (fase 1): se guardan con scrypt (incluido en Node) como "scrypt$<sal>$<hash>" en base64
const SCRYPT_KEYLEN = 64;
function scryptAsync(password, salt, keylen) {
	return new Promise((resolve, reject) => {
		crypto.scrypt(password, salt, keylen, (err, key) => err ? reject(err) : resolve(key));
	});
}
function isPasswordHash(stored) {
	return typeof stored === 'string' && stored.startsWith('scrypt$');
}
async function hashPassword(password) {
	const salt = crypto.randomBytes(16);
	const key = await scryptAsync(password, salt, SCRYPT_KEYLEN);
	return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
// compara en tiempo constante; devuelve false con cualquier dato inválido
async function verifyPassword(password, stored) {
	if (typeof password !== 'string' || !isPasswordHash(stored))
		return false;
	const [, salt, hash] = stored.split('$');
	const expected = Buffer.from(hash ?? '', 'base64');
	if (!salt || expected.length === 0)
		return false;
	const key = await scryptAsync(password, Buffer.from(salt, 'base64'), expected.length);
	return crypto.timingSafeEqual(key, expected);
}

// dic-26 (fase 1): hash corto para identificar un token en los logs sin guardarlo
function shortHash(value) {
	return crypto.createHash('sha256').update(String(value)).digest('hex').substring(0, 12);
}

// identificador anónimo que cambia cada día: HMAC con una clave aleatoria en memoria que se renueva a diario
// (a diferencia de un MD5 de la IP, no se puede revertir probando todas las IPs)
let anonKey = null;
let anonDay = null;
function anonId(value) {
	const day = new Date().toISOString().substring(0, 10);
	if (day !== anonDay) {
		anonKey = crypto.randomBytes(32);
		anonDay = day;
	}
	return crypto.createHmac('sha256', anonKey).update(String(value)).digest('hex').substring(0, 32);
}

// Mustache sin escapado HTML: los valores ya llegan validados y escapados para su contexto
const RAW_MUSTACHE = Object.freeze({ escape: value => String(value) });


// dic-26 (revisión): operaciones en orden por clave (p. ej., las escrituras de un mismo recurso: leer, decidir y
// escribir sin otra escritura en medio); en un proceso
const locks = new Map();
async function withLock(key, operation) {
	const previous = locks.get(key) ?? Promise.resolve();
	const current = previous.catch(() => undefined).then(operation);
	const tail = current.catch(() => undefined);
	locks.set(key, tail);
	try {
		return await current;
	} finally {
		if (locks.get(key) === tail)
			locks.delete(key);
	}
}

module.exports = {
	withLock,
	checkFile,
	loadFile,
	saveFile,
	deleteFile,
	getHash,
	isSafeId,
	isValidIri,
	isValidLangTag,
	isIsoDateTime,
	escapeSparqlString,
	sparqlLiteral,
	isSafeSparqlTerm,
	escapeSqlString,
	quoteSqlIdentifier,
	sqlColumnPath,
	toNullProto,
	safeEqual,
	isPasswordHash,
	hashPassword,
	verifyPassword,
	shortHash,
	anonId,
	RAW_MUSTACHE
}
