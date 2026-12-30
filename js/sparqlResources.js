// Reglas de escritura en elementos SPARQL (dic-26, fase 5, paso 3)
// Un elemento con "write" y sin extractores se escribe en SPARQL (resourceUpdater.js) con la misma política que en los
// ficheros (writeAuth.js): write.operations, rateLimit, maxBodyBytes, auth, rules y roles. Además:
// - write.owner: { label, iriTemplate? }: la etiqueta con el dueño del recurso. En una propiedad de objeto, la IRI de
//   iriTemplate con el seudónimo del usuario ({subject}); en una de datos, el seudónimo. Con el JWT de un usuario,
//   CRAFTS la pone al crear y no deja que el cliente la fije ni la cambie; la regla "owner" compara con ella. El dueño
//   de la API, root y el token de escritura (administración) la escriben como cualquier otra etiqueta
// - write.generated: { label: "createdAt" | "modifiedAt" }: fecha y hora de creación (fija desde que se crea) y de la
//   última escritura, que pone el servidor (también en administración)
// - write.blocked: { element, label }: quien tiene esa etiqueta a true en su recurso (el de owner.iriTemplate) no escribe
// - roles { element, label }: el rol, si esa etiqueta de su recurso vale true
// Recursos embebidos de un elemento con write.owner (p. ej., anotaciones dentro de un árbol), escritos por un usuario:
// - uno nuevo es de quien lo escribe;
// - uno que ya existe sólo se cambia si quien escribe es su dueño o controla el recurso que lo embebe (es su dueño o
//   tiene un rol de la regla); si no, sólo se enlaza, sin tocar sus datos;
// - quitarlo de la lista (PATCH) pide lo mismo;
// - su dueño y el dueño de quien lo embebe pueden operar sobre él directamente (la regla "owner" vale para los dos),
//   y al borrarlo se quitan también los enlaces que llegan a él desde los recursos que lo embeben
const config = require('./config');
const util = require('./util');
const dataManager = require('./dataManager');
const sparqlClient = require('./sparqlClient');
const resourceUpdater = require('./resourceUpdater');
const writeAuth = require('./writeAuth');
const { HttpError } = require('./http/errors');

const OPERATIONS = [ 'create', 'replace', 'update', 'delete' ];
const GENERATED = new Set([ 'createdAt', 'modifiedAt' ]);
const MAX_PARENTS = 20;

const isSparqlWritable = mel => mel?.write != null && !((mel.extractors ?? []).length > 0);
const exists = objr => Object.keys(objr ?? {}).some(k => k !== 'iri');
const asList = v => v == null ? [] : Array.isArray(v) ? v : [ v ];
const refOf = v => v != null && typeof v === 'object' ? v.iri ?? null : v ?? null;
const badRequest = message => new HttpError(400, 'Invalid request: ' + message);

function requireOperation(mel, operation) {
	if (!new Set(mel.write?.operations ?? OPERATIONS).has(operation))
		throw new HttpError(405, `Operation not allowed on this element: ${operation}`);
}
function checkBodySize(mel, body) {
	const max = mel.write?.maxBodyBytes;
	if (max != null && Buffer.byteLength(JSON.stringify(body ?? null)) > max)
		throw new HttpError(413, `The body is too large (max. ${max} bytes)`);
}

// DUEÑO
const ownerValue = (mel, user) => mel.write.owner.iriTemplate != null ? writeAuth.userIri(mel, user) : user.subject;
const ownerOf = (mel, objr) => mel.write?.owner == null ? null : refOf(asList(objr?.[mel.write.owner.label])[0]);

// el usuario es dueño del recurso, o del recurso que lo embebe (un nivel)
async function owns(api, mel, current, user, qinfo) {
	if (mel.write?.owner != null && ownerOf(mel, current) === ownerValue(mel, user))
		return true;
	for (const parent of await parentsOf(api, mel, current.iri, qinfo))
		if (ownerOf(parent.mel, parent.objr) === ownerValue(parent.mel, user))
			return true;
	return false;
}
// propiedades que embeben el elemento desde elementos con write.owner: { mel, item, endpoint, predicate }
function embeddingProps(api, mel) {
	const out = [];
	for (const other of api.config.model) {
		const omel = api.modelById[other.id];
		if (omel.write?.owner == null || !isSparqlWritable(omel))
			continue;
		for (const w of resourceUpdater.writableItems(api, omel))
			if (w.item.targetId === mel.id && w.item.embed === true && !w.inverse)
				out.push({ mel: omel, item: w.item, endpoint: w.endpoint, predicate: w.item.propiri });
	}
	return out;
}
// recursos que embeben uno (como mucho MAX_PARENTS por propiedad), con su representación
async function parentsOf(api, mel, iri, qinfo) {
	const out = [];
	if (!util.isValidIri(iri, config.maxIriLength))
		return out;
	for (const p of embeddingProps(api, mel)) {
		const ep = api.endpointsById[p.endpoint];
		const datos = await sparqlClient.queryEndpoint(ep,
			`SELECT DISTINCT ?r WHERE { ?r <${p.predicate}> <${iri}> } LIMIT ${MAX_PARENTS}`, {}, null, qinfo);
		for (const b of datos.results?.bindings ?? [])
			if (b.r?.type === 'uri')
				out.push({ mel: p.mel, objr: await read(api, p.mel, b.r.value, qinfo) });
	}
	return out;
}
async function read(api, mel, iri, qinfo) {
	dataManager.deleteResourceCache(api, mel.id, iri);
	const datos = await dataManager.getData({ api, id: mel.id, iris: [ iri ] }, qinfo, true);
	return datos.data?.[0] ?? { iri };
}

// el dueño de un recurso nuevo (user) o el de uno que existe (current): el cliente no lo fija ni lo cambia
function setOwner(mel, body, value, { creating }) {
	const label = mel.write?.owner?.label;
	if (label == null)
		return;
	const given = asList(body[label]).map(refOf);
	if (given.length > 1 || (given.length === 1 && given[0] !== value))
		throw badRequest(`"${label}" is set by the server`);
	if (value == null) {
		if (!creating)
			delete body[label];
		return;
	}
	// se respeta un objeto embebido con la misma IRI (p. ej., el creador con sus datos)
	if (given.length === 0)
		body[label] = value;
}
// fechas del servidor
function setGenerated(mel, body, current, now) {
	for (const [ label, kind ] of Object.entries(mel.write?.generated ?? {})) {
		if (kind === 'createdAt')
			body[label] = current != null && current[label] != null ? current[label] : now;
		else if (kind === 'modifiedAt')
			body[label] = now;
	}
}

// RECURSOS EMBEBIDOS (escritos por un usuario; user null: administración, sólo las fechas del servidor)
async function guardEmbedded(api, mel, body, ctx, control) {
	const melext = dataManager.getExtendedMel(api, mel);
	for (const prop of melext.props) {
		if (prop.targetId == null || prop.embed !== true || body[prop.label] == null)
			continue;
		const target = api.modelById[prop.targetId];
		const values = [];
		for (const v of asList(body[prop.label]))
			values.push(await guardValue(api, target, v, ctx, control));
		body[prop.label] = Array.isArray(body[prop.label]) ? values : values[0];
	}
}
async function guardValue(api, mel, v, ctx, control) {
	if (mel == null || v == null || typeof v !== 'object' || typeof v.iri !== 'string')
		return v;
	const policed = mel.write != null && isSparqlWritable(mel) && (mel.write.owner != null || mel.write.generated != null);
	if (!policed) {
		await guardEmbedded(api, mel, v, ctx, control);
		return v;
	}
	const current = await read(api, mel, v.iri, ctx.qinfo);
	const existed = exists(current);
	if (ctx.user != null) {
		if (!existed)
			setOwner(mel, v, ownerValue(mel, ctx.user), { creating: true });
		else {
			const mine = control || (mel.write.owner != null && ownerOf(mel, current) === ownerValue(mel, ctx.user));
			if (!mine)
				return v.iri; // sólo el enlace
			setOwner(mel, v, ownerOf(mel, current), { creating: false });
			// sus etiquetas presentes se reescriben (no se añaden a las que tenía)
			v[resourceUpdater.REPLACE] = true;
		}
	}
	setGenerated(mel, v, existed ? current : null, ctx.now);
	await guardEmbedded(api, mel, v, ctx, true);
	return v;
}
// ¿puede quitar el usuario este recurso embebido de la lista? (su dueño, o quien controla el que lo embebe)
async function canDetach(api, target, ref, ctx, control) {
	if (control || ctx.user == null || ref == null || target?.write?.owner == null || !isSparqlWritable(target))
		return true;
	const current = await read(api, target, ref, ctx.qinfo);
	return !exists(current) || ownerOf(target, current) === ownerValue(target, ctx.user);
}

// AUTORIZACIÓN: { control } (si quien escribe controla también los recursos embebidos)
async function authorize(identity, api, mel, operation, current, qinfo) {
	if (identity == null || identity.admin)
		return { control: true };
	let reason;
	try {
		reason = await writeAuth.check(identity, api, mel, null, operation, current,
			{ owns: user => owns(api, mel, current, user, qinfo), qinfo });
	} catch (error) {
		throw new HttpError(error.status ?? 403, error.message);
	}
	// controla los embebidos quien crea, quien tiene un rol de la regla y el dueño (aunque la regla no lo pida)
	const control = operation === 'create' || reason === 'owner' || reason === 'role'
		|| (identity.user != null && exists(current) && await owns(api, mel, current, identity.user, qinfo));
	return { control };
}
const contextOf = (identity, qinfo) => ({ user: identity?.user ?? null, qinfo, now: new Date().toISOString() });

// PUT: { created, datos }
async function put(api, mel, iri, body, { identity, qinfo, ifNoneMatch = false, precondition } = {}) {
	checkBodySize(mel, body);
	let created;
	const datos = await resourceUpdater.putResource(iri, body, mel, api, qinfo, { precondition, prepare: async current => {
		const existed = exists(current);
		if (existed && ifNoneMatch)
			throw new HttpError(412, 'Precondition failed: the resource already exists');
		const operation = existed ? 'replace' : 'create';
		requireOperation(mel, operation);
		const { control } = await authorize(identity, api, mel, operation, current, qinfo);
		const ctx = contextOf(identity, qinfo);
		const next = structuredClone(body);
		if (ctx.user != null && mel.write.owner != null)
			setOwner(mel, next, existed ? ownerOf(mel, current) : ownerValue(mel, ctx.user), { creating: !existed });
		setGenerated(mel, next, existed ? current : null, ctx.now);
		await guardEmbedded(api, mel, next, ctx, control);
		created = !existed;
		return next;
	} });
	return { created, datos };
}

// PATCH
const labelOf = path => path.split('/')[1]?.replace(/~1/g, '/').replace(/~0/g, '~');
async function patch(api, mel, iri, operations, { identity, qinfo, precondition } = {}) {
	checkBodySize(mel, operations);
	requireOperation(mel, 'update');
	return resourceUpdater.patchResource(iri, operations, mel, api, qinfo, { precondition, prepare: async current => {
		const ctx = contextOf(identity, qinfo);
		if (ctx.user != null && !exists(current))
			throw new HttpError(404, 'Resource not found');
		const { control } = await authorize(identity, api, mel, 'update', current, qinfo);
		const melext = dataManager.getExtendedMel(api, mel);
		const fixed = new Set(Object.keys(mel.write.generated ?? {}));
		if (ctx.user != null && mel.write.owner != null)
			fixed.add(mel.write.owner.label);
		// lo que se quita de cada lista, siguiendo las operaciones en orden sobre una copia
		const state = structuredClone(current);
		const out = [];
		for (const op of operations) {
			const label = labelOf(op.path);
			if (fixed.has(label))
				throw badRequest(`"${label}" is set by the server`);
			const prop = melext.props.find(p => p.label === label);
			const embedded = prop?.targetId != null && prop.embed === true ? api.modelById[prop.targetId] : null;
			const index = op.path.split('/')[2];
			const list = asList(state[label]);
			const removed = index == null ? (op.op === 'add' && state[label] == null ? [] : list)
				: index === '-' || op.op === 'add' ? [] : [ list[Number(index)] ];
			let value = op.value;
			if (embedded != null) {
				// lo que sigue en la lista (vuelve en el valor nuevo) no se quita
				const kept = new Set(op.op === 'remove' ? [] : asList(value).map(refOf));
				for (const old of removed)
					if (!kept.has(refOf(old)) && !await canDetach(api, embedded, refOf(old), ctx, control))
						throw new HttpError(403, `Forbidden: you cannot remove "${refOf(old)}" from "${label}"`);
				if (op.op !== 'remove' && value != null) {
					const guarded = [];
					for (const v of asList(value))
						guarded.push(await guardValue(api, embedded, v, ctx, control));
					value = Array.isArray(value) ? guarded : guarded[0];
				}
			}
			out.push(op.op === 'remove' ? op : { ...op, value });
			// la copia, como la dejará la operación
			if (index == null) {
				if (op.op === 'remove')
					delete state[label];
				else
					state[label] = value;
			}
			else {
				const next = [ ...list ];
				if (index === '-')
					next.push(value);
				else if (op.op === 'add')
					next.splice(Number(index), 0, value);
				else if (op.op === 'remove')
					next.splice(Number(index), 1);
				else
					next.splice(Number(index), 1, value);
				state[label] = next;
			}
		}
		for (const [ label, kind ] of Object.entries(mel.write.generated ?? {}))
			if (kind === 'modifiedAt')
				out.push({ op: 'add', path: `/${label.replace(/~/g, '~0').replace(/\//g, '~1')}`, value: ctx.now });
		return out;
	} });
}

// DELETE
async function remove(api, mel, iri, { identity, qinfo, precondition } = {}) {
	requireOperation(mel, 'delete');
	return resourceUpdater.deleteResource(iri, mel, api, qinfo, { precondition, prepare: async current => {
		if (identity != null && !identity.admin && !exists(current)) {
			// a quien no puede borrarlo no se le dice si existe
			if (writeAuth.ruleOf(mel, 'delete')?.some(r => r === 'anyone' || r === 'user'))
				throw new HttpError(404, 'Resource not found');
			await authorize(identity, api, mel, 'delete', current, qinfo);
			throw new HttpError(404, 'Resource not found');
		}
		await authorize(identity, api, mel, 'delete', current, qinfo);
		// con dueño, se quitan los enlaces desde los recursos que lo embeben
		const unlink = mel.write.owner == null ? []
			: embeddingProps(api, mel).map(p => ({ endpoint: p.endpoint, predicate: p.predicate }));
		return { unlink };
	} });
}

// PROBLEMAS AL PUBLICAR (además de los de writeAuth.policyProblems)
function policyProblems(api, mel) {
	const problems = [];
	const write = mel.write;
	if (mel.writable === false || mel.source != null)
		problems.push('a read-only or delegated element cannot have "write"');
	const items = resourceUpdater.writableItems(api, mel);
	if (items.length === 0)
		problems.push('it has no label that can be written (types or props with a single property in an endpoint with "sparqlUpdate")');
	const writable = label => items.find(w => w.item.label === label) ?? null;
	if (write.owner != null) {
		const w = writable(write.owner.label);
		if (w == null)
			problems.push(`the "owner" label "${write.owner.label}" is not a label that can be written`);
		else if (w.inverse || w.item.proptype == null)
			problems.push(`the "owner" label "${write.owner.label}" must be a direct property`);
		else if (w.item.proptype === 'object' && write.owner.iriTemplate == null)
			problems.push(`the "owner" label "${write.owner.label}" is an object property: it needs "iriTemplate"`);
		else if (w.item.proptype !== 'object' && write.owner.iriTemplate != null)
			problems.push(`the "owner" label "${write.owner.label}" is a datatype property: it takes the pseudonym, without "iriTemplate"`);
		if (write.owner.iriTemplate != null && !write.owner.iriTemplate.includes('{subject}'))
			problems.push('"owner.iriTemplate" must contain "{subject}"');
	}
	for (const [ label, kind ] of Object.entries(write.generated ?? {})) {
		const w = writable(label);
		if (!GENERATED.has(kind))
			problems.push(`unknown value "${kind}" of "generated" (createdAt or modifiedAt)`);
		if (w == null || w.inverse || w.item.proptype !== 'datatype')
			problems.push(`the "generated" label "${label}" must be a datatype property that can be written`);
		if (label === write.owner?.label)
			problems.push(`the label "${label}" cannot be "owner" and "generated"`);
	}
	return problems;
}

module.exports = { isSparqlWritable, put, patch, remove, policyProblems, checkBodySize };
