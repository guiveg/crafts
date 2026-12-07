// Pruebas unitarias de las validaciones y escapados de la fase 0
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.CRAFTS_CONFIG ??= path.join(__dirname, '..', 'data', 'config.example.js');
const util = require('../js/util');
const netGuard = require('../js/netGuard');
const { includePrefixes } = require('../js/sparqlClient');
const { migrate } = require('../js/configMigrator');
const modelValidator = require('../js/modelValidator');

test('isValidIri rechaza lo que permitiría salir de <...> en SPARQL', () => {
	for (const ok of ['http://ex.org/a', 'https://datos.iepnb.es/recurso/plot/plot-47-131', 'urn:isbn:123', 'http://ex.org/ñandú', 'http://ex.org/a?b=c#d'])
		assert.equal(util.isValidIri(ok), true, ok);
	for (const bad of ['http://e.com/a> ?s ?p ?o } #', 'http://e.com/a>{}', 'http://e.com/a"x', 'http://e.com/a b',
		'http://e.com/a\nb', 'http://e.com/a\\b', 'http://e.com/a^b', 'http://e.com/a`b', 'http://e.com/{x}', 'sin-esquema', '', null, 42])
		assert.equal(util.isValidIri(bad), false, String(bad));
	assert.equal(util.isValidIri('http://ex.org/' + 'a'.repeat(3000)), false, 'longitud');
});

test('isSafeSparqlTerm acepta IRIs, literales, prefijos y números, y nada más', () => {
	for (const ok of ['<http://ex.org/a>', '"texto"', '"con \\" escape"', '"hola"@es', '"1"^^<http://www.w3.org/2001/XMLSchema#integer>', 'wd:Q42', 12, 3.5])
		assert.equal(util.isSafeSparqlTerm(ok), true, String(ok));
	for (const bad of ['<http://ex.org/a> } UNION {', '"abierto', '"a" . ?s ?p ?o', 'texto suelto', NaN, Infinity, '"x"@es . }'])
		assert.equal(util.isSafeSparqlTerm(bad), false, String(bad));
});

test('escapados de literales SPARQL y SQL', () => {
	assert.equal(util.escapeSparqlString(`L'Hospitalet & "Co"\\\n`), `L\\'Hospitalet & \\"Co\\"\\\\\\n`);
	assert.equal(util.sparqlLiteral('x', { lang: 'es' }), '"x"@es');
	assert.equal(util.escapeSqlString(`L'Hospitalet`), `L''Hospitalet`);
	assert.throws(() => util.escapeSqlString('a\u0000b'));
	assert.equal(util.quoteSqlIdentifier('col"a'), '"col""a"');
});

test('isIsoDateTime sólo acepta fechas ISO 8601 completas (F2)', () => {
	for (const ok of ['2026-12-05T16:00:00.000Z', '2026-12-05T16:00:00Z', '2026-12-05T16:00:00+01:00', '2026-12-05T16:00'])
		assert.equal(util.isIsoDateTime(ok), true, ok);
	for (const bad of ['1', '47', '2024', 'Abies 2', 'Pino 1', '3.5', 'Roble 2', '2026-12-05', '2026-13-45T99:99:99Z'])
		assert.equal(util.isIsoDateTime(bad), false, bad);
});

test('isValidLangTag', () => {
	assert.equal(util.isValidLangTag('es'), true);
	assert.equal(util.isValidLangTag('en-GB'), true);
	assert.equal(util.isValidLangTag('es . } ; DROP ALL'), false);
});

test('toNullProto evita que las claves heredadas parezcan usuarios (S5)', () => {
	const users = util.toNullProto(JSON.parse('{"root":{"login":"root","apis":{}}}'));
	assert.equal(users.toString, undefined);
	assert.equal(users.constructor, undefined);
	assert.equal(users.root.apis.constructor, undefined);
});

test('safeEqual', () => {
	assert.equal(util.safeEqual('abc', 'abc'), true);
	assert.equal(util.safeEqual('abc', 'abd'), false);
	assert.equal(util.safeEqual('abc', undefined), false);
});

test('saveFile no borra el fichero si falla y serializa escrituras concurrentes (F3)', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crafts-unit-'));
	const file = path.join(dir, 'users.json');
	await util.saveFile(file, { v: 1 });
	const circular = {};
	circular.self = circular;
	await assert.rejects(util.saveFile(file, circular));
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1 });
	await Promise.all(Array.from({ length: 20 }, (_, i) => util.saveFile(file, { v: i, data: 'x'.repeat(10000) })));
	assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).v, 19);
	assert.deepEqual(fs.readdirSync(dir), ['users.json']);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('guardia de red: direcciones bloqueadas y hosts de confianza (S7)', () => {
	for (const blocked of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '100.64.0.1'])
		assert.equal(netGuard.isBlockedAddress(blocked), true, blocked);
	for (const open of ['185.179.104.18', '8.8.8.8', '2001:4860:4860::8888'])
		assert.equal(netGuard.isBlockedAddress(open), false, open);
	assert.throws(() => netGuard.assertUrlAllowed('http://127.0.0.1:8890/sparql'), netGuard.BlockedDestinationError);
	assert.throws(() => netGuard.assertUrlAllowed('file:///etc/passwd'), netGuard.BlockedDestinationError);
	assert.equal(netGuard.assertUrlAllowed('https://query.wikidata.org/sparql').trusted, false);
});

test('includePrefixes no genera nombres locales inválidos ni toca literales (F6)', () => {
	const q1 = includePrefixes('SELECT * WHERE { <http://ex.org/page?id=3> ?p ?o }');
	assert.match(q1, /<http:\/\/ex\.org\/page\?id=3>/);
	const q2 = includePrefixes('SELECT * WHERE { <http://ex.org/v1.> ?p ?o }');
	assert.match(q2, /<http:\/\/ex\.org\/v1\.>/);
	const q3 = includePrefixes('SELECT * WHERE { ?s ?p "ver <http://ex.org/a> aquí" . <http://ex.org/a> ?p ?o }');
	assert.match(q3, /"ver <http:\/\/ex\.org\/a> aquí"/);
	assert.match(q3, /PREFIX n0: <http:\/\/ex\.org\/>/);
	assert.match(q3, /n0:a \?p \?o/);
	const q4 = includePrefixes('PREFIX x: <http://ex.org/> SELECT * WHERE { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?o }');
	assert.match(q4, /PREFIX x: <http:\/\/ex\.org\/>/);
	assert.match(q4, /rdfs:label/);
});

test('migración de configuraciones v2', () => {
	const v2 = {
		apiId: 'demo', versionCode: 0,
		endpoints: [{ id: 'a', sparqlURI: 'http://ex.org/sparql' }, { id: 'f', type: 'files' }],
		model: [{ id: 'Site', props: [], joins: [
			{ label: 'wd', source: 'identifier', inputRegex: '^.*\\.(\\d+)$', inputTransform: '"{{input}}"', propexpr: '^<http://ex.org/p>', proptype: 'object', endpoint: 'a' },
			{ label: 'x', source: 'iri', inputTransform: '<{{{input}}}.rdf>', propexpr: '^<http://ex.org/q>', proptype: 'object', endpoint: 'a' }
		] }],
		queryTemplates: []
	};
	const { config, changed, fromVersion, notes } = migrate(v2);
	assert.equal(changed, true);
	assert.equal(fromVersion, 2);
	assert.equal(config.endpoints[0].type, 'sparql');
	assert.equal(config.endpoints[1].type, 'files');
	assert.deepEqual(config.model[0].joins[0].input, {
		source: { label: 'identifier' },
		transforms: [
			{ operation: 'regex', pattern: '^.*\\.(\\d+)$', replacement: '$1' },
			{ operation: 'mustache', template: '"{{identifier}}"' }
		]
	});
	assert.equal(config.model[0].joins[1].input.transforms[0].template, '<{{{iri}}}.rdf>');
	assert.equal(config.model[0].joins[0].type, 'sparql');
	assert.equal(notes.length, 1);
	assert.equal(v2.endpoints[0].type, undefined, 'no modifica el original');
	assert.equal(migrate(config).changed, false, 'idempotente');
});

test('validateQuery convierte los valores a su tipo sin escaparlos', () => {
	const qt = { id: 'q', parameters: [
		{ label: 's', type: 'string' }, { label: 'i', type: 'iri', optional: true },
		{ label: 'n', type: 'integer[]', optional: true }, { label: 'b', type: 'boolean', optional: true }
	] };
	const values = { s: `L'Hospitalet & "Co" <a>`, n: ['1', '2'], b: 'TRUE' };
	modelValidator.validateQuery(qt, values);
	assert.equal(values.s, `L'Hospitalet & "Co" <a>`);
	assert.deepEqual(values.n, [1, 2]);
	assert.equal(values.b, true);
	assert.throws(() => modelValidator.validateQuery(qt, { s: 'x', i: 'http://e.org/a> }' }), /not a valid "iri"/);
	assert.throws(() => modelValidator.validateQuery(qt, { s: 'x', n: ['1', 'abc'] }), /not a valid "integer\[\]"/);
	assert.throws(() => modelValidator.validateQuery(qt, {}), /requires query parameter "s"/);
});

describe('plantillas de consultas: {{x}} es el valor completo (SPARQL y SQL)', () => {
	const queryTemplate = require('../js/queryTemplate');
	const parameters = [
		{ label: 'iri', type: 'iri' }, { label: 'name', type: 'string', optional: true },
		{ label: 'ids', type: 'iri[]', optional: true }, { label: 'min', type: 'number', optional: true },
		{ label: 'ifn', type: 'string', optional: true }, { label: 'all', type: 'boolean', optional: true }
	];
	test('SPARQL: términos completos según el tipo, trozos de IRI y secciones', () => {
		const qt = { parameters, template: 'SELECT * WHERE { {{iri}} rdfs:label {{name}}@es . VALUES ?x { {{ids}} } ' +
			'?x a <http://d.org/{{ifn}}/Tree> {{#min}}FILTER (?v >= {{min}}){{/min}}{{^all}} LIMIT 10{{/all}} }' };
		assert.equal(queryTemplate.toSparql(qt, { iri: 'http://e.org/a', name: `L'H "x"`, ids: ['http://e.org/1', 'http://e.org/2'], min: 0, ifn: 'ifn 3' }),
			`SELECT * WHERE { <http://e.org/a> rdfs:label "L\\'H \\"x\\""@es . VALUES ?x { <http://e.org/1> <http://e.org/2> } ` +
			'?x a <http://d.org/ifn%203/Tree> FILTER (?v >= 0) LIMIT 10 }');
		assert.equal(queryTemplate.toSparql(qt, { iri: 'http://e.org/a', all: true }),
			'SELECT * WHERE { <http://e.org/a> rdfs:label @es . VALUES ?x {  } ?x a <http://d.org//Tree>  }');
	});
	test('SPARQL: no se admiten huecos dentro de literales, IRIs entre "<" y ">" ni otras etiquetas', () => {
		const render = template => queryTemplate.toSparql({ parameters, template }, { iri: 'http://e.org/a', name: 'x', ids: ['http://e.org/1'] });
		assert.throws(() => render('SELECT * WHERE { ?s ?p "a {{name}}" }'), /inside a literal/);
		assert.throws(() => render('SELECT * WHERE { <{{iri}}> ?p ?o }'), /without "<" and ">"/);
		assert.throws(() => render('SELECT * WHERE { <http://e/{{ids}}> ?p ?o }'), /is a list/);
		assert.throws(() => render('SELECT * WHERE { {{{iri}}} ?p ?o }'), /not allowed; use \{\{iri\}\}/);
		assert.throws(() => render('{{#ids}}{{.}}{{/ids}}'), /do not iterate/);
		assert.throws(() => render('{{otro}}'), /not a parameter/);
		assert.throws(() => render('{{>parcial}}'), /partials/);
	});
	test('SQL: cada hueco es un parámetro enlazado; nunca dentro de literales', () => {
		const qt = { parameters, template: "SELECT a FROM t WHERE x = {{name}} {{#min}}AND v >= {{min}}{{/min}} AND k IN (SELECT unnest({{ids}})) -- {{name}}" };
		assert.deepEqual(queryTemplate.toSql(qt, { name: "x' OR 1=1", ids: ['a'] }), {
			sql: 'SELECT a FROM t WHERE x = $name  AND k IN (SELECT unnest($ids)) -- $name',
			params: { name: "x' OR 1=1", ids: ['a'] }
		});
		assert.throws(() => queryTemplate.toSql({ parameters, template: "SELECT a FROM t WHERE x = 'p{{name}}'" }, {}), /inside a string literal/);
		assert.throws(() => queryTemplate.toSql({ parameters, template: 'SELECT "{{name}}" FROM t' }, {}), /quoted identifier/);
		assert.throws(() => queryTemplate.toSql({ parameters, template: 'SELECT a FROM t WHERE x = $name' }, {}), /write \{\{name\}\}/);
	});
	test('la migración pasa los huecos antiguos al formato actual y es idempotente', () => {
		const config = { schemaVersion: 3, apiId: 'm', endpoints: [{ id: 's', type: 'sparql' }, { id: 'f', type: 'files' }], model: [],
			queryTemplates: [
				{ id: 'a', endpoint: 's', variables: [], parameters,
					template: 'SELECT * WHERE { <{{{iri}}}> ?p "{{name}}" . VALUES ?x { {{#ids}} <{{{.}}}>{{/ids}} } {{#min}}FILTER (?v > {{.}}){{/min}} }' },
				{ id: 'b', endpoint: 'f', variables: [], parameters, template: "SELECT a FROM t WHERE v >= $min AND c = '$min'" }
			] };
		const r = migrate(config);
		assert.equal(r.changed, true);
		assert.equal(r.fromVersion, 3);
		assert.equal(r.config.queryTemplates[0].template,
			'SELECT * WHERE { {{iri}} ?p {{name}} . VALUES ?x { {{#ids}} {{ids}}{{/ids}} } {{#min}}FILTER (?v > {{min}}){{/min}} }');
		assert.equal(r.config.queryTemplates[1].template, "SELECT a FROM t WHERE v >= {{min}} AND c = '$min'");
		assert.equal(migrate(r.config).changed, false);
	});
});

test('sqlColumnPath entrecomilla cada nombre y sólo admite índices enteros', () => {
	const { sqlColumnPath } = require('../js/util');
	assert.equal(sqlColumnPath('properties.province'), '"properties"."province"');
	assert.equal(sqlColumnPath('geometry.coordinates[1]'), '"geometry"."coordinates"[1]');
	assert.equal(sqlColumnPath('Año x'), '"Año x"');
	assert.equal(sqlColumnPath('a"b'), '"a""b"');
	assert.equal(sqlColumnPath('x[1]; DROP'), '"x[1]; DROP"');
});

test('validateQuery aplica valores por defecto y restricciones (fase 2)', () => {
	const qt = { id: 'q', parameters: [
		{ label: 'limit', type: 'integer', default: 100, min: 1, max: 1000 },
		{ label: 'orden', type: 'string', enum: ['asc', 'desc'], optional: true },
		{ label: 'prov', type: 'string', pattern: '^\\d{2}$', optional: true },
		{ label: 'ids', type: 'integer[]', maxItems: 3, optional: true }
	] };
	const a = {};
	modelValidator.validateQuery(qt, a, 'files');
	assert.equal(a.limit, 100);
	assert.throws(() => modelValidator.validateQuery(qt, { limit: '5000' }, 'files'), /greater than 1000/);
	assert.throws(() => modelValidator.validateQuery(qt, { limit: '0' }, 'files'), /lower than 1/);
	assert.throws(() => modelValidator.validateQuery(qt, { orden: 'x' }, 'files'), /allowed values/);
	assert.throws(() => modelValidator.validateQuery(qt, { prov: '1a' }, 'files'), /pattern/);
	assert.throws(() => modelValidator.validateQuery(qt, { ids: ['1', '2', '3', '4'] }, 'files'), /more than 3 items/);
	const b = { orden: 'desc', prov: '47', ids: ['1', '2'] };
	modelValidator.validateQuery(qt, b, 'files');
	assert.deepEqual(b, { orden: 'desc', prov: '47', ids: [1, 2], limit: 100 });
});

test('la migración al esquema 3 es idempotente y convierte extractores y plantillas SQL', () => {
	const { migrate } = require('../js/configMigrator');
	const v2 = {
		apiId: 'm', versionCode: 1,
		endpoints: [{ id: 's', sparqlURI: 'http://e.org/sparql', authInfo: { user: 'u', password: 'p', type: 'digest' },
			sparqlUpdate: { sparqlURI: 'http://e.org/sparql-auth', authInfo: { user: 'u', password: 'p', type: 'digest' } } },
			{ id: 'f', type: 'files' }],
		model: [{ id: 'P', extractors: [{ iriRegex: '^x/(?<a>\\d+)$', labels: ['v'], endpoint: 'f', file: 't',
			inputJoin: [{ parameter: 'a', column: 'A', type: 'number' }], output: [{ column: 'V', variable: 'v' }] }] }],
		queryTemplates: [
			{ id: 'q1', endpoint: 's', template: 'SELECT ?x WHERE {}', variables: ['x'], parameters: [] },
			{ id: 'q2', endpoint: 'f', file: 't', selectTemplate: 'SELECT V', whereTemplate: "WHERE N = '{{n}}'{{#lim}} LIMIT {{lim}}{{/lim}}",
				variables: [{ label: 'V', type: 'string' }], parameters: [{ label: 'n', type: 'string' }, { label: 'lim', type: 'integer', optional: true }] }
		]
	};
	const r = migrate(v2);
	assert.equal(r.config.schemaVersion, 3);
	assert.deepEqual(r.secrets.map(s => s.name), ['m-s'], 'las mismas credenciales comparten secreto');
	assert.deepEqual(r.config.endpoints[0].auth, { secret: 'm-s' });
	assert.deepEqual(r.config.endpoints[0].sparqlUpdate.auth, { secret: 'm-s' });
	assert.equal(JSON.stringify(r.config).includes('"password"'), false);
	assert.deepEqual(r.config.model[0].extractors[0].match, { iriRegex: '^x/(?<a>\\d+)$', groups: { a: 'number' } });
	assert.deepEqual(r.config.model[0].extractors[0].source, { endpoint: 'f', file: 't', join: [{ input: 'a', column: 'A' }] });
	assert.deepEqual(r.config.queryTemplates[0].variables, [{ label: 'x' }]);
	assert.equal(r.config.queryTemplates[1].template, 'SELECT V\nFROM "t"\nWHERE N = {{n}}{{#lim}} LIMIT {{lim}}{{/lim}}');
	assert.equal(migrate(r.config).changed, false);
});
