#!/usr/bin/env node
// Migra las configuraciones de APIs de un directorio (por defecto ./apis) al esquema actual.
// No hace falta ejecutarlo: CRAFTS migra las configuraciones al arrancar. Sirve para ver antes
// qué va a cambiar o para migrar sin arrancar el servicio.
// Sin --write sólo informa de los cambios. Con --write guarda cada fichero migrado, deja una
// copia de la versión anterior (<apiId>.json.v2.bak) y pasa las credenciales de los endpoints
// a data/secrets.json (como hace el servicio). Con --write, ejecútalo con el servicio parado:
// si no, el servicio podría sobrescribir data/secrets.json con su copia en memoria.
//
//   npm run migrate              (informe)
//   npm run migrate -- --write   (aplicar)
//   node scripts/migrate-apis.js otraCarpeta --write
const fs = require('node:fs');
const path = require('node:path');
const { migrate } = require('../js/configMigrator');
const configSchema = require('../js/configSchema');

const args = process.argv.slice(2);
const write = args.includes('--write');
const dir = path.resolve(args.find(arg => !arg.startsWith('--')) ?? 'apis');

function backupPath(fullPath, fromVersion) {
	const base = `${fullPath}.v${fromVersion}`;
	if (!fs.existsSync(`${base}.bak`))
		return `${base}.bak`;
	return `${base}-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
}

(async () => {
	// los secretos se guardan a nombre del dueño de cada API
	let userStore, secretStore;
	if (write) {
		userStore = require('../js/userStore');
		secretStore = require('../js/secretStore');
		await userStore.load();
		await secretStore.load();
		// dic-26 (fase 3): los secretos del formato anterior toman sus urls de todas las APIs del
		// servicio al arrancar, así que se migran arrancando CRAFTS, no aquí
		if (secretStore.legacyPending()) {
			console.log('data/secrets.json has the previous format: start CRAFTS once to migrate it, then run this script again');
			process.exit(1);
		}
	}
	let pending = 0;
	let problems = 0;
	for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
		const fullPath = path.join(dir, file);
		const original = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
		const migration = migrate(original);
		const { config, changed, fromVersion, notes, secrets } = migration;
		if (!changed) {
			console.log(`${file}: up to date`);
			continue;
		}
		pending++;
		console.log(`${file}: needs migration from v${fromVersion}`);
		for (const note of notes)
			console.log(`  - ${note}`);
		for (const secret of secrets)
			console.log(`  - endpoint credentials go to the secret "${secret.name}" (data/secrets.json)`);
		try {
			configSchema.validateConfig(config);
		} catch (err) {
			problems++;
			console.log(`  - WARNING: the migrated configuration is not valid: ${err.message}`);
			continue;
		}
		if (!write)
			continue;
		if (secrets.length > 0) {
			const owner = userStore.ownerOf(config.apiId);
			if (owner == null) {
				problems++;
				console.log(`  - not migrated: the API "${config.apiId}" has no owner in data/users.json, so its credentials cannot be stored`);
				continue;
			}
			const names = secretStore.storeMigrated(secrets, owner);
			for (const ep of config.endpoints) {
				for (const target of [ep, ep.sparqlUpdate]) {
					if (target?.auth?.secret != null && names[target.auth.secret] != null)
						target.auth.secret = names[target.auth.secret];
				}
			}
			await secretStore.save();
		}
		fs.writeFileSync(backupPath(fullPath, fromVersion), JSON.stringify(original, null, 2));
		fs.writeFileSync(fullPath, JSON.stringify(config, null, 2));
		console.log('  migrated');
	}
	if (pending > 0 && !write)
		console.log(`\n${pending} file(s) need migration. Run again with --write to apply (with the service stopped), or just start CRAFTS.`);
	if (problems > 0)
		process.exitCode = 1;
})();
