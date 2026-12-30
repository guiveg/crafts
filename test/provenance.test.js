// dic-26: procedencia de los recursos (?provenance=true): fuentes de cada etiqueta, deducidas del modelo
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startCrafts, request, qs, USERS } = require('./helpers');

const ROOT = 'root:changeme';
const EX = 'http://ex.org/';
let server;

const baseApi = () => ({ schemaVersion: 3, apiId: 'provbase', versionCode: 1, jsonld: {},
	endpoints: [{ id: 'f', type: 'files', files: [
		{ alias: 'parcelas', format: 'csv', columns: { id: 'VARCHAR', area: 'DOUBLE', uso: 'VARCHAR' }, primaryKey: ['id'] },
		{ alias: 'especies', format: 'csv', columns: { id: 'VARCHAR', taxon: 'VARCHAR', pct: 'DOUBLE' } },
		{ alias: 'taxones', format: 'csv', columns: { iri: 'VARCHAR', nombre: 'VARCHAR' }, primaryKey: ['iri'] }] }],
	model: [
		{ id: 'Plot', notest: true, extractors: [
			{ match: { iriRegex: '^http://ex\\.org/p/(?<id>[a-z0-9]+)$' },
				source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'id', column: 'id' }] },
				labels: ['area', 'use'], output: [{ column: 'area', label: 'area', datatype: 'xsd:decimal' }, { column: 'uso', label: 'useCode', datatype: 'xsd:string' }],
				transforms: [{ source: 'useCode', variable: 'use', operation: 'mustache', template: 'http://ex.org/uso/{{useCode}}' }] },
			{ match: { iriRegex: '^http://ex\\.org/p/(?<id>[a-z0-9]+)$' },
				source: { endpoint: 'f', file: 'especies', join: [{ input: 'id', column: 'id' }] }, container: 'species',
				labels: ['taxon', 'pct'], output: [{ column: 'taxon', label: 'taxon', datatype: 'iri' }, { column: 'pct', label: 'pct', datatype: 'xsd:decimal' }],
				targets: [{ label: 'taxon', targetId: 'Taxon', embed: true }] },
			// otra forma de IRI: este extractor no encaja con p/a y no debe salir en su procedencia
			{ match: { iriRegex: '^http://ex\\.org/q/(?<id>[a-z0-9]+)$' },
				source: { endpoint: 'f', file: 'parcelas', join: [{ input: 'id', column: 'id' }] },
				labels: ['area'], output: [{ column: 'area', label: 'area', datatype: 'xsd:decimal' }] }] },
		{ id: 'Taxon', notest: true, extractors: [{ match: { iriRegex: '^(?<iri>http://ex\\.org/t/\\d+)$' }, source: { endpoint: 'f', file: 'taxones', join: [{ input: 'iri', column: 'iri' }] },
			labels: ['name'], output: [{ column: 'nombre', label: 'name', datatype: 'xsd:string' }] }] }],
	queryTemplates: [] });
const compApi = () => ({ schemaVersion: 3, apiId: 'provcomp', versionCode: 1,
	endpoints: [{ id: 'b', type: 'crafts', api: 'provbase' }],
	model: [
		{ id: 'Copia', notest: true, source: { endpoint: 'b', element: 'Plot' } },
		{ id: 'Ficha', notest: true, extractors: [{ match: { iriRegex: '^http://ex\\.org/ficha/(?<id>[a-z0-9]+)$' },
			source: { endpoint: 'b', element: 'Plot', iri: 'http://ex.org/p/{{id}}' },
			output: [{ label: 'area', as: 'superficie' }] }] }],
	queryTemplates: [] });

before(async () => {
	server = await startCrafts({ users: structuredClone(USERS) });
	const put = (path, json) => request(server, 'PUT', path, { auth: ROOT, json });
	const upload = (alias, csv) => request(server, 'PUT', `/apis/provbase/f/files/${alias}`, { auth: ROOT, body: csv, contentType: 'text/csv' });
	{ const r0 = await put('/apis/provbase', baseApi()); assert.equal(r0.status, 201, JSON.stringify(r0.data)); }
	{ const r1 = await put('/apis/provcomp', compApi()); assert.equal(r1.status, 201, JSON.stringify(r1.data)); }
	assert.equal((await upload('parcelas', 'id,area,uso\na,2.5,11\n')).status, 201);
	assert.equal((await upload('especies', `id,taxon,pct\na,${EX}t/1,60\na,${EX}t/2,40\n`)).status, 201);
	assert.equal((await upload('taxones', `iri,nombre\n${EX}t/1,Pinus\n${EX}t/2,Quercus\n`)).status, 201);
});
after(async () => {
	await server?.cleanup();
});

const get = (apiId, params) => request(server, 'GET', `/apis/${apiId}/resource?${qs(params)}`, { auth: ROOT });

describe('procedencia de los recursos', () => {
	test('sin pedirla no hay "_provenance"; con ella, la de cada etiqueta, y la ETag lleva "-prov"', async () => {
		const plain = await get('provbase', { id: 'Plot', iri: EX + 'p/a' });
		assert.equal(plain.status, 200, JSON.stringify(plain.data));
		assert.equal(plain.data._provenance, undefined);
		const r = await get('provbase', { id: 'Plot', iri: EX + 'p/a', provenance: 'true' });
		assert.equal(r.status, 200, JSON.stringify(r.data));
		// sin ella, lo mismo que sin pedirla (también en los incrustados)
		const strip = x => Array.isArray(x) ? x.map(strip) : x != null && typeof x === 'object'
			? Object.fromEntries(Object.entries(x).filter(([k]) => k !== '_provenance').map(([k, v]) => [k, strip(v)])) : x;
		assert.deepEqual(strip(r.data), plain.data);
		const prov = r.data._provenance;
		assert.equal(r.headers.get('etag'), plain.headers.get('etag').replace(/"$/, '-prov"'));

		// una columna, con el fichero y su fecha (sólo el extractor que encaja con la IRI)
		assert.equal(prov.area.length, 1, JSON.stringify(prov.area));
		assert.deepEqual({ ...prov.area[0], updatedAt: undefined }, { endpoint: 'f', type: 'files', file: 'parcelas', column: 'area', updatedAt: undefined });
		assert.ok(!Number.isNaN(Date.parse(prov.area[0].updatedAt)), prov.area[0].updatedAt);
		// una transformación, con su operación y la columna de partida
		assert.equal(prov.use[0].transform, 'mustache');
		assert.equal(prov.use[0].from, 'uso');
		// un container, con su fichero
		assert.equal(prov.species[0].file, 'especies');
		// los recursos incrustados, con la suya
		const rows = Array.isArray(r.data.species) ? r.data.species : [r.data.species];
		assert.ok(rows.every(row => row.taxon._provenance.name[0].file === 'taxones'), JSON.stringify(rows));
	});

	test('elementos delegados y extractores de otra API: el endpoint, el elemento y las fuentes en la otra', async () => {
		const copia = await get('provcomp', { id: 'Copia', iri: EX + 'p/a', provenance: 'true' });
		assert.equal(copia.status, 200, JSON.stringify(copia.data));
		const area = copia.data._provenance.area[0];
		assert.equal(area.endpoint, 'b');
		assert.equal(area.type, 'crafts');
		assert.equal(area.api, 'provbase');
		assert.equal(area.element, 'Plot');
		assert.equal(area.sources[0].file, 'parcelas');

		const ficha = await get('provcomp', { id: 'Ficha', iri: EX + 'ficha/a', provenance: 'true' });
		assert.equal(ficha.status, 200, JSON.stringify(ficha.data));
		assert.equal(ficha.data.superficie, 2.5);
		const sup = ficha.data._provenance.superficie[0];
		assert.equal(sup.label, 'area'); // renombrada con "as"
		assert.equal(sup.iri, EX + 'p/a'); // la IRI en la otra API (source.iri)
		assert.equal(sup.sources[0].column, 'area');
	});

	test('también en /resources; sólo en JSON', async () => {
		const many = await request(server, 'GET', `/apis/provbase/resources?${qs([['id', 'Plot'], ['iris', EX + 'p/a'], ['provenance', 'true']])}`, { auth: ROOT });
		assert.equal(many.status, 200, JSON.stringify(many.data));
		assert.equal(many.data[0]._provenance.area[0].file, 'parcelas');
		const ttl = await get('provbase', { id: 'Plot', iri: EX + 'p/a', provenance: 'true', format: 'ttl' });
		assert.equal(ttl.status, 400);
		assert.match(ttl.data.message, /only for JSON/);
	});
});
