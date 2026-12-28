// Rutas de ficheros: /apis/{apiId}/{endpoint}/files
const express = require('express');

const config = require('../config');
const logger = require('../logger');
const userStore = require('../userStore');
const apiRegistry = require('../apiRegistry');
const dataManager = require('../dataManager');
const duckdbManager = require('../duckdbManager');
const lastModified = require('../lastModified');
const { HttpError, route, sendError } = require('../http/errors');
const { requireReadAccess, requireWriteAccess, loadApi, loadFilesEndpoint } = require('../http/access');
const upload = require('../http/upload');
const fileWriter = require('../fileWriter');

const router = express.Router();
const FILES = '/apis/:apiId/:endpoint/files';

// dic-26 (fase 2): un dataset puede estar en varias APIs; se limpian las cachés de todas
function cleanSharingCaches(apiId, endpoint) {
	const sharing = duckdbManager.apisSharing(apiId, endpoint);
	for (const id of sharing)
		dataManager.cleanAPICache(id);
	return sharing;
}

// LISTADO
router.get(FILES, requireReadAccess, loadApi, loadFilesEndpoint, route('File listing error', async (req, res) => {
	res.status(200).json(await duckdbManager.listFiles(req.params.apiId, req.params.endpoint));
}));

// DESCARGA
router.get(`${FILES}/:alias`, requireReadAccess, loadApi, loadFilesEndpoint, route('File download error', async (req, res) => {
	const { apiId, endpoint, alias } = req.params;
	const file = await duckdbManager.getFile(apiId, endpoint, alias, req.query.format);
	if (file == null)
		throw new HttpError(404, `File not found: "${alias}"`);
	// el temporal exportado se borra al terminar la respuesta, vaya como vaya
	let cleanupStarted = false;
	const cleanup = () => {
		if (cleanupStarted)
			return;
		cleanupStarted = true;
		file.cleanup().catch(error => {
			logger.warn('Could not remove exported temporary file', { event: 'files', error: error.message, path: file.path });
		});
	};
	res.once('finish', cleanup);
	res.once('close', cleanup);
	try {
		res.status(200);
		res.type(file.mediaType);
		res.setHeader('Content-Disposition', `attachment; filename="${file.originalName}"`);
		res.setHeader('Content-Length', file.size);
		res.download(file.path, file.originalName, error => {
			if (error) {
				cleanup();
				if (!res.headersSent)
					sendError(req, res, error, 'File download error');
			}
		});
	} catch (error) {
		cleanup();
		throw error;
	}
}));

const MEDIA_TYPES = new Set(['text/csv', 'application/json', 'application/vnd.apache.parquet']);

// CREACIÓN O REEMPLAZO
// dic-26 (fase 1): el cuerpo no pasa por los parsers; se recibe en flujo a un temporal tras comprobar
// credenciales, permisos y cuotas (con Content-Length, antes de leer nada, y al terminar)
router.put(`${FILES}/:alias`, requireWriteAccess, loadApi, loadFilesEndpoint, route('File upload error', async (req, res) => {
	const { apiId, endpoint, alias } = req.params;
	const mediaType = req.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
	if (!MEDIA_TYPES.has(mediaType))
		throw new HttpError(415, `Unsupported media type: "${mediaType ?? 'unspecified'}"`);

	// tamaño máximo: el absoluto del servicio y, si el dueño tiene cuotas, la suya
	const owner = userStore.ownerOf(apiId);
	const quotas = userStore.getQuotas(owner);
	const maxBytes = Math.min(config.maxUploadBytes, quotas?.maxUploadBytes ?? Infinity);
	const checkTotal = async size => {
		if (quotas == null)
			return;
		const used = await apiRegistry.usedBytes(owner, { apiId, endpoint, alias });
		if (used + size > quotas.maxFilesBytes)
			throw new HttpError(413, `Quota exceeded: the files of this user would take ${used + size} bytes (limit ${quotas.maxFilesBytes})`);
	};
	const declared = upload.declaredLength(req);
	if (declared != null) {
		if (declared > maxBytes)
			throw new HttpError(413, `Quota exceeded: uploads are limited to ${maxBytes} bytes`);
		await checkTotal(declared);
	}

	const target = await duckdbManager.createUploadTarget(apiId, endpoint, mediaType);
	let result;
	try {
		const size = await upload.receiveToFile(req, target.path, maxBytes);
		await checkTotal(size);
		if (size > 0 && mediaType === 'application/json' && !await upload.looksLikeJsonRecords(target.path))
			throw new HttpError(422, 'JSON must be a non-empty array of objects');
		// dic-26 (fase 2): declaración del fichero en el endpoint, si la hay
		const declaration = res.locals.api.config.endpoints.find(ep => ep.id === endpoint)?.files?.find(f => f.alias === alias) ?? null;
		result = await duckdbManager.putFile(apiId, endpoint, alias, { path: target.path, size }, mediaType, declaration);
	} catch (error) {
		if (error instanceof duckdbManager.InvalidFileContentError)
			throw new HttpError(422, error.message);
		throw error;
	} finally {
		await target.cleanup().catch(error => logger.warn('Could not remove an upload', { event: 'files', error: error.message }));
	}
	// dic-26: cambian los datos de las APIs que comparten el dataset (su Last-Modified)
	lastModified.invalidate(apiId, ...cleanSharingCaches(apiId, endpoint));
	const location = `${config.prepath}/${config.apisPath}/${apiId}/${endpoint}/files/${alias}`;
	const body = {
		status: result.created ? 201 : 200,
		message: result.created ? 'File created' : 'File replaced',
		file: result.file,
		location,
		url: `${config.scheme}://${config.authority}${location}`
	};
	res.location(location);
	res.loc = location;
	res.status(body.status).json(body);
}));

// dic-26 (fase 5): FILAS DE UN FICHERO ESCRIBIBLE
// { "upsert": [filas], "delete": [claves] }, en una transacción; con If-Match, sólo si el fichero no ha cambiado
router.patch(`${FILES}/:alias`, requireWriteAccess, loadApi, loadFilesEndpoint, route('File rows error', async (req, res) => {
	const { apiId, endpoint, alias } = req.params;
	const decl = res.locals.api.config.endpoints.find(ep => ep.id === endpoint)?.files?.find(f => f.alias === alias);
	if (decl?.writable !== true)
		throw new HttpError(405, `The file "${alias}" is not declared as "writable"`);
	let changes;
	try {
		const now = new Date();
		changes = {
			upsert: (req.body.upsert ?? []).map(row => fileWriter.prepareRow(decl, row, { mode: 'create', now,
				// la clave de una fila que ya existe se puede dar aunque sea generada
				keyFromIri: Object.fromEntries(decl.primaryKey.filter(col => row?.[col] != null).map(col => [col, row[col]])) })),
			delete: (req.body.delete ?? []).map(key => fileWriter.prepareKey(decl, key))
		};
	} catch (error) {
		if (error instanceof fileWriter.WriteError)
			throw new HttpError(error.status, 'Invalid request: ' + error.message);
		throw error;
	}
	let result;
	try {
		result = await duckdbManager.writeRows(apiId, endpoint, decl, changes, { ifMatch: req.get('If-Match') ?? null });
	} catch (error) {
		if (error instanceof duckdbManager.RowWriteError)
			throw new HttpError(error.status, (error.status === 400 ? 'Invalid request: ' : '') + error.message);
		throw error;
	}
	lastModified.invalidate(apiId, ...cleanSharingCaches(apiId, endpoint));
	const etag = await duckdbManager.getFileEtag(apiId, endpoint, alias);
	res.set('ETag', etag);
	res.status(200).json({ status: 200, message: 'Rows written', inserted: result.inserted, updated: result.updated,
		deleted: result.deleted, etag, file: result.file });
}));

// BORRADO
router.delete(`${FILES}/:alias`, requireWriteAccess, loadApi, loadFilesEndpoint, route('File deletion error', async (req, res) => {
	const { apiId, endpoint, alias } = req.params;
	const deleted = await duckdbManager.deleteFile(apiId, endpoint, alias);
	if (deleted == null)
		throw new HttpError(404, `File not found: "${alias}"`);
	// dic-26 (fase 5): un fichero escribible sigue existiendo, vacío
	const decl = res.locals.api.config.endpoints.find(ep => ep.id === endpoint)?.files?.find(f => f.alias === alias);
	if (decl?.writable === true)
		await duckdbManager.ensureWritableTable(apiId, endpoint, decl);
	// dic-26: con el fichero desaparece su fecha; toco las configuraciones para que Last-Modified avance
	await lastModified.touch(...new Set([apiId, ...cleanSharingCaches(apiId, endpoint)]));
	res.status(200).json({ status: 200, message: 'File deleted' });
}));

module.exports = router;
