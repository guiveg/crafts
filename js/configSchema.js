// Validación de configuraciones de API con el esquema Api de la especificación OpenAPI
// dic-26 (fase 2): el validador OpenAPI ya no comprueba el cuerpo de PUT /apis/{apiId}, porque
// también se aceptan configuraciones antiguas; se migran y después se validan aquí
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { loadSpec } = require('./openapi');

let validator = null;

function getValidator() {
	if (validator == null) {
		const ajv = new Ajv({ allErrors: true, strict: false });
		addFormats(ajv);
		ajv.addSchema({ $id: 'crafts', components: loadSpec().components });
		validator = ajv.getSchema('crafts#/components/schemas/Api');
	}
	return validator;
}

// lanza un error con los problemas encontrados (como mucho, los cinco primeros)
function validateConfig(config) {
	const validate = getValidator();
	if (validate(config))
		return;
	const problems = validate.errors
		// los "oneOf" repiten el problema por cada alternativa; me quedo con los más concretos
		.filter(error => error.keyword !== 'oneOf' && error.keyword !== 'if')
		.slice(0, 5)
		.map(error => `${error.instancePath || '/'} ${error.message}` +
			(error.params?.additionalProperty ? ` ("${error.params.additionalProperty}")` : '') +
			(error.params?.allowedValues ? ` (${error.params.allowedValues.join(', ')})` : ''));
	throw new Error(problems.join('; '));
}

module.exports = { validateConfig };
