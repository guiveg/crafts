// Rutas de recursos: /apis/{apiId}/resource y /apis/{apiId}/resources
const crypto = require('node:crypto');
const express = require('express');

const config = require('../config');
const util = require('../util');
const dataManager = require('../dataManager');
const telemetry = require('../telemetry');
const resourceUpdater = require('../resourceUpdater');
const fileResources = require('../fileResources');
const duckdbManager = require('../duckdbManager');
const lastModified = require('../lastModified');
const fileWriter = require('../fileWriter');
const modelValidator = require('../modelValidator');
const { HttpError, route } = require('../http/errors');
const access = require('../http/access');
const writeAuth = require('../writeAuth');
const sparqlResources = require('../sparqlResources');
const jsonld = require('../jsonld');
const rdf = require('../rdf');
const provenance = require('../provenance');

const router = express.Router();

// triplas borradas e insertadas, para el registro (las consultas y la caché las cuenta la telemetría)
function noteTriples(res, datos) {
	res.locals.triples = { inserted: datos.insertedTriples, deleted: datos.deletedTriples };
}
// dic-26: datos de la petición para las capas de datos (con sus contadores; depth viene de otro
// CRAFTS que compone esta API, en la cabecera X-Crafts-Depth)
const qinfo = req => telemetry.qinfoOf(req);

// dic-26 (fase 2): elementos del modelo de sólo lectura (writable: false, o delegados en otra API)
// dic-26 (fase 5): los elementos con "write" se escriben en ficheros (fileResources.js)
const requireWritable = (req, res, next) => {
	if (fileResources.isFileWritable(res.locals.mel))
		return next();
	if (res.locals.mel.writable === false || dataManager.getExtendedMel(res.locals.api, res.locals.mel).source != null) {
		res.errorMessage = `The model element "${res.locals.mel.id}" is read-only`;
		return res.status(405).json({ status: 405, message: res.errorMessage });
	}
	next();
};
const writeInfo = req => telemetry.qinfoOf(req, { nocache: true });

// dic-26 (fase 5): escritura en ficheros: límite por IP del elemento, errores de la petición y limpieza de cachés
// dic-26 (fase 5, paso 2): con reglas, quién escribe (writeAuth.identify) se pasa a la operación, que las aplica
async function fileWrite(req, res, operation) {
	const { api, mel } = res.locals;
	try {
		let identity = null;
		if (writeAuth.hasRules(mel)) {
			try {
				identity = await writeAuth.identify(req, api, mel);
			} catch (error) {
				throw new HttpError(error.status ?? 401, error.message);
			}
		}
		// el límite de escrituras es para todos menos el dueño y root (con su usuario)
		if (req.login == null)
			fileResources.checkRateLimit(mel, api.config.apiId, req.ip, identity?.user?.subject);
		const result = await operation(identity);
		// cambian los datos de la API y de las que comparten su almacenamiento (y su Last-Modified)
		const { endpoint } = fileResources.mappingOf(api, mel);
		const sharing = duckdbManager.apisSharing(api.config.apiId, endpoint);
		for (const id of new Set([api.config.apiId, ...sharing]))
			dataManager.cleanAPICache(id);
		lastModified.invalidate(api.config.apiId, ...sharing);
		return result;
	} catch (error) {
		if (error instanceof fileWriter.WriteError || error instanceof duckdbManager.RowWriteError) {
			if (error.retryAfter != null)
				res.set('Retry-After', String(error.retryAfter));
			throw new HttpError(error.status, (error.status === 400 ? 'Invalid request: ' : '') + error.message);
		}
		throw error;
	}
}
// dic-26 (fase 5, paso 3): escritura con "write" en un elemento SPARQL: quién escribe y límite de escrituras
// (las reglas, el dueño y las fechas las aplica sparqlResources dentro del bloqueo del recurso)
async function sparqlWrite(req, res, operation) {
	const { api, mel } = res.locals;
	let identity = null;
	if (writeAuth.hasRules(mel)) {
		try {
			identity = await writeAuth.identify(req, api, mel);
		} catch (error) {
			throw new HttpError(error.status ?? 401, error.message);
		}
	}
	if (req.login == null) {
		try {
			fileResources.checkRateLimit(mel, api.config.apiId, req.ip, identity?.user?.subject);
		} catch (error) {
			if (error.retryAfter != null)
				res.set('Retry-After', String(error.retryAfter));
			throw new HttpError(error.status ?? 429, error.message);
		}
	}
	return operation(identity);
}
// dic-26: ETag de un recurso y If-Match en sus escrituras. La ETag es fuerte, un hash del JSON del recurso (de su
// forma canónica), igual para todos los que lo leen; en JSON-LD, Turtle y N-Triples lleva además el formato, pues
// cada representación tiene la suya ("…-ld", "…-ttl", "…-nt"). Un PUT, PATCH o DELETE con If-Match sólo se hace si
// el recurso existe y su ETag es una de las dadas (de cualquiera de sus representaciones), o con "*", si existe;
// si no, 412 con la ETag actual. Se comprueba dentro del bloqueo del recurso y tras las reglas de escritura, con
// el recurso leído de sus fuentes (sin caché), y la respuesta de una escritura con If-Match lleva la ETag nueva.
// Las lecturas condicionales (If-None-Match y 304) las resuelve Express con estas mismas ETag
const ETAG_SUFFIX = { json: '', jsonld: '-ld', ttl: '-ttl', nt: '-nt' };
const resourceHash = obj => crypto.createHash('sha256').update(fileWriter.canonicalJson(obj)).digest('base64url').slice(0, 22);
// (con ?provenance=true, "…-prov": la ETag del recurso, el mismo hash, y otra representación)
const etagOf = (obj, format = 'json', prov = false) => `"${resourceHash(obj)}${ETAG_SUFFIX[format] ?? ''}${prov ? '-prov' : ''}"`;
const existsResource = obj => obj != null && Object.keys(obj).some(k => k !== 'iri');
// If-Match: "*" o los hashes de las ETag fuertes de la lista (las débiles, W/"…", nunca casan)
function parseIfMatch(header) {
	if (header.trim() === '*')
		return '*';
	const hashes = new Set();
	for (const part of header.split(',').map(p => p.trim()).filter(p => p !== '')) {
		const m = part.match(/^(W\/)?"([^"]*)"$/);
		if (m == null)
			throw new HttpError(400, 'Invalid request: "If-Match" must be "*" or a list of entity tags ("…")');
		if (m[1] == null)
			hashes.add(m[2].replace(/-prov$/, '').replace(/-(ld|ttl|nt)$/, ''));
	}
	return hashes;
}
// el recurso tal como lo da GET (sin caché: de sus fuentes)
async function readFresh(req, res) {
	const { api, mel } = res.locals;
	dataManager.deleteResourceCache(api, mel.id, req.query.iri);
	const datos = await dataManager.getData({ api, id: mel.id, iris: [req.query.iri] }, writeInfo(req));
	return datos.data?.[0] ?? { iri: req.query.iri };
}
// la comprobación de If-Match, para hacerla dentro del bloqueo (null sin If-Match)
function preconditionOf(req, res) {
	const header = req.get('If-Match');
	if (header == null)
		return null;
	const wanted = parseIfMatch(header);
	return async () => {
		const current = await readFresh(req, res);
		if (!existsResource(current))
			throw new HttpError(412, 'Precondition failed: the resource does not exist');
		if (wanted !== '*' && !wanted.has(resourceHash(current))) {
			res.set('ETag', etagOf(current));
			throw new HttpError(412, `Precondition failed: the resource has changed (its ETag is now ${etagOf(current)})`);
		}
	};
}
// tras una escritura con If-Match, la ETag nueva (para la siguiente)
async function setNewEtag(req, res) {
	if (req.get('If-Match') == null)
		return;
	const current = await readFresh(req, res);
	if (existsResource(current))
		res.set('ETag', etagOf(current));
}

const resourceLocation = (apiId, melId, iri) => `${config.prepath}/apis/${apiId}/resource?id=${encodeURIComponent(melId)}&iri=${encodeURIComponent(iri)}`;

// dic-26: JSON-LD, Turtle y N-Triples de los recursos (jsonld.js y rdf.js), con Accept (application/ld+json,
// text/turtle, application/n-triples) o ?format=jsonld|ttl|nt; sin pedirlos, el JSON de siempre. Las
// representaciones varían con Accept, y las de RDF piden "jsonld" en la configuración de la API
const negotiate = (req, res, next) => {
	res.vary('Accept');
	const format = jsonld.formatOf(req);
	if (format !== 'json' && res.locals.api.config.jsonld == null) {
		res.errorMessage = `The API "${res.locals.api.config.apiId}" has no RDF representations (no "jsonld" in its configuration)`;
		return res.status(406).json({ status: 406, message: res.errorMessage });
	}
	res.locals.format = format;
	// dic-26: la procedencia (?provenance=true), sólo en JSON
	res.locals.provenance = provenance.wanted(req);
	if (res.locals.provenance && format !== 'json') {
		res.errorMessage = 'Invalid request: "provenance" is only for JSON (not with JSON-LD, Turtle or N-Triples)';
		return res.status(400).json({ status: 400, message: res.errorMessage });
	}
	next();
};
const sendJsonld = (res, doc) => {
	res.type(jsonld.MEDIA_TYPE);
	res.send(JSON.stringify(doc));
};
// el recurso o los recursos en el formato negociado (json no pasa por aquí)
const sendRdf = (res, melId, objs, single) => {
	const { api, format } = res.locals;
	if (format === 'jsonld')
		return sendJsonld(res, single ? jsonld.resourceDocument(api, melId, objs[0]) : jsonld.resourcesDocument(api, melId, objs));
	res.type(`${jsonld.FORMATS[format]}; charset=utf-8`);
	res.send(rdf.serialize(api, melId, objs, format));
};

// CONTEXTO JSON-LD DE UN ELEMENTO (público, como /apis/{apiId}/docs/: sólo describe el modelo, y los
// procesadores JSON-LD lo descargan sin credenciales)
router.get('/apis/:apiId/context.jsonld', access.loadApi, route('Context error', (req, res) => {
	const { api } = res.locals;
	if (api.config.jsonld == null)
		throw new HttpError(404, `The API "${api.config.apiId}" has no JSON-LD (no "jsonld" in its configuration)`);
	if (typeof req.query.id !== 'string' || api.modelById[req.query.id] == null)
		throw new HttpError(404, 'Context not found: the "id" does not exist in the API model');
	res.set('Cache-Control', 'public, max-age=300');
	sendJsonld(res, jsonld.contextOf(api, req.query.id));
}));

// UN RECURSO
router.get('/apis/:apiId/resource', access.requireReadToken, access.loadApi, access.loadModelElement,
	access.requireValidIri, negotiate, route('Extraction error', async (req, res) => {
		const datos = await dataManager.getData({ api: res.locals.api, id: req.query.id, iris: [req.query.iri] }, qinfo(req));
		if (datos.data != null && datos.data.length === 1) {
			res.set('ETag', etagOf(datos.data[0], res.locals.format, res.locals.provenance));
			if (res.locals.format !== 'json')
				return sendRdf(res, req.query.id, datos.data, true);
			if (res.locals.provenance)
				return res.json((await provenance.annotate(res.locals.api, req.query.id, datos.data))[0]);
			return res.json(datos.data[0]);
		}
		throw new HttpError(400, 'Invalid request: include the "id" of an existing model element and the "iri" of the resource to retrieve');
	}));

// VARIOS RECURSOS
router.get('/apis/:apiId/resources', access.requireReadToken, access.loadApi, access.loadModelElement,
	negotiate, route('Extraction error', async (req, res) => {
		let iris = req.query.iris;
		// espacio de nombres opcional: nspref:local -> ns + local
		const { ns, nspref } = req.query;
		if (ns != null && nspref != null) {
			const nsprefplus = nspref + ':';
			iris = iris.map(iri => iri.startsWith(nsprefplus) ? iri.replace(nsprefplus, ns) : iri);
		}
		// dic-26 (fase 1): número máximo de IRIs distintas por llamada
		const unique = [...new Set(iris)];
		// dic-26 (fase 2): cada API puede bajar el máximo (options.maxIris)
		const maxIris = Math.min(config.maxIrisPerRequest, res.locals.api.config.options?.maxIris ?? Infinity);
		if (unique.length > maxIris)
			throw new HttpError(400, `Invalid request: too many "iris" (${unique.length}, max. ${maxIris})`);
		if (!unique.every(iri => util.isValidIri(iri, config.maxIriLength)))
			throw new HttpError(400, 'Invalid request: some of the "iris" are not well-formatted. Invalid IRI');
		const datos = await dataManager.getData({ api: res.locals.api, id: req.query.id, iris: unique }, qinfo(req));
		if (datos.data != null) {
			if (res.locals.format !== 'json')
				return sendRdf(res, req.query.id, datos.data, false);
			if (res.locals.provenance)
				return res.json(await provenance.annotate(res.locals.api, req.query.id, datos.data));
			return res.json(datos.data);
		}
		throw new HttpError(400, 'Invalid request: include the "id" of an existing model element, a list of "iris" of the resource to retrieve, and optionally a namespace "ns" with prefix "nspref"');
	}));

// CREACIÓN O REEMPLAZO
router.put('/apis/:apiId/resource', access.requireResourceWriteAccess, access.loadApi, access.loadModelElement, requireWritable,
	route('Resource create or replace error', async (req, res) => {
		const { iri } = req.query;
		const { api, mel } = res.locals;
		if (fileResources.isFileWritable(mel)) {
			if (!util.isValidIri(iri, config.maxIriLength))
				throw new HttpError(400, 'Invalid request: the "iri" is not well-formatted. Invalid IRI');
			const ifNoneMatch = req.get('If-None-Match');
			if (ifNoneMatch != null && ifNoneMatch.trim() !== '*')
				throw new HttpError(400, 'Invalid request: only "If-None-Match: *" is supported');
			const precondition = preconditionOf(req, res);
			const { created } = await fileWrite(req, res, identity => fileResources.put(api, mel, iri, req.body, { ifNoneMatch: ifNoneMatch != null, identity, precondition }));
			await setNewEtag(req, res);
			const loc = resourceLocation(api.config.apiId, mel.id, iri);
			res.location(loc);
			res.loc = loc;
			return res.status(created ? 201 : 200).json({ status: created ? 201 : 200, message: created ? 'Resource created' : 'Resource replaced',
				iri, location: loc, url: config.scheme + '://' + config.authority + loc });
		}
		try {
			modelValidator.validateResource(iri, req.body, mel, api, 'root');
		} catch (error) {
			throw new HttpError(400, 'Invalid request: ' + error.message);
		}
		let datos;
		const precondition = preconditionOf(req, res);
		if (sparqlResources.isSparqlWritable(mel)) {
			const ifNoneMatch = req.get('If-None-Match');
			if (ifNoneMatch != null && ifNoneMatch.trim() !== '*')
				throw new HttpError(400, 'Invalid request: only "If-None-Match: *" is supported');
			({ datos } = await sparqlWrite(req, res, identity => sparqlResources.put(api, mel, iri, req.body,
				{ identity, qinfo: writeInfo(req), ifNoneMatch: ifNoneMatch != null, precondition })));
		}
		else
			datos = await resourceUpdater.putResource(iri, req.body, mel, api, writeInfo(req), { precondition });
		noteTriples(res, datos);
		await setNewEtag(req, res);
		// dic-26: la localización incluye el prefijo del despliegue (antes, sólo req.url)
		const loc = config.prepath + req.url;
		res.location(loc);
		res.loc = loc;
		// dic-26 (fase 5, paso 3): creado si no tenía datos (antes, si no se borraba ninguna tripla)
		const created = datos.existed === false;
		res.status(created ? 201 : 200).json({
			status: created ? 201 : 200,
			message: created
				? `Resource created. #queries: ${datos.numberOfQueries}. #inserted triples: ${datos.insertedTriples}`
				: `Resource replaced. #queries: ${datos.numberOfQueries}. #deleted triples: ${datos.deletedTriples}. #inserted triples: ${datos.insertedTriples}`,
			location: loc,
			url: config.scheme + '://' + config.authority + loc
		});
	}));

// dic-26 (fase 5): CREACIÓN CON IDENTIFICADOR DEL SERVIDOR (elementos con "write" cuya clave pone el servidor)
router.post('/apis/:apiId/resource', access.requireResourceWriteAccess, access.loadApi, access.loadModelElement,
	route('Resource creation error', async (req, res) => {
		const { api, mel } = res.locals;
		if (!fileResources.isFileWritable(mel))
			throw new HttpError(405, `POST is only for elements with "write"; use PUT with the IRI of the resource`);
		const { iri, created } = await fileWrite(req, res, identity => fileResources.create(api, mel, req.body, { identity }));
		const loc = resourceLocation(api.config.apiId, mel.id, iri);
		res.location(loc);
		res.loc = loc;
		res.status(created ? 201 : 200).json({ status: created ? 201 : 200, message: created ? 'Resource created' : 'Resource already exists',
			iri, location: loc, url: config.scheme + '://' + config.authority + loc });
	}));

// ACTUALIZACIÓN PARCIAL (JSON Patch)
router.patch('/apis/:apiId/resource', access.requireResourceWriteAccess, access.loadApi, access.loadModelElement, requireWritable,
	access.requireValidIri, route('Resource update error', async (req, res) => {
		const { api, mel } = res.locals;
		const precondition = preconditionOf(req, res);
		if (fileResources.isFileWritable(mel)) {
			await fileWrite(req, res, identity => fileResources.patch(api, mel, req.query.iri, req.body, { identity, precondition }));
			await setNewEtag(req, res);
			return res.status(200).json({ status: 200, message: 'Resource updated' });
		}
		try {
			modelValidator.validatePatch(req.body, mel, api);
		} catch (error) {
			throw new HttpError(400, 'Invalid request: ' + error.message);
		}
		const datos = sparqlResources.isSparqlWritable(mel)
			? await sparqlWrite(req, res, identity => sparqlResources.patch(api, mel, req.query.iri, req.body, { identity, qinfo: writeInfo(req), precondition }))
			: await resourceUpdater.patchResource(req.query.iri, req.body, mel, api, writeInfo(req), { precondition });
		noteTriples(res, datos);
		await setNewEtag(req, res);
		res.status(200).json({
			status: 200,
			message: `Resource updated. #queries: ${datos.numberOfQueries}. #deleted triples: ${datos.deletedTriples}. #inserted triples: ${datos.insertedTriples}`
		});
	}));

// BORRADO
router.delete('/apis/:apiId/resource', access.requireResourceWriteAccess, access.loadApi, access.loadModelElement, requireWritable,
	access.requireValidIri, route('Resource delete error', async (req, res) => {
		const { api, mel } = res.locals;
		const precondition = preconditionOf(req, res);
		if (fileResources.isFileWritable(mel)) {
			await fileWrite(req, res, identity => fileResources.remove(api, mel, req.query.iri, { identity, precondition }));
			return res.status(200).json({ status: 200, message: 'Resource deleted' });
		}
		const datos = sparqlResources.isSparqlWritable(mel)
			? await sparqlWrite(req, res, identity => sparqlResources.remove(api, mel, req.query.iri, { identity, qinfo: writeInfo(req), precondition }))
			: await resourceUpdater.deleteResource(req.query.iri, mel, api, writeInfo(req), { precondition });
		noteTriples(res, datos);
		res.status(200).json({
			status: 200,
			message: `Resource deleted. #queries: ${datos.numberOfQueries}. #deleted triples: ${datos.deletedTriples}`
		});
	}));

// dic-26 (fase 5, paso 2): quién es el usuario de un JWT para esta API: su seudónimo y sus roles en un elemento
// (id; sin él, el único elemento de la API con write.auth). Para que la app sepa qué puede hacer y dé de alta roles
router.get('/apis/:apiId/me', access.loadApi, route('User error', async (req, res) => {
	const { api } = res.locals;
	if (req.jwt == null)
		throw new HttpError(401, 'Unauthorized: send the token of the user (a JWT) as "Authorization: Bearer"');
	let mel;
	if (req.query.id != null) {
		mel = api.modelById[req.query.id];
		if (mel?.write?.auth == null)
			throw new HttpError(400, `Invalid request: the element "${req.query.id}" does not accept user tokens`);
	}
	else {
		const withAuth = api.config.model.filter(m => m.write?.auth != null);
		if (withAuth.length !== 1)
			throw new HttpError(400, 'Invalid request: include the "id" of an element with "write.auth"');
		mel = api.modelById[withAuth[0].id];
	}
	let identity;
	try {
		identity = await writeAuth.identify({ jwt: req.jwt }, api, mel);
	} catch (error) {
		throw new HttpError(error.status ?? 401, error.message);
	}
	req.subject = identity.user.subject;
	const mapping = fileResources.isFileWritable(mel) ? fileResources.mappingOf(api, mel) : null;
	const roles = await writeAuth.rolesOf(api, mel, mapping, identity.user, undefined, { qinfo: qinfo(req) });
	res.json({ subject: identity.user.subject, element: mel.id, roles });
}));

module.exports = router;
