// dic-26 (fase 5, paso 2): quién escribe un recurso de un elemento con "write" y qué puede hacer
//
// write.auth:  { issuer, audience, pseudonymScope? }   el emisor (de data/config.js) y la audiencia de los JWT
// write.rules: { create, replace, update, delete }     quién puede cada operación (replace, si falta, como update):
//   "anyone" (sin token), "user" (un JWT válido), "owner" (el usuario de la columna "subject" de la fila) o un rol
// write.roles: { rol: { claim, values } | { file, subject, role } }
//   de un campo del token (uno de sus valores está en "values") o de un fichero de la API (las filas con su
//   seudónimo en la columna "subject" y el rol en la columna "role")
//
// El dueño de la API, root y el token de escritura de la API administran: pueden todo, sin reglas. Sin "rules", sólo
// ellos escriben, como en el paso 1.
const userStore = require('./userStore');
const jwtVerifier = require('./jwtVerifier');
const duckdbManager = require('./duckdbManager');
const util = require('./util');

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
	if (req.token != null) {
		if (!userStore.validateToken(req.token, apiId, true))
			throw Object.assign(new Error('Unauthorized. Your token is not valid'), { status: 401 });
		return { admin: true, via: 'token' };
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
		const subject = jwtVerifier.pseudonym(claims, auth.pseudonymScope ?? apiId);
		req.subject = subject; // para el registro (como hash corto)
		return { user: { subject, claims } };
	}
	return { anonymous: true };
}

// roles del usuario en el elemento (sólo los que se usan en las reglas o se piden)
async function rolesOf(api, mel, mapping, user, names = Object.keys(mel.write?.roles ?? {})) {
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
		else if (def.file != null) {
			const q = util.quoteSqlIdentifier;
			const rows = await duckdbManager.executeQuery(api.config.apiId, mapping.endpoint,
				`SELECT 1 AS ok FROM ${q(def.file)} WHERE ${q(def.subject)} = $1 AND ${q(def.role)} = $2 LIMIT 1`,
				{ params: [ user.subject, name ], alias: def.file });
			if (rows.length > 0)
				out.push(name);
		}
	}
	return out;
}

// comprueba que la identidad puede hacer la operación sobre la fila (current: la fila actual, o null)
async function check(identity, api, mel, mapping, operation, current) {
	if (identity.admin)
		return;
	const rule = ruleOf(mel, operation);
	const deny = () => {
		const message = identity.anonymous
			? 'Unauthorized: this operation needs a user token'
			: 'Forbidden: you cannot do this operation on this resource';
		throw Object.assign(new Error(message), { status: identity.anonymous ? 401 : 403 });
	};
	if (rule == null)
		return deny();
	if (rule.includes('anyone'))
		return;
	if (identity.user == null)
		return deny();
	if (rule.includes('user'))
		return;
	if (rule.includes('owner') && current != null) {
		const col = ownerColumn(mapping.decl);
		if (col != null && current[col] != null && current[col] === identity.user.subject)
			return;
	}
	const roles = rule.filter(r => !SPECIAL.has(r));
	if (roles.length > 0 && (await rolesOf(api, mel, mapping, identity.user, roles)).length > 0)
		return;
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
function policyProblems(mel, decl, files, issuers) {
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
			const roleFile = files.find(f => f.alias === def.file);
			if (roleFile == null)
				problems.push(`the file "${def.file}" of the role "${name}" is not a declared file of the endpoint of the element`);
			else
				for (const col of [ def.subject, def.role ])
					if (!(col in (roleFile.columns ?? {})))
						problems.push(`the column "${col}" of the role "${name}" is not in the file "${def.file}"`);
		}
	}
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
		}
	}
	const usesSubject = decl != null && Object.values(decl.generated ?? {}).some(g => g === 'subject' || g === 'modifiedBy');
	if (usesSubject && auth == null)
		problems.push('the file has "subject" or "modifiedBy" columns, which need "write.auth"');
	return problems;
}

module.exports = { OPERATIONS, hasRules, ruleOf, identify, check, needsCurrent, rolesOf, policyProblems, ownerColumn };
