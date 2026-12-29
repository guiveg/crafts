#!/usr/bin/env node
// Compara los recursos que dan dos versiones del código de CRAFTS (dic-26), con los mismos datos: la carpeta del
// servicio (donde se ejecuta: data/config.js, data/users.json, data/secrets.json, apis/) y los mismos puntos SPARQL,
// ficheros y APIs REST. No arranca el servidor ni escribe en la carpeta del servicio (salvo los logs de logs/).
//
//   node scripts/compare-resources.js <apiId> <elementId> (--sample=<n> [--offset=<k>] | --iris=<fichero> | --same-as=<salida.json>)
//        [--code=<carpeta del código>] --out=<salida.json>
//   node scripts/compare-resources.js --diff <a.json> <b.json>
//
// --code: la carpeta con el código que se ejecuta (por defecto, la de este script); p. ej. un "git worktree" de otra
//   rama, con node_modules (un enlace al de esta carpeta vale)
// --sample: toma n IRIs del punto SPARQL del elemento (de sus types, o de su primera prop, con sus restricciones;
//   un elemento delegado en otra API de este servidor, del elemento de esa API)
// --iris: un fichero con una IRI por línea; --same-as: las IRIs de una salida anterior (para comparar lo mismo)
// --diff: compara dos salidas, sin tener en cuenta el orden de los valores de cada etiqueta
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const positional = args.filter(arg => !arg.startsWith('--'));
const usage = () => {
	console.error('Usage: node scripts/compare-resources.js <apiId> <elementId> (--sample=<n> | --iris=<file> | --same-as=<out.json>) [--code=<dir>] --out=<out.json>\n'
		+ '       node scripts/compare-resources.js --diff <a.json> <b.json>');
	process.exit(2);
};

// valores sin orden: los arrays, ordenados; las claves de los objetos, también
function canonical(value) {
	if (Array.isArray(value))
		return value.map(canonical).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0);
	if (value != null && typeof value === 'object')
		return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
	return value;
}
const short = (value, max = 300) => {
	const text = JSON.stringify(value);
	return text == null ? 'undefined' : text.length > max ? text.slice(0, max) + '…' : text;
};

if (args.includes('--diff')) {
	const [a, b] = positional.map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
	if (a == null || b == null)
		usage();
	console.log(`A: ${a.code} (${a.when})\nB: ${b.code} (${b.when})\n${a.apiId}/${a.element}: ${a.iris.length} IRIs in A, ${b.iris.length} in B\n`);
	let same = 0, differ = 0;
	for (const iri of [...new Set([...a.iris, ...b.iris])]) {
		const ra = a.resources[iri], rb = b.resources[iri];
		if (JSON.stringify(canonical(ra)) === JSON.stringify(canonical(rb))) {
			same++;
			continue;
		}
		differ++;
		console.log(`≠ ${iri}`);
		if (ra == null || rb == null) {
			console.log(`    only in ${ra == null ? 'B' : 'A'}`);
			continue;
		}
		for (const label of [...new Set([...Object.keys(ra), ...Object.keys(rb)])].sort()) {
			const va = canonical(ra[label]), vb = canonical(rb[label]);
			if (JSON.stringify(va) !== JSON.stringify(vb))
				console.log(`    ${label}\n      A: ${short(va)}\n      B: ${short(vb)}`);
		}
	}
	const errors = [a, b].map(out => Object.keys(out.errors ?? {}).length);
	console.log(`\n${same} equal, ${differ} different${errors.some(n => n > 0) ? `; errors: ${errors[0]} in A, ${errors[1]} in B` : ''}`);
	process.exit(differ === 0 ? 0 : 1);
}

const [apiId, elementId] = positional;
const out = option('out');
if (apiId == null || elementId == null || out == null)
	usage();
const code = path.resolve(option('code') ?? path.join(__dirname, '..'));
// la configuración de la carpeta del servicio, aunque el código sea de otra carpeta
process.env.CRAFTS_CONFIG ??= path.resolve('data', 'config.js');
const js = name => require(path.join(code, 'js', name));
const userStore = js('userStore');
const secretStore = js('secretStore');
const apiRegistry = js('apiRegistry');
const sparqlClient = js('sparqlClient');
const dataManager = js('dataManager');
const telemetry = js('telemetry');
for (const transport of js('logger').transports)
	if (transport.name === 'console')
		transport.silent = true;

const BATCH = 20;

// IRIs de muestra: del punto SPARQL del elemento (siguiendo la delegación a otra API de este servidor)
async function sample(api, mel, n, offset, qinfo) {
	for (let depth = 0; mel?.source != null && depth < 4; depth++) {
		const ep = api.endpointsById[mel.source.endpoint];
		const other = ep?.type === 'crafts' && ep.api != null ? apiRegistry.get(ep.api) : null;
		if (other == null)
			throw new Error(`"${mel.id}" is delegated to another server: give the IRIs with --iris`);
		api = other;
		mel = other.modelById[mel.source.element];
	}
	const melext = dataManager.getExtendedMel(api, mel);
	const items = [...melext.types, ...melext.props.slice(0, 1)].filter(item => api.endpointsById[item.endpoint]?.type === 'sparql');
	if (items.length === 0)
		throw new Error(`"${mel.id}" has no types or props of a SPARQL endpoint: give the IRIs with --iris`);
	const iris = new Set();
	for (const item of items) {
		if (iris.size >= n)
			break;
		const predicate = item.propiri != null ? `<${item.propiri}>` : item.propexpr ?? 'a';
		const query = `SELECT DISTINCT ?s WHERE {\n?s ${predicate} ?o .\n${(item.restrictions ?? []).join('\n')}\nFILTER(isIRI(?s))\n} LIMIT ${n - iris.size} OFFSET ${offset}`;
		const datos = await sparqlClient.queryEndpoint(api.endpointsById[item.endpoint], query, {}, null, qinfo());
		for (const binding of datos.results?.bindings ?? [])
			iris.add(binding.s.value);
	}
	return [...iris];
}

(async () => {
	await userStore.load();
	await secretStore.load();
	await apiRegistry.loadAll();
	const api = apiRegistry.get(apiId);
	if (api == null)
		throw new Error(`No API "${apiId}" in apis/`);
	const mel = api.modelById[elementId];
	if (mel == null)
		throw new Error(`No element "${elementId}" in the API "${apiId}"`);
	const qinfo = () => ({ quuid: 'compare', apiId, depth: 0, stats: telemetry.newStats(), nocache: true });

	let iris;
	if (option('same-as') != null)
		iris = JSON.parse(fs.readFileSync(option('same-as'), 'utf8')).iris;
	else if (option('iris') != null)
		iris = fs.readFileSync(option('iris'), 'utf8').split('\n').map(line => line.trim()).filter(Boolean);
	else if (option('sample') != null)
		iris = await sample(api, mel, Number(option('sample')), Number(option('offset') ?? 0), qinfo);
	else
		usage();

	const resources = {};
	const errors = {};
	for (let i = 0; i < iris.length; i += BATCH) {
		const batch = iris.slice(i, i + BATCH);
		try {
			const datos = await dataManager.getData({ api, id: elementId, iris: batch }, qinfo(), false);
			for (const resource of datos.data ?? [])
				resources[resource.iri] = resource;
		} catch (error) {
			for (const iri of batch)
				errors[iri] = error.message;
		}
		process.stdout.write(`\r${Math.min(i + BATCH, iris.length)}/${iris.length}`);
	}
	fs.writeFileSync(out, JSON.stringify({ apiId, element: elementId, code, when: new Date().toISOString(), iris, resources, errors }, null, 1));
	console.log(`\n${Object.keys(resources).length} resources written to ${out}${Object.keys(errors).length ? `; ${Object.keys(errors).length} errors (see "errors")` : ''}`);
	process.exit(0);
})().catch(error => {
	console.error(`Error: ${error.message}`);
	process.exit(1);
});
