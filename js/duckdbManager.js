const logger = require('./logger'); // para el logging
const mustache = require('mustache');
const path = require("node:path");
const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const os = require("node:os");
const { DuckDBInstance } = require("@duckdb/node-api");


const endpointPromises = new Map();

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

// GESTIÓN DE RUTAS
const DUCKDB_ROOT_DIRECTORY = path.resolve("duckdb");
const SAFE_PATH_COMPONENT_PATTERN = /^[A-Za-z0-9._-]+$/;
function validatePathComponent(value, name) {
    if (typeof value !== "string" || !SAFE_PATH_COMPONENT_PATTERN.test(value) ||
        value === "." || value === "..")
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

// INICIALIZACIÓN ENDPOINT
async function initializeEndpoint(apiId, endpoint) {
	const endpointKey = getEndpointKey(apiId, endpoint);
	let endpointPromise = endpointPromises.get(endpointKey);
	if (!endpointPromise) {
		endpointPromise = createEndpointContext(apiId, endpoint)
			.catch(error => {
				// Permite reintentar si la inicialización falla.
				if (endpointPromises.get(endpointKey) === endpointPromise) 
					endpointPromises.delete(endpointKey);
				throw error;
			});
		endpointPromises.set(endpointKey, endpointPromise);
	}
	await endpointPromise;
	logger.info(`File endpoint "${endpointKey}" initialized`);
}
async function createEndpointContext(apiId, endpoint) {
	// obtengo paths
	const apiDirectory = getApiDirectory(apiId);
	const databasePath = getDatabasePath(apiId, endpoint);
	// creo los directorios
	await fs.mkdir(apiDirectory, { recursive: true });
	// creo la BD y abro una conexión inicial
	const instance = await DuckDBInstance.create(databasePath);
	try {
		await initializeDatabase(instance);
	} catch (error) {
		instance.closeSync?.();
		throw error;
	}
	// devuelvo el contexto (se quedará en el mapa)
	return {
		apiId,
		endpoint,
		databasePath,
		instance,
		closing: false,
		mutationPromise: Promise.resolve() // cola de mutaciones para la concurrencia
	};
}
async function getEndpointContext(apiId, endpoint) {
	const endpointKey = getEndpointKey(apiId, endpoint);
	const endpointPromise = endpointPromises.get(endpointKey);
	if (endpointPromise == null)
		throw new Error(`DuckDB endpoint "${apiId}:${endpoint}" has not been initialized`);
	const context = await endpointPromise;
    if (context.closing)
        throw new Error(`DuckDB endpoint "${endpointKey}" is being closed`);
	return context;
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
	} finally {
		connection.closeSync();
	}
}


// BORRADO ENDPOINT
async function removeEndpoint(apiId, endpoint) {
    const endpointKey = getEndpointKey(apiId, endpoint);
    const endpointPromise = endpointPromises.get(endpointKey);

    if (endpointPromise == null) {
        const databasePath = getDatabasePath(apiId, endpoint);
        await removeDatabaseFiles(databasePath);
        return false;
    }

    const context = await endpointPromise;
    context.closing = true;
    await context.mutationPromise;

    context.instance.closeSync?.();
    endpointPromises.delete(endpointKey);

    await removeDatabaseFiles(context.databasePath);

    logger.info(`File endpoint "${endpointKey}" removed`);
    return true;
}
async function removeDatabaseFiles(databasePath) {
    await Promise.all([
        fs.rm(databasePath, {
            force: true
        }),
        fs.rm(`${databasePath}.wal`, {
            force: true
        })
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
    logger.info(`File API "${apiId}" removed`);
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
async function putFile(apiId, endpoint, alias, representation, mediaType) {
	validateAlias(alias);
	const context = await getEndpointContext(apiId, endpoint);
	if (!Buffer.isBuffer(representation))
		throw new TypeError("File representation must be a Buffer");
	if (representation.length === 0)
		throw new InvalidFileContentError("The file representation cannot be empty");

	const format = getFormatByMediaType(mediaType);
	switch (format.name) {
		case "csv":
			return enqueueMutation(context,
				() => putTabularFile(context, alias, representation,
					{
						mediaType: format.mediaType,
              			extension: format.extension,
						readExpression: filePath => `
							read_csv(
								${quoteStringLiteral(filePath)},
								header = true,
								auto_detect = true
							)`
					}
				)
			);
		case "json":
			return enqueueMutation(context, 
				() => putTabularFile(context, alias, representation,
					{
						mediaType: format.mediaType,
              			extension: format.extension,
						readExpression: filePath => `
							read_json(
								${quoteStringLiteral(filePath)},
								format = 'auto',
								records = 'auto'
							)`
					}
				)
			);
		case "parquet":
			return enqueueMutation(context, 
				() => putTabularFile(context, alias, representation,
					{
						mediaType: format.mediaType,
              			extension: format.extension,
						readExpression: filePath => `
							read_parquet(
								${quoteStringLiteral(filePath)}
							)`
					}
				)
			);
		default:
			throw new TypeError(`Unsupported media type in duckdbManager: "${mediaType}"`);
	}
}
class InvalidFileContentError extends Error {
	constructor(message, options) {
		super(message, options);
		this.name = "InvalidFileContentError";
	}
}
function enqueueMutation(context, operation) {
	if (context.closing) {
        return Promise.reject(
            new Error(`DuckDB endpoint "${getEndpointKey(context.apiId, context.endpoint)}" is being closed`            )
        );
    }
	const result = context.mutationPromise.then(operation);
	context.mutationPromise = result.catch(() => undefined);
	return result;
}
async function putTabularFile(context, alias, representation,
		{ mediaType, extension,	readExpression }) {
	const connection = await context.instance.connect();
	const uploadId = crypto.randomUUID();
	const temporaryTable = `_upload_${uploadId.replaceAll("-", "")}`;
	
	// necesario un fichero temporal para crear la tabla
    let temporaryDirectory;
    let transactionStarted = false;
    
	try {
		temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "crafts-duckdb-"));
        const temporaryPath = path.join(temporaryDirectory, `upload.${extension}`);
        await fs.writeFile(temporaryPath, representation);	
	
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
			throw new InvalidFileContentError(`The body could not be imported as ${mediaType}`, 
				{ cause: error });
		}
		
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
			uploadedSize: representation.length,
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
	return `"${String(identifier).replaceAll('"', '""')}"`;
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
	//return normalizeInteger(row.row_count);
	return row.row_count; // bigint, mientras no salga fuera...
}
async function upsertEndpointFile(connection, 
	{ fileId, alias, mediaType, uploadedSize, rowCount }) {
	// file_id se preserva de manera deliberada en reemplazos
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
	const context = await getEndpointContext(apiId, endpoint);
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
}

// RECUPERAR FICHERO
async function getFile(apiId, endpoint, alias, outputFormatName) {
    validateAlias(alias);
    const context = await getEndpointContext(apiId, endpoint);
    return enqueueMutation(
        context,
        () => exportFile(context, alias, outputFormatName)
    );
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
        
        exportDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "crafts-export-"));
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
    switch (format.name) {
        case "csv":
            await connection.run(`
                COPY (
                    SELECT *
                    FROM ${quoteIdentifier(alias)}
                )
                TO ${quoteStringLiteral(filePath)}
                (
                    FORMAT CSV,
                    HEADER
                )
            `);
            return;
        case "json":
            await connection.run(`
                COPY (
                    SELECT *
                    FROM ${quoteIdentifier(alias)}
                )
                TO ${quoteStringLiteral(filePath)}
                (
                    FORMAT JSON,
                    ARRAY true
                )
            `);
            return;
        case "parquet":
            await connection.run(`
                COPY (
                    SELECT *
                    FROM ${quoteIdentifier(alias)}
                )
                TO ${quoteStringLiteral(filePath)}
                (
                    FORMAT PARQUET,
                    COMPRESSION ZSTD
                )
            `);
            return;
        default:
            throw new TypeError(`Unsupported output format: "${format?.name}"`);
    }
}


// BORRADO FICHERO
async function deleteFile(apiId, endpoint, alias) {
	validateAlias(alias);
	const context = await getEndpointContext(apiId, endpoint);
	// encolo la petición	
	return enqueueMutation(context, async () => {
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
	});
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
function translateQueryError(error, alias) {

	console.log(error); // TODO

	const message = String(error?.message ?? "");
	const errorType = typeof error?.errorType === "string"
		? error.errorType.toUpperCase()
		: "";
	// El alias está muy restringido, por lo que puede insertarse
	// directamente en esta expresión regular.
	const missingTablePattern = new RegExp(
		`Table with name\\s+"?${alias}"?\\s+does not exist`,
		"i"
	);
	if ((errorType === "CATALOG" || message.startsWith("Catalog Error:")) &&
		missingTablePattern.test(message)) {
		return new FileQueryError(
			404,
			"FILE_NOT_FOUND",
			`File "${alias}" does not exist`,
			{ cause: error }
		);
	}
	if (errorType === "BINDER" || message.startsWith("Binder Error:")) {
		const match = message.match(
			/Referenced column\s+"([^"]+)"\s+not found/i
		) ??
		message.match(
			/Table\s+"[^"]+"\s+does not have a column named\s+"([^"]+)"/i
		);
		const column = match?.[1];
		return new FileQueryError(
			400,
			"INVALID_QUERY",
			column
				? `Unknown column "${column}"`
				: "The query is not compatible with the dataset schema",
			{ cause: error }
		);
	}
	if (errorType === "CONVERSION" || message.startsWith("Conversion Error:")) {
		return new FileQueryError(
			400,
			"INVALID_QUERY",
			"A query value is incompatible with the expected data type",
			{ cause: error }
		);
	}
	// Catalog genérico, Parser, I/O, memoria, errores internos, etc.
	return error;
}


// soporte a ficheros con DuckDB
async function executeQuery(apiId, endpoint, sql, alias) {
	const context = await getEndpointContext(apiId, endpoint);
	const connection = await context.instance.connect();
	try {
		const reader = await connection.runAndReadAll(sql);
		const rows = reader.getRowObjects();
		normalizeDuckDBRows(rows);
		return rows;
	} catch (error) {
		throw translateQueryError(error, alias);
	} finally {
		connection.closeSync();
	}
}
function normalizeDuckDBRows(rows) {
	for (const row of rows) {
		for (const key of Object.keys(row))
			row[key] = normalizeDuckDBValue(row[key]);
	}
}
function normalizeDuckDBValue(value) {
	// BigInt no puede serializarse directamente como JSON.
	if (typeof value === "bigint") {
		return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT
			? Number(value)
			: value.toString();
	}
	return value;
}

// consulta parametrizada por fichero
async function queryFile(qtemp, aux, qinfo) {
	validateAlias(qtemp.file);
	
	//console.log(qtemp);
	//console.log(aux);
	//console.log(qinfo);
	
	// preparo consulta
	let query = mustache.render(qtemp.selectTemplate, aux);
	//query += `\nFROM './files/${qinfo.apiId}/${qtemp.endpoint}/${qtemp.file}'\n`;
	query += `\nFROM ${quoteIdentifier(qtemp.file)}\n`;
	query += mustache.render(qtemp.whereTemplate, aux);
	
	console.log(query); // TODO
	
	// ejecuto la consulta
	const rows = await executeQuery(qinfo.apiId, qtemp.endpoint, query, qtemp.file);

	//console.log(rows);
	
	// si no hay variables, simplemente devuelvo las filas
	if (!qtemp.variables)
		return rows;
	
	// en otro caso, hay que formatear como bindings
	// inicializo objeto a responder	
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
	// formateo cada binding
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
			return literal("string", value);
		case "integer":
			return formatInteger(value);
		case "number":
			return formatNumber(value);
		case "boolean":
			return formatBoolean(value);
		default:
			return null;
	}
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
    const entries = Array.from(endpointPromises.entries());
    for (const [, endpointPromise] of entries) {
        try {
            const context = await endpointPromise;
            context.closing = true;
        } catch {
            // El error se recogerá en Promise.allSettled.
        }
    }
    const results = await Promise.allSettled(
        entries.map(async ([, endpointPromise]) => {
            const context = await endpointPromise;
            await context.mutationPromise;
            context.instance.closeSync?.();
        })
    );
    endpointPromises.clear();
    const errors = results
        .filter(result => result.status === "rejected")
        .map(result => result.reason);
    if (errors.length > 0) {
        throw new AggregateError(
            errors,
            "One or more DuckDB endpoints could not be closed"
        );
    }
}

module.exports = {
	initializeEndpoint,
	removeEndpoint,
	deleteAPI,
	putFile,
	listFiles,
	getFile,
	deleteFile,
	queryFile,
	InvalidFileContentError,
	FileQueryError,
	closeAll
}