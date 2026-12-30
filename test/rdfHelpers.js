// Ayudas de las pruebas de JSON-LD, Turtle y N-Triples (dic-26): las triplas de un documento, cargado en Oxigraph,
// como textos ordenados (los nodos en blanco, como "_"), para comparar grafos
const assert = require('node:assert/strict');
const { oxigraph } = require('./oxigraphServer');

const term = t => t.termType === 'NamedNode' ? `<${t.value}>`
	: t.termType === 'BlankNode' ? '_' : JSON.stringify(t.value) + (t.language ? '@' + t.language : '^^<' + t.datatype.value + '>');
const sorted = store => store.match().map(q => `${term(q.subject)} ${term(q.predicate)} ${term(q.object)}`).sort();

// Turtle o N-Triples
function rdfTriples(text, format) {
	const store = new oxigraph.Store();
	store.load(text, { format });
	return sorted(store);
}
// JSON-LD, con los contextos del servidor puestos en el documento (los procesadores los descargarían)
async function ldTriples(doc) {
	const cache = new Map();
	const inline = async value => {
		if (Array.isArray(value))
			return Promise.all(value.map(inline));
		if (value == null || typeof value !== 'object')
			return value;
		const out = {};
		for (const [k, v] of Object.entries(value)) {
			if (k === '@context' && typeof v === 'string') {
				if (!cache.has(v)) {
					const res = await fetch(v);
					assert.equal(res.status, 200, v);
					cache.set(v, await inline((await res.json())['@context']));
				}
				out[k] = cache.get(v);
			} else
				out[k] = await inline(v);
		}
		return out;
	};
	const store = new oxigraph.Store();
	store.load(JSON.stringify(await inline(doc)), { format: 'application/ld+json' });
	return sorted(store);
}
// el mismo grafo en JSON-LD, Turtle y N-Triples (get(params) hace la petición con los parámetros dados)
async function sameGraphs(get, params) {
	const ld = await get({ ...params, format: 'jsonld' });
	assert.equal(ld.status, 200, JSON.stringify(ld.data));
	const expected = await ldTriples(ld.data);
	const ttl = await get({ ...params, format: 'ttl' });
	assert.equal(ttl.status, 200, String(ttl.data));
	assert.deepEqual(rdfTriples(ttl.data, 'text/turtle'), expected, 'Turtle');
	const nt = await get({ ...params, format: 'nt' });
	assert.equal(nt.status, 200, String(nt.data));
	assert.deepEqual(rdfTriples(nt.data, 'application/n-triples'), expected, 'N-Triples');
	return { expected, ttl: ttl.data, nt: nt.data };
}

module.exports = { rdfTriples, ldTriples, sameGraphs };
