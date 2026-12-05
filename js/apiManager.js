const fs = require('fs'); // para servir el fichero del índice
const { v4: uuidv4 } = require('uuid');
const nodemailer = require("nodemailer");

const config = require('./config'); // para las URLs y locations
const logger = require('./logger'); // para el logging
const modelValidator = require('./modelValidator'); // para validar las configuraciones de las APIs
const dataManager = require('./dataManager'); // para los datos
const duckdbManager = require('./duckdbManager'); // para inicializar los ficheros
const resourceUpdater = require('./resourceUpdater'); // para actualizar los recursos
const sparqlClient = require('./sparqlClient'); // para eliminar los limiters (en caso de mod de API)
const util = require('./util'); // para ficheros
const configMigrator = require('./configMigrator'); // dic-26: migración de configuraciones antiguas

const dirApiPath = './' + config.apisPath + '/';
const dirUsersPath = './' + config.dataPath + '/';
const usersFilePath = dirUsersPath + config.usersFile;

// objeto con todos los usuarios (accesibles por clave)
// dic-26: siempre sin prototipo (antes, al cargar el fichero, "toString" pasaba por usuario)
var users = Object.create(null);

// objeto con todas las APIs (accesibles por clave)
const apis = Object.create(null);

/** 
 * @swagger 
 * tags: 
 *   - name: user 
 *     description: Operations with users
 *   - name: api 
 *     description: Operations with CRAFT APIs
 *   - name: resource
 *     description: Resource operations with a CRAFTS API
 *   - name: file
 *     description: File operations with a CRAFTS API
 *   - name: query
 *     description: Query operations with a CRAFTS API
 * 
 * components:
 *   schemas:
 *     User:
 *       type: object
 *       additionalProperties: false
 *       properties:
 *         login:
 *           type: string
 *         password:
 *           type: string
 *           format: password
 *         firstName:
 *           type: string
 *         lastName:
 *           type: string
 *         email:
 *           type: string
 *           format: email
 *       required: [login, password, firstName, lastName, email]
 *  
 *     UserData:
 *       type: object
 *       additionalProperties: false
 *       properties:
 *         login:
 *           type: string
 *         password:
 *           type: string
 *           format: password
 *         firstName:
 *           type: string
 *         lastName:
 *           type: string
 *         email:
 *           type: string
 *           format: email
 *         created:
 *           type: string
 *           format: date-time
 *         activated:
 *           type: string
 *           format: date-time
 *         activationKey:
 *           type: string
 *         apis:
 *           type: object
 *           additionalProperties:
 *             type: object
 *             properties:
 *               created:
 *                 type: string
 *                 format: date-time
 *               modified:
 *                 type: string
 *                 format: date-time
 *               readToken:
 *                 type: string
 *               writeToken:
 *                 type: string
 *             required: [created, readToken, writeToken]
 *         quotas:
 *           $ref: '#/components/schemas/Quotas'
 *       required: [login, email, created, apis]
 *
 *     Quotas:
 *       type: object
 *       additionalProperties: false
 *       description: Per-user limits (root has none). Missing values take the server defaults
 *       properties:
 *         maxApis:
 *           type: integer
 *           minimum: 0
 *         maxFilesBytes:
 *           type: integer
 *           minimum: 0
 *         maxUploadBytes:
 *           type: integer
 *           minimum: 0
 *         duckdbMemoryMB:
 *           type: integer
 *           minimum: 16
 *         duckdbThreads:
 *           type: integer
 *           minimum: 1
 *         queryTimeoutMs:
 *           type: integer
 *           minimum: 100
 *         maxQueryRows:
 *           type: integer
 *           minimum: 1
 * 
 *     ApiSummary:
 *       type: object
 *       additionalProperties: false
 *       properties:
 *         apiId:
 *           type: string
 *         url:
 *           type: string
 *           format: uri
 *       required: [apiId, url]
 * 
 *     Api:
 *       type: object
 *       additionalProperties: false
 *       properties:
 *         apiId:
 *           type: string
 *           pattern: '^[A-Za-z0-9_-]{1,64}$'
 *         versionCode:
 *           type: integer
 *         options:
 *           type: object
 *           additionalProperties: false
 *           properties:
 *             compactQueries:
 *               type: boolean
 *             singletonArrays:
 *               type: string
 *               enum: [collapse, keep]
 *             cache:
 *               type: object
 *               additionalProperties: false
 *               properties:
 *                 resourceTTL:
 *                   type: integer
 *                   minimum: 0
 *                 resourceSliding:
 *                   type: boolean
 *                 queryTTL:
 *                   type: integer
 *                   minimum: 0
 *                 querySliding:
 *                   type: boolean
 *         endpoints:
 *           type: array
 *           items:
 *             oneOf:
 *               - type: object
 *                 additionalProperties: false
 *                 properties:
 *                   id:
 *                     type: string
 *                     pattern: '^[A-Za-z0-9_-]{1,64}$'
 *                   type:
 *                     type: string
 *                     enum: [sparql]
 *                   sparqlURI:
 *                     type: string
 *                     format: uri
 *                   graphURI:
 *                     type: string
 *                     format: uri
 *                   httpMethod:
 *                     type: string
 *                     enum: [GET, POST]
 *                   maxConcurrentQueries:
 *                     type: integer
 *                     minimum: 1
 *                   resourcePage:
 *                     type: integer
 *                     minimum: 1
 *                   limit:
 *                     type: integer
 *                     minimum: 1
 *                   authInfo:
 *                     type: object
 *                     additionalProperties: false
 *                     properties:
 *                       user:
 *                         type: string
 *                       password:
 *                         type: string
 *                       type:
 *                         type: string
 *                         enum: [basic, digest]
 *                     required: [user, password, type]
 *                   sparqlUpdate:
 *                     type: object
 *                     additionalProperties: false
 *                     properties:
 *                       sparqlURI:
 *                         type: string
 *                         format: uri
 *                       graphURI:
 *                         type: string
 *                         format: uri
 *                       httpMethod:
 *                         type: string
 *                         enum: [GET, POST]
 *                       authInfo:
 *                         type: object
 *                         additionalProperties: false
 *                         properties:
 *                           user:
 *                             type: string
 *                           password:
 *                             type: string
 *                           type:
 *                             type: string
 *                             enum: [basic, digest]
 *                         required: [user, password, type]
 *                 required: [id, type, sparqlURI]
 *               - type: object
 *                 additionalProperties: false
 *                 properties:
 *                   id:
 *                     type: string
 *                     pattern: '^[A-Za-z0-9_-]{1,64}$'
 *                   type:
 *                     type: string
 *                     enum: [files]
 *                 required: [id, type]
 *         model:
 *           type: array
 *           items:
 *             type: object
 *             additionalProperties: false
 *             properties:
 *               id:
 *                 type: string
 *               extends:
 *                 type: string
 *               types:
 *                 type: array
 *                 items:
 *                   type: object
 *                   additionalProperties: false
 *                   properties:
 *                     label:
 *                       type: string
 *                     endpoint:
 *                       type: string
 *                     inferred:
 *                       type: boolean
 *                     restrictions:
 *                       type: array
 *                       items:
 *                         type: string
 *                     altResult:
 *                       type: string
 *                     altVariable:
 *                       type: string
 *                     orderBy:
 *                       type: string
 *                     limit:
 *                       type: integer
 *                       minimum: 1
 *                     offset:
 *                       type: integer
 *                       minimum: 0
 *                     targetId:
 *                       type: string
 *                     embed:
 *                       type: boolean
 *                     writeonly:
 *                       type: boolean
 *                     transforms:
 *                       $ref: "#/components/schemas/TransformsBasic"
 *                   required: [label, endpoint]
 *               props:
 *                 type: array
 *                 items:
 *                   type: object
 *                   additionalProperties: false
 *                   properties:
 *                     label:
 *                       type: string
 *                     endpoint:
 *                       type: string
 *                     proptype:
 *                       type: string
 *                       enum: [datatype, object]
 *                     propiri:
 *                       type: string
 *                       format: uri
 *                     propexpr:
 *                       type: string
 *                     targetId:
 *                       type: string
 *                     embed:
 *                       type: boolean
 *                     writeonly:
 *                       type: boolean
 *                     restrictions:
 *                       type: array
 *                       items:
 *                         type: string
 *                     altResult:
 *                       type: string
 *                     altVariable:
 *                       type: string
 *                     orderBy:
 *                       type: string
 *                     limit:
 *                       type: integer
 *                       minimum: 1
 *                     offset:
 *                       type: integer
 *                       minimum: 0 
 *                     transforms:
 *                       $ref: "#/components/schemas/TransformsBasic"
 *                   required: [label, endpoint, proptype]
 *                   oneOf:
 *                     - required: [propiri]
 *                       not:
 *                         required: [propexpr]
 *                     - required: [propexpr]
 *                       not:
 *                         required: [propiri]
 *               extractors:
 *                 type: array
 *                 items:
 *                   type: object
 *                   additionalProperties: false
 *                   properties:
 *                     iriRegex:
 *                       type: string
 *                     container:
 *                       type: string
 *                     labels:
 *                       type: array
 *                       items:
 *                         type: string
 *                       minItems: 1
 *                       uniqueItems: true
 *                     endpoint:
 *                       type: string
 *                     file:
 *                       type: string
 *                     inputPars:
 *                       type: array
 *                       items:
 *                         type: object
 *                         additionalProperties: false
 *                         properties:
 *                           parameter:
 *                             type: string
 *                           template:
 *                             type: string
 *                         required: [parameter, template]
 *                     inputJoin:
 *                       type: array
 *                       items:
 *                         type: object
 *                         additionalProperties: false
 *                         properties:
 *                           parameter:
 *                             type: string
 *                           column:
 *                             type: string
 *                           type:
 *                             type: string
 *                             enum: [string, number]
 *                         required: [parameter, column, type]
 *                     output:
 *                       type: array
 *                       items:
 *                         type: object
 *                         additionalProperties: false
 *                         properties:
 *                           column:
 *                             type: string
 *                           variable:
 *                             type: string
 *                           datatype:
 *                             type: string
 *                             enum: [xsd:date]
 *                         required: [column, variable]
 *                     transforms:
 *                       $ref: "#/components/schemas/TransformsFull"
 *                     targets:
 *                       type: array
 *                       items:
 *                         type: object
 *                         additionalProperties: false
 *                         properties:
 *                           label:
 *                             type: string
 *                           targetId:
 *                             type: string
 *                           embed:
 *                             type: boolean
 *                         required: [label, targetId]
 *                   required: [iriRegex, labels, endpoint, file, output]
 *               joins:
 *                 type: array
 *                 items:
 *                   type: object
 *                   additionalProperties: false
 *                   description: Sólo para endpoints "sparql"
 *                   properties:
 *                     label:
 *                       type: string
 *                     type:
 *                       type: string
 *                       enum: [sparql]
 *                     endpoint:
 *                       type: string
 *                     input:
 *                       $ref: "#/components/schemas/JoinInput"
 *                     proptype:
 *                       type: string
 *                       enum: [datatype, object]
 *                     propiri:
 *                       type: string
 *                       format: uri
 *                     propexpr:
 *                       type: string
 *                     targetId:
 *                       type: string
 *                     embed:
 *                       type: boolean
 *                     restrictions:
 *                       type: array
 *                       items:
 *                         type: string
 *                     altResult:
 *                       type: string
 *                     altVariable:
 *                       type: string
 *                     orderBy:
 *                       type: string
 *                     limit:
 *                       type: integer
 *                       minimum: 1
 *                     transforms:
 *                       $ref: "#/components/schemas/TransformsBasic"
 *                   required: [label, type, endpoint, input, proptype] 
 *                   oneOf:
 *                     - required: [propiri]
 *                       not:
 *                         required: [propexpr]
 *                     - required: [propexpr]
 *                       not:
 *                         required: [propiri]
 *               notest:
 *                 type: boolean
 *             required: [id]
 *         queryTemplates:
 *           type: array
 *           items:
 *             oneOf:
 *               - type: object
 *                 additionalProperties: false
 *                 properties:
 *                   id:
 *                     type: string
 *                   endpoint:
 *                     type: string
 *                   description:
 *                     type: string
 *                   template:
 *                     type: string
 *                   define:
 *                     type: string
 *                   variables:
 *                     type: array
 *                     items:
 *                       type: string
 *                   parameters:
 *                     type: array
 *                     items:
 *                       type: object
 *                       additionalProperties: false
 *                       properties:
 *                         label:
 *                           type: string
 *                         type:
 *                           type: string
 *                           enum: [iri, string, number, integer, boolean, 'iri[]', 'string[]', 'number[]', 'integer[]', 'boolean[]']
 *                         optional:
 *                           type: boolean
 *                       required: [label, type]
 *                   notest:
 *                     type: boolean
 *                 required: [id, endpoint, template, variables, parameters]
 *               - type: object
 *                 additionalProperties: false
 *                 properties:
 *                   id:
 *                     type: string
 *                   endpoint:
 *                     type: string
 *                   description:
 *                     type: string
 *                   file:
 *                     type: string
 *                   selectTemplate:
 *                     type: string
 *                   whereTemplate:
 *                     type: string
 *                   variables:
 *                     type: array
 *                     items:
 *                       type: object
 *                       additionalProperties: false
 *                       properties:
 *                         label:
 *                           type: string
 *                         type:
 *                           type: string
 *                           enum: [iri, string, number, integer, boolean]
 *                       required: [label, type]
 *                   parameters:
 *                     type: array
 *                     items:
 *                       type: object
 *                       additionalProperties: false
 *                       properties:
 *                         label:
 *                           type: string
 *                         type:
 *                           type: string
 *                           enum: [iri, string, number, integer, boolean, 'iri[]', 'string[]', 'number[]', 'integer[]', 'boolean[]']
 *                         optional:
 *                           type: boolean
 *                       required: [label, type]
 *                   notest:
 *                     type: boolean
 *                 required: [id, endpoint, file, selectTemplate, whereTemplate, variables, parameters]
 *       required: [apiId, versionCode, endpoints, model, queryTemplates]
 *
 *     TransformsBasic:
 *       type: array
 *       minItems: 1
 *       description: Las transformaciones se aplican secuencialmente al valor y los arrays se procesan elemento a elemento
 *       items:
 *         oneOf:
 *           - type: object
 *             additionalProperties: false
 *             properties:
 *               operation:
 *                 type: string
 *                 enum: [mustache]
 *               template:
 *                 type: string
 *             required: [operation, template]
 *           - type: object
 *             additionalProperties: false
 *             properties:
 *               operation:
 *                 type: string
 *                 enum: [toNumber, toString, lowercase, uppercase, trim]
 *             required: [operation]
 *           - type: object
 *             additionalProperties: false
 *             properties:
 *               operation:
 *                 type: string
 *                 enum: [regex]
 *               pattern:
 *                 type: string
 *               replacement:
 *                 type: string
 *               flags:
 *                 type: string
 *                 pattern: "^[dgimsuvy]*$"
 *             required: [operation, pattern, replacement]
 *
 *     TransformsFull:
 *       type: array
 *       minItems: 1
 *       items:
 *         oneOf:
 *           - type: object
 *             additionalProperties: false
 *             properties:
 *               operation:
 *                 type: string
 *                 enum: [mustache]
 *               source:
 *                 type: string
 *               variable:
 *                 type: string
 *               template:
 *                 type: string
 *             required: [operation, source, variable, template]
 *           - type: object
 *             additionalProperties: false
 *             properties:
 *               operation:
 *                 type: string
 *                 enum: [toNumber, toString, lowercase, uppercase, trim]
 *               source:
 *                 type: string
 *               variable:
 *                 type: string
 *             required: [operation, source, variable]
 *           - type: object
 *             additionalProperties: false
 *             properties:
 *               operation:
 *                 type: string
 *                 enum: [regex]
 *               source:
 *                 type: string
 *               variable:
 *                 type: string
 *               pattern:
 *                 type: string
 *               replacement:
 *                 type: string
 *               flags:
 *                 type: string
 *                 pattern: "^[dgimsuvy]*$"
 *             required: [operation, source, variable, pattern, replacement]
 *
 *     JoinInput:
 *       type: object
 *       description: Si se indica container, se recoge label de cada fila, se omiten las filas que no lo contengan y se aplanan los valores que sean arrays
 *       additionalProperties: false
 *       properties:
 *         source:
 *           type: object
 *           additionalProperties: false
 *           properties:
 *             label:
 *               type: string
 *             container:
 *               type: string
 *           required: [label]
 *         transforms:
 *           $ref: "#/components/schemas/TransformsBasic"
 *       required: [source]
 *
 *     ApiResponse:
 *       type: object
 *       additionalProperties: false
 *       properties:
 *         status:
 *           type: integer
 *           format: int32
 *         code:
 *           type: string
 *         message:
 *           type: string
 *         location:
 *           type: string
 *         url:
 *           type: string
 *           format: uri
 *         file:
 *           $ref: '#/components/schemas/FileResponse'
 *         quotas:
 *           $ref: '#/components/schemas/Quotas'
 *       required: [status, message]
 *
 *     FileResponse:
 *       type: object
 *       additionalProperties: false
 *       properties:
 *         fileId:
 *           type: string
 *           format: uuid
 *         alias:
 *           type: string
 *           pattern: '^[a-z][a-z0-9_]{0,62}$'
 *         mediaType:
 *           type: string
 *           example: text/csv
 *         uploadedSize:
 *           type: integer
 *           format: int64
 *           minimum: 0
 *           description: File size in bytes
 *         rowCount:
 *           type: integer
 *           format: int64
 *           minimum: 0
 *         createdAt:
 *           type: string
 *           format: date-time
 *         updatedAt:
 *           type: string
 *           format: date-time
 *       required: [fileId, alias, mediaType, uploadedSize, rowCount, createdAt, updatedAt]
 *
 *   securitySchemes:
 *     BasicAuth:
 *       type: http
 *       scheme: basic
 *     BearerAuth:
 *       type: http
 *       scheme: bearer
 */ 


// LECTURA DE USUARIOS DE FICHERO E INICIALIZACIÓN DE SUS APIs
async function init() {
	let existe = await util.checkFile(usersFilePath);
	if (existe) {
		logger.info('There is a users file');
		try {
			users = util.toNullProto(await util.loadFile(usersFilePath));
			logger.info('Users loaded');			
			// una vez cargado el fichero de usuarios, inicializo las APIS
			for (let login in users) {
				const user = users[login];				
				for (let apiId in user.apis) {
					// si falla la inicialización de una API hacemos logging del error y vamos con la siguiente
					try {
						if (!util.isSafeId(apiId))
							throw new Error("Invalid API identifier");
						const path = dirApiPath + apiId + ".json";
						let confExiste = await util.checkFile(path);
						if (confExiste) {
							// cargo api del fichero
							let apiConfig = await util.loadFile(path);
							// analizo si la api cargada es correcta
							if (apiConfig.apiId != null && apiConfig.apiId === apiId) {			
								// dic-26: migración de configuraciones antiguas (v2) al esquema actual
								const migration = configMigrator.migrate(apiConfig);
								if (migration.changed) {
									await util.saveFile(`${path}.v${migration.fromVersion}.bak`, apiConfig);
									await util.saveFile(path, migration.config);
									logger.warn({ apiId, notes: migration.notes,
										info: `API configuration migrated from v${migration.fromVersion}; previous version kept as backup` });
									apiConfig = migration.config;
								}
								// 2021-07-11 dejo de validar el modelo al iniciar, se supone que se hizo bien en su momento
								// nov-2026: rehago el procedimiento
								const api = createAPI(apiConfig, false, login);
								await deployAPI(api);								
								/* TODO previo
								// configuración validada => creo la API y guardo
								apis[apiId] = await createAPI(apiConfig);
								// ha ido bien
								logger.info('The initialization of the API "' +apiId + '" has succeeded');*/
							} else throw new Error("The configuration has a wrong apiId");
						} else throw new Error('No configuration file');	
					} catch(err) {	// no pudo configurarse la API... hacemos logging del error
						logger.error('The initialization of the API "' +apiId + '" has failed: ' + err.message);
					}				
				} // for user apis
			} // for users
			logger.info('The initialization of the APIs has finished');
			return;
		} catch(err) {
			logger.error('Error loading the users file: ' + err.message);
			// error no salvable...
			throw err;
		}
	} else {
		logger.warn('There is NO users file');
		try {
			// creo usuario root
			users.root = {
				login: 'root',
				password: config.root,
				email: config.rootEmail,
				created: new Date().toISOString(),
				apis: Object.create(null)
			};			
			// guardo fichero usuarios
			await util.saveFile(usersFilePath, users);
			return;
		} catch(err) {
			logger.error('Error creating the users file: ' + err.message);
			// error no salvable...
			throw err;
		}
	}
}


// FUNCIONES DE GESTIÓN DE APIS (pongo API al final porque son internas)
// CREACIÓN DE UNA API CONFIGURADA (producción o test)
function createAPI(config, test, owner) {
	// copia profunda de la configuración
	const apiConfig = structuredClone(config);
	if (test) {
		// en modo test cambio el id
		apiConfig.apiId = `${apiConfig.apiId}_testing`;
		// y desactivo la compactación de consultas
		apiConfig.options ??= {};
		apiConfig.options.compactQueries = false;
	}
 	// inicializo la api con la configuración (inmutable)
	const api = {
		config: Object.freeze(apiConfig),
		owner
	};	
	// dic-26: las APIs que no son de root pasan por la guardia de red (S7)
	const netGuard = owner !== 'root';
	// inicializo modelById
	api.modelById = Object.create(null);
	for (const el of api.config.model)
		api.modelById[el.id] = el;
	// inicializo qtempsById
	api.qtempsById = Object.create(null);
	for (const qt of api.config.queryTemplates)
		api.qtempsById[qt.id] = qt;
	// inicializo endpointsById
	api.endpointsById = Object.create(null);
	for (const ep of api.config.endpoints) {
		// dic-26: copia de ejecución; _netGuard no es enumerable, así que no cambia los hashes de caché
		const runtimeEp = { ...ep };
		Object.defineProperty(runtimeEp, '_netGuard', { value: netGuard && ep.type !== 'files' });
		api.endpointsById[ep.id] = runtimeEp;
		// oct-26: si hay sparqlUpdate, incluyo endpoint de actualización normalizado
		if (ep.sparqlUpdate) {
			// dic-26: con type "sparql" (antes no lo tenía y la actualización acababa en DuckDB)
			const epu = {
				...ep.sparqlUpdate,
				id: ep.id + "_update",
				type: "sparql"
			}
			Object.defineProperty(epu, '_netGuard', { value: netGuard });
			// replico info del endpoint contenedor si no estuviera incluida
			epu.sparqlURI ??= ep.sparqlURI;
			epu.graphURI ??= ep.graphURI;
			epu.httpMethod ??= ep.httpMethod;
			epu.authInfo ??= ep.authInfo;
			// guardo
			api.endpointsById[epu.id] = epu;
		}
		
	}	
	return api;
}
// GUARDADO DE UNA API
async function saveApiConfig(apiconf, owner) {
	const apiId = apiconf.apiId;
	if (!util.isSafeId(apiId))
		throw new Error(`Invalid API identifier`);
	
	// actualizamos las apis del owner 
	if (users[owner] == null)
		throw new Error(`User "${owner}" does not exist`);
	if (users[owner].apis[apiId] != null)
		users[owner].apis[apiId].modified = new Date().toISOString();
	else {
		users[owner].apis[apiId] = {
			created: new Date().toISOString(),
			readToken: uuidv4(),
			writeToken:	uuidv4()
		};
	}
	// actualizamos el fichero de usuarios
	try {
		await util.saveFile(usersFilePath, users);		
	} catch(err) {
		throw new Error(`Error updating the users file: ${err.message}`);
	}
	
	// guardamos la API en un fichero
	try {
		const path = dirApiPath + apiId + ".json";
		await util.saveFile(path, apiconf);
	} catch(err) {
		throw new Error(`Error saving the API file: ${err.message}`);
	}
	logger.info(`API "${apiId}" has been saved`);
}
// DESPLIEGUE DE UNA API
async function deployAPI(api) {
	const apiId = api.config.apiId;
	const testApiId = `${apiId}_testing`;	
	
	// borramos la caché y los limiters de la api de test
	dataManager.cleanAPICache(testApiId);
	sparqlClient.removeLimiters(testApiId);
	// lo mismo si existía una api previa
	if (apis[apiId] != null) {
		dataManager.cleanAPICache(apiId);
		sparqlClient.removeLimiters(apiId);
	}
	
	// detecto cambios respecto en los endpoints de tipo files con la versión anterior
	const changes = getFilesEndpointChanges(apis[apiId], api);
	
	//console.log(changes);
	
	// inicializamos los endpoints nuevos de tipo files (con los límites de su propietario)
	const limits = getDuckdbLimits(api.owner);
	for (const epid of changes.added)
		await duckdbManager.initializeEndpoint(apiId, epid, limits);
	// borramos los endpoints eliminados de tipo files
	for (const epid of changes.removed)
		await duckdbManager.removeEndpoint(apiId, epid);

	// fue todo bien, actualizamos la API
	apis[apiId] = api;
	logger.info(`API "${apiId}" has been deployed`);
}
// BORRADO DE UNA API
async function deleteAPI(api, owner) {
	const apiId = api.config.apiId;
	
	// borramos el fichero de la API
	try {
		if (!util.isSafeId(apiId))
			throw new Error(`Invalid API identifier`);
		const path = dirApiPath + apiId + ".json";
		await util.deleteFile(path);
	} catch(err) {
		throw new Error(`Error deleting the API file: ${err.message}`);
	}
	
	// borro API de los usuarios y actualizo fichero usuarios			
	if (owner != null) {
		delete users[owner].apis[apiId];
		await util.saveFile(usersFilePath, users);
	}
	
	// borramos la caché y los limiters de la api
	dataManager.cleanAPICache(apiId);
	sparqlClient.removeLimiters(apiId);
	
	// detecto los endpoints de tipo files a borrar
	const changes = getFilesEndpointChanges(api, null);
	// borramos la api en duckdb
	await duckdbManager.deleteAPI(apiId, changes.removed);

	// fue todo bien, eliminamos la API
	delete apis[apiId];
	logger.info(`API "${apiId}" has been deleted`);
}
function getFilesEndpointChanges(previousApi, nextApi) {
	const previousEndpoints = previousApi?.config?.endpoints ?? [];
	const nextEndpoints = nextApi?.config?.endpoints ?? [];

	const previousFilesEndpoints = new Set(previousEndpoints.filter(ep => ep.type === 'files')
		.map(ep => ep.id));
	const nextFilesEndpoints = new Set(nextEndpoints.filter(ep => ep.type === 'files')
		.map(ep => ep.id));

	return {
		added: [...nextFilesEndpoints].filter(
			epid => !previousFilesEndpoints.has(epid)
		),
		removed: [...previousFilesEndpoints].filter(
			epid => !nextFilesEndpoints.has(epid)
		),
		unchanged: [...nextFilesEndpoints].filter(
			epid => previousFilesEndpoints.has(epid)
		)
	};
}


// SERVE INDEX FILE
async function getIndex(req, res, next) {	
	// sirvo el fichero index.html
	const indexpath = './index.html';
	res.type('html');
	fs.createReadStream(indexpath).pipe(res);
	return;
}


// FUNCIONES DE USUARIOS
function retrieveUser(login) {
	return typeof login === 'string' && Object.hasOwn(users, login) ? users[login] : undefined;
}
// dic-26: autenticación Basic común (validador OpenAPI y /logs)
// la contraseña puede contener ":" y es obligatoria; comparación en tiempo constante
function authenticateBasic(authorization) {
	const [scheme, encoded] = String(authorization ?? '').split(' ');
	if (!/^basic$/i.test(scheme ?? '') || !encoded)
		return null;
	const decoded = Buffer.from(encoded, 'base64').toString();
	const sep = decoded.indexOf(':');
	if (sep <= 0)
		return null;
	const login = decoded.slice(0, sep);
	const password = decoded.slice(sep + 1);
	const user = retrieveUser(login);
	if (user == null || user.activationKey != null || typeof user.password !== 'string' || password.length === 0)
		return null;
	return util.safeEqual(user.password, password) ? login : null;
}
// dic-26: cuotas por usuario (fase 0); root no tiene
function getUserQuotas(login) {
	if (login === 'root')
		return null;
	return { ...config.defaultQuotas, ...(retrieveUser(login)?.quotas ?? {}) };
}
function getDuckdbLimits(login) {
	const source = login === 'root' ? config.rootLimits : getUserQuotas(login);
	return {
		duckdbMemoryMB: source.duckdbMemoryMB,
		duckdbThreads: source.duckdbThreads,
		queryTimeoutMs: source.queryTimeoutMs,
		maxQueryRows: source.maxQueryRows
	};
}
// usuario sin contraseña para las respuestas
function publicUser(user) {
	const { password, ...rest } = user;
	return rest;
}
// dic-26: respuesta de error común; los 5xx no muestran detalles internos (van al log)
function errorStatus(error) {
	if (error instanceof duckdbManager.FileQueryError)
		return error.status;
	if (error?.upstream)
		return error.code === 429 ? 429 : 502;
	if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600)
		return error.status;
	if ([403, 429, 502, 504].includes(error?.code))
		return error.code;
	return 500;
}
function sendFailure(req, res, error, prefix) {
	const status = errorStatus(error);
	const objresp = { status };
	if (error?.code != null && typeof error.code === 'string')
		objresp.code = error.code;
	if (status >= 500 && status !== 502 && status !== 504) {
		logger.error({ reqId: req.quuid, apiId: req.params?.apiId, error: error?.message, stack: error?.stack });
		objresp.message = `${prefix}: internal error (reference ${req.quuid})`;
	}
	else
		objresp.message = `${prefix}: ${error.message}`;
	res.errorMessage = objresp.message;
	return res.status(status).json(objresp);
}
function retrieveApiOwner(apiId) {
	for (let login in users) {
		const user = users[login];
		for (let evapid in user.apis) {
			if (evapid === apiId)
				return login;
		}
	}
	return null; // si no hay coincidencia
}
function validarTokenApi(token, apiId, escritura) {
	// obtengo owner de la api
	const owner = retrieveApiOwner(apiId);
	if (owner != null) {
		// comparo primero con el token de escritura (válido también para lectura)
		if (token === users[owner].apis[apiId].writeToken)
			return true;
		if (!escritura && token === users[owner].apis[apiId].readToken)
			return true;	
	}
	return false;
}


/** 
  * @swagger 
  * /users: 
  *   get: 
  *     summary: Get the list of CRAFTS users (requires root access)
  *     security:
  *       - BasicAuth: []
  *     tags: 
  *       - user
  *     operationId: getUsers
  *     responses: 
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: The list of users
  *         content:
  *           application/json:
  *             schema:
  *               type: object
  *               additionalProperties:
  *                 $ref: '#/components/schemas/UserData'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */ 
async function getUsers(req, res, next) {
	// sólo acceso root
	if (req.login !== 'root') {
		const message = 'Forbidden';
		res.errorMessage = message;
		return res.status(403).json({
			status: 403,
			message
		});
	}
	// devuelvo los usuarios (dic-26: sin contraseñas)
	const salida = {};
	for (const login in users)
		salida[login] = publicUser(users[login]);
	return res.json(salida);
}

/** 
  * @swagger 
  * /users: 
  *   post: 
  *     summary: Create a CRAFTS user
  *     tags: 
  *       - user
  *     operationId: postUser
  *     requestBody:
  *       description: User info to create the user
  *       required: true
  *       content:
  *         application/json:
  *           schema: 
  *             $ref: '#/components/schemas/User'
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '201': 
  *         description: User created
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '400': 
  *         description: Invalid user
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */ 
async function postUser(req, res, next) {
	// extraigo la info de usuario (ya validado por openApiValidator)
	const userInfo = req.body;
	
	// compruebo si ya existe el login 
	if (retrieveUser(userInfo.login) != null) {
		const message = 'Login already exists';
		res.errorMessage = message;
		return res.status(400).json({
			status: 400,
			message
		});
	}
		
	// validación de longitud de login y password
	try {
		if (userInfo.login.length < 4)
			throw new Error("Login too short (min. 4 characters)");
		if (userInfo.login.length > 12)
			throw new Error("Login too long (max. 12 characters)");
		// dic-26: sólo letras, números, punto, guion y guion bajo
		if (!/^[A-Za-z0-9_.-]+$/.test(userInfo.login))
			throw new Error("Invalid login: use only letters, digits, '.', '-' and '_'");
		if (userInfo.password.length < 6)
			throw new Error("Password too short (min. 6 characters)");	
	} catch(err) {
		res.errorMessage = err.message;
		return res.status(400).json({
			status: 400,
			message: err.message
		});
	}
	
	// completo datos de usuario
	userInfo.created = new Date().toISOString();
	userInfo.apis = Object.create(null);
	userInfo.activationKey = uuidv4(); // pendiente activación por email
				
	// preparo la ruta y url para incluir en objresp
	const loc = config.prepath + '/' + config.userPath + '/' + userInfo.login;
	const url = config.scheme + '://' + config.authority + loc;	
	
	// mando correo de activación
	const link = url + '/' + userInfo.activationKey;
	const transporter = nodemailer.createTransport(config.smtpServer);
	const message = {
		from: '"CRAFTS" <' + config.smtpServer.auth.user + '>', // sender address
    	to: userInfo.email, // list of receivers
    	subject: "Activate your CRAFTS account", // Subject line
		//text: "Hello world?", // plain text body
		html: 'Welcome to this CRAFTS service. In order to activate your account, please click on <a href="' + link + '">this link</a>' // html body
	};
	try {
		await transporter.sendMail(message);
	} catch(err) {
		const message = `User creation error: ${err.message}`;
		res.errorMessage = message;
		return res.status(500).json({
			status: 500,
			message
		});
	}
	
	// actualizo usuario
	users[userInfo.login] = userInfo;
	try {
		await util.saveFile(usersFilePath, users);
	} catch(err) {
		const message = `User creation error: ${err.message}`;
		res.errorMessage = message;
		return res.status(500).json({
			status: 500,
			message
		});
	}
	
	logger.info(`User "${userInfo.login}" has been created`);
	
	// respuesta
	res.location(loc);
	res.loc = loc;
	return res.status(201).json({
		status: 201,
		message: 'User created. We have sent you an email with the activation instructions',
		location: loc,
		url: url
	});
}

/** 
  * @swagger 
  * /users/{login}/{actKey}: 
  *   get: 
  *     summary: Activate a CRAFTS user
  *     tags: 
  *       - user
  *     operationId: activateUser
  *     parameters:
  *       - name: login
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *       - name: actKey
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: User activated
  *         content:
  *           application/json:  
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '400': 
  *         description: Invalid request
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: User not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */ 
async function activateUser(req, res, next) {
	// extraigo login y actKey
	const login = req.params.login;
	const actKey = req.params.actKey;
	
	// inicializo objeto respuesta
	const objresp = {};
	
	// compruebo si existe el usuario
	if (users[login] == null) {
		// no existe...
		objresp.status = 404;
		objresp.message = 'User not found';
		res.errorMessage = objresp.message;
	} // compruebo si el usuario requiere activación
	else if (users[login].activationKey == null) {
		// ya activado...
		objresp.status = 400;
		objresp.message = 'Invalid request. User already activated';
		res.errorMessage = objresp.message;
	} // compruebo si la clave de activación está bien
	else if (users[login].activationKey !== actKey) {
		// clave no coincide...
		objresp.status = 403;
		objresp.message = 'Forbidden';
		res.errorMessage = objresp.message;
	} else {
		// activación correcta
		delete users[login].activationKey;
		users[login].activated = new Date().toISOString();
		// guardo fichero de usuarios
		try {
			await util.saveFile(usersFilePath, users);
			// respuesta
			objresp.status = 200;
			objresp.message = 'User activated';
			// logging usuario activado
			logger.info('User "' + login + '" has been activated');
		} catch(err) {
			objresp.status = 500;
			objresp.message = 'User activation error: ' + err.message;
			res.errorMessage = objresp.message;
		}
	}
	
	// devuelvo respuesta
	return res.status(objresp.status).json(objresp);
}


/** 
  * @swagger 
  * /users/{login}: 
  *   get: 
  *     summary: Get a CRAFTS user
  *     security:
  *       - BasicAuth: []
  *     tags: 
  *       - user
  *     operationId: getUser
  *     parameters:
  *       - name: login
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: The user
  *         content:
  *           application/json:  
  *             schema: 
  *               $ref: '#/components/schemas/UserData'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: User not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function getUser(req, res, next) {
	// extraigo login
	const login = req.params.login;
	// inicializo objeto de respuesta
	const objresp = {};
	// compruebo si tiene permiso
	if (req.login !== 'root' && req.login !== login) {
		// sin permiso...
		objresp.status = 403;
		objresp.message = 'Forbidden';
		res.errorMessage = objresp.message;
	} else if (users[login] == null) { // compruebo si existe el usuario
		// no existe...
		objresp.status = 404;
		objresp.message = 'User not found';
		res.errorMessage = objresp.message;
	} else // existe, devuelvo los datos del usuario
		return res.status(200).json(publicUser(users[login]));
	return res.status(objresp.status).json(objresp);
}


/** 
  * @swagger 
  * /users/{login}: 
  *   put: 
  *     summary: Update a CRAFTS user
  *     security:
  *       - BasicAuth: []
  *     tags: 
  *       - user
  *     operationId: putUser
  *     parameters:
  *       - name: login
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *     requestBody:
  *       description: User info to update the user
  *       required: true
  *       content:
  *         application/json:
  *           schema: 
  *             $ref: '#/components/schemas/User'
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: User updated
  *         content:
  *           application/json:  
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '400': 
  *         description: Bad request
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: User not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function putUser(req, res, next) {	
	// extraigo login
	const login = req.params.login;
	// extraigo la info de usuario (ya validado por openApiValidator)
	const userInfo = req.body;
	
	// compruebo si tiene permiso
	if (req.login !== 'root' && req.login !== login) {
		const message = 'Forbidden';
		res.errorMessage = message;
		return res.status(403).json({
			status: 403,
			message
		});
	}

	// compruebo que ya exista el login 
	if (users[login] == null) {
		const message = 'User not found';
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}
	
	// compruebo que coincida el login 
	if (userInfo.login !== login) {
		const message = 'Bad request. The login in the path is not the same as the one in the body request';
		res.errorMessage = message;
		return res.status(400).json({
			status: 400,
			message
		});
	}
	
	// validación de longitud de password
	if (userInfo.password.length < 6) {
		const message = "Password too short (min. 6 characters)";
		res.errorMessage = message;
		return res.status(400).json({
			status: 400,
			message
		});
	}
	
	// petición correcta, actualizo datos
	users[login].password = userInfo.password;
	users[login].firstName = userInfo.firstName;
	users[login].lastName = userInfo.lastName;
	users[login].email = userInfo.email;

	// guardo fichero de usuarios
	try {
		await util.saveFile(usersFilePath, users);
	} catch(err) {
		const message = `User update error: ${err.message}`;
		res.errorMessage = message;
		return res.status(500).json({
			status: 500,
			message
		});
	}

	logger.info('User "' + login + '" has been updated');
	
	return res.status(200).json({ status: 200, message: 'User updated' });
}


/** 
  * @swagger 
  * /users/{login}: 
  *   delete: 
  *     summary: Delete a CRAFTS user
  *     security:
  *       - BasicAuth: []
  *     tags: 
  *       - user
  *     operationId: deleteUser
  *     parameters:
  *       - name: login
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: User deleted
  *         content:
  *           application/json:  
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: User not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function deleteUser(req, res, next) {
	// extraigo login del usuario a borrar
	const login = req.params.login;
	
	// compruebo si tiene permiso
	if (login === 'root' || (req.login !== 'root' && req.login !== login) ) {
		const message = 'Forbidden';
		res.errorMessage = message;
		return res.status(403).json({
			status: 403,
			message
		});
	}

	// compruebo que ya exista el login 
	if (users[login] == null) {
		const message = 'User not found';
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}
	
	// petición válida
	try {
		// borro las APIs una a una
		// dic-26: una API que no llegó a cargarse sólo se quita del usuario (antes, TypeError)
		for (let apiId in users[login].apis) {
			if (apis[apiId] != null)
				await deleteAPI(apis[apiId], login);
			else
				delete users[login].apis[apiId];
		}
		// borro el usuario
		delete users[login];
		// guardo fichero de usuarios
		await util.saveFile(usersFilePath, users);
	} catch(err) {
		const message = `User deletion error: ${err.message}`;
		res.errorMessage = message;
		return res.status(500).json({
			status: 500,
			message
		});
	}
	
	logger.info('User "' + login + '" has been deleted');
	
	return res.status(200).json({ status: 200, message: 'User deleted' });
}



// dic-26: CUOTAS DE UN USUARIO (sólo root)
/** 
  * @swagger 
  * /users/{login}/quotas: 
  *   patch: 
  *     summary: Change the quotas of a CRAFTS user (requires root access). Missing values keep their current value
  *     security:
  *       - BasicAuth: []
  *     tags: 
  *       - user
  *     operationId: patchUserQuotas
  *     parameters:
  *       - name: login
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *     requestBody:
  *       required: true
  *       content:
  *         application/json:
  *           schema: 
  *             $ref: '#/components/schemas/Quotas'
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: Quotas updated; the response includes the effective quotas
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: User not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */ 
async function patchUserQuotas(req, res, next) {
	const login = req.params.login;
	if (req.login !== 'root' || login === 'root') {
		const message = 'Forbidden';
		res.errorMessage = message;
		return res.status(403).json({ status: 403, message });
	}
	const user = retrieveUser(login);
	if (user == null) {
		const message = 'User not found';
		res.errorMessage = message;
		return res.status(404).json({ status: 404, message });
	}
	user.quotas = { ...(user.quotas ?? {}), ...req.body };
	try {
		await util.saveFile(usersFilePath, users);
		// las nuevas cuotas de DuckDB se aplican reabriendo los endpoints de ficheros del usuario
		const limits = getDuckdbLimits(login);
		for (const apiId in user.apis) {
			for (const ep of apis[apiId]?.config.endpoints ?? []) {
				if (ep.type === 'files')
					await duckdbManager.reconfigureEndpoint(apiId, ep.id, limits);
			}
		}
	} catch (error) {
		return sendFailure(req, res, error, 'Quotas update error');
	}
	logger.info(`Quotas of user "${login}" have been updated`);
	return res.status(200).json({ status: 200, message: 'Quotas updated', quotas: getUserQuotas(login) });
}
// espacio ocupado por los ficheros de un usuario (sin contar el fichero que se va a reemplazar)
async function getOwnerUsedBytes(owner, replacing) {
	let total = 0;
	for (const apiId in users[owner]?.apis ?? {}) {
		for (const ep of apis[apiId]?.config.endpoints ?? []) {
			if (ep.type !== 'files')
				continue;
			for (const file of await duckdbManager.listFiles(apiId, ep.id)) {
				if (replacing && apiId === replacing.apiId && ep.id === replacing.endpoint && file.alias === replacing.alias)
					continue;
				total += Number(file.uploadedSize);
			}
		}
	}
	return total;
}


// FUNCIONES PARA DEVOLVER EL LISTADO DE APIS Y CADA API (su configuración)

/** 
  * @swagger 
  * /apis: 
  *   get: 
  *     summary: Get the list of the configured APIs through CRAFTS
  *     security:
  *       - BasicAuth: []
  *     tags: 
  *       - api
  *     operationId: listApis
  *     responses: 
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: A list of API summaries
  *         content:
  *           application/json:
  *             schema: 
  *               type: array
  *               items:
  *                 $ref: '#/components/schemas/ApiSummary'
  *               example:
  *                 - apiId: educawood
  *                   url: https://forestexplorer.gsic.uva.es/crafts/apis/educawood
  *                 - apiId: simanfor
  *                   url: https://forestexplorer.gsic.uva.es/crafts/apis/simanfor
  *         links:
  *           GetApiByID:
  *             operationId: getApi
  *             parameters:
  *               apiId: '$response.body#/apiId'
  *             description: >
  *               The `apiId` value of an ApiSummary returned in the response can be used as
  *               the `apiId` parameter in `GET /apis/{apiId}`
  */ 
function getApis(req, res, next) {
	// devuelvo las apis registradas
	const salida = [];	
	for (let apiId in apis) {
		// para cada api registrada...
		const apires = {
			"apiId": apiId,
			"url": config.scheme + '://' + config.authority
				+ config.prepath + '/' + config.apisPath + '/' + apiId
		};
		salida.push(apires)
	}
	
	// devuelvo la lista
	res.type('json');
	res.send( salida );
	return;
}

/** 
  * @swagger 
  * /apis/{apiId}: 
  *   get: 
  *     summary: Get a configured API
  *     security:
  *       - BasicAuth: []
  *       - BearerAuth: []
  *     tags: 
  *       - api
  *     operationId: getApi
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: A configuration of an API
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/Api'
  *       '401': 
  *         description: Unauthorized
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */ 
async function getApi(req, res, next) {	
	// extraigo apiId
	const apiId = req.params.apiId;
	
	// si hay token hay que mirar si es válido
	if (req.token != null) {
		const valido = validarTokenApi(req.token, apiId, false);
		if (!valido) {
			const message = 'Unauthorized. Your token is not valid';
			res.errorMessage = message;
			return res.status(401).json({
				status: 401,
				message
			});
		}
	}
	
	// compruebo si existe la api
	if (apis[apiId] == null) {
		const message = `API not found: "${apiId}" is not registered`;
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}
	
	// todo ok, devuelvo la configuración
	// sólo muestro info acceso endpoints si es el dueño de la API o root
	if (req.token != null || (req.login !== 'root' && retrieveApiOwner(apiId) !== req.login) ) {
		// hay que borrar authinfo en la respuesta...
		const config = {
			...apis[apiId].config,
			endpoints: apis[apiId].config.endpoints.map(endpoint => {
				const { authInfo, ...ep } = endpoint;
				if (ep.sparqlUpdate) {
					const { authInfo, ...sparqlUpdate } = ep.sparqlUpdate;
					ep.sparqlUpdate = sparqlUpdate;
				}
			return ep;
			})
		};
		// mando la api
		return res.json(config);
	}
	else // devuelvo la API completa
		return res.json( apis[apiId].config );
}


// FUNCIÓN PARA CREAR O ACTUALIZAR UNA API
/** 
  * @swagger 
  * /apis/{apiId}: 
  *   put: 
  *     summary: Update or create a configured API
  *     security:
  *       - BasicAuth: []
  *     tags: 
  *       - api
  *     operationId: putApi
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *     requestBody:
  *       description: The API configuration to create or update
  *       required: true
  *       content:
  *         application/json:
  *           schema: 
  *             $ref: '#/components/schemas/Api'
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: API updated
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '201': 
  *         description: API created
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '400': 
  *         description: Invalid API configuration
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */ 
async function putApi(req, res, next) {
	// extraigo apiId
	const apiId = req.params.apiId;
	// extraigo la configuración (modelo validado a nivel grueso por openApiValidator)
	const apiconf = req.body;
	
	// obtengo owner de la API (si no existe lo asigno a req.login)
	const owner = retrieveApiOwner(apiId) ?? req.login;
	// dic-26: identificador seguro (también lo comprueba el esquema OpenAPI)
	if (!util.isSafeId(apiId)) {
		const message = 'Invalid API identifier';
		res.errorMessage = message;
		return res.status(400).json({ status: 400, message });
	}
	
	// compruebo si tiene permiso para seguir
	if (req.login !== 'root' && owner !== req.login) {
		// ni es root, ni la API está por definir, ni es el dueño de la API
		const message = 'Forbidden';
		res.errorMessage = message;
		return res.status(403).json({
			status: 403,
			message
		});
	}	
	
	// compruebo si apiId es correcto
	if (apiconf.apiId == null || apiconf.apiId !== apiId) {
		const message = 'Invalid API configuration: the configuration has a wrong apiId';
		res.errorMessage = message;
		return res.status(400).json({
			status: 400,
			message
		});
	}
	
	// dic-26: cuota de APIs del usuario (sólo al crear una API nueva)
	const quotas = getUserQuotas(owner);
	if (quotas != null && apis[apiId] == null) {
		const ownApis = Object.keys(users[owner]?.apis ?? {}).length;
		if (ownApis >= quotas.maxApis) {
			const message = `Quota exceeded: user "${owner}" can publish at most ${quotas.maxApis} APIs`;
			res.errorMessage = message;
			return res.status(403).json({ status: 403, message });
		}
	}
	// creamos una api de test a partir de la configuración y la validamos a ver si es correcta
	const apitest = createAPI(apiconf, true, owner);
	try {
		await modelValidator.validateApi(apitest, {quuid: req.quuid, apiId: apitest.config.apiId});		
	} catch(err) {
	
		const message = `Invalid API configuration: ${err.message}`;
		res.errorMessage = message;
		return res.status(400).json({
			status: 400,
			message
		});
	}
	
	// creamos la api definitiva
	const api = createAPI(apiconf, false, owner);
	
	// guardamos la config de la api en fichero
	try {
		await saveApiConfig(apiconf, owner);
	} catch(err) {
		res.errorMessage = err.message;
		return res.status(500).json({
			status: 500,
			message: err.message
		});
	}
	
	// detectamos si la api es nueva
	const nueva = apis[apiId] == null;
	
	// desplegamos
	try {
		await deployAPI(api);
	} catch(err) {
		const message = `Error deploying the API: ${err.message}`;
		res.errorMessage = message;
		return res.status(500).json({
			status: 500,
			message: message
		});
	}
	
	// respuesta
	const objresp = {
		status: nueva ? 201 : 200,
		message: nueva ? `API "${apiId}" has been created`: `API "${apiId}" has been updated`,
		location: config.prepath + '/' + config.apisPath + '/' + apiId,
		url: config.scheme + '://' + config.authority + config.prepath + '/' + config.apisPath + '/' + apiId
	};
	res.location(objresp.location);
	res.loc = objresp.location;
	return res.status(objresp.status).json(objresp);
}


/** 
  * @swagger 
  * /apis/{apiId}/tokens: 
  *   post: 
  *     summary: Regenerate the access tokens of a CRAFTS API
  *     security:
  *       - BasicAuth: []
  *     tags: 
  *       - api
  *     operationId: regenerateTokens
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: API tokens regenerated
  *         content:
  *           application/json:  
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function regenerateTokens(req, res, next) {
	// extraigo apiId
	const apiId = req.params.apiId;
	
	// pregenero objeto de respuesta
	const objresp = {};
	
	// compruebo si tiene permiso
	const owner = retrieveApiOwner(apiId);
	if (req.login !== 'root' && owner != null && owner !== req.login) {
		// ni es root, ni la API está por definir, ni es el dueño de la API
		objresp.status = 403;
		objresp.message = 'Forbidden';
		res.errorMessage = objresp.message;
	} else if (apis[apiId] == null) { // // compruebo si existe la api
		// no existe...
		objresp.status = 404;
		objresp.message = 'API not found: "' + apiId + '" is not registered';
		res.errorMessage = objresp.message;
	} else { // existe la API
		// actualizo tokens
		users[owner].apis[apiId].readToken = uuidv4();
		users[owner].apis[apiId].writeToken = uuidv4();	
		try {
			// guardo fichero de usuarios
			await util.saveFile(usersFilePath, users);
			// logging tokens regenerados
			logger.info('Access tokens of API "' + apiId + '" has been regenerated');	
			// respuesta OK
			objresp.status = 200;
			objresp.message = 'API tokens regenerated';	
		} catch(err) {
			objresp.status = 500;
			objresp.message = 'Regenerate API tokens error: ' + err.message;
			res.errorMessage = objresp.message;	
		}
	}	
	// devuelvo respuesta (común a todos los casos)
	return res.status(objresp.status).json(objresp);
}


/** 
  * @swagger 
  * /apis/{apiId}/cleanCache:
  *   post: 
  *     summary: Clean the cache of a configured API
  *     security:
  *       - BasicAuth: []
  *     tags: 
  *       - api
  *     operationId: cleanCacheApi
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: Cache of the API cleaned
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */ 
async function cleanCacheApi(req, res, next) {
	// extraigo apiId
	const apiId = req.params.apiId;
	
	// compruebo si tiene permiso
	const owner = retrieveApiOwner(apiId);
	if (req.login !== 'root' && owner != null && owner !== req.login) {
		// ni es root, ni la API está por definir, ni es el dueño de la API
		const message = 'Forbidden';
		res.errorMessage = message;
		return res.status(403).json({
			status: 403,
			message
		});
	}
	
	// compruebo si existe la api
	if (apis[apiId] == null) {
		const message = 'API not found: "' + apiId + '" is not registered';
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}
	
	// existe, solicito al dataManager
	try {
		dataManager.cleanAPICache(apiId);
	} catch(err) {
		const message = `Clean cache error: ${err.message}`;
		res.errorMessage = message;
		return res.status(500).json({
			status: 500,
			message: message
		});
	}

	// la limpieza de la caché ha ido bien, devuelvo resultado	
	const objresp = { status: 200, message: `The cache of API "${apiId}" has been cleaned`};
	logger.info(objresp.message);
	return res.json(objresp);
}


/** 
  * @swagger 
  * /apis/{apiId}: 
  *   delete: 
  *     summary: Delete a configured API
  *     security:
  *       - BasicAuth: []
  *     tags: 
  *       - api
  *     operationId: deleteApi
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: API deleted
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function deleteApi(req, res, next) {
	// extraigo apiId
	const apiId = req.params.apiId;
	
	// compruebo si tiene permiso
	const owner = retrieveApiOwner(apiId);
	if (req.login !== 'root' && owner != null && owner !== req.login) {
		// ni es root, ni la API está por definir, ni es el dueño de la API
		const message = 'Forbidden';
		res.errorMessage = message;
		return res.status(403).json({
			status: 403,
			message
		});	
	}
	
	// compruebo si existe la api
	if (apis[apiId] == null) {
		const message = 'API not found: "' + apiId + '" is not registered';
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	} 
	
	try {
		await deleteAPI(apis[apiId], owner);
		const objresp = { status: 200, message: `API "${apiId}" has been deleted` };
		return res.json( objresp );
	} catch(err) {
		const message = 'API deletion error: ' + err.message;
		res.errorMessage = message;
		return res.status(500).json({
			status: 500,
			message
		});
	}
}



// FUNCIÓN PARA LISTAR LOS FICHEROS DE UN ENDPOINT
/** 
  * @swagger 
  * /apis/{apiId}/{endpoint}/files:
  *   get: 
  *     summary: List the files in a configured files endpoint
  *     security:
  *       - BasicAuth: []
  *       - BearerAuth: []
  *     tags: 
  *       - file
  *     operationId: listFiles
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         description: Identifier of the configured API
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *       - name: endpoint
  *         in: path
  *         required: true
  *         description: Identifier of the files endpoint
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: A list of file descriptions
  *         content:
  *           application/json:
  *             schema: 
  *               type: array
  *               items:
  *                 $ref: '#/components/schemas/FileResponse'
  *       '401':
  *         description: Unauthorized
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API or endpoint not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function listFiles(req, res, next) {
	// extraigo parámetros
	const apiId = req.params.apiId;
	const endpoint = req.params.endpoint;
	
	// compruebo si tiene permiso (si hay token hay que mirar si es válido)
	if (req.token != null) {
		const valido = validarTokenApi(req.token, apiId, false);
		if (!valido) {
			// sin autorización
			const message = 'Unauthorized. Your token is not valid';
			res.errorMessage = message;
			return res.status(401).json({ status: 401,message });
		}
	} else if (req.login !== 'root' && retrieveApiOwner(apiId) !== req.login) {
		// dic-26: como en getFile, ni es root ni es el dueño de la API
		const message = 'Forbidden';
		res.errorMessage = message;
		return res.status(403).json({ status: 403, message });
	}
	
	// compruebo que la api exista
	if (apis[apiId] == null) {
		const message = `API not found: "${apiId}" is not registered`;
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}
	
	// compruebo que exista el endpoint y que sea de tipo files
	const ep = apis[apiId].endpointsById[endpoint];
	if (ep == null || ep.type !== "files") {
		const message = `Files endpoint not found: "${endpoint}"`;
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}

	// en este punto hago la petición al duckdbManager
	try {
		const result = await duckdbManager.listFiles(apiId, endpoint);
		return res.status(200).json(result);
	} catch (error) {		
		return sendFailure(req, res, error, 'File listing error');
	}
}

// FUNCIÓN PARA RECUPERAR UN FICHERO
/** 
  * @swagger 
  * /apis/{apiId}/{endpoint}/files/{alias}:
  *   get: 
  *     summary: Retrieve a file in a configured files endpoint
  *     security:
  *       - BasicAuth: []
  *       - BearerAuth: []
  *     tags: 
  *       - file
  *     operationId: getFile
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         description: Identifier of the configured API
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *       - name: endpoint
  *         in: path
  *         required: true
  *         description: Identifier of the files endpoint
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *       - name: alias
  *         in: path
  *         required: true
  *         description: Alias used to identify the file and its DuckDB table
  *         schema:
  *           type: string
  *           pattern: '^[a-z][a-z0-9_]{0,62}$'
  *       - name: format
  *         in: query
  *         required: false
  *         description: Desired output format. If omitted, the dataset is exported using the format in which it was originally uploaded
  *         schema:
  *           type: string
  *           enum: [csv, json, parquet]
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: File content
  *         content:
  *             text/csv:
  *               schema:
  *                 type: string
  *                 format: binary
  *             application/json:
  *               schema: {}
  *       '400': 
  *         description: Invalid request or file alias
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '401':
  *         description: Unauthorized
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API, endpoint, or file not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function getFile(req, res, next) {
	// extraigo parámetros
	const apiId = req.params.apiId;
	const endpoint = req.params.endpoint;
	const alias = req.params.alias;
	const format = req.query.format;
	
	// compruebo si tiene permiso (si hay token hay que mirar si es válido)
	if (req.token != null) {
		const valido = validarTokenApi(req.token, apiId, false);
		if (!valido) {
			// sin autorización
			const message = 'Unauthorized. Your token is not valid';
			res.errorMessage = message;
			return res.status(401).json({ status: 401, message });
		}
	} else if (req.login !== 'root' && retrieveApiOwner(apiId) !== req.login) {
		// ni es root ni es el dueño de la API
		const message = 'Forbidden';
		res.errorMessage = message;
		return res.status(403).json({ status: 403, message });
	}
	
	// compruebo que la api exista
	if (apis[apiId] == null) {
		const message = `API not found: "${apiId}" is not registered`;
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}
	
	// compruebo que exista el endpoint y que sea de tipo files
	const ep = apis[apiId].endpointsById[endpoint];
	if (ep == null || ep.type !== "files") {
		const message = `Files endpoint not found: "${endpoint}"`;
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}
	
	let file;
	try {
		file = await duckdbManager.getFile(apiId, endpoint, alias, format);
		if (file == null) {
			const message = `File not found: "${alias}"`;
			res.errorMessage = message
			return res.status(404).json({
				status: 404,
				message
			});
		}
		// limpieza del fichero a descargar
		let cleanupStarted = false;
		const cleanup = () => {
			if (cleanupStarted)
		    	return;
			cleanupStarted = true;
			file.cleanup().catch(error => {
				logger.warn({ error, path: file.path }, "Could not remove exported temporary file");
			});	
		};
		res.once("finish", cleanup);
		res.once("close", cleanup);
		
		res.status(200);
		res.type(file.mediaType);
		res.setHeader(
			'Content-Disposition',
			`attachment; filename="${file.originalName}"`
		);
		res.setHeader('Content-Length', file.size);
		
		res.download(
            file.path,
            file.originalName,
            error => {
                if (error) {
                    cleanup();
                    if (!res.headersSent)
                        sendFailure(req, res, error, 'File download error');
                }
            }
        );
	} catch (error) {
		if (file != null)
            await file.cleanup().catch(() => undefined);
		return sendFailure(req, res, error, 'File download error');
	}
}


// FUNCIÓN PARA CREAR O ACTUALIZAR UN FICHERO
/** 
  * @swagger 
  * /apis/{apiId}/{endpoint}/files/{alias}:
  *   put: 
  *     summary: Create or replace a file in a configured files endpoint
  *     security:
  *       - BasicAuth: []
  *       - BearerAuth: []
  *     tags: 
  *       - file
  *     operationId: putFile
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         description: Identifier of the configured API
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *       - name: endpoint
  *         in: path
  *         required: true
  *         description: Identifier of the files endpoint
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *       - name: alias
  *         in: path
  *         required: true
  *         description: Alias used to identify the file and its DuckDB table
  *         schema:
  *           type: string
  *           pattern: '^[a-z][a-z0-9_]{0,62}$'
  *     requestBody:
  *       description: CSV, JSON, or parquet representation of the file to be imported and materialized as a DuckDB table. The uploaded representation is not preserved after a successful import
  *       required: true
  *       content:
  *         text/csv:
  *           schema:
  *             type: string
  *             format: binary
  *         application/json:
  *           schema:
  *             type: array
  *             minItems: 1
  *             items:
  *               type: object
  *               minProperties: 1
  *               additionalProperties: true
  *         application/vnd.apache.parquet:
  *           schema:
  *             type: string
  *             format: binary  
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: File replaced successfully
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '201': 
  *         description: File created successfully
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '400': 
  *         description: Invalid request or file alias
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '401':
  *         description: Unauthorized
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API or endpoint not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '415':
  *         description: Unsupported media type
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '422':
  *         description: The body is not a valid CSV or JSON representation
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'  
  */
async function putFile(req, res, next) {
	// extraigo parámetros
	const apiId = req.params.apiId;
	const endpoint = req.params.endpoint;
	const alias = req.params.alias;
	
	// compruebo si tiene permiso (si hay token hay que mirar si es válido)
	if (req.token != null) {
		const valido = validarTokenApi(req.token, apiId, true); // hace falta token de escritura
		if (!valido) {
			// sin autorización
			const message = 'Unauthorized. Your token is not valid';
			res.errorMessage = message;
			return res.status(401).json({ status: 401, message });
		}
	} else if (req.login !== 'root' && retrieveApiOwner(apiId) !== req.login) {
		// ni es root ni es el dueño de la API
		const message = 'Forbidden';
		res.errorMessage = message;
		return res.status(403).json({ status: 403, message });
	}
	
	// compruebo que la api exista
	if (apis[apiId] == null) {
		const message = `API not found: "${apiId}" is not registered`;
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}
	
	// compruebo que exista el endpoint y que sea de tipo files
	const ep = apis[apiId].endpointsById[endpoint];
	if (ep == null || ep.type !== "files") {
		const message = `Files endpoint not found: "${endpoint}"`;
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}
	
	// el alias me lo comprueba solo el validador :)

	// extraigo la representación del fichero según el tipo de contenido
	const mediaType = req.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
	let representation;
	switch (mediaType) {
		case "text/csv":
	    case "application/vnd.apache.parquet":
			if (!Buffer.isBuffer(req.body)) {		
				const format = mediaType === "text/csv"? "CSV" : "Parquet";	
				const message = `The ${format} body could not be read`;
				res.errorMessage = message;
				return res.status(400).json({
					status: 400,
					message
				});
			}
			representation = req.body;
			break;
		case "application/json":
			if (!isFileableJson(req.body)) {			
				const message = "JSON must be a non-empty array of objects";
				res.errorMessage = message;
				return res.status(422).json({
					status: 422,
					message
				});
			}
			representation = Buffer.from(JSON.stringify(req.body), "utf8");
			break;
		default:
			const message = `Unsupported media type: "${mediaType ?? "unspecified"}"`;
			res.errorMessage = message;
			return res.status(415).json({
				status: 415,
				message
			});
	}
	
	// dic-26: cuotas de ficheros del propietario (tamaño de la subida y espacio total)
	const fileQuotas = getUserQuotas(retrieveApiOwner(apiId));
	if (fileQuotas != null) {
		if (representation.length > fileQuotas.maxUploadBytes) {
			const message = `Quota exceeded: uploads are limited to ${fileQuotas.maxUploadBytes} bytes`;
			res.errorMessage = message;
			return res.status(413).json({ status: 413, message });
		}
		try {
			const used = await getOwnerUsedBytes(retrieveApiOwner(apiId), { apiId, endpoint, alias });
			if (used + representation.length > fileQuotas.maxFilesBytes) {
				const message = `Quota exceeded: the files of this user would take ${used + representation.length} bytes (limit ${fileQuotas.maxFilesBytes})`;
				res.errorMessage = message;
				return res.status(413).json({ status: 413, message });
			}
		} catch (error) {
			return sendFailure(req, res, error, 'File upload error');
		}
	}
	// en este punto hago la petición al duckdbManager
	try {
		const result = await duckdbManager.putFile(apiId, endpoint,	alias, representation, mediaType);
		const objresp = {
			status: result.created ? 201 : 200,
			message: result.created ? "File created" : "File replaced",
			file: result.file,
			location: `${config.prepath}/${config.apisPath}/${apiId}/${endpoint}/files/${alias}`,
			url: `${config.scheme}://${config.authority}${config.prepath}/${config.apisPath}/${apiId}/${endpoint}/files/${alias}`
		};
		// fue bien, borro la caché
		dataManager.cleanAPICache(apiId);
		// ajusto localización y mando respuesta
		res.location(objresp.location); 
		res.loc = objresp.location;
		return res.status(objresp.status).json(objresp);
	} catch (error) {		
		//console.error(error.stack);		
		if (error instanceof duckdbManager.InvalidFileContentError) {
			res.errorMessage = error.message;
			return res.status(422).json({
				status: 422,
				message: error.message
			});
		}
		return sendFailure(req, res, error, 'File upload error');
	}
}
function isFileableJson(value) {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.every(isNonEmptyJsonObject)
	);
}
function isNonEmptyJsonObject(value) {
	return (value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).length > 0);
}


// FUNCIÓN PARA BORRAR UN FICHERO
/** 
  * @swagger 
  * /apis/{apiId}/{endpoint}/files/{alias}:
  *   delete: 
  *     summary: Delete a file in a configured files endpoint
  *     security:
  *       - BasicAuth: []
  *       - BearerAuth: []
  *     tags: 
  *       - file
  *     operationId: deleteFile
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         description: Identifier of the configured API
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *       - name: endpoint
  *         in: path
  *         required: true
  *         description: Identifier of the files endpoint
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *       - name: alias
  *         in: path
  *         required: true
  *         description: Alias used to identify the file and its DuckDB table
  *         schema:
  *           type: string
  *           pattern: '^[a-z][a-z0-9_]{0,62}$'
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: File deleted
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '400': 
  *         description: Invalid request or file alias
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '401':
  *         description: Unauthorized
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API, endpoint, or file not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function deleteFile(req, res, next) {
	// extraigo parámetros
	const apiId = req.params.apiId;
	const endpoint = req.params.endpoint;
	const alias = req.params.alias;
	
	// compruebo si tiene permiso (si hay token hay que mirar si es válido)
	if (req.token != null) {
		const valido = validarTokenApi(req.token, apiId, true); // hace falta token de escritura
		if (!valido) {
			// sin autorización
			const message = 'Unauthorized. Your token is not valid';
			res.errorMessage = message;
			return res.status(401).json({ status: 401, message });
		}
	} else if (req.login !== 'root' && retrieveApiOwner(apiId) !== req.login) {
		// ni es root ni es el dueño de la API
		const message = 'Forbidden';
		res.errorMessage = message;
		return res.status(403).json({ status: 403, message });
	}
	
	// compruebo que la api exista
	if (apis[apiId] == null) {
		const message = `API not found: "${apiId}" is not registered`;
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}
	
	// compruebo que exista el endpoint y que sea de tipo files
	const ep = apis[apiId].endpointsById[endpoint];
	if (ep == null || ep.type !== "files") {
		const message = `Files endpoint not found: "${endpoint}"`;
		res.errorMessage = message;
		return res.status(404).json({
			status: 404,
			message
		});
	}
	
	try {
		const deletedFile = await duckdbManager.deleteFile(apiId, endpoint,	alias);
		if (deletedFile == null) {
			const message = `File not found: "${alias}"`;
			res.errorMessage = message;
			return res.status(404).json({
				status: 404,
				message
			});
		}
		// fue bien, borro la caché
		dataManager.cleanAPICache(apiId);
		return res.status(200).json({
			status: 200,
			message: "File deleted"
		});
	} catch (error) {
		return sendFailure(req, res, error, 'File deletion error');
	}
}



// FUNCIONES PARA DEVOLVER REPRESENTACIONES DE LOS RECURSOS SOLICITADOS
/** 
  * @swagger 
  * /apis/{apiId}/resource: 
  *   get: 
  *     summary: Get the data about a resource from a configured API
  *     security:
  *       - BasicAuth: []
  *       - BearerAuth: []
  *     tags: 
  *       - resource
  *     operationId: getResource
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *         description: The id of the API
  *       - name: id
  *         in: query
  *         required: true
  *         schema:
  *           type: string
  *         description: The id of a model element defined in the API
  *       - name: iri
  *         in: query
  *         required: true
  *         schema:
  *           type: string
  *           format: uri
  *         allowReserved: true # para que no se queje el validador
  *         description: The IRI of the resource
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: The data about a resource
  *         content:
  *           application/json:
  *             schema: 
  *               type: object
  *               description: The object schema is defined in the corresponding model element of the API  
  *       '400': 
  *         description: Invalid request
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '401': 
  *         description: Unauthorized
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '429': 
  *         description: Too Many Requests
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function getResource(req, res, next) {
	// extraigo parámetros de la URL
	const apiId = req.params.apiId;
	const id = req.query.id;
	const iri = req.query.iri;
	
	// pregenero objeto de respuesta
	const objresp = {};	
	
	// si hay token hay que mirar si es válido para lectura
	if (req.token != null) {
		const valido = validarTokenApi(req.token, apiId, false);
		if (!valido) {
			// sin autorización
			objresp.status = 401;
			objresp.message = 'Unauthorized. Your token is not valid';
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
	}
	
	// compruebo que la api exista
	if (apis[apiId] == null) {
		// no existe la api
		objresp.status = 404;
		objresp.message = 'API not found: "' + apiId + '" is not registered';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	} 
	
	// compruebo que exista el id correspondiente en el modelo de la configuración	
	const mel = apis[apiId].modelById[id];
	if (mel != null) {
		// compruebo que la iri esté bien formada
		try {
			// dic-26: validación estricta (new URL aceptaba ">", llaves y espacios)
			if (!util.isValidIri(iri, config.maxIriLength))
				throw new Error('Invalid IRI');
		} catch(error) {
			objresp.status = 400;
			objresp.message = 'Invalid request: the "iri" is not well-formatted. ' + error.message;
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
		
		// petición correcta, preparo objeto con la petición
		const obj = {
			api: apis[apiId], // meto la API completa
			id: id,
			iris: [ iri ] // incluyo en un array para resolverlo igual que getResources
		};
		
		try {
			// recupero datos
			const datos = await dataManager.getData(obj, {quuid: req.quuid, apiId});
			// incorporo consultas para el log
			res.numberOfQueries = datos.numberOfQueries;
			res.allQueries = datos.allQueries;			
			// si hay salida la devuelvo
			if (datos.data != null && datos.data.length == 1) 
				return res.json(datos.data[0]);
		} catch(error) {
			sendFailure(req, res, error, 'Extraction error');			
			return;
		}
	} else {
		// mel no encontrado => id incorrecto
		objresp.status = 400;
		objresp.message = 'Invalid request: the "id" does not exist in the API model';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	}
	
	// si llega aquí la petición es incorrecta (no debería llegar nunca)
	objresp.status = 400;
	objresp.message = 'Invalid request: include the "id" of an existing model element and the "iri" of the resource to retrieve';
	res.errorMessage = objresp.message;
	res.status(objresp.status).send(objresp);
	return;	
}


/** 
  * @swagger 
  * /apis/{apiId}/resources: 
  *   get: 
  *     summary: Get the data about a set of resources from a configured API
  *     security:
  *       - BasicAuth: []
  *       - BearerAuth: []
  *     tags: 
  *       - resource
  *     operationId: getResources
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *         description: The id of the API
  *       - name: id
  *         in: query
  *         required: true
  *         schema:
  *           type: string
  *         description: The id of a model element defined in the API
  *       - name: iris
  *         in: query
  *         required: true
  *         schema:
  *           type: array
  *           items:
  *             type: string
  *         allowReserved: true # para que no se queje el validador
  *         description: The IRIs of the resources (can be abbreviated if `nspref` is used)
  *       - name: ns
  *         in: query
  *         required: false
  *         schema:
  *           type: string
  *           format: uri
  *         allowReserved: true # para que no se queje el validador
  *         description: The namespace IRI of the prefix `nspref`
  *       - name: nspref
  *         in: query
  *         required: false
  *         schema:
  *           type: string
  *         description: The label of the prefix (can be used to abbreviate `iris`)
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: The data about the set of resources
  *         content:
  *           application/json:
  *             schema: 
  *               type: array
  *               items:
  *                 type: object
  *                 description: The object schema is defined in the corresponding model element of the API  
  *       '400': 
  *         description: Invalid request
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '401': 
  *         description: Unauthorized
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '429': 
  *         description: Too Many Requests
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function getResources(req, res, next) {
	// extraigo parámetros de la URL
	const apiId = req.params.apiId;
	const id = req.query.id;
	const iris = req.query.iris;
	
	// pregenero objeto de respuesta
	const objresp = {};
	
	// si hay token hay que mirar si es válido para lectura
	if (req.token != null) {
		const valido = validarTokenApi(req.token, apiId, false);
		if (!valido) {
			// sin autorización
			objresp.status = 401;
			objresp.message = 'Unauthorized. Your token is not valid';
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
	}
	
	// compruebo que la api exista
	if (apis[apiId] == null) {
		// no existe la api
		objresp.status = 404;
		objresp.message = 'API not found: "' + apiId + '" is not registered';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	}
		
	// compruebo que exista el id correspondiente en el modelo de la configuración
	const mel = apis[apiId].modelById[id];
	if (mel != null) {
		// el tipo es correcto, miro si hay namespace
		const ns = req.query.ns;
		const nspref = req.query.nspref;
		if (ns != null && nspref != null) {
			// hago las sustituciones que hagan falta
			const nsprefplus = nspref + ':';
			for (let i=0; i<iris.length; i++) {
				if (iris[i].startsWith( nsprefplus ))
					iris[i] = iris[i].replace( nsprefplus, ns );
			}
		}
		
		// compruebo que las iris estén bien formadas
		try {
			for (const iri of iris) {
				// dic-26: validación estricta
				if (!util.isValidIri(iri, config.maxIriLength))
					throw new Error('Invalid IRI');
			}
		} catch(error) {
			objresp.status = 400;
			objresp.message = 'Invalid request: some of the "iris" are not well-formatted. ' + error.message;
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}			
		
		// petición correcta, preparo objeto con la petición
		const obj = {
			api: apis[apiId], // meto la API completa
			id: id,
			iris: [...new Set(iris)] // quito posibles repeticiones
		};		

		try {
			// recupero datos
			const datos = await dataManager.getData(obj, {quuid: req.quuid, apiId});
			// incorporo consultas para el log
			res.numberOfQueries = datos.numberOfQueries;
			res.allQueries = datos.allQueries;			
			// si hay salida la devuelvo
			if (datos.data != null) 
				return res.json( datos.data );
		} catch(error) {
			sendFailure(req, res, error, 'Extraction error');
			return;
		}
	} else {
		// mel no encontrado => id incorrecto
		objresp.status = 400;
		objresp.message = 'Invalid request: the "id" does not exist in the API model';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	}
	
	// si llega aquí la petición es incorrecta (no debería llegar nunca)
	objresp.status = 400;
	objresp.message = 'Invalid request: include the "id" of an existing model element, a list of "iris" of the resource to retrieve, and optionally a namespace "ns" with prefix "nspref"';
	res.errorMessage = objresp.message;
	res.status(objresp.status).send(objresp);
	return;	
}


// FUNCIÓN PARA CREAR O REEMPLAZAR UN RECURSO
/** 
  * @swagger 
  * /apis/{apiId}/resource: 
  *   put: 
  *     summary: Create or replace a resource from a configured API
  *     security:
  *       - BasicAuth: []
  *       - BearerAuth: []
  *     tags: 
  *       - resource
  *     operationId: putResource
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *         description: The id of the API
  *       - name: id
  *         in: query
  *         required: true
  *         schema:
  *           type: string
  *         description: The id of a model element defined in the API
  *       - name: iri
  *         in: query
  *         required: true
  *         schema:
  *           type: string
  *           format: uri
  *         allowReserved: true # para que no se queje el validador
  *         description: The IRI of the resource
  *     requestBody:
  *       description: The data about the resource
  *       required: true
  *       content:
  *         application/json:
  *           schema: 
  *             type: object
  *             description: The object schema is defined in the corresponding model element of the API
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: Resource replaced
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '201': 
  *         description: Resource created
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '400': 
  *         description: Invalid request
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '401': 
  *         description: Unauthorized
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '429': 
  *         description: Too Many Requests
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function putResource(req, res, next) {
	// extraigo parámetros de la URL
	const apiId = req.params.apiId;
	const id = req.query.id;
	const iri = req.query.iri;
	
	// pregenero objeto de respuesta
	const objresp = {};
		
	// compruebo si tiene permiso (si hay token hay que mirar si es válido)
	if (req.token != null) {
		const valido = validarTokenApi(req.token, apiId, true); // hace falta token de escritura
		if (!valido) {
			// sin autorización
			objresp.status = 401;
			objresp.message = 'Unauthorized. Your token is not valid';
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
	} else if (req.login !== 'root' && retrieveApiOwner(apiId) !== req.login) {
		// ni es root ni es el dueño de la API
		objresp.status = 403;
		objresp.message = 'Forbidden';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	}
	
	// compruebo que la api exista
	if (apis[apiId] == null) {
		// no existe la api
		objresp.status = 404;
		objresp.message = 'API not found: "' + apiId + '" is not registered';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	}
	
	// compruebo que exista el id correspondiente en el modelo de la configuración	
	const mel = apis[apiId].modelById[id];
	if (mel != null) {		
		// obtengo el objeto del body y lo valido
		const objr = req.body;		
		try {
			modelValidator.validateResource(iri, objr, mel, apis[apiId], "root");
		} catch(error) {
			objresp.status = 400;
			objresp.message = 'Invalid request: ' + error.message;
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
		
		// ha pasado el validador, la actualización debería poder hacerse		
		try {
			// pido la actualización
			// oct-26: indico que no es cacheable
			const datos = await resourceUpdater.putResource(iri, objr, mel, apis[apiId],
				{quuid: req.quuid, apiId, nocache: true});
			// meto info de las triplas borradas/creadas y consultas
			res.numberOfQueries = datos.numberOfQueries;
			res.deletedTriples = datos.deletedTriples;
			res.insertedTriples = datos.insertedTriples;			
			// preparo la ruta y url para incluir en objresp
			const loc = req.url;
			const url = config.scheme + '://' + config.authority + loc;
			objresp.location = loc;
			objresp.url = url;	
			// ajusto también localización en la respuesta
			res.location(loc); 
			res.loc = loc;
			// pongo status, message y mando						
			if (datos.deletedTriples === 0) {
				objresp.status = 201;
				objresp.message = 'Resource created. #queries: ' + datos.numberOfQueries 
					+ '. #inserted triples: ' + datos.insertedTriples;
			}
			else {
				objresp.status = 200;
				objresp.message = 'Resource replaced. #queries: ' + datos.numberOfQueries 
					+ '. #deleted triples: ' + datos.deletedTriples 
					+ '. #inserted triples: ' + datos.insertedTriples;
			}			
			res.status(objresp.status).send(objresp);
			// 2021-02-02: vacío también la caché de consultas por si acaso
			// 2021-07-12: ya no, se vacía de manera más fina en resourceUpdater
			//dataManager.cleanCachedQueries(new Date().getTime());
			return;			
		} catch(err) {
			//console.error(err.stack);
			// compruebo si es error 429, en otro caso habrá que asumir que el error es del servidor
			sendFailure(req, res, err, 'Resource create or replace error');
			return;
		}
	} else {
		// mel no encontrado => id incorrecto
		objresp.status = 400;
		objresp.message = 'Invalid request: the "id" does not exist in the API model';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	}
	
	// si llega aquí la petición es incorrecta (no debería llegar nunca)
	objresp.status = 400;
	objresp.message = 'Invalid request: include the "id" of an existing model element, the "iri" of the resource to update or create, and the resource data in the body request';
	res.errorMessage = objresp.message;
	res.status(objresp.status).send(objresp);
	return;	
}


// FUNCIÓN PARA ACTUALIZAR UN RECURSO
/** 
  * @swagger 
  * /apis/{apiId}/resource: 
  *   patch: 
  *     summary: Update a resource from a configured API
  *     security:
  *       - BasicAuth: []
  *       - BearerAuth: []
  *     tags: 
  *       - resource
  *     operationId: patchResource
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *         description: The id of the API
  *       - name: id
  *         in: query
  *         required: true
  *         schema:
  *           type: string
  *         description: The id of a model element defined in the API
  *       - name: iri
  *         in: query
  *         required: true
  *         schema:
  *           type: string
  *           format: uri
  *         allowReserved: true # para que no se queje el validador
  *         description: The IRI of the resource
  *     requestBody:
  *       description: The data about the resource to be patched
  *       required: true
  *       content:
  *         application/json:
  *           schema: 
  *             type: array
  *             items:
  *               type: object
  *               additionalProperties: false
  *               properties:
  *                 op:
  *                   type: string
  *                   enum: [add, remove, replace]
  *                 path:
  *                   type: string
  *                   description: A JSON-Pointer value (RFC 6901)
  *                 value:
  *                   description: Required in add and replace operations
  *               required: [op, path]
  *             description: JSON Patch notation is used (RFC 6902). Supported operations are "add", "remove", "replace"
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: Resource updated
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '400': 
  *         description: Invalid request
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '401': 
  *         description: Unauthorized
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '429': 
  *         description: Too Many Requests
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function patchResource(req, res, next) {
	// extraigo parámetros de la URL
	const apiId = req.params.apiId;
	const id = req.query.id;
	const iri = req.query.iri;
	
	// pregenero objeto de respuesta
	const objresp = {};
	
	// compruebo si tiene permiso (si hay token hay que mirar si es válido)
	if (req.token != null) {
		const valido = validarTokenApi(req.token, apiId, true); // hace falta token de escritura
		if (!valido) {
			// sin autorización
			objresp.status = 401;
			objresp.message = 'Unauthorized. Your token is not valid';
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
	} else if (req.login !== 'root' && retrieveApiOwner(apiId) !== req.login) {
		// ni es root ni es el dueño de la API
		objresp.status = 403;
		objresp.message = 'Forbidden';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	}
	
	// compruebo que la api exista
	if (apis[apiId] == null) {
		// no existe la api
		objresp.status = 404;
		objresp.message = 'API not found: "' + apiId + '" is not registered';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	} 
	
	// compruebo que exista el id correspondiente en el modelo de la configuración	
	const mel = apis[apiId].modelById[id];
	if (mel != null) {
		// compruebo que la iri esté bien formada
		try {
			// dic-26: validación estricta (new URL aceptaba ">", llaves y espacios)
			if (!util.isValidIri(iri, config.maxIriLength))
				throw new Error('Invalid IRI');
		} catch(error) {
			objresp.status = 400;
			objresp.message = 'Invalid request: the "iri" is not well-formatted. ' + error.message;
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
		
		// obtengo el patch del body
		const patch = req.body;
		
		try {
			// pido la validación del patch
			modelValidator.validatePatch(patch, mel, apis[apiId]);
		} catch(err) {
			objresp.status = 400;
			objresp.message = 'Invalid request: ' + err.message;
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
				
		// ha pasado el validador, la actualización debería poder hacerse		
		try {
			// pido la actualización (puede fallar dependiendo de los valores de la representación)
			// oct-26: indico que no es cacheable
			const datos = await resourceUpdater.patchResource(iri, patch, mel, apis[apiId],
				{quuid: req.quuid, apiId, nocache: true});
			// meto info de las triplas borradas/creadas y consultas
			res.numberOfQueries = datos.numberOfQueries;
			res.deletedTriples = datos.deletedTriples;
			res.insertedTriples = datos.insertedTriples;
			// pongo status, message y mando
			objresp.status = 200;
			objresp.message = 'Resource updated. #queries: ' + datos.numberOfQueries 
				+ '. #deleted triples: ' + datos.deletedTriples 
				+ '. #inserted triples: ' + datos.insertedTriples;
			res.status(objresp.status).send(objresp);
			// 2021-02-02: vacío también la caché de consultas por si acaso
			// 2021-07-12: ya no, se vacía de manera más fina en resourceUpdater
			//dataManager.cleanCachedQueries(new Date().getTime());
			return;
		} catch(err) {
			// compruebo si es error 429, en otro caso habrá que asumir que el error es del servidor
			sendFailure(req, res, err, 'Resource update error');
			return;
		}
	} else {
		// mel no encontrado => id incorrecto
		objresp.status = 400;
		objresp.message = 'Invalid request: the "id" does not exist in the API model';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	}
	
	// si llega aquí la petición es incorrecta (no debería llegar nunca)
	objresp.status = 400;
	objresp.message = 'Invalid request: include the "id" of an existing model element, the "iri" of the resource to update or create, and the resource data in the body request';
	res.errorMessage = objresp.message;
	res.status(objresp.status).send(objresp);
	return;	
}



// FUNCIÓN PARA BORRAR UN RECURSO
/** 
  * @swagger 
  * /apis/{apiId}/resource: 
  *   delete: 
  *     summary: Delete a resource from a configured API
  *     security:
  *       - BasicAuth: []
  *       - BearerAuth: []
  *     tags: 
  *       - resource
  *     operationId: deleteResource
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *         description: The id of the API
  *       - name: id
  *         in: query
  *         required: true
  *         schema:
  *           type: string
  *         description: The id of a model element defined in the API
  *       - name: iri
  *         in: query
  *         required: true
  *         schema:
  *           type: string
  *           format: uri
  *         allowReserved: true # para que no se queje el validador
  *         description: The IRI of the resource
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: Resource deleted
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '400': 
  *         description: Invalid request
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '401': 
  *         description: Unauthorized
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '403': 
  *         description: Forbidden
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: Resource not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '429': 
  *         description: Too Many Requests
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function deleteResource(req, res, next) {
	// extraigo parámetros de la URL
	const apiId = req.params.apiId;
	const id = req.query.id;
	const iri = req.query.iri;
	
	// pregenero objeto de respuesta
	const objresp = {};
	
	// compruebo si tiene permiso (si hay token hay que mirar si es válido)
	if (req.token != null) {
		const valido = validarTokenApi(req.token, apiId, true); // hace falta token de escritura
		if (!valido) {
			// sin autorización
			objresp.status = 401;
			objresp.message = 'Unauthorized. Your token is not valid';
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
	} else if (req.login !== 'root' && retrieveApiOwner(apiId) !== req.login) {
		// ni es root ni es el dueño de la API
		objresp.status = 403;
		objresp.message = 'Forbidden';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	}
	
	// compruebo que la api exista
	if (apis[apiId] == null) {
		// no existe la api
		objresp.status = 404;
		objresp.message = 'API not found: "' + apiId + '" is not registered';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	} 
	
	// compruebo que exista el id correspondiente en el modelo de la configuración
	const mel = apis[apiId].modelById[id];
	if (mel != null) {
		// compruebo que la iri esté bien formada
		try {
			// dic-26: validación estricta (new URL aceptaba ">", llaves y espacios)
			if (!util.isValidIri(iri, config.maxIriLength))
				throw new Error('Invalid IRI');
		} catch(error) {
			objresp.status = 400;
			objresp.message = 'Invalid request: the "iri" is not well-formatted. ' + error.message;
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
		
		// pido el borrado
		try {
			// oct-26: indico que no es cacheable
			const datos = await resourceUpdater.deleteResource(iri, mel, apis[apiId],
				{quuid: req.quuid, apiId, nocache: true});
			res.numberOfQueries = datos.numberOfQueries;
			res.deletedTriples = datos.deletedTriples;
			objresp.status = 200;
			objresp.message = 'Resource deleted. #queries: ' + datos.numberOfQueries 
				+ '. #deleted triples: ' + datos.deletedTriples;
			res.status(objresp.status).send(objresp);
			// 2021-02-02: vacío también la caché de consultas por si acaso
			// 2021-07-12: ya no, se vacía de manera más fina en resourceUpdater
			//dataManager.cleanCachedQueries(new Date().getTime());
			return;			
		} catch(err) {
			// compruebo si es error 429, en otro caso habrá que asumir que el error es del servidor
			sendFailure(req, res, err, 'Resource delete error');
			return;
		}
	} else {
		// mel no encontrado => id incorrecto
		objresp.status = 400;
		objresp.message = 'Invalid request: the "id" does not exist in the API model';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	}
	
	// si llega aquí la petición es incorrecta (no debería llegar nunca)
	objresp.status = 400;
	objresp.message = 'Invalid request: include the "id" of an existing model element and the "iri" of the resource to delete';
	res.errorMessage = objresp.message;
	res.status(objresp.status).send(objresp);
	return;	
}



// FUNCIÓN PARA RESPONDER A UNA CONSULTA
/** 
  * @swagger 
  * /apis/{apiId}/query: 
  *   get: 
  *     summary: Send a parametrized query as configured in an API
  *     security:
  *       - BasicAuth: []
  *       - BearerAuth: []
  *     description: |
  *       This operation needs to reference a valid query template (parameter `id`) in the API. 
  *       Note that a query template may define parameters (and some MAY BE REQUIRED). These parameters 
  *       can be provided as query parameters in the URL
  *     tags: 
  *       - query
  *     operationId: answerQuery
  *     parameters:
  *       - name: apiId
  *         in: path
  *         required: true
  *         schema:
  *           type: string
  *           pattern: '^[A-Za-z0-9_-]{1,64}$'
  *         description: The id of the API
  *       - name: id
  *         in: query
  *         required: true
  *         schema:
  *           type: string
  *         description: The id of a query template element defined in the API
  *     responses:
  *       default:
  *         description: Error (any other status code)
  *         content:
  *           application/json:
  *             schema:
  *               $ref: '#/components/schemas/ApiResponse'
  *       '200': 
  *         description: The answer to the submitted parametrized query
  *         content:
  *           application/json:
  *             schema: 
  *               type: object  
  *               additionalProperties: false
  *               properties:
  *                 head:
  *                   type: object
  *                 results:
  *                   type: object
  *                 query:
  *                   type: string  
  *               required: [head, results, query]
  *               description: |
  *                 The query results, as defined in https://www.w3.org/TR/rdf-sparql-json-res/
  *                 The executed query is included in the returned object
  *       '400': 
  *         description: Invalid request
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '401': 
  *         description: Unauthorized
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '404': 
  *         description: API not found
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  *       '429': 
  *         description: Too Many Requests
  *         content:
  *           application/json:
  *             schema: 
  *               $ref: '#/components/schemas/ApiResponse'
  */
async function answerQuery(req, res, next) {
	// extraigo parámetros de la URL
	const apiId = req.params.apiId;
	const id = req.query.id;
		
	// pregenero objeto de respuesta
	const objresp = {};
	
	// si hay token hay que mirar si es válido para lectura
	if (req.token != null) {
		const valido = validarTokenApi(req.token, apiId, false);
		if (!valido) {
			// sin autorización
			objresp.status = 401;
			objresp.message = 'Unauthorized. Your token is not valid';
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
	}
	
	// compruebo que la api exista
	if (apis[apiId] == null) {
		// no existe la api
		objresp.status = 404;
		objresp.message = 'API not found: "' + apiId + '" is not registered';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	} 
	
	// recupero la plantilla de la consulta
	const qtemp = apis[apiId].qtempsById[id];
	if (qtemp != null) {	
		// preparo objeto auxiliar para la consulta
		const aux = {};
		// meto cada parámetro en el objeto auxiliar
		for (let i=0; i<qtemp.parameters.length; i++) {				
			const par = qtemp.parameters[i];
			// si existe el parámetro en la petición...
			if (req.query[par.label] != null)
				aux[par.label] = req.query[par.label];
		}
		// valido parámetros de la consulta (y hago conversiones de parámetros si hace falta)
		try {
			// dic-26: conversión y escapado según el tipo de endpoint de la plantilla
			const target = apis[apiId].endpointsById[qtemp.endpoint]?.type === 'files' ? 'files' : 'sparql';
			modelValidator.validateQuery(qtemp, aux, target);
		} catch(err) {
			objresp.status = 400;
			objresp.message = 'Invalid request: ' + err.message;
			res.errorMessage = objresp.message;
			res.status(objresp.status).send(objresp);
			return;
		}
		
		// obtengo endpoint
		//const endpoint = apis[apiId].endpointsById[qtemp.endpoint];
		try {
			// obtengo resultados de la consulta
			const datos = await dataManager.answerQuery(apis[apiId], qtemp, aux, {quuid: req.quuid, apiId});
		
			// si hay salida la devuelvo
			if (datos != null) {
				res.type('json');
				res.cached = datos.cached;
				res.send( datos.data );
				return;
			}
			else { // 2024-6-12: si no devuelve datos hay un problema
				// console.warn("NO HAY DATOS, NI SIQUIERA LA CONSULTA");
				objresp.status = 500;
				objresp.message = 'There was a problem with the endpoint. The response was empty. Please try again';
				res.errorMessage = objresp.message;
				res.status(objresp.status).send(objresp);
			}
		} catch(error) {		
			return sendFailure(req, res, error, 'Query error');
		}
	} else {
		// qtemp no encontrado => id incorrecto
		objresp.status = 400;
		objresp.message = 'Invalid request: the "id" does not exist in the API queryTemplates';
		res.errorMessage = objresp.message;
		res.status(objresp.status).send(objresp);
		return;
	}
	
	// si llega aquí la petición es incorrecta (no llegará nunca)
	objresp.status = 400;
	objresp.message = 'Invalid request: include the "id" of an existing query template with the required "parameters"';
	res.errorMessage = objresp.message;
	res.status(objresp.status).send(objresp);
	return;	
}



module.exports = {
	init,
	authenticateBasic,
	patchUserQuotas,
	
	getIndex,
	
	retrieveUser,	
	getUsers,
	getUser,
	postUser,
	activateUser,
	putUser,
	deleteUser,

	getApis,
	getApi,
	putApi,
	regenerateTokens,
	cleanCacheApi,
	deleteApi,
	
	listFiles,
	getFile,
	putFile,
	deleteFile,
	
	getResource,
	getResources,
	putResource,
	patchResource,
	deleteResource,
	
	answerQuery
}