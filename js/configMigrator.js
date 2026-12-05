// dic-26: migración de configuraciones de API antiguas (v2) al esquema actual
// - endpoints sin "type": pasan a "sparql"
// - joins con el formato v2 (source, inputRegex, inputRegexGroup, inputTransform):
//   pasan a "input" con "source" y "transforms"
// Se usa al cargar las APIs (apiRegistry.loadAll) y desde scripts/migrate-apis.js

function migrateJoin(join, notes, where) {
	if (join.input != null)
		return join; // ya está en el formato actual
	const { source, inputRegex, inputRegexGroup, inputTransform, ...rest } = join;
	const label = source ?? 'iri';
	const transforms = [];
	if (inputRegex != null) {
		transforms.push({ operation: 'regex', pattern: inputRegex, replacement: `$${inputRegexGroup ?? 1}` });
		notes.push(`${where}: "inputRegex" becomes a "regex" transform; values that do not match are now kept unchanged instead of being discarded`);
	}
	if (inputTransform != null) {
		const template = inputTransform
			.replaceAll('{{{input}}}', `{{{${label}}}}`)
			.replaceAll('{{input}}', `{{${label}}}`);
		transforms.push({ operation: 'mustache', template });
	}
	const migrated = { ...rest, type: rest.type ?? 'sparql', input: { source: { label } } };
	if (transforms.length > 0)
		migrated.input.transforms = transforms;
	return migrated;
}

function migrate(original) {
	const config = structuredClone(original);
	const notes = [];
	let changed = false;
	for (const ep of config.endpoints ?? []) {
		if (ep.type == null) {
			ep.type = 'sparql';
			changed = true;
		}
	}
	for (const mel of config.model ?? []) {
		if (!Array.isArray(mel.joins))
			continue;
		mel.joins = mel.joins.map((join, i) => {
			if (join.input != null)
				return join;
			changed = true;
			return migrateJoin(join, notes, `${mel.id}.joins[${i}] (${join.label})`);
		});
	}
	return { config, changed, fromVersion: changed ? 2 : null, notes };
}

module.exports = { migrate };
