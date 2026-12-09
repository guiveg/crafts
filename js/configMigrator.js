// Migración de configuraciones de API al esquema actual (schemaVersion 3)
// Se usa al cargar las APIs (apiRegistry.loadAll), al publicarlas (PUT /apis/{apiId}) y desde
// scripts/migrate-apis.js. Cubre las configuraciones v2 y las de la v3 anteriores al esquema 3:
// - endpoints sin "type": pasan a "sparql"
// - joins v2 (source, inputRegex, inputRegexGroup, inputTransform): pasan a "input"
// - credenciales (authInfo): salen de la configuración y se devuelven como secretos a guardar;
//   el endpoint pasa a referenciarlas con "auth": {"secret": nombre}
// - extractores (iriRegex, inputPars, inputJoin, endpoint, file, output.variable): pasan a
//   "match", "inputs", "source" y "output.label"
// - plantillas SQL (selectTemplate + file + whereTemplate): pasan a una sola "template" con FROM
//   y con los valores como parámetros enlazados ($nombre); las secciones Mustache se conservan
// - variables de las plantillas como texto: pasan a objetos {label}
// - huecos de las plantillas de consultas (dic-26, también en configuraciones del esquema 3): un
//   {{x}} es el término completo en SPARQL y en SQL (ver queryTemplate.js), así que
//   {{{x}}} y {{&x}} pasan a {{x}}; en SPARQL, <{{x}}> (IRI) y "{{x}}" (cadena) pasan a {{x}} y las
//   secciones que recorren listas ({{#l}} <{{.}}>{{/l}}) pasan a {{#l}} {{l}}{{/l}}; en SQL, $x pasa a {{x}}.
//   Sólo cambia lo que ya no es válido, así que se puede aplicar las veces que haga falta

const CURRENT_VERSION = 3;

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

// credenciales -> secreto (si dos endpoints usan las mismas, comparten secreto); url es la del
// endpoint, que pasa a las urls del secreto (dic-26, fase 3)
function moveAuth(target, name, secrets, url) {
	if (target?.authInfo == null)
		return false;
	const { user, password, type } = target.authInfo;
	const same = secrets.find(s => s.user === user && s.password === password && s.type === (type ?? 'digest'));
	const secretName = same?.name ?? name;
	if (same == null)
		secrets.push({ name: secretName, user, password, type: type ?? 'digest', urls: url != null ? [url] : [] });
	else if (url != null && !same.urls.includes(url))
		same.urls.push(url);
	delete target.authInfo;
	target.auth = { secret: secretName };
	return true;
}

function migrateExtractor(ext) {
	if (ext.match != null)
		return ext; // ya está en el formato actual
	const { iriRegex, inputPars, inputJoin, endpoint, file, output, labels, container, transforms, targets, ...rest } = ext;
	const inputNames = new Set((inputPars ?? []).map(par => par.parameter));
	const groups = {};
	const inputTypes = {};
	for (const join of inputJoin ?? []) {
		const type = join.type === 'number' ? 'number' : 'string';
		if (inputNames.has(join.parameter))
			inputTypes[join.parameter] = type;
		else
			groups[join.parameter] = type;
	}
	const migrated = { match: { iriRegex } };
	if (Object.keys(groups).length > 0)
		migrated.match.groups = groups;
	if ((inputPars ?? []).length > 0) {
		migrated.inputs = inputPars.map(par => {
			const input = { name: par.parameter, template: par.template };
			if (inputTypes[par.parameter] != null && inputTypes[par.parameter] !== 'string')
				input.type = inputTypes[par.parameter];
			return input;
		});
	}
	migrated.source = {
		endpoint,
		file,
		join: (inputJoin ?? []).map(join => ({ input: join.parameter, column: join.column }))
	};
	migrated.labels = labels;
	if (container != null)
		migrated.container = container;
	migrated.output = (output ?? []).map(out => {
		const item = { column: out.column, label: out.variable ?? out.label };
		if (out.datatype != null)
			item.datatype = out.datatype;
		return item;
	});
	if (transforms != null) {
		// transformaciones del borrador de la v3 ({variable, template}): pasan a "mustache"
		migrated.transforms = transforms.map(tr => tr.operation == null && tr.template != null
			? { operation: 'mustache', source: tr.source ?? tr.variable, variable: tr.variable, template: tr.template }
			: tr);
	}
	if (targets != null)
		migrated.targets = targets;
	return { ...migrated, ...rest };
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// plantilla SQL antigua -> plantilla completa con parámetros enlazados
function migrateSqlTemplate(qt, notes, where) {
	const { file, selectTemplate, whereTemplate, ...rest } = qt;
	let template = `${selectTemplate ?? ''}\nFROM "${String(file).replaceAll('"', '""')}"\n${whereTemplate ?? ''}`.trim();
	for (const par of qt.parameters ?? []) {
		const name = escapeRegExp(par.label);
		// '{{x}}' o '{{{x}}}' (valor entre comillas) y {{x}} o {{{x}}} -> $x
		// (no toca las secciones {{#x}}, {{^x}} ni {{/x}})
		template = template
			.replace(new RegExp(`'\\{\\{\\{?\\s*${name}\\s*\\}?\\}\\}'`, 'g'), () => `$${par.label}`)
			.replace(new RegExp(`\\{\\{\\{?\\s*${name}\\s*\\}?\\}\\}`, 'g'), () => `$${par.label}`);
	}
	if (/\{\{[^#^/!]/.test(template))
		notes.push(`${where}: the template still interpolates Mustache values that are not parameters; review it`);
	return { ...rest, template };
}

// huecos de una plantilla de consulta al formato actual
const SLOT = String.raw`\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}`;
const DOT = String.raw`\{\{\s*\.\s*\}\}`;
// reemplazo fuera de literales, identificadores entre comillas y comentarios SQL
function replaceInSqlCode(text, pattern, replacer) {
	const skip = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g;
	let out = '';
	let last = 0;
	for (const m of text.matchAll(skip)) {
		out += text.slice(last, m.index).replace(pattern, replacer) + m[0];
		last = m.index + m[0].length;
	}
	return out + text.slice(last).replace(pattern, replacer);
}
function migrateSlots(qt, target, notes, where, legacy) {
	if (typeof qt.template !== 'string')
		return qt;
	const types = new Map((qt.parameters ?? []).map(par => [par.label, par.type ?? '']));
	const base = name => (types.get(name) ?? '').replace('[]', '');
	let t = qt.template
		.replace(/\{\{\{\s*([^{}]+?)\s*\}\}\}/g, '{{$1}}')
		.replace(/\{\{&\s*([^{}]+?)\s*\}\}/g, '{{$1}}');
	if (target === 'files') {
		t = replaceInSqlCode(t, /\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, name) => types.has(name) ? `{{${name}}}` : m);
		t = t.replace(new RegExp(`'${SLOT}'`, 'g'), (m, name) => types.has(name) ? `{{${name}}}` : m);
	} else {
		// secciones con {{.}}: el hueco pasa a ser el del parámetro de la sección
		t = t.replace(new RegExp(String.raw`\{\{#\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}([\s\S]*?)\{\{/\s*\1\s*\}\}`, 'g'), (m, name, body) => {
			if (!new RegExp(DOT).test(body) || !types.has(name))
				return m;
			const item = String.raw`<${DOT}>|"${DOT}"|'${DOT}'|${DOT}`;
			if (types.get(name).endsWith('[]')) {
				const single = body.match(new RegExp(String.raw`^(\s*)(?:${item})(\s*)$`));
				if (single == null) {
					notes.push(`${where}: the section {{#${name}}} repeats more than a value for each item; sections no longer iterate, review it`);
					return m;
				}
				return `{{#${name}}}${single[1]}{{${name}}}${single[2]}{{/${name}}}`;
			}
			return `{{#${name}}}${body.replace(new RegExp(item, 'g'), `{{${name}}}`)}{{/${name}}}`;
		});
		t = t.replace(new RegExp(`<${SLOT}>`, 'g'), (m, name) => base(name) === 'iri' ? `{{${name}}}` : m);
		t = t.replace(new RegExp(`(["'])${SLOT}\\1`, 'g'), (m, quote, name) => base(name) === 'string' ? `{{${name}}}` : m);
	}
	// en una configuración del esquema 3 sin nada que cambiar, la plantilla ya está en el formato actual
	if (t === qt.template && !legacy)
		return qt;
	if (target !== 'files') {
		// una cadena que antes se pegaba sin comillas (fuera de una IRI) ahora es un literal
		try {
			const { sparqlSlotContexts } = require('./queryTemplate');
			const before = qt.template
				.replace(/\{\{\{\s*([^{}]+?)\s*\}\}\}/g, '{{$1}}')
				.replace(/\{\{&\s*([^{}]+?)\s*\}\}/g, '{{$1}}');
			for (const { name, context } of sparqlSlotContexts(before, types.keys())) {
				if (context === 'term' && base(name) === 'string')
					notes.push(`${where}: "{{${name}}}" was pasted as is and now gives a quoted literal ("..."); review it`);
			}
		} catch {
			// plantilla antigua que no se puede analizar (p. ej. con {{.}}): sin aviso
		}
	}
	if (t === qt.template)
		return qt;
	notes.push(`${where}: placeholders updated ({{x}} is now the whole value: <iri>, "string", number or bound SQL parameter)`);
	return { ...qt, template: t };
}
function migrateTemplates(config, notes, legacy) {
	const targets = new Map((config.endpoints ?? []).map(ep => [ep.id, ep.type === 'files' ? 'files' : 'sparql']));
	let changed = false;
	config.queryTemplates = (config.queryTemplates ?? []).map(qt => {
		const migrated = migrateSlots(qt, targets.get(qt.endpoint) ?? 'sparql', notes, `queryTemplates.${qt.id}`, legacy);
		changed ||= migrated !== qt;
		return migrated;
	});
	return changed;
}

function migrate(original) {
	const config = structuredClone(original);
	const notes = [];
	const secrets = [];
	const fromVersion = config.schemaVersion ?? 2;
	if (fromVersion >= CURRENT_VERSION) {
		// dic-26: huecos de las plantillas de las configuraciones del esquema 3 anteriores
		const changed = migrateTemplates(config, notes, false);
		return { config, changed, fromVersion: changed ? fromVersion : null, notes, secrets };
	}

	for (const ep of config.endpoints ?? []) {
		ep.type ??= 'sparql';
		if (moveAuth(ep, `${config.apiId}-${ep.id}`, secrets, ep.sparqlURI))
			notes.push(`endpoints.${ep.id}: credentials moved to secret "${ep.auth.secret}"`);
		if (moveAuth(ep.sparqlUpdate, `${config.apiId}-${ep.id}-update`, secrets, ep.sparqlUpdate?.sparqlURI ?? ep.sparqlURI))
			notes.push(`endpoints.${ep.id}.sparqlUpdate: credentials moved to secret "${ep.sparqlUpdate.auth.secret}"`);
	}
	for (const mel of config.model ?? []) {
		if (Array.isArray(mel.joins))
			mel.joins = mel.joins.map((join, i) => migrateJoin(join, notes, `${mel.id}.joins[${i}] (${join.label})`));
		if (Array.isArray(mel.extractors))
			mel.extractors = mel.extractors.map(migrateExtractor);
	}
	config.queryTemplates = (config.queryTemplates ?? []).map(qt => {
		let migrated = qt;
		if (qt.selectTemplate != null || qt.file != null)
			migrated = migrateSqlTemplate(qt, notes, `queryTemplates.${qt.id}`);
		if (Array.isArray(migrated.variables))
			migrated = { ...migrated, variables: migrated.variables.map(v => typeof v === 'string' ? { label: v } : v) };
		return migrated;
	});
	migrateTemplates(config, notes, true);
	const { schemaVersion, ...rest } = config;
	return {
		config: { schemaVersion: CURRENT_VERSION, ...rest },
		changed: true,
		fromVersion,
		notes,
		secrets
	};
}

module.exports = { migrate, CURRENT_VERSION };
