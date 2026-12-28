// dic-26: guardia de red para los endpoints configurados por usuarios (fase 0, S7)
// Evita que una API publicada por cualquier usuario haga que CRAFTS acceda a la red interna:
// se rechazan las direcciones privadas, de bucle local, de enlace local, etc., comprobando
// la dirección resuelta en el momento de conectar (protege también frente a DNS rebinding).
// Las APIs de root y los hosts de config.trustedHosts quedan exentos.
const dns = require('node:dns');
const net = require('node:net');
const { Agent } = require('undici');
const config = require('./config');

const blockList = new net.BlockList();
for (const [address, prefix] of [
	['0.0.0.0', 8],        // "esta" red
	['10.0.0.0', 8],       // privada
	['100.64.0.0', 10],    // CGNAT
	['127.0.0.0', 8],      // bucle local
	['169.254.0.0', 16],   // enlace local (incluye metadatos de nubes)
	['172.16.0.0', 12],    // privada
	['192.0.0.0', 24],     // asignaciones IETF
	['192.168.0.0', 16],   // privada
	['198.18.0.0', 15],    // pruebas de rendimiento
	['224.0.0.0', 4],      // multidifusión
	['240.0.0.0', 4],      // reservada y difusión
	// dic-26 (revisión): documentación y relé 6to4
	['192.0.2.0', 24],
	['192.88.99.0', 24],
	['198.51.100.0', 24],
	['203.0.113.0', 24]
])
	blockList.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
	['::', 128],           // sin especificar
	['::1', 128],          // bucle local
	['fc00::', 7],         // ULA
	['fe80::', 10],        // enlace local
	['ff00::', 8],         // multidifusión
	['64:ff9b::', 96],     // NAT64 (puede apuntar a IPv4 privadas)
	// dic-26 (revisión): otras formas de llevar una IPv4 dentro de una IPv6, y las reservadas
	['::', 96],            // IPv4 compatible (::a.b.c.d, obsoleta)
	['::ffff:0:0:0', 96],  // IPv4 traducida (SIIT)
	['64:ff9b:1::', 48],   // NAT64 local
	['2002::', 16],        // 6to4 (2002:aabb:ccdd::, una IPv4 cualquiera)
	['100::', 64],         // descarte
	['2001:db8::', 32]     // documentación
])
	blockList.addSubnet(address, prefix, 'ipv6');

function isBlockedAddress(address) {
	const family = net.isIP(address);
	if (family === 4)
		return blockList.check(address, 'ipv4');
	if (family === 6) {
		// IPv4 mapeada en IPv6 (::ffff:a.b.c.d)
		const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
		if (mapped)
			return blockList.check(mapped[1], 'ipv4');
		return blockList.check(address, 'ipv6');
	}
	return true; // lo que no es una IP se bloquea
}

class BlockedDestinationError extends Error {
	constructor(message) {
		super(message);
		this.name = 'BlockedDestinationError';
		this.code = 403;
	}
}

function guardedLookup(hostname, options, callback) {
	dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
		if (error)
			return callback(error);
		const blocked = addresses.find(entry => isBlockedAddress(entry.address));
		if (blocked)
			return callback(new BlockedDestinationError(`Destination "${hostname}" resolves to a non-public address`));
		if (options?.all)
			return callback(null, addresses);
		return callback(null, addresses[0].address, addresses[0].family);
	});
}

const guardedAgent = new Agent({ connect: { lookup: guardedLookup } });

// host o host:puerto en la lista de confianza
function isTrustedUrl(url) {
	const u = url instanceof URL ? url : new URL(url);
	const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
	const port = u.port || (u.protocol === 'https:' ? '443' : '80');
	return config.trustedHosts.some(entry => {
		const e = String(entry).toLowerCase();
		return e === host || e === `${host}:${port}`;
	});
}

// comprobaciones previas que no pasan por la resolución DNS (IPs literales, esquema)
function assertUrlAllowed(url) {
	const u = url instanceof URL ? url : new URL(url);
	if (u.protocol !== 'http:' && u.protocol !== 'https:')
		throw new BlockedDestinationError(`Protocol "${u.protocol}" is not allowed`);
	if (isTrustedUrl(u))
		return { trusted: true };
	const host = u.hostname.replace(/^\[|\]$/g, '');
	if (net.isIP(host) && isBlockedAddress(host))
		throw new BlockedDestinationError(`Destination "${host}" is not a public address`);
	return { trusted: false };
}

module.exports = {
	isBlockedAddress,
	isTrustedUrl,
	assertUrlAllowed,
	guardedAgent,
	BlockedDestinationError
}
