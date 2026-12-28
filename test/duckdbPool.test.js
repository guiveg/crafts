// Pool de instancias DuckDB: cierre por inactividad, reapertura y cierres que esperan a las consultas;
// dic-26 (D1): cada almacenamiento sólo ve su carpeta de intercambio
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crafts-pool-'));
let duckdb;

before(() => {
	const base = require('../data/config.example.js');
	fs.writeFileSync(path.join(dir, 'config.js'),
		`module.exports = ${JSON.stringify({ ...base, duckdbPool: { idleMs: 1200 } })};\n`);
	process.env.CRAFTS_CONFIG = path.join(dir, 'config.js');
	fs.mkdirSync(path.join(dir, 'logs'));
	process.chdir(dir);
	duckdb = require('../js/duckdbManager');
});

after(async () => {
	await duckdb.closeAll();
	fs.rmSync(dir, { recursive: true, force: true });
});

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('una instancia inactiva se cierra y se reabre al usarla, con sus datos', async () => {
	await duckdb.initializeEndpoint('pool', 'f', { queryTimeoutMs: 10000, maxQueryRows: 1000 });
	await duckdb.putFile('pool', 'f', 'datos', Buffer.from('a,b\n1,2\n3,4\n'), 'text/csv');
	assert.equal(duckdb.poolStatus().open.length, 1);
	await wait(2600);
	assert.equal(duckdb.poolStatus().open.length, 0, 'cerrada por inactividad');
	const files = await duckdb.listFiles('pool', 'f');
	assert.deepEqual(files.map(f => f.alias), ['datos']);
	assert.equal(duckdb.poolStatus().open.length, 1, 'reabierta al usarla');
	const rows = await duckdb.executeQuery('pool', 'f', 'SELECT sum(a) AS s FROM datos');
	assert.deepEqual(rows, [{ s: 4 }]);
});

test('reconfigurar espera a la consulta en curso y aplica los límites nuevos', async () => {
	const slow = duckdb.executeQuery('pool', 'f', 'SELECT count(*) AS n FROM range(300000000) t(x) WHERE x % 7 = 3');
	await wait(50);
	await duckdb.reconfigureEndpoint('pool', 'f', { queryTimeoutMs: 10000, maxQueryRows: 1 });
	const [{ n }] = await slow;
	assert.ok(n > 0, 'la consulta en curso terminó bien');
	await assert.rejects(duckdb.executeQuery('pool', 'f', 'SELECT * FROM range(5)'), /more than 1 rows/);
});

test('un endpoint borrado deja de estar disponible', async () => {
	await duckdb.removeEndpoint('pool', 'f');
	await assert.rejects(duckdb.listFiles('pool', 'f'), /has not been initialized/);
	assert.equal(duckdb.poolStatus().registered, 0);
});

// dic-26 (D1): antes todas las instancias compartían la carpeta de intercambio, y una plantilla SQL
// de una API podía listar (glob) y leer las subidas y las descargas en curso de otra
test('una API no ve las subidas en curso de otra', async () => {
	const limits = { queryTimeoutMs: 10000, maxQueryRows: 1000 };
	await duckdb.initializeEndpoint('ajena', 'f', limits);
	await duckdb.initializeEndpoint('mia', 'f', limits);
	// una subida en curso de "ajena", todavía en su carpeta de intercambio
	const target = await duckdb.createUploadTarget('ajena', 'f', 'text/csv');
	fs.writeFileSync(target.path, 'secreto\n42\n');
	const root = path.dirname(path.dirname(path.dirname(target.path)));
	try {
		// "ajena" puede leer su carpeta (es donde DuckDB importa la subida)
		assert.deepEqual(await duckdb.executeQuery('ajena', 'f', `SELECT secreto FROM read_csv('${target.path}')`), [{ secreto: 42 }]);
		// "mia" no puede leer ese fichero ni listar la carpeta común
		for (const sql of [`SELECT * FROM read_csv('${target.path}')`, `SELECT * FROM glob('${root}/**')`]) {
			await assert.rejects(duckdb.executeQuery('mia', 'f', sql), error => {
				assert.equal(error.status, 403, `${sql}: ${error.message}`);
				return true;
			});
		}
	} finally {
		await target.cleanup();
		await duckdb.removeEndpoint('ajena', 'f');
		await duckdb.removeEndpoint('mia', 'f');
	}
});
