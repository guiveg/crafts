// Fecha de la última modificación de los datos de una API (dic-26): la más reciente de su configuración (fecha del
// fichero apis/<id>.json), de los ficheros de sus endpoints "files" (updated_at de endpoint_files) y, recursivamente,
// de las APIs del servidor que compone (endpoints "crafts"). Se sirve en la cabecera Last-Modified de GET /apis/:apiId,
// para que los clientes (Forest Explorer) sepan cuándo invalidar lo que guardan.
// No ve los cambios de fuentes externas (SPARQL, REST, APIs remotas): para reflejarlos, se vuelve a publicar la
// configuración de la API afectada.
const fs = require('fs/promises');

const apiRegistry = require('./apiRegistry');
const composition = require('./composition');
const duckdbManager = require('./duckdbManager');
const logger = require('./logger');

// apiId -> promesa de la fecha propia (ms), hasta que se invalide
const propias = new Map();

async function calcularPropia(apiId) {
	const api = apiRegistry.get(apiId);
	if (api == null)
		return 0;
	let fecha = 0;
	try {
		fecha = (await fs.stat(apiRegistry.apiFilePath(apiId))).mtimeMs;
	} catch (err) {
		logger.warn(`Last modification of API "${apiId}": no configuration file`, { event: 'api', error: err.message });
	}
	for (const ep of api.config.endpoints ?? []) {
		if (ep.type !== 'files')
			continue;
		try {
			for (const fichero of await duckdbManager.listFiles(apiId, ep.id)) {
				const f = Date.parse(fichero.updatedAt);
				if (f > fecha)
					fecha = f;
			}
		} catch (err) {
			logger.warn(`Last modification of API "${apiId}": files of endpoint "${ep.id}" not available`, { event: 'api', error: err.message });
		}
	}
	return fecha;
}

function propia(apiId) {
	let p = propias.get(apiId);
	if (p == null) {
		p = calcularPropia(apiId);
		propias.set(apiId, p);
		p.catch(() => propias.delete(apiId));
	}
	return p;
}

// fecha (ms) de la API y de las que compone, recursivamente (sin repetir ninguna)
async function of(apiId, vistas = new Set()) {
	if (vistas.has(apiId))
		return 0;
	vistas.add(apiId);
	let fecha = await propia(apiId);
	for (const dep of composition.dependenciesOf(apiRegistry.get(apiId)?.config))
		fecha = Math.max(fecha, await of(dep, vistas));
	return fecha;
}

// tras publicar, borrar o cambiar ficheros: se recalcula la fecha de las APIs indicadas (las que usan sus datos se
// recalculan solas, pues la suya se obtiene de las que componen en cada consulta)
function invalidate(...apiIds) {
	for (const apiId of apiIds)
		propias.delete(apiId);
}

// al borrar un fichero desaparece su updated_at, y la fecha podría retroceder: se toca el fichero de configuración
// de las APIs afectadas, para que avance y se mantenga tras reiniciar
async function touch(...apiIds) {
	const ahora = new Date();
	for (const apiId of apiIds) {
		try {
			await fs.utimes(apiRegistry.apiFilePath(apiId), ahora, ahora);
		} catch (err) {
			logger.warn(`Could not touch the configuration of API "${apiId}"`, { event: 'api', error: err.message });
		}
	}
	invalidate(...apiIds);
}

module.exports = { of, invalidate, touch };
