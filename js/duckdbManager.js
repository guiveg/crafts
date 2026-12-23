const logger = require('./logger'); // para el logging
const telemetry = require('./telemetry');
const { performance } = require('node:perf_hooks');
const queryTemplate = require('./queryTemplate');
const path = require("node:path");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const crypto = require("node:crypto");
const os = require("node:os");
const { DuckDBInstance, DuckDBTypeId, StatementType, listValue } = require("@duckdb/node-api");
const { quoteSqlIdentifier } = require('./util');
const config = require('./config');


const endpointPromises = new Map();

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

// GESTIÓN DE RUTAS
const DUCKDB_ROOT_DIRECTORY = path.resolve("duckdb");
// dic-26: carpeta de intercambio de DuckDB (subidas y descargas)
// se resuelve con realpath porque DuckDB compara rutas reales (p.ej. /var -> /private/var en macOS)
// dic-26 (D1): cada almacenamiento tiene su subcarpeta y su instancia sólo puede acceder a ella;
// antes todas compartían la misma, y una plantilla SQL podía listar (glob) y leer las subidas y las
// descargas en curso de otras APIs
const SANDBOX_DIRECTORY = (() => {
	const dir = path.join(os.tmpdir(), "crafts-duckdb");
	fsSync.mkdirSync(dir, { recursive: true, mode: 0o700 });
	return fsSync.realpathSync(dir);
})();
function sandboxOf(storageKey) {
	return path.join(SANDBOX_DIRECTORY, crypto.createHash("sha256").update(storageKey).digest("hex").slice(0, 32));
}
const SAFE_PATH_COMPONENT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
function validatePathComponent(value, name) {
    if (typeof value !== "string" || !SAFE_PATH_COMPONENT_PATTERN.test(value))
	        throw new TypeError(`Invalid ${name}`);
    return value;
}
function getEndpointKey(apiId, endpoint) {
    return `${apiId}:${endpoint}`;
}
function getApiDirectory(apiId) {
    validatePathComponent(apiId, "API identifier");
    return path.join(DUCKDB_ROOT_DIRECTORY, apiId);
}
function getDatabasePath(apiId, endpoint) {
    validatePathComponent(endpoint, "endpoint identifier");
    return path.join(getApiDirectory(apiId), `${endpoint}.duckdb`);
}
// dic-26 (fase 2): un dataset es una base de datos del dueño que comparten sus endpoints de ficheros
function ownerDirectoryName(owner) {
	return String(owner).replace(/[^A-Za-z0-9_-]/g, c => `_${c.charCodeAt(0).toString(16)}`);
}
function getStorage(apiId, endpoint, { dataset, owner } = {}) {
	if (dataset == null)
		return { key: `endpoint:${getEndpointKey(apiId, endpoint)}`, databasePath: getDatabasePath(apiId, endpoint), shared: false };
	validatePathComponent(dataset, "dataset name");
	const ownerDir = ownerDirectoryName(owner);
	return {
		key: `dataset:${ownerDir}:${dataset}`,
		databasePath: path.join(DUCKDB_ROOT_DIRECTORY, "datasets", ownerDir, `${dataset}.duckdb`),
		shared: true
	};
}

// ALIAS Y METADATOS FICHEROS
const FILE_ALIAS_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;
const FILE_METADATA_COLUMNS = "file_id, alias, media_type, uploaded_size, row_count, created_at, updated_at";
const INTERNAL_TABLE_NAMES = new Set([
    "endpoint_files"
]);
function validateAlias(alias) {
    if (typeof alias !== "string" || !FILE_ALIAS_PATTERN.test(alias))
        throw new TypeError("File alias must match '^[a-z][a-z0-9_]{0,62}$'");
    if (INTERNAL_TABLE_NAMES.has(alias))
        throw new TypeError(`File alias "${alias}" is reserved`);
    return alias;
}

// LÍMITES POR DEFECTO DE UNA INSTANCIA
const DEFAULT_LIMITS = Object.freeze({
	duckdbMemoryMB: null,
	duckdbThreads: null,
	queryTimeoutMs: 30 * 1000,
	maxQueryRows: 100000
});


// POOL DE INSTANCIAS
// dic-26 (fase 1): los endpoints registrados (con sus límites) se separan de las instancias abiertas.
// Una instancia se abre al usarla, cada uso la toma y la suelta, y las que llevan idleMs sin uso
// se cierran (y se vuelven a abrir cuando hacen falta). Cerrar una instancia espera a que
// terminen sus consultas y mutaciones en curso.
// dic-26 (fase 2): las instancias son de un almacenamiento (la BD de un endpoint o un dataset
// compartido por varios endpoints del mismo dueño); el dataset se borra cuando nadie lo usa
const registeredEndpoints = new Map(); // apiId:endpoint -> { apiId, endpoint, storageKey }
const storages = new Map(); // clave -> { key, databasePath, shared, limits, endpoints: Set }
const openContexts = new Map(); // clave del almacenamiento -> contexto abierto
let sweeper = null;

function startSweeper() {
	if (sweeper != null)
		return;
	const idleMs = config.duckdbPool.idleMs;
	sweeper = setInterval(() => {
		const now = Date.now();
		for (const [key, context] of openContexts) {
			if (!context.closing && context.active === 0 && now - context.lastUsed > idleMs) {
				closeContext(key, context)
					.then(() => logger.debug('Idle DuckDB instance closed', { event: 'storage', storage: key }))
					.catch(error => logger.warn('Could not close an idle DuckDB instance', { event: 'storage', storage: key, error: error.message }));
			}
		}
	}, Math.max(1000, Math.min(60 * 1000, Math.floor(idleMs / 2))));
	sweeper.unref();
}

function storageOf(apiId, endpoint) {
	const registration = registeredEndpoints.get(getEndpointKey(apiId, endpoint));
	if (registration == null)
		throw new Error(`DuckDB endpoint "${apiId}:${endpoint}" has not been initialized`);
	return storages.get(registration.storageKey);
}
// clave del almacenamiento (para contar una sola vez el espacio de un dataset)
function storageKeyOf(apiId, endpoint) {
	return registeredEndpoints.get(getEndpointKey(apiId, endpoint))?.storageKey ?? null;
}
// APIs cuyos endpoints comparten el almacenamiento de uno dado (para limpiar sus cachés)
function apisSharing(apiId, endpoint) {
	const storage = storageOf(apiId, endpoint);
	return [...new Set([...storage.endpoints].map(key => registeredEndpoints.get(key)?.apiId).filter(Boolean))];
}

// INICIALIZACIÓN ENDPOINT (registro y primera apertura, que crea la BD si no existe)
// limits: { duckdbMemoryMB, duckdbThreads, queryTimeoutMs, maxQueryRows }
// options: { dataset, owner } para un endpoint que usa un dataset compartido
async function initializeEndpoint(apiId, endpoint, limits, options = {}) {
	const endpointKey = getEndpointKey(apiId, endpoint);
	const storageInfo = getStorage(apiId, endpoint, options);
	const previous = registeredEndpoints.get(endpointKey);
	if (previous != null && previous.storageKey !== storageInfo.key)
		await unregisterEndpoint(apiId, endpoint);
	let storage = storages.get(storageInfo.key);
	if (storage == null) {
		storage = { ...storageInfo, sandbox: sandboxOf(storageInfo.key), limits: null, endpoints: new Set() };
		storages.set(storageInfo.key, storage);
	}
	storage.limits = { ...DEFAULT_LIMITS, ...(limits ?? {}) };
	storage.endpoints.add(endpointKey);
	registeredEndpoints.set(endpointKey, { apiId, endpoint, storageKey: storage.key });
	startSweeper();
	try {
		await withEndpoint(apiId, endpoint, () => undefined);
	} catch (error) {
		await unregisterEndpoint(apiId, endpoint);
		throw error;
	}
	logger.info(`File endpoint "${endpointKey}" initialized` + (storage.shared ? ` (dataset ${storage.key})` : ''), { event: 'storage' });
}

// toma una instancia (abriéndola si hace falta); hay que soltarla con release
async function acquire(apiId, endpoint) {
	for (;;) {
		const storage = storageOf(apiId, endpoint);
		let endpointPromise = endpointPromises.get(storage.key);
		if (endpointPromise == null) {
			endpointPromise = createEndpointContext(storage)
				.then(context => {
					openContexts.set(storage.key, context);
					return context;
				})
				.catch(error => {
					// permite reintentar si la apertura falla
					if (endpointPromises.get(storage.key) === endpointPromise)
						endpointPromises.delete(storage.key);
					throw error;
				});
			endpointPromises.set(storage.key, endpointPromise);
		}
		const context = await endpointPromise;
		if (context.closing) {
			// se está cerrando (por inactividad o para reconfigurarla): espero y vuelvo a abrir
			await context.closed;
			continue;
		}
		context.active++;
		context.lastUsed = Date.now();
		return context;
	}
}
function release(context) {
	context.active--;
	context.lastUsed = Date.now();
	if (context.active === 0)
		context.notifyIdle?.();
}
async function withEndpoint(apiId, endpoint, operation) {
	const context = await acquire(apiId, endpoint);
	try {
		return await operation(context);
	} finally {
		release(context);
	}
}

async function createEndpointContext(storage) {
	const { databasePath, limits, sandbox } = storage;
	// creo los directorios
	await fs.mkdir(path.dirname(databasePath), { recursive: true });
	await fs.mkdir(sandbox, { recursive: true, mode: 0o700 });
	// creo la BD y la configuro
	const instance = await DuckDBInstance.create(databasePath);
	try {
		await configureInstance(instance, databasePath, limits, sandbox);
		await initializeDatabase(instance);
	} catch (error) {
		instance.closeSync?.();
		throw error;
	}
	let resolveClosed;
	const closed = new Promise(resolve => resolveClosed = resolve);
	return {
		storageKey: storage.key,
		databasePath,
		sandbox,
		instance,
		limits,
		closing: false,
		closed,
		resolveClosed,
		active: 0,
		lastUsed: Date.now(),
		mutationPromise: Promise.resolve() // cola de mutaciones para la concurrencia
	};
}

// cierra una instancia abierta cuando terminan sus usos en curso
async function closeContext(storageKey, context) {
	if (context.closing)
		return context.closed;
	context.closing = true;
	if (context.active > 0)
		await new Promise(resolve => context.notifyIdle = resolve);
	await context.mutationPromise;
	try {
		context.instance.closeSync?.();
	} finally {
		if (openContexts.get(storageKey) === context)
			openContexts.delete(storageKey);
		endpointPromises.delete(storageKey);
		context.resolveClosed();
	}
}

// dic-26: aislamiento de la instancia (fase 0, S1)
// las plantillas SQL las escribe quien publica la API, así que DuckDB no puede leer ni escribir
// fuera de su base de datos y de la carpeta de intercambio, ni salir a la red, ni cargar extensiones;
// al final se bloquea la configuración para que una consulta no pueda deshacerlo
async function configureInstance(instance, databasePath, limits, sandbox) {
	const connection = await instance.connect();
	const settings = [
		"SET GLOBAL TimeZone = 'UTC'",
		`SET temp_directory = ${quoteStringLiteral(`${databasePath}.tmp`)}`,
		"SET autoinstall_known_extensions = false",
		"SET autoload_known_extensions = false",
		"SET allow_community_extensions = false"
	];
	if (limits.duckdbMemoryMB != null)
		settings.push(`SET memory_limit = '${Number(limits.duckdbMemoryMB)}MB'`);
	if (limits.duckdbThreads != null)
		settings.push(`SET threads = ${Number(limits.duckdbThreads)}`);
	settings.push(
		`SET allowed_directories = [${quoteStringLiteral(sandbox + path.sep)}]`,
		"SET enable_external_access = false",
		"SET lock_configuration = true"
	);
	try {
		for (const statement of settings)
			await connection.run(statement);
	} finally {
		connection.closeSync();
	}
}
async function initializeDatabase(instance) {
	const connection = await instance.connect();
	try {
		await connection.run(`
			CREATE TABLE IF NOT EXISTS endpoint_files (
				file_id UUID PRIMARY KEY,
				alias VARCHAR NOT NULL UNIQUE,
				media_type VARCHAR NOT NULL,
				uploaded_size UBIGINT NOT NULL,
				row_count UBIGINT NOT NULL,
				created_at TIMESTAMP NOT NULL DEFAULT current_timestamp,
				updated_at TIMESTAMP NOT NULL DEFAULT current_timestamp
			)
		`);
		// dic-26: limpieza de tablas temporales de subidas interrumpidas
		const reader = await connection.runAndReadAll(`
			SELECT table_name FROM duckdb_tables()
			WHERE table_name LIKE '\\_upload\\_%' ESCAPE '\\'
		`);
		for (const { table_name } of reader.getRowObjectsJS())
			await connection.run(`DROP TABLE IF EXISTS ${quoteIdentifier(table_name)}`);
	} finally {
		connection.closeSync();
	}
}
// CIERRE DEL ALMACENAMIENTO DE UN ENDPOINT (sin borrar la BD ni el registro)
async function closeStorage(storageKey) {
	const endpointPromise = endpointPromises.get(storageKey);
	if (endpointPromise == null)
		return false;
	let context;
	try {
		context = await endpointPromise;
	} catch {
		endpointPromises.delete(storageKey);
		return false;
	}
	await closeContext(storageKey, context);
	return true;
}
async function closeEndpoint(apiId, endpoint) {
	const storageKey = storageKeyOf(apiId, endpoint);
	return storageKey == null ? false : closeStorage(storageKey);
}

// dic-26: nuevos límites (cuotas cambiadas por root); la instancia se reabre con ellos al usarla
async function reconfigureEndpoint(apiId, endpoint, limits) {
	const storage = storageOf(apiId, endpoint);
	storage.limits = { ...DEFAULT_LIMITS, ...(limits ?? {}) };
	await closeStorage(storage.key);
}

// baja de un endpoint; si su almacenamiento se queda sin usuarios, se cierra y se borra
async function unregisterEndpoint(apiId, endpoint) {
	const endpointKey = getEndpointKey(apiId, endpoint);
	const registration = registeredEndpoints.get(endpointKey);
	if (registration == null)
		return false;
	registeredEndpoints.delete(endpointKey);
	const storage = storages.get(registration.storageKey);
	storage?.endpoints.delete(endpointKey);
	if (storage == null || storage.endpoints.size > 0)
		return true;
	storages.delete(storage.key);
	await closeStorage(storage.key);
	await removeDatabaseFiles(storage.databasePath);
	await fs.rm(storage.sandbox, { recursive: true, force: true });
	logger.info(`DuckDB storage "${storage.key}" removed`, { event: 'storage' });
	return true;
}


// BORRADO ENDPOINT
async function removeEndpoint(apiId, endpoint) {
	const removed = await unregisterEndpoint(apiId, endpoint);
	// por si quedaran ficheros de una BD propia que no llegó a registrarse
	if (!removed)
		await removeDatabaseFiles(getDatabasePath(apiId, endpoint));
	return removed;
}
async function removeDatabaseFiles(databasePath) {
    await Promise.all([
        fs.rm(databasePath, { force: true }),
        fs.rm(`${databasePath}.wal`, { force: true }),
        fs.rm(`${databasePath}.tmp`, { recursive: true, force: true })
    ]);
}


// BORRADO API
async function deleteAPI(apiId, endpoints) {
    const errors = [];
    for (const endpoint of endpoints) {
        try {
            await removeEndpoint(apiId, endpoint);
        } catch (error) {
            errors.push(error);
        }
    }

    // no borramos el directorio si alguna instancia no se pudo borrar
    if (errors.length > 0)
        throw new AggregateError(errors, `Could not close every endpoint of API "${apiId}"`);

    const apiDirectory = getApiDirectory(apiId);
    await fs.rm(apiDirectory, {
        recursive: true,
        force: true
    });
    logger.info(`File API "${apiId}" removed`, { event: 'storage' });
}


// GESTIÓN FICHEROS
// FORMATOS DE FICHEROS
const FILE_FORMATS = Object.freeze({
    csv: Object.freeze({
        name: "csv",
        mediaType: "text/csv",
        extension: "csv"
    }),
    json: Object.freeze({
        name: "json",
        mediaType: "application/json",
        extension: "json"
    }),
    parquet: Object.freeze({
        name: "parquet",
        mediaType: "application/vnd.apache.parquet",
        extension: "parquet"
    })
});
const FILE_FORMAT_BY_MEDIA_TYPE = new Map(
	Object.values(FILE_FORMATS).map(format => [ format.mediaType, format ])
);
function getFormatByMediaType(mediaType) {
    const format = FILE_FORMAT_BY_MEDIA_TYPE.get(mediaType);
    if (format == null)
        throw new TypeError(`Unsupported media type: "${mediaType}"`);
    return format;
}
function getFormatByName(formatName) {
    if (typeof formatName !== "string")
        throw new TypeError("Output format must be a string");
    const format = FILE_FORMATS[formatName.trim().toLowerCase()];
    if (format == null)
        throw new TypeError(`Unsupported output format: "${formatName}"`);
    return format;
}

// SUBIDA FICHERO
// dic-26 (fase 2): fichero declarado en el endpoint (formato, tipos de columna, clave primaria y
// opciones de CSV); sin declaración, los tipos se detectan como antes
const COLUMN_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\(\d+(,\d+)?\))?(\[\])?$/;
function columnType(type) {
	if (typeof type !== "string" || !COLUMN_TYPE_PATTERN.test(type))
		throw new InvalidFileContentError(`Invalid column type "${type}"`);
	return type;
}
function readExpressionFor(formatName, declaration) {
	const columns = Object.entries(declaration?.columns ?? {});
	switch (formatName) {
		case "csv": {
			const csv = declaration?.csv ?? {};
			const options = [`header = ${csv.header === false ? "false" : "true"}`, "auto_detect = true"];
			if (csv.delimiter != null)
				options.push(`delim = ${quoteStringLiteral(csv.delimiter)}`);
			if (csv.quote != null)
				options.push(`quote = ${quoteStringLiteral(csv.quote)}`);
			if (csv.escape != null)
				options.push(`escape = ${quoteStringLiteral(csv.escape)}`);
			if (csv.nullstr != null)
				options.push(`nullstr = ${quoteStringLiteral(csv.nullstr)}`);
			if (csv.skip != null)
				options.push(`skip = ${Number(csv.skip)}`);
			if (csv.dateformat != null)
				options.push(`dateformat = ${quoteStringLiteral(csv.dateformat)}`);
			if (csv.timestampformat != null)
				options.push(`timestampformat = ${quoteStringLiteral(csv.timestampformat)}`);
			// los tipos declarados se aplican al leer (así "01" no pasa a ser 1)
			if (columns.length > 0)
				options.push(`types = {${columns.map(([name, type]) => `${quoteStringLiteral(name)}: ${quoteStringLiteral(columnType(type))}`).join(", ")}}`);
			return filePath => `read_csv(${quoteStringLiteral(filePath)}, ${options.join(", ")})`;
		}
		case "json":
		case "parquet": {
			const reader = formatName === "json"
				? filePath => `read_json(${quoteStringLiteral(filePath)}, format = 'auto', records = 'auto')`
				: filePath => `read_parquet(${quoteStringLiteral(filePath)})`;
			if (columns.length === 0)
				return reader;
			// JSON y Parquet ya traen tipos: los declarados se imponen con CAST
			const replace = columns.map(([name, type]) => `CAST(${quoteIdentifier(name)} AS ${columnType(type)}) AS ${quoteIdentifier(name)}`);
			return filePath => `(SELECT * REPLACE (${replace.join(", ")}) FROM ${reader(filePath)})`;
		}
		default:
			return null;
	}
}

// comprobaciones de la tabla importada frente a la declaración
async function checkDeclaration(connection, table, declaration) {
	if (declaration == null)
		return;
	const reader = await connection.runAndReadAll(`SELECT * FROM ${quoteIdentifier(table)} LIMIT 0`);
	const present = new Set(reader.columnNames());
	const missing = [...Object.keys(declaration.columns ?? {}), ...(declaration.primaryKey ?? [])]
		.filter(name => !present.has(name));
	if (missing.length > 0)
		throw new InvalidFileContentError(`The file does not have the declared columns: ${[...new Set(missing)].join(", ")}`);
	const key = declaration.primaryKey ?? [];
	if (key.length === 0)
		return;
	const cols = key.map(quoteIdentifier).join(", ");
	const nulls = await connection.runAndReadAll(
		`SELECT count(*) AS n FROM ${quoteIdentifier(table)} WHERE ${key.map(c => `${quoteIdentifier(c)} IS NULL`).join(" OR ")}`);
	if (Number(nulls.getRowObjectsJS()[0].n) > 0)
		throw new InvalidFileContentError(`The primary key (${key.join(", ")}) has empty values`);
	const dups = await connection.runAndReadAll(
		`SELECT ${cols}, count(*) AS n FROM ${quoteIdentifier(table)} GROUP BY ${cols} HAVING count(*) > 1 LIMIT 3`);
	const rows = dups.getRowObjectsJS();
	if (rows.length > 0) {
		const examples = rows.map(row => key.map(c => String(row[c])).join("/")).join(", ");
		throw new InvalidFileContentError(`The primary key (${key.join(", ")}) has repeated values, e.g. ${examples}`);
	}
	// dic-26: la clave se declara también en DuckDB (índice ART): las búsquedas por clave de los
	// extractores y de las plantillas no recorren toda la tabla, y la restricción queda en el esquema
	await connection.run(`ALTER TABLE ${quoteIdentifier(table)} ADD PRIMARY KEY (${cols})`);
}

async function putFile(apiId, endpoint, alias, representation, mediaType, declaration = null) {
	validateAlias(alias);
	// dic-26 (fase 1): la representación puede ser un Buffer o un fichero ya recibido en disco
	// ({ path, size }, creado con createUploadTarget en la carpeta de intercambio del endpoint)
	const isUpload = representation != null && typeof representation.path === 'string';
	if (!Buffer.isBuffer(representation) && !isUpload)
		throw new TypeError("File representation must be a Buffer or an uploaded file");
	if ((isUpload ? representation.size : representation.length) === 0)
		throw new InvalidFileContentError("The file representation cannot be empty");

	const format = getFormatByMediaType(mediaType);
	if (declaration?.format != null && declaration.format !== format.name)
		throw new InvalidFileContentError(`File "${alias}" is declared as ${declaration.format}, not ${format.name}`);
	const readExpression = readExpressionFor(format.name, declaration);
	if (readExpression == null)
		throw new TypeError(`Unsupported media type in duckdbManager: "${mediaType}"`);
	return withEndpoint(apiId, endpoint, context => enqueueMutation(context,
		() => putTabularFile(context, alias, representation, {
			mediaType: format.mediaType,
			extension: format.extension,
			readExpression,
			declaration
		})
	));
}

// dic-26 (fase 1): destino de una subida dentro del directorio aislado (DuckDB sólo puede leer ahí)
// dic-26 (D1): en la carpeta de intercambio del almacenamiento del endpoint, la única que ve su instancia
async function createUploadTarget(apiId, endpoint, mediaType) {
	const format = getFormatByMediaType(mediaType);
	const { sandbox } = storageOf(apiId, endpoint);
	await fs.mkdir(sandbox, { recursive: true, mode: 0o700 });
	const directory = await fs.mkdtemp(path.join(sandbox, "upload-"));
	return {
		path: path.join(directory, `upload.${format.extension}`),
		cleanup: () => fs.rm(directory, { recursive: true, force: true })
	};
}
class InvalidFileContentError extends Error {
	constructor(message, options) {
		super(message, options);
		this.name = "InvalidFileContentError";
	}
}
// las mutaciones de un endpoint van en cola; quien encola tiene la instancia tomada (withEndpoint),
// así que no se cierra hasta que termine
function enqueueMutation(context, operation) {
	const result = context.mutationPromise.then(operation);
	context.mutationPromise = result.catch(() => undefined);
	return result;
}
async function putTabularFile(context, alias, representation,
		{ mediaType, extension,	readExpression, declaration }) {
	const connection = await context.instance.connect();
	const uploadId = crypto.randomUUID();
	const temporaryTable = `_upload_${uploadId.replaceAll("-", "")}`;

	// necesario un fichero temporal para crear la tabla (dentro de la carpeta permitida)
    let temporaryDirectory;
    let transactionStarted = false;

	try {
		let temporaryPath;
		if (Buffer.isBuffer(representation)) {
			temporaryDirectory = await fs.mkdtemp(path.join(context.sandbox, "upload-"));
			temporaryPath = path.join(temporaryDirectory, `upload.${extension}`);
			await fs.writeFile(temporaryPath, representation);
		}
		else {
			// fichero recibido en disco: DuckDB elige el lector por la extensión indicada
			temporaryPath = representation.path;
		}
		const uploadedSize = Buffer.isBuffer(representation) ? representation.length : representation.size;

		// si el fichero existe, conserva su identidad
		const existingFile = await findFileMetadata(connection, alias);
		const created = existingFile == null;
		const fileId = existingFile?.fileId ?? crypto.randomUUID();

		// la tabla temporal valida el fichero sin afectar a la anterior
		try {
			await connection.run(`
				CREATE TABLE ${quoteIdentifier(temporaryTable)} AS
				SELECT *
				FROM ${readExpression(temporaryPath)}
			`);
		} catch (error) {
			// dic-26 (fase 2): con declaración, el motivo (p.ej. un valor que no es del tipo declarado)
			const reason = declaration != null
				? `: ${String(error?.message ?? "").split("\n")[0].replace(/^[A-Za-z ]+ Error: /, "").replaceAll(SANDBOX_DIRECTORY, "…")}`
				: "";
			throw new InvalidFileContentError(`The body could not be imported as ${mediaType}${reason}`,
				{ cause: error });
		}
		await checkDeclaration(connection, temporaryTable, declaration);

		const rowCount = await countTableRows(connection, temporaryTable);

		await connection.run("BEGIN TRANSACTION");
		transactionStarted = true;
		// sustituye la tabla anterior, si existe
		await connection.run(`DROP TABLE IF EXISTS ${quoteIdentifier(alias)}`);
		await connection.run(`
			ALTER TABLE ${quoteIdentifier(temporaryTable)}
			RENAME TO ${quoteIdentifier(alias)}
		`);

		// inserto o actualizo la entrada del fichero en el catálogo
		const file = await upsertEndpointFile(connection, {
			fileId,
			alias,
			mediaType,
			uploadedSize,
			rowCount
		});

		await connection.run("COMMIT");
		transactionStarted = false;

		return { created, file };
	} catch (error) {
		if (transactionStarted) {
			await ignoreError(() =>	connection.run("ROLLBACK"));
			transactionStarted = false;
		}
		await ignoreError(() =>	connection.run(`
				DROP TABLE IF EXISTS
				${quoteIdentifier(temporaryTable)}
			`)
		);
		throw error;
	} finally {
		connection.closeSync();
        if (temporaryDirectory != null) {
            await ignoreError(() =>
                fs.rm(temporaryDirectory, {
                    recursive: true,
                    force: true
                })
            );
        }
	}
}
async function ignoreError(operation) {
	try {
		await operation();
	} catch {
		// Se conserva el error original.
	}
}
function quoteIdentifier(identifier) {
	return quoteSqlIdentifier(identifier);
}
function quoteStringLiteral(value) {
	return `'${String(value).replaceAll("'", "''")}'`;
}
async function findFileMetadata(connection, alias) {
    const statement = await connection.prepare(`
        SELECT ${FILE_METADATA_COLUMNS}
        FROM endpoint_files
        WHERE alias = $alias
    `);
    try {
        statement.bind({ alias });
        const reader = await statement.runAndReadAll();
        const rows = reader.getRowObjects();
        if (rows.length === 0)
            return null;
        return normalizeFileMetadata(rows[0]);
    } finally {
        statement.closeSync?.();
    }
}

async function countTableRows(connection, alias) {
	const reader = await connection.runAndReadAll(`
		SELECT count(*) AS row_count
		FROM ${quoteIdentifier(alias)}
	`);
	const [row] = reader.getRowObjects();
	return row.row_count; // bigint
}
async function upsertEndpointFile(connection,
	{ fileId, alias, mediaType, uploadedSize, rowCount }) {
	// file_id se preserva de manera deliberada en reemplazos
	// dic-26: la sesión está en UTC, así que now() ya no se devuelve desplazado
	const statement = await connection.prepare(`
		INSERT INTO endpoint_files (
			file_id,
			alias,
			media_type,
			uploaded_size,
			row_count
		)
		VALUES (
			$file_id,
			$alias,
			$media_type,
			$uploaded_size,
			$row_count
		)
		ON CONFLICT (alias) DO UPDATE SET
			media_type = excluded.media_type,
			uploaded_size = excluded.uploaded_size,
			row_count = excluded.row_count,
			updated_at = now()
		RETURNING
			${FILE_METADATA_COLUMNS}
	`);
	try {
		statement.bind({
			file_id: fileId,
			alias,
			media_type: mediaType,
			uploaded_size: uploadedSize,
			row_count: rowCount
		});
		const reader = await statement.runAndReadAll();
		const [row] = reader.getRowObjects();
		return normalizeFileMetadata(row);
	} finally {
		statement.closeSync?.();
	}
}
function normalizeFileMetadata(row) {
	return {
		fileId: String(row.file_id),
		alias: row.alias,
		mediaType: row.media_type,
		uploadedSize: normalizeInteger(row.uploaded_size),
		rowCount: normalizeInteger(row.row_count),
		createdAt: normalizeTimestamp(row.created_at),
		updatedAt: normalizeTimestamp(row.updated_at)
	};
}
function normalizeInteger(value) {
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value))
            throw new TypeError("Unsafe integer returned by DuckDB");
        return value;
    }
    if (typeof value === "bigint") {
        if (value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT)
            return Number(value);
        return value.toString();
    }
    throw new TypeError(`Unexpected DuckDB integer representation: ${typeof value}`);
}
function normalizeTimestamp(value) {
    if (value instanceof Date) {
        if (Number.isNaN(value.getTime()))
            throw new TypeError("Invalid DuckDB timestamp");
        return value.toISOString();
    }
	if (value != null && typeof value === "object" && typeof value.micros === "bigint") {
        const milliseconds = value.micros / 1000n;
        if (milliseconds < MIN_SAFE_BIGINT || milliseconds > MAX_SAFE_BIGINT)
            throw new RangeError("DuckDB timestamp is outside JavaScript's safe range");
        const date = new Date(Number(milliseconds));
        if (Number.isNaN(date.getTime()))
            throw new TypeError("Invalid DuckDB timestamp");
        return date.toISOString();
    }
    if (typeof value === "string") {
        const date = new Date(value);
        if (!Number.isNaN(date.getTime()))
            return date.toISOString();
    }
    throw new TypeError("Unexpected DuckDB timestamp representation");
}


// LISTAR FICHEROS
async function listFiles(apiId, endpoint) {
	return withEndpoint(apiId, endpoint, async context => {
		const connection = await context.instance.connect();
		try {
			const reader = await connection.runAndReadAll(`
				SELECT ${FILE_METADATA_COLUMNS}
				FROM endpoint_files
				ORDER BY alias
			`);
			return reader.getRowObjects().map(row => normalizeFileMetadata(row));
		} finally {
			connection.closeSync();
		}
	});
}

// dic-26: espacio ocupado por los ficheros de un endpoint (para las cuotas)
async function getUsedBytes(apiId, endpoint) {
	const files = await listFiles(apiId, endpoint);
	return files.reduce((sum, file) => sum + Number(file.uploadedSize), 0);
}

// RECUPERAR FICHERO
async function getFile(apiId, endpoint, alias, outputFormatName) {
    validateAlias(alias);
    return withEndpoint(apiId, endpoint, context => enqueueMutation(
        context,
        () => exportFile(context, alias, outputFormatName)
    ));
}
async function exportFile(context, alias, outputFormatName) {
    const connection = await context.instance.connect();
    let exportDirectory;
    try {
        const metadata = await findFileMetadata(connection, alias);
        if (metadata == null)
            return null;

        // si no hay tipo explícito, el original
        const format = outputFormatName == null
            ? getFormatByMediaType(metadata.mediaType)
            : getFormatByName(outputFormatName);

        exportDirectory = await fs.mkdtemp(path.join(context.sandbox, "export-"));
        const fileName = `${alias}.${format.extension}`;
        const filePath = path.join(exportDirectory, `export.${format.extension}`);
        await exportTable(
            connection,
            alias,
            format,
            filePath
        );
        const stat = await fs.stat(filePath);

        return {
            ...metadata,
            mediaType: format.mediaType,
            originalName: fileName,
            path: filePath,
            size: stat.size,
            cleanup: createCleanup(exportDirectory)
        };
    } catch (error) {
        if (exportDirectory != null) {
            await ignoreError(() =>
                fs.rm(exportDirectory, {
                    recursive: true,
                    force: true
                })
            );
        }
        throw error;
    } finally {
        connection.closeSync();
    }
}
function createCleanup(directory) {
    let cleanupPromise;
    return function cleanup() {
        if (cleanupPromise == null) {
            cleanupPromise = fs.rm(directory, {
                recursive: true,
                force: true
            });
        }
        return cleanupPromise;
    };
}
async function exportTable(connection, alias, format, filePath) {
    const options = {
        csv: "FORMAT CSV, HEADER",
        json: "FORMAT JSON, ARRAY true",
        parquet: "FORMAT PARQUET, COMPRESSION ZSTD"
    }[format.name];
    if (options == null)
        throw new TypeError(`Unsupported output format: "${format?.name}"`);
    await connection.run(`
        COPY (
            SELECT *
            FROM ${quoteIdentifier(alias)}
        )
        TO ${quoteStringLiteral(filePath)}
        (${options})
    `);
}


// BORRADO FICHERO
async function deleteFile(apiId, endpoint, alias) {
	validateAlias(alias);
	// encolo la petición
	return withEndpoint(apiId, endpoint, context => enqueueMutation(context, async () => {
		const connection = await context.instance.connect();
		let transactionStarted = false;
		try {
			// recupero los metadatos del fichero
			const metadata = await findFileMetadata(connection, alias);
			if (metadata == null)
				return null;

			await connection.run('BEGIN TRANSACTION');
			transactionStarted = true;

			// 1) borro la tabla del fichero
			await connection.run(`DROP TABLE ${quoteIdentifier(metadata.alias)}`);

			// 2) borro la entrada en el catálogo
			await connection.run(`
				DELETE FROM endpoint_files
				WHERE file_id = $fileId
			`, {
				fileId: metadata.fileId
			});

			await connection.run('COMMIT');

			return metadata;
		} catch (error) {
			if (transactionStarted) {
				try {
					await connection.run('ROLLBACK');
				} catch (rollbackError) {
					error.rollbackError = rollbackError;
				}
			}
			throw error;
		} finally {
			connection.closeSync();
		}
	}));
}


// CONSULTAS
// errores consultas
class FileQueryError extends Error {
	constructor(status, code, message, options) {
		super(message, options);
		this.name = "FileQueryError";
		this.status = status;
		this.code = code;
	}
}
// dic-26: los mensajes al cliente no incluyen el SQL; el error completo va al log
const CLIENT_ERROR_TYPES = new Set(["PARSER", "BINDER", "CATALOG", "CONVERSION", "INVALID_INPUT", "OUT_OF_RANGE"]);
function translateQueryError(error, alias) {
	if (error instanceof FileQueryError)
		return error;
	const message = String(error?.message ?? "");
	const errorType = typeof error?.errorType === "string"
		? error.errorType.toUpperCase()
		: (message.match(/^([A-Za-z ]+) Error:/)?.[1] ?? "").toUpperCase().replaceAll(" ", "_");
	const firstLine = message.split("\n")[0].trim();

	if (errorType === "INTERRUPT")
		return new FileQueryError(504, "QUERY_TIMEOUT", "The query took too long and was cancelled", { cause: error });
	// fichero (tabla) que no existe; dic-26 (fase 2): con plantillas completas el alias sale del mensaje
	const missing = errorType === "CATALOG" ? message.match(/Table with name\s+"?([a-z][a-z0-9_]{0,62})"?\s+does not exist/i) : null;
	if (missing != null && (alias == null || missing[1].toLowerCase() === alias))
		return new FileQueryError(404, "FILE_NOT_FOUND", `File "${missing[1]}" does not exist`, { cause: error });
	if (errorType === "PERMISSION")
		return new FileQueryError(403, "NOT_ALLOWED", "The query tries to access resources outside its endpoint", { cause: error });
	if (CLIENT_ERROR_TYPES.has(errorType))
		return new FileQueryError(400, "INVALID_QUERY", firstLine, { cause: error });
	logger.error("DuckDB query error", { event: 'storage', alias, error: message });
	return new FileQueryError(500, "QUERY_FAILED", "The query on the files endpoint failed", { cause: error });
}


// dic-26: ejecución de una consulta con límites (fase 0)
// - sólo se admite una sentencia SELECT
// - como mucho maxQueryRows filas (si hay más, error) y queryTimeoutMs de tiempo
// - los valores se devuelven convertidos a tipos JSON
// dic-26: con options.qinfo, la consulta se cuenta y se mide en la telemetría de la petición
async function executeQuery(apiId, endpoint, sql, options = {}) {
	const run = () => withEndpoint(apiId, endpoint, context => runQuery(context, sql, options));
	if (options.qinfo == null)
		return run();
	const start = performance.now();
	const rows = await telemetry.measure(options.qinfo, 'files', { endpoint, query: sql }, run);
	telemetry.log(options.qinfo).debug({ event: 'files', endpoint, query: sql, rows: rows.length, ms: Math.round(performance.now() - start) });
	return rows;
}
async function runQuery(context, sql, { params, alias } = {}) {
	const connection = await context.instance.connect();
	try {
		return await selectRows(connection, sql, params, context.limits, alias);
	} finally {
		connection.closeSync();
	}
}
// una sentencia SELECT con parámetros enlazados, tiempo máximo y máximo de filas
async function selectRows(connection, sql, params, { queryTimeoutMs, maxQueryRows }, alias) {
	let timer;
	let prepared;
	try {
		timer = setTimeout(() => connection.interrupt(), queryTimeoutMs);
		try {
			prepared = await connection.prepare(sql);
		} catch (error) {
			throw translateQueryError(error, alias);
		}
		if (prepared.statementType !== StatementType.SELECT)
			throw new FileQueryError(400, "INVALID_QUERY", "Only SELECT queries are allowed");
		// dic-26 (fase 2): parámetros enlazados, por posición (lista) o por nombre ($nombre);
		// los que no vienen en la petición van como NULL
		if (params != null) {
			if (Array.isArray(params))
				prepared.bind(params.map(toDuckValue));
			else {
				const bound = {};
				for (let i = 1; i <= prepared.parameterCount; i++) {
					const name = prepared.parameterName(i);
					bound[name] = toDuckValue(params[name]);
				}
				prepared.bind(bound);
			}
		}
		let reader;
		try {
			reader = await prepared.runAndReadUntil(maxQueryRows + 1);
		} catch (error) {
			throw translateQueryError(error, alias);
		}
		if (reader.currentRowCount > maxQueryRows)
			throw new FileQueryError(400, "TOO_MANY_ROWS",
				`The query returns more than ${maxQueryRows} rows; add a LIMIT or narrow the query`);
		return convertRows(reader);
	} finally {
		clearTimeout(timer);
		prepared?.destroySync?.();
	}
}

// dic-26 (fase 4): SQL sobre la respuesta JSON de un endpoint REST: tabla temporal "response" con una
// fila y una columna "json" (tipo JSON), en una instancia en memoria aparte, sin acceso a ficheros ni
// a la red, con los límites de un usuario; la tabla es de la conexión, así que no se ve desde otras
const JSON_LIMITS = () => ({
	queryTimeoutMs: config.defaultQuotas.queryTimeoutMs,
	maxQueryRows: config.defaultQuotas.maxQueryRows
});
let jsonInstancePromise = null;
function jsonInstance() {
	jsonInstancePromise ??= (async () => {
		const instance = await DuckDBInstance.create(":memory:");
		const connection = await instance.connect();
		const settings = [
			"SET GLOBAL TimeZone = 'UTC'",
			"SET autoinstall_known_extensions = false",
			"SET autoload_known_extensions = false",
			"SET allow_community_extensions = false",
			`SET memory_limit = '${Number(config.defaultQuotas.duckdbMemoryMB)}MB'`,
			`SET threads = ${Number(config.defaultQuotas.duckdbThreads)}`,
			"SET enable_external_access = false",
			"SET lock_configuration = true"
		];
		try {
			for (const statement of settings)
				await connection.run(statement);
		} finally {
			connection.closeSync();
		}
		return instance;
	})();
	return jsonInstancePromise;
}
async function queryJson(jsonText, sql, params) {
	const instance = await jsonInstance();
	const connection = await instance.connect();
	try {
		const load = await connection.prepare("CREATE TEMP TABLE response AS SELECT CAST($json AS JSON) AS json");
		try {
			load.bind({ json: jsonText });
			await load.run();
		} finally {
			load.destroySync?.();
		}
		return await selectRows(connection, sql, params, JSON_LIMITS());
	} finally {
		connection.closeSync();
	}
}

function toDuckValue(value) {
	if (value === undefined)
		return null;
	if (Array.isArray(value))
		return listValue(value.map(toDuckValue));
	return value;
}

// dic-26 (fase 2): comprobación sintáctica de una plantilla SQL sin ejecutarla ni tocar ficheros
// (json_serialize_sql sólo acepta sentencias SELECT); instancia en memoria aparte y aislada
let parserInstancePromise = null;
async function checkSql(sql) {
	parserInstancePromise ??= (async () => {
		const instance = await DuckDBInstance.create(":memory:");
		const connection = await instance.connect();
		try {
			for (const statement of ["SET enable_external_access = false", "SET lock_configuration = true"])
				await connection.run(statement);
		} finally {
			connection.closeSync();
		}
		return instance;
	})();
	const instance = await parserInstancePromise;
	const connection = await instance.connect();
	try {
		const prepared = await connection.prepare("SELECT json_serialize_sql($sql) AS result");
		prepared.bind({ sql });
		const reader = await prepared.runAndReadAll();
		const result = JSON.parse(reader.getRowObjectsJS()[0].result);
		if (result.error)
			throw new Error(String(result.error_message ?? "invalid SQL").split("\n")[0]);
		if (result.statements.length !== 1)
			throw new Error("the template must contain a single SELECT statement");
	} finally {
		connection.closeSync();
	}
}

// dic-26: conversión de valores DuckDB a JSON según el tipo de columna (antes, una fecha salía como {"days":N})
function convertRows(reader) {
	const columnTypes = reader.columnTypes();
	const names = reader.columnNames();
	const rows = reader.getRowObjectsJS();
	for (const row of rows) {
		for (let i = 0; i < names.length; i++)
			row[names[i]] = convertValue(row[names[i]], columnTypes[i]?.typeId);
	}
	return rows;
}
function convertValue(value, typeId) {
	if (value == null)
		return null;
	if (value instanceof Date) {
		if (Number.isNaN(value.getTime()))
			return null;
		// DATE: sólo la fecha; TIMESTAMP y compañía: ISO 8601 en UTC
		return typeId === DuckDBTypeId.DATE ? value.toISOString().slice(0, 10) : value.toISOString();
	}
	if (typeof value === "bigint")
		return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT ? Number(value) : value.toString();
	if (Array.isArray(value))
		return value.map(item => convertValue(item));
	if (value instanceof Uint8Array)
		return Buffer.from(value).toString("base64");
	if (typeof value === "object") {
		const out = {};
		for (const [k, v] of Object.entries(value))
			out[k] = convertValue(v);
		return out;
	}
	return value;
}

// consulta parametrizada por fichero
// dic-26: plantilla completa (FROM/JOIN entre ficheros); cada hueco {{x}} pasa a un parámetro
// enlazado ($x) y su valor (ya validado) va aparte, nunca en el texto (ver queryTemplate.js)
async function queryFile(qtemp, aux, qinfo) {
	const { sql: query, params } = queryTemplate.toSql(qtemp, aux);

	// ejecuto la consulta
	const rows = await executeQuery(qinfo.apiId, qtemp.endpoint, query, { params, qinfo });

	return toBindings(qtemp, rows, query);
}
// filas como resultados SPARQL JSON, con las variables tipadas de la plantilla
function toBindings(qtemp, rows, query) {
	// si no hay variables, simplemente devuelvo las filas
	if (!qtemp.variables)
		return rows;

	// en otro caso, hay que formatear como bindings
	const out = {
	   head: {
		   link: [ ],
		   vars: qtemp.variables.map(variable => variable.label)
		},
		results: {
		   distinct: false,
		   ordered: true,
		   bindings: [ ]
		},
		query
	};
	for (const row of rows) {
		const binding = {};
		for (const v of qtemp.variables) {
			const formattedValue = formatBinding(row[v.label], v.type);
			if (formattedValue !== null)
				binding[v.label] = formattedValue;
		}
		out.results.bindings.push(binding);
	}
	return out;
}
const XSD = "http://www.w3.org/2001/XMLSchema#";
const literal = (datatype, value) => ({
	type: "literal",
	datatype: XSD + datatype,
	value: String(value)
});
function formatBinding(value, type) {
	if (value == null)
		return null;
	switch (type) {
		case "iri":
			if (typeof value !== "string")
				return null;
			try {
				new URL(value);
				return { type: "uri", value };
			} catch {
				return null;
			}
		case "string":
			return literal("string", typeof value === "object" ? JSON.stringify(value) : value);
		case "integer":
			return formatInteger(value);
		case "number":
			return formatNumber(value);
		case "boolean":
			return formatBoolean(value);
		case "json":
			return formatJson(value);
		default:
			return null;
	}
}
// dic-26: literal rdf:JSON con el texto JSON; de una columna JSON (texto que DuckDB ya ha
// validado), de un texto que sea JSON válido, o de una lista o estructura del fichero
const RDF_JSON = "http://www.w3.org/1999/02/22-rdf-syntax-ns#JSON";
function formatJson(value) {
	let text;
	if (typeof value === "string") {
		try {
			JSON.parse(value);
			text = value;
		} catch {
			return null;
		}
	} else
		text = JSON.stringify(value, (key, v) => typeof v === "bigint" ? Number(v) : v);
	return text === undefined ? null : { type: "literal", datatype: RDF_JSON, value: text };
}
function formatInteger(value) {
	try {
		if (
			typeof value === "bigint" ||
			(typeof value === "number" &&
			 Number.isFinite(value) &&
			 Number.isInteger(value)) ||
			(typeof value === "string" &&
			 /^[+-]?\d+$/.test(value.trim()))
		)
			return literal("integer", BigInt(value));
		return null;
	} catch {
		return null;
	}
}
function formatNumber(value) {
	if (typeof value === "bigint")
		return literal("integer", value);
	if (typeof value === "number")
		return Number.isFinite(value)
			? Number.isInteger(value)
				? formatInteger(value)
				: literal("double", value)
			: null;
	if (typeof value !== "string")
		return null;
	const s = value.trim();
	if (/^[+-]?\d+$/.test(s))
		return formatInteger(s);
	if (/^[+-]?(?:\d+\.\d*|\.\d+)$/.test(s))
		return literal("decimal", s);
	if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?\d+$/.test(s))
		return Number.isFinite(Number(s))
			? literal("double", s)
			: null;
	return null;
}
function formatBoolean(value) {
	if (value === true || value === 1 || value === 1n || value === "1")
		return literal("boolean", "true");
	if (value === false || value === 0 || value === 0n || value === "0")
		return literal("boolean", "false");
	if (typeof value === "string") {
		const s = value.trim().toLowerCase();
		if (s === "true" || s === "false")
			return literal("boolean", s);
	}
	return null;
}


// CIERRE ORDENADO
async function closeAll() {
	if (sweeper != null) {
		clearInterval(sweeper);
		sweeper = null;
	}
	const entries = Array.from(endpointPromises.entries());
	const results = await Promise.allSettled(entries.map(async ([key, endpointPromise]) => {
		const context = await endpointPromise;
		await closeContext(key, context);
	}));
	endpointPromises.clear();
	openContexts.clear();
	const errors = results
		.filter(result => result.status === "rejected")
		.map(result => result.reason);
	if (errors.length > 0)
		throw new AggregateError(errors, "One or more DuckDB endpoints could not be closed");
}

// dic-26 (fase 1): estado del pool (para pruebas y diagnóstico)
function poolStatus() {
	return {
		registered: registeredEndpoints.size,
		storages: storages.size,
		open: [...openContexts.values()].map(c => ({ storage: c.storageKey, active: c.active, idleMs: Date.now() - c.lastUsed }))
	};
}

module.exports = {
	initializeEndpoint,
	reconfigureEndpoint,
	removeEndpoint,
	deleteAPI,
	putFile,
	createUploadTarget,
	listFiles,
	getUsedBytes,
	getFile,
	deleteFile,
	queryFile,
	queryJson,
	toBindings,
	checkSql,
	executeQuery,
	validateAlias,
	InvalidFileContentError,
	FileQueryError,
	closeAll,
	poolStatus,
	storageKeyOf,
	apisSharing
}
