// dic-26 (fase 5, paso 2): quién escribe un recurso de un elemento con "write" y qué puede hacer
//
// write.auth:  { issuer, audience, pseudonymScope? }   el emisor (de data/config.js) y la audiencia de los JWT
// write.rules: { create, replace, update, delete }     quién puede cada operación (replace, si falta, como update):
//   "anyone" (sin token), "user" (un JWT válido), "owner" (el usuario de la columna "subject" de la fila) o un rol
// write.roles: { rol: { claim, values } | { file, subject, role, endpoint? } | { element, label } }
//   de un campo del token (uno de sus valores está en "values"), de un fichero de la API (las filas con su
//   seudónimo en la columna "subject" y el rol en la columna "role"; el fichero es del endpoint del elemento o del
//   de "endpoint") o, en un elemento SPARQL (paso 3), de una etiqueta del recurso del propio usuario (el de la IRI
//   de write.owner.iriTemplate), que vale true
// write.blocked: { element, label } (paso 3, elementos SPARQL): quien tiene esa etiqueta a true no escribe
//
// El dueño de la API, root y el token de escritura de la API administran: pueden todo, sin reglas. Sin "rules", sólo
// ellos escriben, como en el paso 1.
const userStore = require('./userStore');
const jwtVerifier = require('./jwtVerifier');
const duckdbManager = require('./duckdbManager');
const util = require('./util');
const dataManager = require('./dataManager');
const telemetry = require('./telemetry');

const SPECIAL = new Set([ 'anyone', 'user', 'owner' ]);
const OPERATIONS = [ 'create', 'replace', 'update', 'delete' ];

const hasRules = mel => mel?.write?.rules != null;

function ruleOf(mel, operation) {
	const rules = mel.write?.rules;
	if (rules == null)
		return null;
	return rules[operation] ?? (operation === 'replace' ? rules.update : null) ?? null;
}

// identidad de quien escribe: { admin } | { user: { subject, claims } } | { anonymous }
// (los errores son HttpError-compatibles: { status, message })
async function identify(req, api, mel) {
	const apiId = api.config.apiId;
	const owner = userStore.ownerOf(apiId);
	if (req.login != null) {
		if (req.login === 'root' || req.login === owner)
			return { admin: true, via: 'login' };
		throw Object.assign(new Error('Forbidden'), { status: 403 });
	}
	// dic-26 (revisión): el token de escritura de la API administra; otro token (el de lectura que pone un proxy en
	// X-Crafts-Token para todas las peticiones) no impide que escriba el usuario de un JWT
	if (req.token != null && userStore.validateToken(req.token, apiId, true))
		return { admin: true, via: 'token' };
	// el de lectura no escribe, pero tampoco estorba: sin JWT, quien escribe es anónimo ("anyone")
	if (req.token != null && req.jwt == null) {
		if (userStore.validateToken(req.token, apiId, false))
			return { anonymous: true };
		throw Object.assign(new Error('Unauthorized. Your token is not valid'), { status: 401 });
	}
	if (req.jwt != null) {
		const auth = mel.write?.auth;
		if (auth == null)
			throw Object.assign(new Error('Unauthorized: this element does not accept user tokens'), { status: 401 });
		let claims;
		try {
			claims = await jwtVerifier.verify(req.jwt, auth);
		} catch (error) {
			throw Object.assign(new Error(error.message), { status: error.status ?? 401 });
		}
		const subject = jwtVerifier.pseudonym(auth.issuer, claims.sub, auth.pseudonymScope ?? apiId);
		req.subject = subject; // para el registro (como hash corto)
		return { user: { subject, claims } };
	}
	return { anonymous: true };
}

// IRI del recurso del usuario (write.owner.iriTemplate con su seudónimo), o null
function userIri(mel, user) {
	const template = mel.write?.owner?.iriTemplate;
	return template == null ? null : template.replaceAll('{subject}', user.subject);
}
// ¿vale true la etiqueta del recurso del usuario? ({ element, label })
const isTrue = v => Array.isArray(v) ? v.some(isTrue) : v === true || v === 'true' || v === 1 || v === '1';
async function userFlag(api, mel, user, { element, label }, qinfo) {
	const iri = userIri(mel, user);
	if (iri == null || api.modelById[element] == null)
		return false;
	const info = qinfo ?? { apiId: api.config.apiId, stats: telemetry.newStats() };
	const datos = await dataManager.getData({ api, id: element, iris: [ iri ] }, info, false);
	return isTrue(datos.data?.[0]?.[label]);
}

// roles del usuario en el elemento (sólo los que se usan en las reglas o se piden)
async function rolesOf(api, mel, mapping, user, names = Object.keys(mel.write?.roles ?? {}), { qinfo } = {}) {
	const out = [];
	for (const name of names) {
		const def = mel.write?.roles?.[name];
		if (def == null)
			continue;
		if (def.claim != null) {
			const value = user.claims[def.claim];
			const values = Array.isArray(value) ? value : value == null ? [] : [ value ];
			if (values.some(v => def.values.includes(v)))
				out.push(name);
		}
		else if (def.element != null) {
			if (await userFlag(api, mel, user, def, qinfo))
				out.push(name);
		}
		else if (def.file != null) {
			const endpoint = def.endpoint ?? mapping?.endpoint;
			if (endpoint == null)
				continue;
			const q = util.quoteSqlIdentifier;
			const rows = await duckdbManager.executeQuery(api.config.apiId, endpoint,
				`SELECT 1 AS ok FROM ${q(def.file)} WHERE ${q(def.subject)} = $1 AND ${q(def.role)} = $2 LIMIT 1`,
				{ params: [ user.subject, name ], alias: def.file });
			if (rows.length > 0)
				out.push(name);
		}
	}
	return out;
}

// comprueba que la identidad puede hacer la operación sobre la fila (current: la fila actual, o null) y devuelve por
// qué: "admin", "anyone", "user", "owner" o "role"
// (paso 3: en elementos SPARQL, options.owns(user) dice si el usuario es su dueño, y options.qinfo sirve para leer)
async function check(identity, api, mel, mapping, operation, current, { owns, qinfo } = {}) {
	if (identity.admin)
		return 'admin';
	if (identity.user != null && mel.write?.blocked != null && await userFlag(api, mel, identity.user, mel.write.blocked, qinfo))
		throw Object.assign(new Error('Forbidden: this user cannot write'), { status: 403 });
	const rule = ruleOf(mel, operation);
	const deny = () => {
		const message = identity.anonymous
			? 'Unauthorized: this operation needs a user token'
			: 'Forbidden: you cannot do this operation on this resource';
		throw Object.assign(new Error(message), { status: identity.anonymous ? 401 : 403 });
	};
	if (rule == null)
		return deny();
	// lo más fuerte primero: ser dueño o tener un rol da además el control de los recursos embebidos (paso 3)
	if (identity.user != null && rule.includes('owner') && current != null) {
		if (owns != null) {
			if (await owns(identity.user))
				return 'owner';
		}
		else {
			const col = ownerColumn(mapping.decl);
			if (col != null && current[col] != null && current[col] === identity.user.subject)
				return 'owner';
		}
	}
	const roles = rule.filter(r => !SPECIAL.has(r));
	if (identity.user != null && roles.length > 0 && (await rolesOf(api, mel, mapping, identity.user, roles, { qinfo })).length > 0)
		return 'role';
	if (rule.includes('anyone'))
		return 'anyone';
	if (identity.user != null && rule.includes('user'))
		return 'user';
	deny();
}

// columna del creador (generated "subject")
function ownerColumn(decl) {
	return Object.entries(decl.generated ?? {}).find(([, g]) => g === 'subject')?.[0] ?? null;
}

// ¿hace falta la fila actual para decidir? (reglas con "owner")
function needsCurrent(mel, operation) {
	return ruleOf(mel, operation)?.includes('owner') ?? false;
}

// problemas de la política al publicar (decl: el fichero escribible; files: las declaraciones del endpoint)
// paso 3: con sparql, el elemento se escribe en SPARQL (sin fichero); api sirve para ver otros endpoints y elementos
function policyProblems(mel, decl, files, issuers, { api = null, sparql = false } = {}) {
	const problems = [];
	const write = mel.write ?? {};
	const auth = write.auth;
	if (auth != null) {
		if (issuers?.[auth.issuer] == null)
			problems.push(`the issuer "${auth.issuer}" is not configured in this server (issuers in data/config.js)`);
	}
	const roles = write.roles ?? {};
	for (const [name, def] of Object.entries(roles)) {
		if (SPECIAL.has(name))
			problems.push(`"${name}" cannot be the name of a role`);
		if (def.file != null) {
			const where = def.endpoint != null ? api?.config.endpoints.find(ep => ep.id === def.endpoint) : null;
			if (def.endpoint != null && where?.type !== 'files')
				problems.push(`the endpoint "${def.endpoint}" of the role "${name}" is not a files endpoint of the API`);
			if (def.endpoint == null && sparql)
				problems.push(`the role "${name}" needs the "endpoint" of its file`);
			const roleFile = (def.endpoint != null ? where?.files ?? [] : files).find(f => f.alias === def.file);
			if (roleFile == null)
				problems.push(`the file "${def.file}" of the role "${name}" is not a declared file of ${def.endpoint != null ? `the endpoint "${def.endpoint}"` : 'the endpoint of the element'}`);
			else
				for (const col of [ def.subject, def.role ])
					if (!Object.hasOwn(roleFile.columns ?? {}, col))
						problems.push(`the column "${col}" of the role "${name}" is not in the file "${def.file}"`);
		}
	}
	// paso 3: etiquetas del recurso del usuario (roles y bloqueo), sólo en elementos SPARQL con write.owner.iriTemplate
	const flags = [ ...Object.entries(roles).filter(([, def]) => def.element != null).map(([name, def]) => [ `the role "${name}"`, def ]),
		...(write.blocked != null ? [ [ '"blocked"', write.blocked ] ] : []) ];
	for (const [what, def] of flags) {
		if (!sparql)
			problems.push(`${what} reads a label of the resource of the user, which is only for elements written in SPARQL`);
		else if (write.owner?.iriTemplate == null)
			problems.push(`${what} reads a label of the resource of the user, which needs "owner.iriTemplate"`);
		const target = api?.modelById?.[def.element];
		if (target == null)
			problems.push(`${what} uses the element "${def.element}", which is not in the model`);
		else {
			const melext = dataManager.getExtendedMel(api, target);
			if (![ ...melext.props, ...melext.types ].some(item => item.label === def.label))
				problems.push(`${what} uses the label "${def.label}", which is not in the element "${def.element}"`);
		}
	}
	if (!sparql && (write.owner != null || write.generated != null || write.blocked != null))
		problems.push('"owner", "generated" and "blocked" are for elements written in SPARQL (a file declares its "generated" columns)');
	for (const [operation, rule] of Object.entries(write.rules ?? {})) {
		for (const value of rule) {
			if (!SPECIAL.has(value) && !(value in roles))
				problems.push(`unknown role "${value}" in the rule of "${operation}"`);
			if ((value === 'user' || value === 'owner' || !SPECIAL.has(value)) && auth == null)
				problems.push(`the rule of "${operation}" uses "${value}", which needs "write.auth"`);
			if (value === 'owner' && operation === 'create')
				problems.push('"owner" makes no sense in the rule of "create" (the row does not exist yet)');
			if (value === 'owner' && decl != null && ownerColumn(decl) == null)
				problems.push(`the rule of "${operation}" uses "owner", but the file has no column with "generated": "subject"`);
			if (value === 'owner' && sparql && write.owner == null)
				problems.push(`the rule of "${operation}" uses "owner", but the element has no "owner"`);
		}
	}
	const usesSubject = decl != null && Object.values(decl.generated ?? {}).some(g => g === 'subject' || g === 'modifiedBy');
	if (usesSubject && auth == null)
		problems.push('the file has "subject" or "modifiedBy" columns, which need "write.auth"');
	if (sparql && write.owner != null && auth == null)
		problems.push('"owner" is set from the token of the user, which needs "write.auth"');
	return problems;
}

module.exports = { OPERATIONS, hasRules, ruleOf, identify, check, needsCurrent, rolesOf, userIri, policyProblems, ownerColumn };
