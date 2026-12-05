// Carga de la configuración de CRAFTS
// Por defecto se usa data/config.js; la variable de entorno CRAFTS_CONFIG permite
// indicar otro fichero (útil para pruebas y para varios despliegues).
// Aquí se completan también los parámetros nuevos que no existan en configuraciones antiguas.
const path = require('node:path');

const configPath = process.env.CRAFTS_CONFIG
	? path.resolve(process.env.CRAFTS_CONFIG)
	: path.join(__dirname, '..', 'data', 'config.js');

const config = require(configPath);

// dic-26: valores por defecto de los parámetros de seguridad (fase 0)
const DEFAULT_QUOTAS = Object.freeze({
	maxApis: 3, // número de APIs por usuario
	maxFilesBytes: 200 * 1024 * 1024, // espacio total en ficheros por usuario
	maxUploadBytes: 50 * 1024 * 1024, // tamaño máximo de una subida
	duckdbMemoryMB: 256, // memoria de cada instancia DuckDB
	duckdbThreads: 1, // hilos de cada instancia DuckDB
	queryTimeoutMs: 30 * 1000, // tiempo máximo de una consulta sobre ficheros
	maxQueryRows: 100000 // filas máximas de una consulta sobre ficheros
});
// root no tiene cuotas; sus instancias DuckDB usan estos límites (null = valor por defecto de DuckDB)
const ROOT_LIMITS = Object.freeze({
	duckdbMemoryMB: null,
	duckdbThreads: null,
	queryTimeoutMs: 5 * 60 * 1000,
	maxQueryRows: 1000000
});

config.trustedHosts ??= [];
config.maxIriLength ??= 2048;
config.defaultQuotas = { ...DEFAULT_QUOTAS, ...(config.defaultQuotas ?? {}) };
config.rootLimits = { ...ROOT_LIMITS, ...(config.rootLimits ?? {}) };
config.defaultOptions.endpoints.timeoutMs ??= 60 * 1000;

module.exports = config;
