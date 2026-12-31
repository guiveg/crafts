// dic-26: versiones de la configuración de cada API, para poder volver a una anterior
// Cada publicación (PUT, o la vuelta a una versión) guarda la configuración publicada en
// apisPath/.versions/<apiId>/<n>.json, con su número, la fecha, quién la publicó y su versionCode; se guardan las
// config.apiVersions.keep más recientes (20 por defecto; 0 no guarda ninguna). La primera publicación de una API que ya
// existía antes de las versiones guarda también la que había (savedBy null). Publicar la misma configuración que la
// última versión no añade otra. Al borrar la API se borran sus versiones.
const fs = require('node:fs/promises');
const path = require('node:path');

const config = require('./config');
const util = require('./util');
const logger = require('./logger');

const keep = () => config.apiVersions?.keep ?? 20;
const dirOf = apiId => {
	if (!util.isSafeId(apiId))
		throw new Error('Invalid API identifier');
	return path.join('.', config.apisPath, '.versions', apiId);
};
const fileOf = (apiId, version) => path.join(dirOf(apiId), `${String(version).padStart(6, '0')}.json`);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// números de las versiones guardadas, de menor a mayor
async function numbers(apiId) {
	let files;
	try {
		files = await fs.readdir(dirOf(apiId));
	} catch (error) {
		if (error.code === 'ENOENT')
			return [];
		throw error;
	}
	return files.map(f => /^(\d{6,})\.json$/.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
}
async function read(apiId, version) {
	try {
		return JSON.parse(await fs.readFile(fileOf(apiId, version), 'utf8'));
	} catch (error) {
		if (error.code === 'ENOENT')
			return null;
		throw error;
	}
}
async function write(apiId, entry) {
	await fs.mkdir(dirOf(apiId), { recursive: true });
	await util.saveFile(fileOf(apiId, entry.version), entry);
}

// guarda la configuración que se acaba de publicar (previous: la que había, por si es la primera versión)
async function record(apiconf, login, previous = null) {
	if (!(keep() > 0))
		return null;
	const apiId = apiconf.apiId;
	try {
		let nums = await numbers(apiId);
		if (nums.length === 0 && previous != null && !same(previous, apiconf)) {
			let savedAt = null;
			try {
				savedAt = (await fs.stat(path.join('.', config.apisPath, `${apiId}.json`))).mtime.toISOString();
			} catch { /* sin fecha */ }
			await write(apiId, { version: 1, savedAt, savedBy: null, versionCode: previous.versionCode ?? null, config: previous });
			nums = [1];
		}
		const last = nums.length > 0 ? await read(apiId, nums.at(-1)) : null;
		if (last != null && same(last.config, apiconf))
			return last.version;
		const version = (nums.at(-1) ?? 0) + 1;
		await write(apiId, { version, savedAt: new Date().toISOString(), savedBy: login ?? null,
			versionCode: apiconf.versionCode ?? null, config: apiconf });
		for (const old of [...nums, version].slice(0, Math.max(0, nums.length + 1 - keep())))
			await fs.rm(fileOf(apiId, old), { force: true });
		return version;
	} catch (error) {
		// la publicación ya está hecha: sin versión, pero sin fallar
		logger.error('Could not save a version of the API configuration', { event: 'api', apiId, error: error.message });
		return null;
	}
}

// las versiones de una API, de la más reciente a la más antigua, sin la configuración (current: la publicada; si
// varias son iguales a ella, como tras volver a una, la más reciente)
async function list(apiId, current) {
	const out = [];
	let found = false;
	for (const n of (await numbers(apiId)).reverse()) {
		const entry = await read(apiId, n);
		if (entry == null)
			continue;
		const item = { version: entry.version, savedAt: entry.savedAt, savedBy: entry.savedBy, versionCode: entry.versionCode };
		if (!found && current != null && same(entry.config, current))
			item.current = found = true;
		out.push(item);
	}
	return out;
}

// una versión, con su configuración (null si no existe)
async function get(apiId, version) {
	if (!/^\d+$/.test(String(version)))
		return null;
	return read(apiId, Number(version));
}

async function removeAll(apiId) {
	await fs.rm(dirOf(apiId), { recursive: true, force: true });
}

module.exports = { record, list, get, removeAll };
