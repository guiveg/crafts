// Recepción de ficheros en flujo a disco, con tamaño máximo
// dic-26 (fase 1): antes el cuerpo entero se leía en memoria (y los JSON se parseaban y se volvían a
// serializar); ahora se escribe tal cual en un temporal y se corta en cuanto pasa del límite
const fs = require('node:fs');
const { HttpError } = require('./errors');

function tooLarge(maxBytes) {
	return new HttpError(413, `Quota exceeded: uploads are limited to ${maxBytes} bytes`);
}

// tamaño anunciado por el cliente (null si no lo anuncia)
function declaredLength(req) {
	const value = req.headers['content-length'];
	if (value == null || !/^\d+$/.test(value))
		return null;
	return Number(value);
}

// escribe el cuerpo de la petición en filePath; devuelve los bytes recibidos
// si se pasa del límite, deja de leer sin destruir el socket (así el 413 llega al cliente;
// la conexión se cierra después de responder, ver closeRejectedUploads en app.js)
function receiveToFile(req, filePath, maxBytes) {
	const declared = declaredLength(req);
	if (declared != null && declared > maxBytes)
		return Promise.reject(tooLarge(maxBytes));
	return new Promise((resolve, reject) => {
		const out = fs.createWriteStream(filePath, { flags: 'wx', mode: 0o600 });
		let size = 0;
		let settled = false;
		const finish = (error, value) => {
			if (settled)
				return;
			settled = true;
			req.removeListener('data', onData);
			req.removeListener('end', onEnd);
			req.removeListener('aborted', onAborted);
			req.removeListener('error', onError);
			if (error) {
				req.pause();
				out.destroy();
				reject(error);
			}
			else
				resolve(value);
		};
		const onData = chunk => {
			size += chunk.length;
			if (size > maxBytes)
				return finish(tooLarge(maxBytes));
			if (!out.write(chunk)) {
				req.pause();
				out.once('drain', () => req.resume());
			}
		};
		const onEnd = () => out.end();
		const onAborted = () => finish(new HttpError(400, 'The upload was interrupted'));
		const onError = error => finish(['ECONNRESET', 'ECONNABORTED'].includes(error?.code)
			? new HttpError(400, 'The upload was interrupted') : error);
		out.on('finish', () => finish(null, size));
		out.on('error', error => finish(error));
		req.on('data', onData);
		req.on('end', onEnd);
		req.on('aborted', onAborted);
		req.on('error', onError);
	});
}

// comprobación rápida de un JSON de registros: tiene que empezar por "[" seguido de "{"
async function looksLikeJsonRecords(filePath) {
	const handle = await fs.promises.open(filePath, 'r');
	try {
		const { buffer, bytesRead } = await handle.read(Buffer.alloc(65536), 0, 65536, 0);
		const text = buffer.subarray(0, bytesRead).toString('utf8').replace(/^﻿/, '');
		return /^\s*\[\s*\{/.test(text);
	} finally {
		await handle.close();
	}
}

module.exports = { declaredLength, receiveToFile, looksLikeJsonRecords };
