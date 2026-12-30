#!/usr/bin/env node
// Genera docs/reference/configuration.md a partir del esquema de las configuraciones (openapi/schemas/api.yaml), que es
// el mismo que valida las APIs al publicarlas: la referencia no se escribe a mano y no puede quedarse atrás (dic-26).
// Uso: node scripts/docs-reference.js          escribe el fichero
//      node scripts/docs-reference.js --check  sólo comprueba que está al día (lo usa test/docs.test.js)
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const ROOT = path.join(__dirname, '..');
const SCHEMA = path.join(ROOT, 'openapi', 'schemas', 'api.yaml');
const OUTPUT = path.join(ROOT, 'docs', 'reference', 'configuration.md');

// secciones de la referencia, en orden: cada una es un esquema con nombre o una parte de uno
const SECTIONS = [
	{ title: 'API', anchor: 'api', schema: 'Api', intro: 'The configuration of an API, published with `PUT /apis/{apiId}` and validated against this schema.' },
	{ title: 'Endpoint auth', anchor: 'endpoint-auth', schema: 'EndpointAuth', intro: 'Credentials of an endpoint, by reference to a secret (see the [how-to guides](../how-to/README.md)).' },
	{ title: 'Declared file', anchor: 'declared-file', schema: 'FileDeclaration', intro: 'A file of a `files` endpoint, with its format, column types and primary key.' },
	{ title: 'File extractor', anchor: 'file-extractor', schema: 'FileExtractor', intro: 'Takes labels of a resource from a file of a `files` endpoint.' },
	{ title: 'CRAFTS extractor', anchor: 'crafts-extractor', schema: 'CraftsExtractor', intro: 'Takes labels of a resource from an element of another API (a `crafts` endpoint).' },
	{ title: 'REST extractor', anchor: 'rest-extractor', schema: 'RestExtractor', intro: 'Takes labels of a resource from a third-party REST API (a `rest` endpoint).' },
	{ title: 'REST request', anchor: 'rest-request', schema: 'RestRequest' },
	{ title: 'Join input', anchor: 'join-input', schema: 'JoinInput' },
	{ title: 'Query template', anchor: 'query-template', schema: 'QueryTemplate', intro: 'A parametrized query (SPARQL, SQL or REST), or a template that calls templates of other APIs.' },
	{ title: 'Query parameter', anchor: 'query-parameter', schema: 'QueryParameter' },
	{ title: 'Transforms', anchor: 'transforms', schema: 'TransformsFull', intro: 'Operations applied in order to the values of a label.' },
	{ title: 'Row IRI', anchor: 'row-iri', schema: 'RowIri', intro: 'The IRI of each row of a container (`rowIri`), instead of a blank node: a Mustache template (a string) or a hash (an object with these fields). See the [how-to guide](../how-to/jsonld.md#6-iris-for-the-rows-of-containers).' },
	{ title: 'Row field', anchor: 'row-field', schema: 'RowField', intro: 'A field of the rows of blank nodes of a property (`rows`).' },
	{ title: 'JSON-LD term', anchor: 'json-ld-term', schema: 'JsonldTerm', intro: 'The term of a label in the JSON-LD of the resources (`jsonld.terms`): a string is its predicate (an IRI or a CURIE), null leaves the label out, and an object has these fields (see the [how-to guide](../how-to/jsonld.md)).' }
];
const ANCHORS = Object.fromEntries(SECTIONS.map(s => [ s.schema, s.anchor ]));
ANCHORS.TransformsBasic = 'transforms';
ANCHORS.JsonldField = 'json-ld-term';
ANCHORS.Extractor = 'file-extractor';

// descripción de las propiedades que sólo son una referencia (en OpenAPI 3.0 no admiten description al lado)
const REF_DESCRIPTIONS = {
	EndpointAuth: 'Credentials of the endpoint, by reference to a secret',
	RowIri: 'IRI of each row (instead of a blank node): a template or a hash',
	TransformsBasic: 'Transforms applied in order to each value',
	TransformsFull: 'Transforms applied in order to the labels of each resource (or of each row of the container)',
	JoinInput: 'Values of the resource used as inputs',
	RestRequest: 'The HTTP request',
	WriteRule: 'Who can do the operation: "anyone", "user", "owner" or the name of a role (an array)'
};
const escape = text => String(text).replace(/</g, '&lt;').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ').trim();
const code = value => '`' + (typeof value === 'string' ? value : JSON.stringify(value)) + '`';

function refName(schema) {
	return schema?.$ref?.split('/').pop();
}

function typeOf(schema, schemas) {
	const ref = refName(schema);
	if (ref === 'Extractor')
		return `[file](#file-extractor), [CRAFTS](#crafts-extractor) or [REST](#rest-extractor) extractor`;
	if (ref === 'WriteRule')
		return 'array of string';
	if (ref)
		return `[${SECTIONS.find(s => s.schema === ref)?.title ?? (ref === 'TransformsBasic' ? 'Transforms' : ref === 'JsonldField' ? 'JSON-LD term' : ref)}](#${ANCHORS[ref] ?? ref.toLowerCase()})`;
	if (schema.oneOf)
		return schema.oneOf.map(s => typeOf(s, schemas)).join(' or ');
	if (schema.type === 'array') {
		const items = schema.items ?? {};
		return `array of ${items.properties ? 'objects' : typeOf(items, schemas)}`;
	}
	if (schema.type === 'object' && schema.additionalProperties && typeof schema.additionalProperties === 'object')
		return `map of ${typeOf(schema.additionalProperties, schemas)}`;
	return [ schema.type ?? 'any', schema.format ].filter(Boolean).join(', ');
}

function constraints(schema) {
	const c = [];
	if (schema.enum)
		c.push('one of ' + schema.enum.map(code).join(', '));
	if (schema.items?.enum)
		c.push('items: ' + schema.items.enum.map(code).join(', '));
	if (schema.pattern)
		c.push('pattern ' + code(schema.pattern));
	if (schema.minimum != null)
		c.push('≥ ' + schema.minimum);
	if (schema.maximum != null)
		c.push('≤ ' + schema.maximum);
	if (schema.minItems != null)
		c.push('at least ' + schema.minItems + ' items');
	if (schema.maxItems != null)
		c.push('at most ' + schema.maxItems + ' items');
	if (schema.default !== undefined)
		c.push('default ' + code(schema.default));
	return c.join('; ');
}

// filas de una tabla para las propiedades de un objeto; los objetos y arrays de objetos grandes van a su propia tabla
function collect(schema, prefix, out, nested, schemas, base = '') {
	const required = new Set(schema.required ?? []);
	for (const [ name, prop ] of Object.entries(schema.properties ?? {})) {
		const field = prefix + name;
		const objectItems = prop.type === 'array' && prop.items?.properties ? prop.items : null;
		const object = prop.type === 'object' && prop.properties ? prop : null;
		const big = (objectItems ?? object) && Object.keys((objectItems ?? object).properties).length > 5;
		let type = typeOf(prop, schemas);
		if (prop.type === 'array' && prop.items?.oneOf && !prop.items.oneOf.some(refName))
			type = `array of [objects](#${slug(name)})`;
		if (big)
			type = `${objectItems ? 'array of ' : ''}[${objectItems ? 'objects' : 'object'}](#${slug(base + field)})`;
		const text = prop.description ?? REF_DESCRIPTIONS[refName(prop)];
		const description = [ text, constraints(prop) ].filter(Boolean).map(escape).join(' — ');
		out.push({ field, type, required: required.has(name), description, documented: text != null });
		if (big)
			nested.push({ path: base + field, array: objectItems != null, schema: objectItems ?? object });
		else if (objectItems)
			collect(objectItems, field + '[].', out, nested, schemas, base);
		else if (object)
			collect(object, field + '.', out, nested, schemas, base);
		// mapas de objetos (p. ej. checks: {columna: {geojson: …}})
		else if (prop.type === 'object' && prop.additionalProperties?.properties)
			collect(prop.additionalProperties, field + '.<name>.', out, nested, schemas, base);
	}
}

function slug(text) {
	return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// dic-26: id que GitHub (y la web de la documentación) da a un título: sin lo que no es letra, cifra, espacio, "_" o
// "-", y los espacios como "-" (`model[].types` → modeltypes)
function headingId(title) {
	return title.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}

function table(rows) {
	const lines = [ '| Field | Type | Required | Description |', '| --- | --- | --- | --- |' ];
	for (const r of rows)
		lines.push(`| ${code(r.field)} | ${r.type} | ${r.required ? 'yes' : ''} | ${r.description || '—'} |`);
	return lines.join('\n');
}

function render(schemas) {
	const parts = [
		'# Configuration reference',
		'',
		'<!-- Generated by scripts/docs-reference.js from openapi/schemas/api.yaml: do not edit by hand. -->',
		'',
		'Every API of CRAFTS is a JSON document that follows this schema (`schemaVersion` 3). The same schema validates a',
		'configuration when it is published, so this page always matches what the server accepts. Beyond the schema, the',
		'server checks some rules when an API is published (for instance, that templates and extractors only use names',
		'that exist): they are explained in the [how-to guides](../how-to/README.md).',
		'',
		'Contents: ' + SECTIONS.map(s => `[${s.title}](#${s.anchor})`).join(' · '),
		''
	];
	let missing = 0;
	const emit = (title, level, anchor, schema, intro, base = '', beforeNested = null) => {
		parts.push(`${'#'.repeat(level)} ${title}`, '');
		if (anchor !== headingId(title))
			parts.push(`<a id="${anchor}"></a>`, '');
		if (intro ?? schema.description)
			parts.push(escape(intro ?? schema.description), '');
		const rows = [], nested = [];
		collect(schema, '', rows, nested, schemas, base);
		missing += rows.filter(r => !r.documented).length;
		if (rows.length)
			parts.push(table(rows), '');
		beforeNested?.();
		for (const n of nested)
			emit(code(n.path), level + 1, slug(n.path), n.schema, undefined, n.path + (n.array ? '[].' : '.'));
	};
	for (const section of SECTIONS) {
		const schema = schemas[section.schema];
		if (section.schema === 'Api') {
			// los endpoints son una lista de variantes: una tabla por tipo
			const endpoints = schema.properties.endpoints;
			emit(section.title, 2, section.anchor, schema, section.intro, '', () => {
				parts.push('### Endpoints', '', '`endpoints` is a list of data sources. Each one has an `id` and a `type`, which decides the rest of its fields.', '');
				for (const variant of endpoints.items.oneOf) {
					const type = variant.properties.type.enum[0];
					emit(`Endpoint of type \`${type}\``, 4, `endpoint-${type}`, variant);
				}
			});
		}
		else if (section.schema === 'TransformsFull') {
			parts.push(`## ${section.title}`, '', section.intro, '');
			for (const variant of schema.items.oneOf) {
				const op = variant.properties.operation.enum ?? [ variant.properties.operation.const ];
				emit(`Transform ${op.map(code).join(', ')}`, 3, slug('transform ' + op.join(' ')), variant);
			}
		}
		else if (section.schema === 'JsonldTerm' || section.schema === 'RowIri')
			// un texto, null o un objeto: la tabla es la del objeto
			emit(section.title, 2, section.anchor, schema.oneOf.find(variant => variant.type === 'object'), section.intro);
		else
			emit(section.title, 2, section.anchor, schema, section.intro);
	}
	return { text: parts.join('\n').replace(/\n{3,}/g, '\n\n'), missing };
}

function main() {
	const schemas = YAML.parse(fs.readFileSync(SCHEMA, 'utf8')).components.schemas;
	const { text, missing } = render(schemas);
	if (process.argv.includes('--check')) {
		const current = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, 'utf8') : '';
		if (current !== text) {
			console.error(`${path.relative(ROOT, OUTPUT)} is out of date: run node scripts/docs-reference.js`);
			process.exit(1);
		}
		return;
	}
	fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
	fs.writeFileSync(OUTPUT, text);
	console.log(`${path.relative(ROOT, OUTPUT)} written (${missing} fields without description)`);
}

module.exports = { render };
if (require.main === module)
	main();
