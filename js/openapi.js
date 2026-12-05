// dic-26: especificación OpenAPI en ficheros YAML (openapi/), en lugar de comentarios JSDoc
// crafts.yaml es la raíz; paths/*.yaml y schemas/*.yaml se combinan con ella
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const config = require('./config');
const { version } = require('../package.json');

const SPEC_DIR = path.join(__dirname, '..', 'openapi');

function isPlainObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// combina b en a; una clave repetida en dos ficheros es un error (evita pisar definiciones)
function merge(a, b, where) {
	for (const [key, value] of Object.entries(b)) {
		if (!(key in a))
			a[key] = value;
		else if (isPlainObject(a[key]) && isPlainObject(value))
			merge(a[key], value, `${where}/${key}`);
		else
			throw new Error(`OpenAPI: "${where}/${key}" is defined twice`);
	}
	return a;
}

function readYaml(file) {
	return YAML.parse(fs.readFileSync(file, 'utf8'));
}

function loadSpec() {
	const spec = readYaml(path.join(SPEC_DIR, 'crafts.yaml'));
	for (const dir of ['schemas', 'paths']) {
		const files = fs.readdirSync(path.join(SPEC_DIR, dir)).filter(f => f.endsWith('.yaml')).sort();
		for (const file of files)
			merge(spec, readYaml(path.join(SPEC_DIR, dir, file)), `${dir}/${file}`);
	}
	spec.info.version = version;
	spec.servers = [{ url: config.scheme + '://' + config.authority + config.prepath }];
	return spec;
}

module.exports = { loadSpec };
