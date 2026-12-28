// Pruebas de la revisión de lecturas (dic-26): cómo salen en JSON los valores de ficheros y de puntos SPARQL, y con qué
// tipo XSD salen en los resultados de las plantillas sobre ficheros
// El servidor de pruebas corre con la zona horaria de Madrid, para comprobar que nada depende de ella
process.env.TZ = 'Europe/Madrid';
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DuckDBInstance } = require('@duckdb/node-api');
const { startCrafts, startMockSparql, request, qs, USERS } = require('./helpers');

const ROOT = 'root:changeme';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

// un Parquet con una fila de cada tipo de DuckDB que interesa (y otra con valores nulos o fuera de rango)
const COLUMNS = {
	big: `9007199254740993::BIGINT`,
	huge: `18446744073709551615::UBIGINT`,
	small: `7::SMALLINT`,
	dec: `12345678901234567.891::DECIMAL(38,3)`,
	decint: `21.000::DECIMAL(18,3)`,
	f: `0.1::FLOAT`,
	d: `21.0::DOUBLE`,
	dnan: `'nan'::DOUBLE`,
	day: `DATE '2020-01-02'`,
	dayinf: `'infinity'::DATE`,
	ts: `TIMESTAMP '2020-01-02 10:11:12.345678'`,
	tstz: `TIMESTAMPTZ '2020-01-02 10:11:12.5+01'`,
	tsinf: `'infinity'::TIMESTAMP`,
	t: `TIME '10:11:12.5'`,
	iv: `INTERVAL '1 month 3 days 2 hours 30 seconds'`,
	u: `'6f7bd032-ce39-4ac0-9121-0936e69b1c95'::UUID`,
	bl: `'\\x00\\xFF'::BLOB`,
	days: `[DATE '2020-01-02', NULL]`,
	st: `{'when': TIME '01:02:03', 'n': 0.5::FLOAT}`,
	m: `MAP {'k': 2}`,
	code: `'007'`,
	flag: `true`
};

async function makeParquet(file) {
	const instance = await DuckDBInstance.create(':memory:');
	const connection = await instance.connect();
	const select = Object.entries(COLUMNS).map(([name, expr]) => `${expr} AS ${name}`).join(', ');
	await connection.run(`COPY (SELECT 1 AS id, ${select}) TO '${file}' (FORMAT parquet)`);
	connection.closeSync();
}

describe('lecturas de ficheros', () => {
	let server, token;
	before(async () => {
		server = await startCrafts({ users: structuredClone(USERS) });
		const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lecturas-')), 'tipos.parquet');
		await makeParquet(file);
		const api = {
			schemaVersion: 3, apiId: 'tipos', versionCode: 1,
			endpoints: [{ id: 'f', type: 'files' }],
			model: [{ id: 'Row', notest: true, extractors: [{
				match: { iriRegex: '^http://ex\\.org/row/(?<id>\\d+)$', groups: { id: 'integer' } },
				source: { endpoint: 'f', file: 'tipos', join: [{ input: 'id', column: 'id' }] },
				labels: Object.keys(COLUMNS),
				output: Object.keys(COLUMNS).map(c => ({ column: c, label: c })) }, {
				match: { iriRegex: '^http://ex\\.org/typed/(?<id>\\d+)$', groups: { id: 'integer' } },
				source: { endpoint: 'f', file: 'tipos', join: [{ input: 'id', column: 'id' }] },
				labels: ['dec', 'ts', 'tstz', 'day', 'big'],
				output: [{ column: 'dec', label: 'dec', datatype: 'xsd:decimal' }, { column: 'ts', label: 'ts', datatype: 'xsd:dateTime' },
					{ column: 'tstz', label: 'tstz', datatype: 'xsd:dateTime' }, { column: 'day', label: 'day', datatype: 'xsd:date' },
					{ column: 'big', label: 'big', datatype: 'xsd:integer' }] }] }],
			queryTemplates: [{ id: 'todo', endpoint: 'f', parameters: [], template: 'SELECT * FROM tipos',
				variables: [
					{ label: 'small', type: 'number' }, { label: 'big', type: 'number' }, { label: 'huge', type: 'integer' },
					{ label: 'dec', type: 'number' }, { label: 'decint', type: 'integer' }, { label: 'f', type: 'number' },
					{ label: 'd', type: 'number' }, { label: 'dnan', type: 'number' }, { label: 'day', type: 'date' },
					{ label: 'ts', type: 'dateTime' }, { label: 'tstz', type: 'dateTime' }, { label: 'dayinf', type: 'date' },
					{ label: 'code', type: 'string' }, { label: 'flag', type: 'boolean' }, { label: 't', type: 'string' },
					{ label: 'days', type: 'json' }, { label: 'st', type: 'json' }] }]
		};
		let r = await request(server, 'PUT', '/apis/tipos', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		r = await request(server, 'PUT', '/apis/tipos/f/files/tipos', { auth: ROOT, body: fs.readFileSync(file), contentType: 'application/vnd.apache.parquet' });
		assert.equal(r.status, 201, JSON.stringify(r.data));
		token = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis.tipos.readToken;
	});
	after(async () => {
		await server?.cleanup();
	});

	test('cada tipo de DuckDB da un valor JSON fiel (y una fecha fuera de rango no tumba la petición)', async () => {
		const r = await request(server, 'GET', '/apis/tipos/resource?' + qs({ id: 'Row', iri: 'http://ex.org/row/1' }), { token });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data, {
			iri: 'http://ex.org/row/1',
			big: '9007199254740993', // no cabe en un número de JavaScript: texto, sin perder cifras
			huge: '18446744073709551615',
			small: 7,
			dec: 12345678901234568, // en JSON, un número (el valor exacto está en las consultas)
			decint: 21,
			f: 0.1, // sin el ruido de float32
			d: 21,
			day: '2020-01-02',
			ts: '2020-01-02T10:11:12.345Z',
			tstz: '2020-01-02T09:11:12.500Z',
			t: '10:11:12.5',
			iv: 'P1M3DT2H30S',
			u: '6f7bd032-ce39-4ac0-9121-0936e69b1c95',
			bl: 'AP8=',
			days: ['2020-01-02', null],
			st: { when: '01:02:03', n: 0.5 },
			m: { k: 2 },
			code: '007',
			flag: true
			// dnan (NaN), dayinf y tsinf ('infinity') no tienen valor en JSON: no salen
		});
	});
	test('con datatype en la salida, los mismos valores', async () => {
		const r = await request(server, 'GET', '/apis/tipos/resource?' + qs({ id: 'Row', iri: 'http://ex.org/typed/1' }), { token });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data, { iri: 'http://ex.org/typed/1', dec: 12345678901234568, ts: '2020-01-02T10:11:12.345Z',
			tstz: '2020-01-02T09:11:12.500Z', day: '2020-01-02', big: '9007199254740993' });
	});
	test('en las consultas, cada variable con el tipo XSD de su columna, igual en todas las filas, y el valor exacto', async () => {
		const r = await request(server, 'GET', '/apis/tipos/query?id=todo', { token });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		const [ b ] = r.data.results.bindings;
		const lit = (type, value) => ({ type: 'literal', datatype: XSD + type, value });
		assert.deepEqual(b.small, lit('integer', '7'));
		assert.deepEqual(b.big, lit('integer', '9007199254740993'));
		assert.deepEqual(b.huge, lit('integer', '18446744073709551615'));
		assert.deepEqual(b.dec, lit('decimal', '12345678901234567.891'));
		assert.deepEqual(b.decint, lit('integer', '21'));
		assert.deepEqual(b.f, lit('double', '0.1'));
		assert.deepEqual(b.d, lit('double', '21')); // un DOUBLE es xsd:double aunque su valor sea entero
		assert.equal(b.dnan, undefined); // NaN no es un valor
		assert.deepEqual(b.day, lit('date', '2020-01-02'));
		assert.deepEqual(b.ts, lit('dateTime', '2020-01-02T10:11:12.345Z'));
		assert.deepEqual(b.tstz, lit('dateTime', '2020-01-02T09:11:12.500Z'));
		assert.equal(b.dayinf, undefined);
		assert.deepEqual(b.code, lit('string', '007'));
		assert.deepEqual(b.flag, lit('boolean', 'true'));
		assert.deepEqual(b.t, lit('string', '10:11:12.5'));
		assert.deepEqual(JSON.parse(b.days.value), ['2020-01-02', null]);
		assert.deepEqual(JSON.parse(b.st.value), { when: '01:02:03', n: 0.5 });
	});
});

describe('lecturas de puntos SPARQL', () => {
	let mock, server;
	// valor que devuelve el punto simulado para cada propiedad (por su IRI)
	const VALUES = {
		int: { type: 'literal', datatype: XSD + 'integer', value: '42' },
		short: { type: 'literal', datatype: XSD + 'int', value: '7' },
		long: { type: 'literal', datatype: XSD + 'long', value: '9007199254740993' },
		dec: { type: 'literal', datatype: XSD + 'decimal', value: '21.0' },
		dbl: { type: 'literal', datatype: XSD + 'double', value: '1.5E2' },
		inf: { type: 'literal', datatype: XSD + 'double', value: 'INF' },
		badint: { type: 'literal', datatype: XSD + 'integer', value: 'abc' },
		code: { type: 'literal', datatype: 'http://ex.org/def/code', value: '007' },
		empty: { type: 'literal', datatype: 'http://ex.org/def/code', value: '' },
		local: { type: 'literal', datatype: XSD + 'dateTime', value: '2020-01-02T10:11:12' },
		zoned: { type: 'literal', datatype: XSD + 'dateTime', value: '2020-01-02T10:11:12+01:00' },
		day: { type: 'literal', datatype: XSD + 'date', value: '2020-01-02' },
		yes: { type: 'literal', datatype: XSD + 'boolean', value: '1' },
		no: { type: 'literal', datatype: XSD + 'boolean', value: 'false' },
		es: { type: 'literal', 'xml:lang': 'es', value: 'Encina' },
		plain: { type: 'literal', value: '0123' },
		wkt: { type: 'literal', datatype: 'http://www.opengis.net/ont/geosparql#wktLiteral', value: 'POINT(1 2)' }
	};
	before(async () => {
		mock = await startMockSparql({ respond: query => {
			// las consultas compactan las IRIs con prefijos: <http://ex.org/p/int> o n1:int
			const m = /<http:\/\/ex\.org\/p\/(\w+)>/.exec(query) ?? /\?s n\d+:(\w+) \?o/.exec(query);
			return m && VALUES[m[1]] ? [{ s: { type: 'uri', value: 'http://ex.org/r/1' }, o: VALUES[m[1]] }] : null;
		} });
		server = await startCrafts({ users: structuredClone(USERS) });
		const api = { schemaVersion: 3, apiId: 'sp', versionCode: 1, options: { compactQueries: false },
			endpoints: [{ id: 's', type: 'sparql', sparqlURI: mock.url }],
			model: [{ id: 'R', notest: true, props: Object.keys(VALUES).map(k => ({ label: k, endpoint: 's', proptype: 'datatype', propiri: 'http://ex.org/p/' + k })) }],
			queryTemplates: [] };
		const r = await request(server, 'PUT', '/apis/sp', { auth: ROOT, json: api });
		assert.equal(r.status, 201, JSON.stringify(r.data));
	});
	after(async () => {
		await server?.cleanup();
		await mock?.close();
	});
	test('números sólo de los tipos numéricos de XSD, fechas en UTC sin depender de la zona del servidor, y el resto tal cual', async () => {
		const r = await request(server, 'GET', '/apis/sp/resource?' + qs({ id: 'R', iri: 'http://ex.org/r/1' }), { auth: ROOT });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		assert.deepEqual(r.data, {
			iri: 'http://ex.org/r/1',
			int: 42, short: 7, long: '9007199254740993', dec: 21, dbl: 150,
			// inf: INF no cabe en JSON
			badint: 'abc', code: '007', empty: '',
			local: '2020-01-02T10:11:12.000Z', zoned: '2020-01-02T09:11:12.000Z', day: '2020-01-02',
			yes: true, no: false, es: { es: 'Encina' }, plain: '0123', wkt: 'POINT(1 2)'
		});
	});
});

// un punto SPARQL que pagina de verdad: N valores de <http://ex.org/p/many> para un recurso, con LIMIT y OFFSET;
// sin ORDER BY devuelve las filas en un orden distinto en cada consulta (lo que SPARQL permite), y con maxRows recorta
// cada respuesta y lo avisa con X-SPARQL-MaxRows, como Virtuoso
async function startPagingSparql({ count, maxRows = null }) {
	const http = require('node:http');
	const queries = [];
	const all = Array.from({ length: count }, (_, i) => i);
	let seed = 1;
	const shuffled = () => {
		const a = [...all];
		for (let i = a.length - 1; i > 0; i--) {
			seed = (seed * 16807) % 2147483647;
			const j = seed % (i + 1);
			[a[i], a[j]] = [a[j], a[i]];
		}
		return a;
	};
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', c => body += c);
		req.on('end', () => {
			const url = new URL(req.url, 'http://localhost');
			const query = url.searchParams.get('query') ?? new URLSearchParams(body).get('query') ?? '';
			queries.push(query);
			const limit = Number(/LIMIT (\d+)/.exec(query)?.[1] ?? count);
			const offset = Number(/OFFSET (\d+)/.exec(query)?.[1] ?? 0);
			const ordered = /ORDER BY/.test(query);
			const compact = /\?pl/.test(query);
			let page = (ordered ? all : shuffled()).slice(offset, offset + limit);
			const headers = { 'Content-Type': 'application/sparql-results+json' };
			if (maxRows != null && page.length > maxRows) {
				page = page.slice(0, maxRows);
				headers['X-SPARQL-MaxRows'] = String(maxRows);
			}
			const bindings = /many/.test(query) || compact ? page.map(i => ({ s: { type: 'uri', value: 'http://ex.org/r/1' },
				...(compact ? { pl: { type: 'literal', value: 'many' } } : {}),
				o: { type: 'literal', datatype: 'http://www.w3.org/2001/XMLSchema#integer', value: String(i) } })) : [];
			res.writeHead(200, headers);
			res.end(JSON.stringify({ head: { vars: compact ? ['s', 'pl', 'o'] : ['s', 'o'] }, results: { bindings } }));
		});
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	return { url: `http://127.0.0.1:${server.address().port}/sparql`, queries, close: () => new Promise(r => server.close(r)) };
}

describe('páginas de los puntos SPARQL', () => {
	let server;
	before(async () => {
		server = await startCrafts({ users: structuredClone(USERS) });
	});
	after(async () => {
		await server?.cleanup();
	});
	const cases = [
		{ name: 'sin orden estable entre páginas, se ordena y no se pierde ni se repite nada', maxRows: null, compact: false },
		{ name: 'igual con las consultas compactas (varias propiedades en una)', maxRows: null, compact: true },
		{ name: 'un punto que recorta por debajo de "limit" (X-SPARQL-MaxRows) no hace perder filas', maxRows: 700, compact: false }
	];
	for (const [k, c] of cases.entries()) {
		test(c.name, async () => {
			const mock = await startPagingSparql({ count: 2500, maxRows: c.maxRows });
			try {
				const apiId = 'pag' + k;
				const api = { schemaVersion: 3, apiId, versionCode: 1, options: { compactQueries: c.compact },
					endpoints: [{ id: 's', type: 'sparql', sparqlURI: mock.url, limit: 1000 }],
					model: [{ id: 'R', notest: true, props: [{ label: 'many', endpoint: 's', proptype: 'datatype', propiri: 'http://ex.org/p/many' }] }],
					queryTemplates: [] };
				const p = await request(server, 'PUT', '/apis/' + apiId, { auth: ROOT, json: api });
				assert.equal(p.status, 201, JSON.stringify(p.data));
				const r = await request(server, 'GET', `/apis/${apiId}/resource?` + qs({ id: 'R', iri: 'http://ex.org/r/1' }), { auth: ROOT });
				assert.equal(r.status, 200, JSON.stringify(r.data));
				const values = r.data.many;
				assert.equal(values.length, 2500);
				assert.equal(new Set(values).size, 2500);
				const reads = mock.queries.filter(q => /VALUES \?s/.test(q));
				assert.ok(!/ORDER BY/.test(reads[0]) && reads.slice(1).every(q => /ORDER BY/.test(q)), reads.map(q => q.replace(/\s+/g, ' ').slice(-80)).join('\n'));
			} finally {
				await mock.close();
			}
		});
	}
});
