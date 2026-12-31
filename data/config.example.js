// CRAFTS configuration template
// Copy this file to data/config.js and edit it for your deployment:
//   cp data/config.example.js data/config.js
// data/config.js is ignored by git, so your credentials stay local.
const config = {
	// node server
	port: 8888,
	
	// URI and location preparation
	userPath: "users",
	apisPath: "apis",
	dataPath: "data",
	
	// web server
	scheme: "http",
	authority: "localhost:8888",
	prepath: "",
	
	// users list
	usersFile: "users.json",
	
	// security (fase 0, dic-26)
	// hosts (or host:port) that user APIs may use even if they resolve to private addresses
	// e.g. ["scrapi.example.org", "203.0.113.10"]; APIs owned by root are never restricted
	trustedHosts: [],
	// maximum length of an IRI in requests and resource data
	maxIriLength: 2048,
	// default quotas of each user (root has none); root can change them per user
	// with PATCH /users/{login}/quotas
	defaultQuotas: {
		maxApis: 3,
		maxSecrets: 10, // secrets (credentials of endpoints) per user
		maxFilesBytes: 200 * 1024 * 1024, // 200 MB of files per user
		maxUploadBytes: 50 * 1024 * 1024, // 50 MB per upload
		duckdbMemoryMB: 256, // memory of each DuckDB instance (files endpoint)
		duckdbThreads: 1,
		queryTimeoutMs: 30 * 1000,
		maxQueryRows: 100000
	},
	// limits of the DuckDB instances of root APIs (null = DuckDB default)
	rootLimits: {
		duckdbMemoryMB: null,
		duckdbThreads: null,
		queryTimeoutMs: 5 * 60 * 1000,
		maxQueryRows: 1000000
	},
	
	// deployment and limits (fase 1, dic-26)
	// IP (or list of IPs/ranges) of the reverse proxy trusted for X-Forwarded-For; false if there is none
	// e.g. "192.0.2.10" or ["192.0.2.10", "192.0.2.11"]. Without it, every client gets the proxy's IP
	trustProxy: false,
	// maximum number of IRIs in a call to /resources
	maxIrisPerRequest: 500,
	// maximum size of the HTTP headers, URL included (long /resources URLs); the reverse proxy
	// must also accept them (e.g. large_client_header_buffers in nginx)
	maxHeaderSize: 64 * 1024,
	// absolute maximum size of a file upload (user quotas still apply)
	maxUploadBytes: 2 * 1024 * 1024 * 1024, // 2 GB
	// per-IP limits of registration (POST /users), activation and failed authentications
	// (null disables each one)
	rateLimits: {
		registration: { windowMs: 60 * 60 * 1000, limit: 10 },
		activation: { windowMs: 15 * 60 * 1000, limit: 30 },
		failedAuth: { windowMs: 15 * 60 * 1000, limit: 30 }
	},
	// DuckDB instances not used for idleMs are closed (and reopened on demand)
	duckdbPool: { idleMs: 10 * 60 * 1000 },
	// figures of /health/details, kept in dataPath/file (saved every saveMs and on shutdown) so that they survive a
	// restart, with the history by day (UTC) of the last historyDays days; file: null keeps them only in memory
	metrics: { file: "metrics.json", saveMs: 5 * 60 * 1000, historyDays: 90 },
	// published configurations of each API kept in apisPath/.versions/<apiId>/ to go back to one of them
	// (GET /apis/{apiId}/versions); keep: 0 keeps none
	apiVersions: { keep: 20 },
	// validation of responses against the OpenAPI specification; by default only outside production
	// validateResponses: true,
	
	// issuers of the tokens (JWT) of end users that APIs may accept (write.auth), by name; the pseudonyms of
	// the users are computed with a key that is created in data/pseudonym.key on first use (keep it: with
	// another key, the pseudonyms already stored no longer match anyone)
	issuers: {
		google: {
			issuer: [ "https://accounts.google.com", "accounts.google.com" ],
			jwksUri: "https://www.googleapis.com/oauth2/v3/certs",
			algorithms: [ "RS256" ]
		}
	},

	// root
	root: 'changeme',
	rootEmail: 'changeme@email.com',	
	
	// SMTP server
	smtpServer: {
		host: "YOURSMTPSERVER",
		port: 465,
		secure: true,
		auth: {
			user: 'USER',
			pass: 'PASS'
		}
 	},
 	
 	// default options
 	defaultOptions: {
 	   compactQueries: true,
       singletonArrays: "collapse",
       cache: {
         maxSize: 1024 * 1024 * 1024, // 1 GB
         // maxEntrySize: 50 * 1024 * 1024, // largest cached entry (default: 1/20 of maxSize)
         ttl: 1000 * 60 * 60 * 24 * 3, // 3 days
		 ttlAutopurge: true, // see lru-cache
		 updateAgeOnGet: true // see lru-cache
       },
       endpoints: {
       	 queryPostThreshold: 4 * 1024, // 4 KB
       	 timeoutMs: 60 * 1000, // maximum time to wait for a SPARQL endpoint
    	 maxConcurrentQueries: {
    	 	defaultValue: 4,
    	 	min: 1,
    	 	max: 32
    	 },
    	 resourcePage: {
    	 	defaultValue: 100,
    	 	min: 10,
    	 	max: 300
    	 },
    	 limit: {
    	 	defaultValue: 10000,
    	 	min: 1000,
    	 	max: 100000
    	 }
       }
	},

	// calls to a source (SPARQL query, query on files, call to an API of another server) that take
	// longer than this go to the log as warnings (event "slow")
	slowCallMs: 5000,

	// third-party REST sources (fase 4, dic-26): User-Agent of every request (with a contact, as
	// Wikimedia and OSM ask), hosts that the APIs of non-root users may use (null: any public host),
	// limits per host for the whole server (requests per window and simultaneous requests; these two
	// are the defaults), the largest response and time limit (an endpoint can lower them; the time
	// counts from when the request is sent), the longest wait for a turn within those limits, the most
	// requests to a REST endpoint in one call to an API, and the limits of the hosts that are not in
	// hostLimits (null: no limit of the server for them)
	rest: {
		userAgent: "CRAFTS/3 (https://crafts.gsic.uva.es/; crafts@gsic.uva.es)",
		allowedHosts: null, // e.g. ["*.wikipedia.org", "commons.wikimedia.org", "overpass-api.de"]
		hostLimits: {
			"nominatim.openstreetmap.org": { requests: 1, perMs: 1000, concurrency: 1 },
			"overpass-api.de": { concurrency: 2 }
		},
		maxResponseBytes: 5242880,
		timeoutMs: 15000,
		queueTimeoutMs: 20000,
		maxRequestsPerCall: 100,
		defaultHostLimit: { requests: 20, perMs: 1000, concurrency: 8 }
	}

	// Google Analytics 4 (optional, uncomment to enable): one "api_call" event per request, sent in
	// batches (Measurement Protocol); see README for the parameters to register in GA4
	//, gaMeasurementId: "G-XXXXXXXXXX",
	//gaApiSecret: "YOURSECRET",
	//gaURLbase: "https://www.google-analytics.com/mp/collect"
}

module.exports = config
