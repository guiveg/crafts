const swaggerJsdoc = require('swagger-jsdoc');
const path = require('node:path');
const config = require('./config');
const { version } = require('../package.json');

const options = {
	swaggerDefinition: {
		openapi: '3.0.0',
		info: {
			title: 'Configurable RESTful APIs For Triple Stores',
			version: version,
			license: {
				name: "Apache 2.0",
				url: "http://www.apache.org/licenses/LICENSE-2.0",
			},
			contact: {
				name: "Guillermo Vega-Gorgojo",
				url: "https://www.gsic.uva.es/members/guiveg",
				email: "guiveg@tel.uva.es",
			}
		},
		servers: [
			{
				url: config.scheme + '://' + config.authority + config.prepath
			}
		]
	},
	apis: [path.join(__dirname, '*.js')], // dic-26: independiente del directorio de trabajo
};

const swaggerSpec = swaggerJsdoc(options);

module.exports = swaggerSpec;