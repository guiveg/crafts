const winston = require('winston');
require('winston-daily-rotate-file');

// preparo logger con dos transportes y con manejador de excepciones
const logger = winston.createLogger({
	format: winston.format.combine(
		winston.format.timestamp(),
		winston.format.json({ deterministic: false }) // dic-26: los campos en el orden en que se escriben
	),
	transports: [
		new winston.transports.DailyRotateFile({
			filename: './logs/info-%DATE%.log',
			datePattern: 'YYYY-MM-DD',
			level: 'info',
			maxSize: '50m',
			maxFiles: '30d',
			zippedArchive: true
		}),
		new winston.transports.DailyRotateFile({
			filename: './logs/error-%DATE%.log',
			datePattern: 'YYYY-MM-DD',
			level: 'error',
			maxSize: '50m',
			maxFiles: '180d',
			zippedArchive: true
		})
	],
	exceptionHandlers: [
		new winston.transports.DailyRotateFile({
			filename: './logs/exceptions-%DATE%.log',
			datePattern: 'YYYY-MM-DD',
			maxFiles: '180d',
			zippedArchive: true
		})
	],
	rejectionHandlers: [
		new winston.transports.DailyRotateFile({
			filename: './logs/rejections-%DATE%.log',
			datePattern: 'YYYY-MM-DD',
			maxFiles: '180d',
			zippedArchive: true
		})
	],
	exitOnError: false
});

// nuevo transporte (consola coloreada) si no está en producción
// dic-26: las líneas son objetos planos (event, message y campos); en consola, el mensaje y el
// resto de campos en JSON
if (process.env.NODE_ENV !== 'production') {
	const miformato = winston.format.printf(({ level, message, timestamp, ...rest }) => {
		const text = message == null ? '' : typeof message === 'object' ? JSON.stringify(message) : String(message);
		const fields = Object.keys(rest).length > 0 ? JSON.stringify(rest) : '';
		return `${timestamp} ${level}: ${[text, fields].filter(Boolean).join(' ')}`;
	});

	logger.add(new winston.transports.Console({
		level: 'debug',
		format: winston.format.combine(
			winston.format.colorize(),
			miformato
		),
		handleExceptions: true,
		handleRejections: true
	}));
}


module.exports = logger;