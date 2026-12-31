// Pruebas de la documentación (dic-26): la referencia generada está al día y los tutoriales funcionan tal como
// están escritos. En los tutoriales, un comentario <!-- docs-test: … --> antes de un bloque dice qué hacer con él:
// - "api <apiId>": el bloque JSON siguiente es la configuración, que se publica (y es igual a la del fichero de al lado)
// - "file <nombre> put <ruta>": el bloque siguiente es el fichero, que se sube (y es igual al de al lado)
// - "get <ruta>": la petición; el siguiente bloque JSON es la respuesta esperada, que se compara entera (con la URL del
//   servidor de pruebas cambiada por http://localhost:8000, la de las guías); si el bloque siguiente es turtle o
//   ntriples (o csv, dic-26), se compara el texto
// - "status <código> get <ruta>": la petición debe dar ese código
// dic-26 (guías): también en las guías (docs/how-to), y además
// - "write <código> <método> <ruta>": la petición, con el token de escritura de la API y el bloque JSON siguiente como
//   cuerpo (el bloque que va justo después del marcador, si lo hay), debe dar ese código
// - "schema": el bloque JSON siguiente es una configuración válida según el esquema (sin publicarla: sus endpoints
//   SPARQL no existen en las pruebas)
// dic-26 (guía de SPARQL): "triples <grafo>": el bloque Turtle siguiente se carga en ese grafo de un Oxigraph de la
//   página, y las configuraciones que se publican usan ese Oxigraph en lugar de http://localhost:8890/sparql (el
//   Virtuoso de las guías); sin oxigraph instalado, la página se salta. En esas páginas las listas de las respuestas
//   se comparan sin orden: los valores de una etiqueta SPARQL no lo tienen (los nodos en blanco cambian en cada carga).
//   En las demás, "get <ruta> unordered" las compara también sin orden (las filas de un container no lo tienen)
// dic-26 (guía de validación): "validate <apiId>": el bloque JSON siguiente es una configuración que se valida
//   (POST /apis/<apiId>/validate) y el de después, la respuesta esperada, que se compara entera
// dic-26 (guía de REST): "response <URL>": el bloque JSON siguiente es la respuesta de un servicio REST a un GET de esa
//   URL, que da un servidor simulado de la página; las configuraciones que se publican usan el servidor simulado en
//   lugar del origen de esas URLs (https://en.wikipedia.org pasa a ser <simulado>/en.wikipedia.org). Las demás
//   peticiones a ese servidor reciben 404
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { startCrafts, request, USERS } = require('./helpers');
const { skip: noOxigraph, startOxigraph } = require('./oxigraphServer');
const http = require('node:http');

const ROOT_DIR = path.join(__dirname, '..');
const TUTORIALS = path.join(ROOT_DIR, 'docs', 'tutorials');
const GUIDES = path.join(ROOT_DIR, 'docs', 'how-to');
process.env.CRAFTS_CONFIG ??= path.join(ROOT_DIR, 'data', 'config.example.js');
const { validateConfig } = require('../js/configSchema');
const ROOT = 'root:changeme';
const GUIDE_SPARQL = 'http://localhost:8890/sparql';
// un valor JSON con sus listas ordenadas, para comparar sin orden
const unordered = value => Array.isArray(value) ? value.map(unordered).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
	: value != null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [ k, unordered(v) ])) : value;

test('docs/reference/configuration.md está al día con openapi/schemas/api.yaml', () => {
	execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'docs-reference.js'), '--check'], { stdio: 'pipe' });
});

// pasos de un tutorial: cada marcador con los bloques de código que lo siguen
function steps(markdown) {
	const lines = markdown.split('\n');
	const blocks = []; // { line, lang, text }
	for (let i = 0; i < lines.length; i++) {
		const open = lines[i].match(/^```(\w*)\s*$/);
		if (!open)
			continue;
		const start = i;
		const body = [];
		for (i++; i < lines.length && !/^```\s*$/.test(lines[i]); i++)
			body.push(lines[i]);
		blocks.push({ line: start, lang: open[1], text: body.join('\n') + '\n' });
	}
	const result = [];
	lines.forEach((line, i) => {
		const m = line.match(/^<!-- docs-test: (.+) -->$/);
		if (m)
			result.push({ line: i + 1, words: m[1].split(/\s+/), next: blocks.filter(b => b.line > i) });
	});
	return result;
}

const pages = folder => fs.existsSync(folder) ? fs.readdirSync(folder).filter(f => f.endsWith('.md'))
	.filter(f => fs.readFileSync(path.join(folder, f), 'utf8').includes('<!-- docs-test:')).map(f => [ folder, f ]) : [];
for (const [ folder, name ] of [ ...pages(TUTORIALS), ...pages(GUIDES) ]) {
	const markdown = fs.readFileSync(path.join(folder, name), 'utf8');
	const usesTriples = markdown.includes('<!-- docs-test: triples ');
	// orígenes de las respuestas simuladas de servicios REST de la página
	const restOrigins = [...new Set([...markdown.matchAll(/^<!-- docs-test: response (\S+) -->$/gm)].map(m => new URL(m[1]).origin))];
	describe(`${path.basename(folder)} ${name}`, { skip: usesTriples && noOxigraph }, () => {
		// los ficheros se pueden presentar antes que la API: se suben en cuanto está publicada
		let server, token, writeToken, published = false, oxi = null, restMock = null;
		const restResponses = new Map(); // ruta en el simulado → JSON
		const pending = [];
		const upload = async ({ route, text, type }) => {
			const r = await request(server, 'PUT', route, { auth: ROOT, body: text, contentType: type });
			assert.ok([200, 201].includes(r.status), JSON.stringify(r.data));
		};
		before(async () => {
			server = await startCrafts({ users: structuredClone(USERS) });
			if (usesTriples)
				oxi = await startOxigraph();
			if (restOrigins.length > 0) {
				restMock = http.createServer((req, res) => {
					const url = new URL(req.url, 'http://localhost');
					const data = restResponses.get(url.pathname + url.search) ?? restResponses.get(url.pathname);
					res.writeHead(data != null ? 200 : 404, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify(data ?? { type: 'not_found' }));
				});
				await new Promise(resolve => restMock.listen(0, '127.0.0.1', resolve));
				restMock.base = `http://127.0.0.1:${restMock.address().port}`;
			}
		});
		after(async () => {
			await server?.cleanup();
			await oxi?.close();
			await new Promise(resolve => restMock == null ? resolve() : restMock.close(resolve));
		});
		// la configuración tal como se publica en las pruebas
		const localize = text => {
			if (oxi)
				text = text.replaceAll(GUIDE_SPARQL, oxi.base + '/sparql');
			for (const origin of restMock == null ? [] : restOrigins)
				text = text.replaceAll(origin, `${restMock.base}/${new URL(origin).host}`);
			return text;
		};
		const dir = path.join(folder, name.replace(/\.md$/, ''));
		for (const step of steps(markdown)) {
			const [ kind, ...rest ] = step.words;
			test(`línea ${step.line}: ${step.words.join(' ')}`, async () => {
				if (kind === 'api') {
					const text = step.next[0].text;
					const file = path.join(dir, rest[0] + '.json');
					if (fs.existsSync(file))
						assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(text), `${file} no coincide con el tutorial`);
					const config = JSON.parse(localize(text));
					const r = await request(server, 'PUT', '/apis/' + rest[0], { auth: ROOT, json: config });
					assert.ok([200, 201].includes(r.status), JSON.stringify(r.data));
					({ readToken: token, writeToken } = (await request(server, 'GET', '/users/root', { auth: ROOT })).data.apis[rest[0]]);
					published = true;
					for (const file of pending.splice(0))
						await upload(file);
				}
				else if (kind === 'file') {
					const [ fileName, , route ] = rest;
					const text = step.next[0].text;
					const file = path.join(dir, fileName);
					if (fs.existsSync(file))
						assert.equal(fs.readFileSync(file, 'utf8'), text, `${file} no coincide con el tutorial`);
					const type = { csv: 'text/csv', json: 'application/json' }[step.next[0].lang] ?? 'text/csv';
					if (published)
						await upload({ route, text, type });
					else
						pending.push({ route, text, type });
				}
				else if (kind === 'get') {
					const r = await request(server, 'GET', rest[0], { token });
					assert.equal(r.status, 200, JSON.stringify(r.data));
					// dic-26: una respuesta en Turtle, N-Triples o CSV (bloque turtle, ntriples o csv), que se compara como texto
					// (el primer bloque que no es la orden: sh)
					const shown = step.next.find(b => b.lang !== 'sh');
					if (['turtle', 'ntriples', 'csv'].includes(shown?.lang)) {
						assert.equal(String(r.data).replaceAll(server.base, 'http://localhost:8000'), shown.text);
						return;
					}
					const expected = step.next.find(b => b.lang === 'json');
					// dic-26: las URLs del servidor de pruebas, como en las guías (http://localhost:8000)
					const actual = JSON.parse(JSON.stringify(r.data).replaceAll(server.base, 'http://localhost:8000'));
					if (usesTriples || rest[1] === 'unordered')
						assert.deepEqual(unordered(actual), unordered(JSON.parse(expected.text)));
					else
						assert.deepEqual(actual, JSON.parse(expected.text));
				}
				else if (kind === 'status') {
					const [ code, method, route ] = rest;
					const r = await request(server, method.toUpperCase(), route, { token });
					assert.equal(r.status, Number(code), JSON.stringify(r.data));
				}
				else if (kind === 'write') {
					const [ code, method, route ] = rest;
					// el cuerpo es el bloque que va justo después del marcador (un DELETE no lleva)
					const body = step.next[0]?.line === step.line ? step.next[0] : null;
					const r = await request(server, method.toUpperCase(), route, { token: writeToken, ...(body != null ? { json: JSON.parse(body.text) } : {}) });
					assert.equal(r.status, Number(code), JSON.stringify(r.data));
				}
				else if (kind === 'response') {
					const url = new URL(rest[0]);
					restResponses.set(`/${url.host}${url.pathname}${url.search}`, JSON.parse(step.next.find(b => b.lang === 'json').text));
				}
				else if (kind === 'triples')
					oxi.load(step.next[0].text, rest[0]);
				else if (kind === 'validate') {
					const [ body, expected ] = step.next.filter(b => b.lang === 'json');
					const r = await request(server, 'POST', `/apis/${rest[0]}/validate`, { auth: ROOT, json: JSON.parse(localize(body.text)) });
					assert.equal(r.status, 200, JSON.stringify(r.data));
					assert.deepEqual(JSON.parse(JSON.stringify(r.data).replaceAll(server.base, 'http://localhost:8000')), JSON.parse(expected.text));
				}
				else if (kind === 'schema')
					validateConfig(JSON.parse(step.next.find(b => b.lang === 'json').text));
				else
					assert.fail(`marcador desconocido: ${kind}`);
			});
		}
	});
}
