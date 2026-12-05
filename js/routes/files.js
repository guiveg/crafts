// Rutas de ficheros: /apis/{apiId}/{endpoint}/files
const express = require('express');

const config = require('../config');
const logger = require('../logger');
const userStore = require('../userStore');
const apiRegistry = require('../apiRegistry');
const dataManager = require('../dataManager');
const duckdbManager = require('../duckdbManager');
const { HttpError, route, sendError } = require('../http/errors');
const { requireReadAccess, requireWriteAccess, loadApi, loadFilesEndpoint } = require('../http/access');

const router = express.Router();
const FILES = '/apis/:apiId/:endpoint/files';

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
			logger.warn({ error: error.message, path: file.path, info: 'Could not remove exported temporary file' });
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

function isFileableJson(value) {
	return Array.isArray(value) && value.length > 0 && value.every(item =>
		item !== null && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length > 0);
}

// CREACIÓN O REEMPLAZO
router.put(`${FILES}/:alias`, requireWriteAccess, loadApi, loadFilesEndpoint, route('File upload error', async (req, res) => {
	const { apiId, endpoint, alias } = req.params;
	// representación del fichero según el tipo de contenido
	const mediaType = req.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
	let representation;
	switch (mediaType) {
		case 'text/csv':
		case 'application/vnd.apache.parquet':
			if (!Buffer.isBuffer(req.body))
				throw new HttpError(400, `The ${mediaType === 'text/csv' ? 'CSV' : 'Parquet'} body could not be read`);
			representation = req.body;
			break;
		case 'application/json':
			if (!isFileableJson(req.body))
				throw new HttpError(422, 'JSON must be a non-empty array of objects');
			representation = Buffer.from(JSON.stringify(req.body), 'utf8');
			break;
		default:
			throw new HttpError(415, `Unsupported media type: "${mediaType ?? 'unspecified'}"`);
	}

	// cuotas de ficheros del propietario (tamaño de la subida y espacio total)
	const owner = userStore.ownerOf(apiId);
	const quotas = userStore.getQuotas(owner);
	if (quotas != null) {
		if (representation.length > quotas.maxUploadBytes)
			throw new HttpError(413, `Quota exceeded: uploads are limited to ${quotas.maxUploadBytes} bytes`);
		const used = await apiRegistry.usedBytes(owner, { apiId, endpoint, alias });
		if (used + representation.length > quotas.maxFilesBytes)
			throw new HttpError(413, `Quota exceeded: the files of this user would take ${used + representation.length} bytes (limit ${quotas.maxFilesBytes})`);
	}

	let result;
	try {
		result = await duckdbManager.putFile(apiId, endpoint, alias, representation, mediaType);
	} catch (error) {
		if (error instanceof duckdbManager.InvalidFileContentError)
			throw new HttpError(422, error.message);
		throw error;
	}
	dataManager.cleanAPICache(apiId);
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

// BORRADO
router.delete(`${FILES}/:alias`, requireWriteAccess, loadApi, loadFilesEndpoint, route('File deletion error', async (req, res) => {
	const { apiId, endpoint, alias } = req.params;
	const deleted = await duckdbManager.deleteFile(apiId, endpoint, alias);
	if (deleted == null)
		throw new HttpError(404, `File not found: "${alias}"`);
	dataManager.cleanAPICache(apiId);
	res.status(200).json({ status: 200, message: 'File deleted' });
}));

module.exports = router;
