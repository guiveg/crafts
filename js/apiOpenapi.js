// dic-26 (fase 2): especificación OpenAPI de una API concreta, generada desde su configuración
// Se sirve en GET /apis/{apiId}/openapi.json. Cada plantilla de consulta es una operación con sus
// parámetros y restricciones, y cada elemento del modelo tiene sus operaciones de lectura (y de
// escritura si se puede escribir). Usa las rutas con el identificador en el camino
// (/query/{queryId}, /resource/{elementId}, /resources/{elementId}), equivalentes a las de ?id=
const config = require('./config');

const PARAMETER_SCHEMAS = {
	iri: { type: 'string', description: 'IRI' },
	string: { type: 'string' },
	number: { type: 'number' },
	integer: { type: 'integer' },
	boolean: { type: 'boolean' }
};
const COLUMN_SCHEMAS = {
	'xsd:string': { type: 'string' },
	'xsd:date': { type: 'string', format: 'date' },
	'xsd:dateTime': { type: 'string', format: 'date-time' },
	'xsd:integer': { type: 'integer' },
	'xsd:decimal': { type: 'number' },
	'xsd:boolean': { type: 'boolean' },
	iri: { type: 'string', description: 'IRI' },
	wkt: { type: 'string', description: 'WKT geometry' },
	json: { description: 'JSON value (object, array, text, number or boolean)' }
};

const ERROR = { $ref: '#/components/responses/Error' };
const errors = codes => Object.fromEntries(codes.map(code => [String(code), ERROR]));

function parameterOf(par) {
	const isList = par.type.endsWith('[]');
	const base = { ...PARAMETER_SCHEMAS[par.type.replace('[]', '')] };
	if (par.min != null)
		base.minimum = par.min;
	if (par.max != null)
		base.maximum = par.max;
	if (par.enum != null)
		base.enum = par.enum;
	if (par.pattern != null)
		base.pattern = par.pattern;
	let schema = base;
	if (isList) {
		schema = { type: 'array', items: base, minItems: 1 };
		if (par.maxItems != null)
			schema.maxItems = par.maxItems;
	}
	if (par.default !== undefined)
		schema.default = par.default;
	const out = {
		name: par.label,
		in: 'query',
		required: par.optional !== true && par.default === undefined,
		schema
	};
	if (isList) {
		out.style = 'form';
		out.explode = true;
	}
	if (par.description != null)
		out.description = par.description;
	return out;
}

// variables de la respuesta de una plantilla (formato de resultados SPARQL en JSON)
function queryResponseSchema(qtemp) {
	const variables = (qtemp.variables ?? []).map(v => v.label);
	const binding = { type: 'object', properties: { type: { type: 'string' }, value: { type: 'string' }, datatype: { type: 'string' }, 'xml:lang': { type: 'string' } } };
	return {
		type: 'object',
		properties: {
			head: { type: 'object', properties: { vars: { type: 'array', items: { type: 'string', ...(variables.length > 0 ? { enum: variables } : {}) } } } },
			results: { type: 'object', properties: { bindings: { type: 'array', items: {
				type: 'object',
				...(variables.length > 0 ? { properties: Object.fromEntries(variables.map(v => [v, binding])) } : {}),
				additionalProperties: binding
			} } } },
			query: { type: 'string', description: 'The query that was run' }
		},
		required: ['head', 'results', 'query']
	};
}

// esquema de un elemento del modelo (los valores de las propiedades SPARQL dependen de los datos,
// así que sólo se describen; las salidas de los extractores tienen tipo)
function elementSchema(mel) {
	const properties = { iri: { type: 'string', description: 'IRI' } };
	const describe = (item, what) => {
		const parts = [what];
		if (item.propiri != null)
			parts.push(`<${item.propiri}>`);
		if (item.datatype != null)
			parts.push(item.datatype);
		if (item.targetId != null)
			parts.push(`resources of ${item.targetId}${item.embed ? ' (embedded)' : ''}`);
		return { description: parts.join(', ') };
	};
	const rowIri = spec => spec == null ? {} : { iri: { type: 'string', description: 'IRI of the row (rowIri)' } };
	for (const prop of mel.props ?? []) {
		if (prop.writeonly)
			continue;
		// dic-26: filas de nodos en blanco (sólo lectura)
		if (prop.rows != null) {
			properties[prop.label] = { type: 'array', description: `Rows of the blank nodes of <${prop.propiri ?? prop.propexpr}> (read-only)`,
				items: { type: 'object', properties: { ...rowIri(prop.rowIri), ...Object.fromEntries(prop.rows.map(field => [field.label, describe(field, 'Field')])) } } };
			continue;
		}
		properties[prop.label] = describe(prop, prop.proptype === 'object' ? 'Object property' : 'Datatype property');
	}
	for (const join of mel.joins ?? [])
		properties[join.label] = describe(join, `Join with ${join.endpoint}`);
	for (const ext of mel.extractors ?? []) {
		const outputs = Object.fromEntries((ext.output ?? []).map(o => [o.as ?? o.label, o.column == null
			? { description: `Label "${o.label}" of ${ext.source?.element} (endpoint ${ext.source?.endpoint})` }
			: { ...(COLUMN_SCHEMAS[o.datatype] ?? {}) }]));
		if (ext.container != null)
			properties[ext.container] = { type: 'object', properties: { ...rowIri(ext.rowIri), ...outputs }, description: `From the ${ext.source?.endpoint} endpoint` };
		else
			Object.assign(properties, outputs);
	}
	// dic-26: la procedencia (con ?provenance=true), al final
	properties._provenance = { type: 'object', description: 'With ?provenance=true: label -> its sources (endpoint, type, file and updatedAt, property or path, other API...)',
		additionalProperties: { type: 'array', items: { type: 'object' } } };
	const schema = { type: 'object', properties, required: ['iri'], additionalProperties: true };
	if (mel.source != null)
		schema.description = `Resources of ${mel.source.element} (endpoint ${mel.source.endpoint}), with the labels of that element`;
	for (const tgt of mel.targets ?? []) {
		const description = `Resources of ${tgt.targetId}${tgt.embed ? ' (embedded)' : ''}`;
		if (tgt.container == null)
			properties[tgt.label] = { description };
		else {
			properties[tgt.container] ??= { type: 'object', properties: {} };
			properties[tgt.container].properties ??= {};
			properties[tgt.container].properties[tgt.label] = { description };
		}
	}
	return schema;
}

// declaración del fichero en el que se escribe un elemento con "write"
function fileDeclarationOf(conf, mel) {
	const source = mel.extractors?.[0]?.source;
	return conf.endpoints.find(ep => ep.id === source?.endpoint)?.files?.find(f => f.alias === source?.file) ?? null;
}

function buildSpec(api) {
	const conf = api.config;
	const paths = {};
	const schemas = {};
	const security = [{ BearerAuth: [] }, { BasicAuth: [] }];
	const maxIris = Math.min(config.maxIrisPerRequest, conf.options?.maxIris ?? Infinity);
	const canWrite = conf.endpoints.some(ep => ep.sparqlUpdate != null);

	// plantillas de consulta
	for (const qtemp of conf.queryTemplates ?? []) {
		// dic-26: format=csv, ndjson y parquet (éste, sólo sobre ficheros); si la plantilla tiene un parámetro
		// "format", es suyo y el formato se pide con Accept
		const files = qtemp.calls == null && conf.endpoints.find(ep => ep.id === qtemp.endpoint)?.type === 'files';
		const formats = ['json', 'csv', 'ndjson', ...(files ? ['parquet'] : [])];
		const ownFormat = (qtemp.parameters ?? []).some(par => par.label === 'format');
		const formatParam = { name: 'format', in: 'query', schema: { type: 'string', enum: formats },
			description: `Format of the results (json by default, or with Accept)${files ? '; csv, ndjson and parquet are sent as a stream, with the columns of the query' : ''}` };
		const content = { 'application/json': { schema: queryResponseSchema(qtemp) }, 'application/sparql-results+json': { schema: queryResponseSchema(qtemp) },
			'text/csv': { schema: { type: 'string' } }, 'application/x-ndjson': { schema: { type: 'string' } } };
		if (files)
			content['application/vnd.apache.parquet'] = { schema: { type: 'string', format: 'binary' } };
		paths[`/query/${qtemp.id}`] = { get: {
			operationId: `query_${qtemp.id}`,
			tags: ['queries'],
			summary: qtemp.description ?? `Query ${qtemp.id}`,
			security,
			parameters: [...(qtemp.parameters ?? []).map(parameterOf), ...(ownFormat ? [] : [formatParam])],
			responses: { 200: { description: 'Query results (SPARQL 1.1 JSON results format; application/sparql-results+json if the request asks for it; CSV, NDJSON or Parquet with format)',
				content }, ...errors([400, 401, 403, 404, 502]) }
		} };
	}

	// elementos del modelo
	const iriParameter = { name: 'iri', in: 'query', required: true, schema: { type: 'string', description: 'IRI' }, description: 'IRI of the resource' };
	// dic-26: JSON-LD de los recursos, en las APIs con "jsonld"
	const hasJsonld = conf.jsonld != null;
	const formatParameter = { name: 'format', in: 'query', schema: { type: 'string', enum: ['json', 'jsonld', 'ttl', 'nt'] },
		description: '"jsonld", "ttl" or "nt" for JSON-LD, Turtle or N-Triples (as with "Accept: application/ld+json", "text/turtle" or "application/n-triples"); "json" for JSON whatever the Accept header' };
	// dic-26: la procedencia de cada etiqueta (sólo en JSON)
	const provenanceParameter = { name: 'provenance', in: 'query', schema: { type: 'boolean' },
		description: 'With true, the resource (and each embedded one) has "_provenance": the sources of each of its labels. Only in JSON' };
	const readParameters = hasJsonld ? [formatParameter, provenanceParameter] : [provenanceParameter];
	const ldContent = (mel, description) => hasJsonld ? {
		'application/ld+json': { schema: { type: 'object', description: `${description} as JSON-LD, with the context ${require('./jsonld').contextUrl(conf.apiId, mel.id)}` } },
		'text/turtle': { schema: { type: 'string', description: `${description} in Turtle (the same triples as the JSON-LD)` } },
		'application/n-triples': { schema: { type: 'string', description: `${description} in N-Triples (the same triples as the JSON-LD)` } }
	} : {};
	for (const mel of conf.model ?? []) {
		schemas[mel.id] = elementSchema(mel);
		const ref = { $ref: `#/components/schemas/${mel.id}` };
		const resource = {
			get: {
				operationId: `get_${mel.id}`, tags: ['resources'], summary: `Get a resource of ${mel.id}`, security,
				parameters: [iriParameter, ...readParameters],
				responses: { 200: { description: 'The resource', content: { 'application/json': { schema: ref }, ...ldContent(mel, 'The resource') } },
					...errors([400, 401, 403, 404, ...(hasJsonld ? [] : [406]), 502]) }
			}
		};
		const done = { description: 'Done', content: { 'application/json': { schema: { $ref: '#/components/schemas/Message' } } } };
		// dic-26 (fase 5): elementos escritos en un fichero ("write"), con sus operaciones
		if (mel.write != null) {
			const ops = new Set(mel.write.operations ?? ['create', 'replace', 'update', 'delete']);
			const body = { required: true, content: { 'application/json': { schema: ref } } };
			const limits = [...(mel.write.rateLimit != null ? [429] : []), ...(mel.write.maxBodyBytes != null ? [413] : [])];
			const decl = fileDeclarationOf(conf, mel);
			const serverKey = decl != null && decl.primaryKey.every(col => decl.generated?.[col] != null);
			// dic-26 (fase 5, paso 2): quién puede cada operación, si hay reglas
			const who = op => {
				const rule = mel.write.rules?.[op] ?? (op === 'replace' ? mel.write.rules?.update : null);
				if (mel.write.rules == null)
					return 'Only the owner of the API, root and the write token of the API.';
				return rule == null
					? 'Only the owner of the API, root and the write token of the API.'
					: `Allowed to: ${rule.join(', ')} (with a user token, a JWT in "Authorization: Bearer"), and always to the owner of the API, root and its write token.`;
			};
			const ifMatch = { name: 'If-Match', in: 'header', schema: { type: 'string' }, description: 'Only if the resource exists and has one of these ETags (from GET), or with "*" if it exists; 412 if not' };
			if (ops.has('create') && serverKey)
				resource.post = { operationId: `post_${mel.id}`, tags: ['resources'], summary: `Create a resource of ${mel.id} (its IRI is set by the server)`, description: who('create'), security,
					requestBody: body, responses: { 200: { ...done, description: 'It already existed' }, 201: { ...done, description: 'Created (the IRI is in "iri" and Location)' },
						...errors([400, 401, 403, 405, 409, 507, ...limits]) } };
			if (ops.has('replace') || (ops.has('create') && !serverKey))
				resource.put = { operationId: `put_${mel.id}`, tags: ['resources'], summary: `Create or replace a resource of ${mel.id}`, description: who('replace'), security,
					parameters: [iriParameter, { name: 'If-None-Match', in: 'header', schema: { type: 'string', enum: ['*'] }, description: 'Only create it' }, ifMatch],
					requestBody: body, responses: { 200: done, 201: done, ...errors([400, 401, 403, 405, 409, 412, 507, ...limits]) } };
			if (ops.has('update'))
				resource.patch = { operationId: `patch_${mel.id}`, tags: ['resources'], summary: `Update a resource of ${mel.id} (JSON Patch)`, description: who('update'), security,
					parameters: [iriParameter, ifMatch],
					requestBody: { required: true, content: { 'application/json-patch+json': { schema: { type: 'array', items: { type: 'object' } } } } },
					responses: { 200: done, ...errors([400, 401, 403, 404, 405, 412, ...limits]) } };
			if (ops.has('delete'))
				resource.delete = { operationId: `delete_${mel.id}`, tags: ['resources'], summary: `Delete a resource of ${mel.id}`, description: who('delete'), security,
					parameters: [iriParameter, ifMatch], responses: { 200: done, ...errors([400, 401, 403, 404, 405, 412, ...limits]) } };
		}
		else if (canWrite && mel.writable !== false && mel.source == null) {
			const body = { required: true, content: { 'application/json': { schema: ref } } };
			const ifMatch = { name: 'If-Match', in: 'header', schema: { type: 'string' }, description: 'Only if the resource exists and has one of these ETags (from GET), or with "*" if it exists; 412 if not' };
			resource.put = { operationId: `put_${mel.id}`, tags: ['resources'], summary: `Create or replace a resource of ${mel.id}`, security,
				parameters: [iriParameter, ifMatch], requestBody: body, responses: { 200: done, 201: done, ...errors([400, 401, 403, 404, 412, 502]) } };
			resource.patch = { operationId: `patch_${mel.id}`, tags: ['resources'], summary: `Update a resource of ${mel.id} (JSON Patch)`, security,
				parameters: [iriParameter, ifMatch],
				requestBody: { required: true, content: { 'application/json-patch+json': { schema: { type: 'array', items: { type: 'object' } } } } },
				responses: { 200: done, ...errors([400, 401, 403, 404, 412, 502]) } };
			resource.delete = { operationId: `delete_${mel.id}`, tags: ['resources'], summary: `Delete a resource of ${mel.id}`, security,
				parameters: [iriParameter, ifMatch], responses: { 200: done, ...errors([400, 401, 403, 404, 412, 502]) } };
		}
		paths[`/resource/${mel.id}`] = resource;
		paths[`/resources/${mel.id}`] = { get: {
			operationId: `list_${mel.id}`, tags: ['resources'], summary: `Get several resources of ${mel.id}`, security,
			parameters: [
				{ name: 'iris', in: 'query', required: true, style: 'form', explode: true,
					schema: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: maxIris }, description: `IRIs of the resources (max. ${maxIris} distinct)` },
				{ name: 'ns', in: 'query', schema: { type: 'string' }, description: 'Namespace that replaces the prefix "nspref:" in the IRIs' },
				{ name: 'nspref', in: 'query', schema: { type: 'string' }, description: 'Prefix used in the IRIs' },
				...readParameters
			],
			responses: { 200: { description: 'The resources', content: { 'application/json': { schema: { type: 'array', items: ref } },
				...ldContent(mel, 'The resources') } }, ...errors([400, 401, 403, 404, ...(hasJsonld ? [] : [406]), 502]) }
		} };
	}

	// ficheros
	for (const ep of conf.endpoints.filter(e => e.type === 'files')) {
		const aliases = (ep.files ?? []).map(f => f.alias);
		const alias = { name: 'alias', in: 'path', required: true, schema: { type: 'string', ...(aliases.length > 0 ? { enum: aliases } : {}) } };
		const fileSecurity = security;
		paths[`/${ep.id}/files`] = { get: { operationId: `files_${ep.id}`, tags: ['files'], summary: `List the files of ${ep.id}`, security: fileSecurity,
			responses: { 200: { description: 'The files', content: { 'application/json': { schema: { type: 'array', items: { type: 'object' } } } } }, ...errors([401, 403, 404]) } } };
		paths[`/${ep.id}/files/{alias}`] = {
			parameters: [alias],
			get: { operationId: `download_${ep.id}`, tags: ['files'], summary: 'Download a file', security: fileSecurity,
				parameters: [{ name: 'format', in: 'query', schema: { type: 'string', enum: ['csv', 'json', 'parquet'] } }],
				responses: { 200: { description: 'The file', content: { 'text/csv': {}, 'application/json': {}, 'application/vnd.apache.parquet': {} } }, ...errors([401, 403, 404]) } },
			put: { operationId: `upload_${ep.id}`, tags: ['files'], summary: 'Upload or replace a file', security: fileSecurity,
				requestBody: { required: true, content: { 'text/csv': {}, 'application/json': {}, 'application/vnd.apache.parquet': {} } },
				responses: { 200: { description: 'Replaced' }, 201: { description: 'Created' }, ...errors([400, 401, 403, 404, 413, 422]) } },
			delete: { operationId: `delete_${ep.id}`, tags: ['files'], summary: 'Delete a file', security: fileSecurity,
				responses: { 200: { description: 'Deleted' }, ...errors([401, 403, 404]) } }
		};
		// dic-26 (fase 5): filas de los ficheros escribibles
		if ((ep.files ?? []).some(f => f.writable === true))
			paths[`/${ep.id}/files/{alias}`].patch = { operationId: `rows_${ep.id}`, tags: ['files'],
				summary: `Insert, replace or delete rows of a writable file (${ep.files.filter(f => f.writable === true).map(f => f.alias).join(', ')})`,
				security: fileSecurity,
				parameters: [{ name: 'If-Match', in: 'header', schema: { type: 'string' }, description: 'ETag of the file' }],
				requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: {
					upsert: { type: 'array', items: { type: 'object' } }, delete: { type: 'array', items: { type: 'object' } } } } } } },
				responses: { 200: { description: 'Rows written' }, ...errors([400, 401, 403, 404, 405, 409, 412, 507]) } };
	}

	return {
		openapi: '3.0.3',
		info: {
			title: `CRAFTS API ${conf.apiId}`,
			version: String(conf.versionCode ?? 1),
			description: conf.description ?? `Operations of the CRAFTS API "${conf.apiId}", generated from its configuration.`
		},
		// ruta absoluta de la API (con el prepath del proxy): la especificación se usa en
		// /apis/{apiId}/openapi.json y en /apis/{apiId}/docs/, y una relativa dependería de dónde se lee
		servers: [{ url: `${config.prepath ?? ''}/apis/${conf.apiId}` }],
		tags: [{ name: 'queries' }, { name: 'resources' }, { name: 'files' }].filter(tag =>
			Object.values(paths).some(item => Object.values(item).some(op => op.tags?.includes(tag.name)))),
		paths,
		components: {
			schemas: {
				...schemas,
				Message: { type: 'object', properties: { status: { type: 'integer' }, message: { type: 'string' } } }
			},
			responses: {
				Error: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Message' } } } }
			},
			securitySchemes: {
				BearerAuth: { type: 'http', scheme: 'bearer', description: 'Read or write token of the API' },
				BasicAuth: { type: 'http', scheme: 'basic', description: 'CRAFTS user' }
			}
		}
	};
}

// rutas con el identificador en el camino -> rutas con ?id=
// /apis/a/query/q?x=1 -> /apis/a/query?id=q&x=1 (también resource/{el} y resources/{el})
const ALIAS = /^\/apis\/([A-Za-z0-9_-]{1,64})\/(query|resource|resources)\/([^/?]+)(\?.*)?$/;
function rewriteAliases(req, res, next) {
	const match = ALIAS.exec(req.url);
	if (match != null) {
		const [, apiId, kind, id, search] = match;
		const params = new URLSearchParams(search ?? '');
		params.delete('id');
		let decoded;
		try {
			decoded = decodeURIComponent(id);
		} catch {
			decoded = id;
		}
		const rest = params.toString();
		req.url = `/apis/${apiId}/${kind}?id=${encodeURIComponent(decoded)}${rest ? '&' + rest : ''}`;
		// el validador de OpenAPI busca la operación con originalUrl
		req.originalUrl = req.url;
	}
	next();
}

// copia de una especificación para swagger-ui-express, que la mete en swagger-ui-init.js con
// String.replace: en la cadena de reemplazo "$`", "$'" y "$&" insertan trozos de la plantilla, y una
// descripción con "$`" (p. ej. un patrón entre comillas invertidas) rompería el JavaScript. Con cada
// "$" doblado, el replace deja el texto original
function swaggerSafe(value) {
	if (typeof value === 'string')
		return value.split('$').join('$$');
	if (Array.isArray(value))
		return value.map(swaggerSafe);
	if (value != null && typeof value === 'object')
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [swaggerSafe(k), swaggerSafe(v)]));
	return value;
}

module.exports = { buildSpec, rewriteAliases, swaggerSafe };
