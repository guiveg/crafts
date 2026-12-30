// Punto SPARQL sobre Oxigraph (en memoria) para las pruebas, al estilo de Virtuoso: consultas con "query" y
// default-graph-uri, y actualizaciones con "query" o "update". oxigraph es una dependencia de desarrollo: sin ella,
// available es false y las pruebas que lo usan se saltan
const http = require('node:http');
let oxigraph = null;
try {
	oxigraph = require('oxigraph');
} catch {
	// npm install --save-dev oxigraph
}
const skip = oxigraph == null ? 'oxigraph no está instalado (npm install --save-dev oxigraph)' : false;
const XSD = 'http://www.w3.org/2001/XMLSchema#';

// punto SPARQL sobre Oxigraph; guarda las peticiones (método, parámetros) para comprobarlas
async function startOxigraph({ graph: G, prefix: EX = 'http://ex.org/' } = {}) {
	const store = new oxigraph.Store();
	const requests = [];
	let failUpdates = false;
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', c => body += c);
		req.on('end', () => {
			const url = new URL(req.url, 'http://localhost');
			// dic-26: el protocolo Graph Store de Virtuoso (POST de Turtle, N-Triples o JSON-LD a /sparql-graph-crud-auth?graph-uri=…)
			const type = (req.headers['content-type'] ?? '').split(';')[0].trim();
			if (req.method === 'POST' && url.pathname.endsWith('/sparql-graph-crud-auth') && [ 'text/turtle', 'application/n-triples', 'application/ld+json' ].includes(type)) {
				requests.push({ method: req.method, path: url.pathname, isUpdate: true, text: body, graph: url.searchParams.get('graph-uri') });
				try {
					store.load(body, { format: type, to_graph_name: oxigraph.namedNode(url.searchParams.get('graph-uri')) });
					res.writeHead(201, { 'Content-Type': 'text/plain' });
					return res.end('ok');
				} catch (error) {
					res.writeHead(400, { 'Content-Type': 'text/plain' });
					return res.end(error.message);
				}
			}
			const params = new URLSearchParams(req.method === 'POST' ? body : url.search);
			const text = params.get('update') ?? params.get('query') ?? '';
			const isUpdate = params.has('update') || /^\s*(PREFIX[^\n]*\n\s*)*(INSERT|DELETE|WITH|CLEAR|DROP)/i.test(text);
			requests.push({ method: req.method, path: url.pathname, isUpdate, text, defaultGraph: params.get('default-graph-uri'), inUrl: url.search.length > 1 });
			try {
				if (isUpdate) {
					if (failUpdates)
						throw new Error('simulated failure');
					store.update(text);
					res.writeHead(200, { 'Content-Type': 'text/plain' });
					return res.end('ok');
				}
				const options = { results_format: 'json' };
				if (params.get('default-graph-uri'))
					options.default_graph = oxigraph.namedNode(params.get('default-graph-uri'));
				const out = store.query(text, options);
				res.writeHead(200, { 'Content-Type': 'application/sparql-results+json' });
				res.end(out);
			} catch (error) {
					res.writeHead(500, { 'Content-Type': 'text/plain' });
				res.end(error.message);
			}
		});
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	return {
		store, requests, base,
		failUpdates: value => failUpdates = value,
		// triplas de un sujeto en un grafo, como "p o" en N-Triples (ordenadas)
		triples: (s, graph = G) => store.match(oxigraph.namedNode(s), null, null, oxigraph.namedNode(graph))
			.map(q => `${q.predicate.value.replace(EX, 'ex:')} ${q.object.termType === 'NamedNode' ? '<' + q.object.value.replace(EX, 'ex:') + '>' : JSON.stringify(q.object.value) + (q.object.language ? '@' + q.object.language : '^^' + q.object.datatype.value.replace(XSD, 'xsd:').replace(EX, 'ex:'))}`).sort(),
		load: (turtle, graph = G) => store.load(turtle, { format: 'text/turtle', to_graph_name: oxigraph.namedNode(graph) }),
		close: () => new Promise(resolve => server.close(resolve))
	};
}


module.exports = { oxigraph, skip, startOxigraph };
