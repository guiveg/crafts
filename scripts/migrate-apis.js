#!/usr/bin/env node
// Migra las configuraciones de APIs de un directorio (por defecto ./apis) al esquema actual.
// Sin --write sólo informa de los cambios; con --write guarda cada fichero migrado y deja
// una copia de la versión anterior como <apiId>.json.v2.bak
//
//   npm run migrate              (informe)
//   npm run migrate -- --write   (aplicar)
//   node scripts/migrate-apis.js otraCarpeta --write
const fs = require('node:fs');
const path = require('node:path');
const { migrate } = require('../js/configMigrator');

const args = process.argv.slice(2);
const write = args.includes('--write');
const dir = path.resolve(args.find(arg => !arg.startsWith('--')) ?? 'apis');

let pending = 0;
for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
	const fullPath = path.join(dir, file);
	const original = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
	const { config, changed, fromVersion, notes } = migrate(original);
	if (!changed) {
		console.log(`${file}: up to date`);
		continue;
	}
	pending++;
	console.log(`${file}: needs migration from v${fromVersion}`);
	for (const note of notes)
		console.log(`  - ${note}`);
	for (const ep of config.endpoints ?? []) {
		if (ep.authInfo || ep.sparqlUpdate?.authInfo)
			console.log(`  - warning: endpoint "${ep.id}" has credentials in the configuration`);
	}
	if (write) {
		fs.writeFileSync(`${fullPath}.v${fromVersion}.bak`, JSON.stringify(original, null, 2));
		fs.writeFileSync(fullPath, JSON.stringify(config, null, 2));
		console.log('  migrated');
	}
}
if (pending > 0 && !write)
	console.log(`\n${pending} file(s) need migration. Run again with --write to apply.`);
