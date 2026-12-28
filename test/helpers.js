// Utilidades para las pruebas de integración: un punto SPARQL simulado y un servidor CRAFTS
// que se arranca en una carpeta temporal propia (usuarios, APIs, logs y DuckDB aislados)
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');

function freePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, '127.0.0.1', () => {
			const { port } = srv.address();
			srv.close(() => resolve(port));
		});
		srv.on('error', reject);
	});
}

// Punto SPARQL simulado: guarda cada consulta y responde con resultados vacíos
// (las variables de la cabecera son las que aparecen en la consulta)
// respond(query): bindings para esa consulta (sin él, o si devuelve null, ninguna)
async function startMockSparql({ respond } = {}) {
	const queries = [];
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', chunk => body += chunk);
		req.on('end', () => {
			const url = new URL(req.url, 'http://localhost');
			const query = url.searchParams.get('query') ?? new URLSearchParams(body).get('query') ?? '';
			queries.push(query);
			if (url.pathname === '/fail') {
				res.writeHead(500, { 'Content-Type': 'text/plain' });
				return res.end('boom');
			}
			const vars = [...new Set((query.match(/\?[A-Za-z_]\w*/g) ?? []).map(v => v.slice(1)))];
			res.setHeader('Content-Type', 'application/sparql-results+json');
			res.end(JSON.stringify({ head: { vars }, results: { bindings: respond?.(query) ?? [] } }));
		});
	});
	const port = await freePort();
	await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
	return {
		port,
		url: `http://127.0.0.1:${port}/sparql`,
		queries,
		close: () => new Promise(resolve => server.close(resolve))
	};
}

// Servidor CRAFTS en una carpeta temporal
// users: contenido inicial de users.json; apis: { apiId: config } a dejar en apis/
async function startCrafts({ users, apis = {}, config = {}, repo = REPO } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crafts-test-'));
	for (const sub of ['data', 'apis', 'logs'])
		fs.mkdirSync(path.join(dir, sub));
	fs.copyFileSync(path.join(repo, 'index.html'), path.join(dir, 'index.html'));
	const port = await freePort();
	const base = require(path.join(repo, 'data', 'config.example.js'));
	const cfg = {
		...structuredClone(base),
		port,
		authority: `localhost:${port}`,
		smtpServer: { host: '127.0.0.1', port: 9, secure: false, auth: { user: 'x', pass: 'y' } },
		// las pruebas validan también las respuestas contra la especificación OpenAPI
		validateResponses: true,
		...config
	};
	fs.writeFileSync(path.join(dir, 'config.js'), `module.exports = ${JSON.stringify(cfg, null, 2)};\n`);
	if (users)
		fs.writeFileSync(path.join(dir, 'data', 'users.json'), JSON.stringify(users, null, 2));
	for (const [apiId, api] of Object.entries(apis))
		fs.writeFileSync(path.join(dir, 'apis', `${apiId}.json`), JSON.stringify(api, null, 2));

	const instance = { dir, port, base: `http://localhost:${port}`, proc: null, output: '' };
	instance.start = async () => {
		instance.proc = spawn(process.execPath, [path.join(repo, 'app.js')], {
			cwd: dir,
			env: { ...process.env, CRAFTS_CONFIG: path.join(dir, 'config.js'), NODE_ENV: 'production' },
			stdio: ['ignore', 'pipe', 'pipe']
		});
		instance.proc.stdout.on('data', d => instance.output += d);
		instance.proc.stderr.on('data', d => instance.output += d);
		const deadline = Date.now() + 20000;
		while (Date.now() < deadline) {
			try {
				const r = await fetch(`${instance.base}/`);
				if (r.ok)
					return;
			} catch { /* todavía arrancando */ }
			await new Promise(resolve => setTimeout(resolve, 150));
		}
		throw new Error('CRAFTS did not start:\n' + instance.output);
	};
	instance.stop = async () => {
		if (instance.proc == null || instance.proc.exitCode != null)
			return;
		const exited = new Promise(resolve => instance.proc.once('exit', resolve));
		instance.proc.kill('SIGINT');
		await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5000))]);
		if (instance.proc.exitCode == null)
			instance.proc.kill('SIGKILL');
	};
	instance.restart = async () => {
		await instance.stop();
		await instance.start();
	};
	instance.cleanup = async () => {
		await instance.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	};
	await instance.start();
	return instance;
}

// petición con autenticación Basic o Bearer
async function request(server, method, urlPath, { auth, token, json, body, contentType, headers = {} } = {}) {
	const h = { ...headers };
	if (auth)
		h.Authorization = 'Basic ' + Buffer.from(auth).toString('base64');
	if (token)
		h.Authorization = 'Bearer ' + token;
	let payload = body;
	if (json !== undefined) {
		payload = JSON.stringify(json);
		h['Content-Type'] = 'application/json';
	}
	if (contentType)
		h['Content-Type'] = contentType;
	const res = await fetch(server.base + urlPath, { method, headers: h, body: payload });
	const text = await res.text();
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		data = text;
	}
	return { status: res.status, data, headers: res.headers };
}

function qs(params) {
	return new URLSearchParams(params).toString();
}

const USERS = {
	root: { login: 'root', password: 'changeme', email: 'root@example.org', created: '2026-01-01T00:00:00.000Z', apis: {} },
	alice: { login: 'alice', password: 'a:b:c', email: 'alice@example.org', firstName: 'A', lastName: 'A', created: '2026-01-01T00:00:00.000Z', apis: {} },
	bob: { login: 'bob', password: 'secreto', email: 'bob@example.org', firstName: 'B', lastName: 'B', created: '2026-01-01T00:00:00.000Z', apis: {} }
};

module.exports = { startMockSparql, startCrafts, request, qs, USERS, freePort };
