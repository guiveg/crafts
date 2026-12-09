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
	maxSecrets: 10, // dic-26 (fase 3): número de secretos por usuario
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

// dic-26 (fase 1)
// proxy inverso en el que se confía para X-Forwarded-For (IP, lista de IPs o false)
config.trustProxy ??= false;
// validación de las respuestas contra la especificación OpenAPI (cara con respuestas grandes)
config.validateResponses ??= process.env.NODE_ENV !== 'production';
// máximo de IRIs en una llamada a /resources
config.maxIrisPerRequest ??= 500;
// tamaño máximo de las cabeceras HTTP, URL incluida (Node rechaza con 431 por encima; su valor
// por defecto, 16 KB, no basta para 500 IRIs completas en /resources)
config.maxHeaderSize ??= 64 * 1024;
// tamaño máximo absoluto de una subida de fichero (las cuotas de cada usuario van aparte)
config.maxUploadBytes ??= 2 * 1024 * 1024 * 1024;
// límites por IP de registro, activación y autenticaciones fallidas (null desactiva cada uno)
const DEFAULT_RATE_LIMITS = {
	registration: { windowMs: 60 * 60 * 1000, limit: 10 },
	activation: { windowMs: 15 * 60 * 1000, limit: 30 },
	failedAuth: { windowMs: 15 * 60 * 1000, limit: 30 }
};
config.rateLimits = { ...DEFAULT_RATE_LIMITS, ...(config.rateLimits ?? {}) };
// pool de instancias DuckDB: las que no se usan en idleMs se cierran (y se reabren al pedirlas)
config.duckdbPool = { idleMs: 10 * 60 * 1000, ...(config.duckdbPool ?? {}) };

module.exports = config;
