CRAFTS: Configurable REST APIs over Files, Triplestores and Services
==========
CRAFTS (Configurable REST APIs over Files, Triplestores and Services) is a configurable generator of REST APIs over heterogeneous data sources.
Knowledge engineers configure an API over SPARQL endpoints, tabular data files (CSV, JSON or Parquet, queried with
DuckDB), third-party REST APIs, and other CRAFTS or SCRAPI APIs, which it can compose.
Web developers can then use a CRAFTS API to read and write Linked Open Data and tabular data alike: CRAFTS translates
API calls into SPARQL or SQL and delivers resources as JSON, and also as JSON-LD, Turtle or N-Triples.
The API of CRAFTS is uniform, domain-independent, and described with the OpenAPI specification, as is each API it serves.

Until version 3, CRAFTS stood for *Configurable REST APIs For Triple Stores*, the title of the publication below.

The documentation of version 3 is in [`docs/`](docs/README.md): a tutorial, how-to guides (reading SPARQL stores,
files and REST services, composition, secrets, writes, JSON-LD and Turtle, provenance, deployment and migration from
version 2), the reference of the configuration and explanations of how CRAFTS works, its security model and writes.


Please cite CRAFTS as:

> G. Vega-Gorgojo, "CRAFTS: Configurable REST APIs for Triple Stores," in IEEE Access, vol. 10, pp. 32426-32441, 2022, doi: 10.1109/ACCESS.2022.3160610.

[Get the publication PDF](https://ieeexplore.ieee.org/document/9737489)

Target audience
==========
* Web developers struggling with Linked Open Data
* Semantic Web practitioners


Key features
==========
* Generic approach for creating REST APIs over Linked Open Data and tabular data
* Expose RDF resources through a CRAFTS API, as JSON, JSON-LD, Turtle or N-Triples
* Read and write operations over resources in triplestores and in files
* Easy formulation of parametrized SPARQL and SQL queries
* Access to multiple triplestores
* "Files" endpoints: upload CSV, JSON or Parquet files and query them with [DuckDB](https://duckdb.org)
* Third-party REST APIs as sources, and composition of CRAFTS and SCRAPI APIs
* Integration of SPARQL, file, REST and composed data in the same resource model


What's new in version 3
==========
* **Files endpoints.** Besides `sparql` endpoints, an API configuration can declare endpoints of type `files`. Files uploaded to such an endpoint are materialized as DuckDB tables, one per file.
* **File management.** Files are created or replaced, listed, downloaded and deleted through the API:
  * `GET /apis/{apiId}/{endpoint}/files` — list the files of an endpoint
  * `GET /apis/{apiId}/{endpoint}/files/{alias}` — download a file
  * `PUT /apis/{apiId}/{endpoint}/files/{alias}` — create or replace a file (`text/csv`, `application/json` or `application/vnd.apache.parquet`)
  * `DELETE /apis/{apiId}/{endpoint}/files/{alias}` — delete a file
* **Extractors over files.** Resource models can include extractors bound to a files endpoint. An extractor takes values from the IRI of a resource (named groups of `match.iriRegex`, with their types) or builds them with templates (`inputs`), joins them with file columns (`source.join`), maps columns to output labels with an XSD datatype, `iri`, `wkt` or `json` (`output`; a `json` column, such as a column of labels in several languages, gives its JSON value: object, array, text or number), and applies the usual transforms and targets. Besides `mustache`, `regex`, `toNumber`, `toString`, `lowercase`, `uppercase` and `trim`, a transform can be `map`: `{"operation": "map", "mappings": {"A": "alta", "X": null}}` translates each value by its text into any JSON value (text, number, object or array), keeps the ones without a key and removes the ones mapped to `null`. A `mustache` template reaches the fields of an object value (`{{label.es}}`). In query templates over files, a variable of type `json` gives a literal with datatype `rdf:JSON` whose value is the JSON text of a JSON column, or of a list or struct of the file. CRAFTS translates it into SQL queries over DuckDB, so a single resource can combine data from SPARQL and file endpoints.
* **Parametrized SQL queries.** A query template over a files endpoint is one SQL statement (DuckDB dialect). Files are referenced by their alias (`FROM parcelas JOIN arboles USING (…)`). The statement is checked when the API is published.
* **The same placeholders in SPARQL and SQL templates.** In every query template, `{{name}}` stands for the whole value of the parameter `name`, written according to its type, so the template never adds quotes or angle brackets:
  * in SPARQL, an `iri` becomes `<http://…>`, a `string` an escaped literal `"…"` (a language tag or datatype can follow: `{{name}}@es`), numbers and booleans are written as such, and a list gives its values separated by spaces (`VALUES ?taxon { {{taxa}} }`). Inside an IRI (`<https://example.org/{{inventory}}/Tree>`) the value is percent-encoded as part of the IRI;
  * in SQL, it becomes a bound parameter (`$name`, also for lists, e.g. `list_contains({{ids}}, plotId)`): values are never inserted in the text.

  Sections include or leave out a part of the template: `{{#name}}…{{/name}}` only if the parameter has a value (given in the request or by default; `true` for a boolean; a non-empty list) and `{{^name}}…{{/name}}` otherwise; they do not iterate. A placeholder may not be inside a literal or a quoted identifier (use `CONCAT` or `||`), and `{{{name}}}`, `{{&name}}`, `{{.}}`, partials and names that are not parameters are rejected when the API is published. An optional parameter without a value leaves an empty placeholder in SPARQL and is `NULL` in SQL. For example:

  ```
  SELECT ?plot WHERE { ?plot <http://ex.org/inProvince> {{province}} . {{#minArea}}FILTER (?area >= {{minArea}}){{/minArea}} }
  SELECT plotId FROM parcelas WHERE province = {{province}} {{#minArea}}AND area >= {{minArea}}{{/minArea}}
  ```
* **Query parameters with constraints.** Parameters of query templates (SPARQL or SQL) have a type (`iri`, `string`, `number`, `integer`, `boolean`, or lists such as `integer[]`) and may declare `default`, `min`, `max`, `enum`, `pattern` and `maxItems`. Wrong values are rejected with 400 before running the query.
* **Declared files.** A files endpoint may declare its files (`files`: alias, format, column types, primary key and CSV options). Uploads are then read with the declared types (a code such as `"01"` stays a string) and rejected with 422 if columns are missing, values do not fit their type, the primary key is repeated or empty, or the format differs. The primary key is also declared in DuckDB (`PRIMARY KEY`, with its index), which speeds up lookups by key. Undeclared files keep automatic type detection.
* **Datasets.** Files endpoints with the same `dataset` name in APIs of the same owner share their files: they are uploaded once, counted once in the quota, and the caches of every API using them are cleaned on upload. A dataset is deleted when no API uses it.
* **Secrets.** Credentials of endpoints are not written in API configurations: an endpoint references a secret (`"auth": {"secret": "name"}`, also in `sparqlUpdate`). Secrets are kept in `data/secrets.json` (not tracked by git) and `GET /apis/{apiId}` never returns credentials. Since phase 3:
  * each secret belongs to a user, who manages it with `GET /users/{login}/secrets` and `GET`, `PUT` and `DELETE /users/{login}/secrets/{name}` (root sees all of them with `GET /secrets`); responses never include passwords or tokens, and the number of secrets per user is limited by the `maxSecrets` quota;
  * a secret is `{"type": "bearer", "token": …}` (an API token of CRAFTS or SCRAPI) or `{"type": "basic" | "digest", "user": …, "password": …}`, and must list in `urls` the URL prefixes it can be sent to (scheme, host, port and path, cut at `/`): an endpoint whose URL is not under one of them cannot use it, and its credentials never follow a redirection outside them. List several URLs to use one token with several APIs of a server;
  * `sharedWith` lists other users that can use the secret in their APIs with `"auth": {"secret": "name", "owner": "login"}`. Without `owner`, the secret is looked up among those of the owner of the API and then among those of root, so the same configuration can be published on different servers;
  * a secret cannot be changed or deleted if an API that uses it would stop working (409); when a user is deleted, their secrets are deleted too;
  * the previous format of `data/secrets.json` (`{name: {user, password, type, users}}`) is migrated when CRAFTS starts: secrets become root's, `users` becomes `sharedWith`, their `urls` are taken from the endpoints of the APIs that use them (a secret that no API uses gets none and cannot be used until they are set), and the previous file is kept as `data/secrets.json.v1.bak`.
* **OpenAPI per API.** `GET /apis/{apiId}/openapi.json` returns an OpenAPI 3.0 specification generated from the configuration of the API, and `/apis/{apiId}/docs/` shows it with Swagger UI, like `/docs/` for CRAFTS: each query template is an operation with its parameters and constraints, and each model element has its read (and, if writable, write) operations and a schema of its resources. These operations use the paths `/apis/{apiId}/query/{queryId}`, `/apis/{apiId}/resource/{elementId}` and `/apis/{apiId}/resources/{elementId}`, equivalent to the ones with `?id=`.
* **Datatypes of written values.** A datatype property may declare `datatype` (e.g. `xsd:date`, `xsd:integer` or `xsd:string`): written values get that datatype and are rejected with 400 if they do not fit. Without it, the datatype is inferred from the JSON value (only complete ISO 8601 strings become `xsd:dateTime`).
* **API options.** `options.maxIris` lowers the number of IRIs per call to `/resources` for an API; `options.cache.storeEmpty` also caches resources without data; `writable: false` makes a model element read-only (PUT, PATCH and DELETE return 405).
* **Graceful shutdown.** On `SIGTERM`/`SIGINT` the server stops accepting requests, waits for ongoing ones and closes the DuckDB instances.
* **Removed:** dumps (`/apis/{apiId}/dumps`) are no longer supported.
* **Who reads an API.** An API is read with one of its tokens, or by its owner or root with their user and password; other users need its read token too, and `GET /apis` lists only the APIs of the user who asks (root sees all). The documentation of an API (`/apis/{apiId}/docs/`) is public.
* **Query results as CSV, NDJSON or Parquet.** `GET /apis/{apiId}/query` takes `format=csv`, `ndjson` or `parquet` (or the same `Accept` types). For templates over files endpoints, DuckDB writes the result and CRAFTS sends it as a stream, without the maximum of rows of JSON answers; other templates have `csv` and `ndjson` made from their results. See [Declare files and write SQL query templates](docs/how-to/files-sql.md#5-query-templates-in-sql).
* **Validation without publishing.** `POST /apis/{apiId}/validate` runs the checks of `PUT /apis/{apiId}` on a configuration and saves nothing: it answers with the same error, or with what publishing it would change (elements, query templates and endpoints added, removed and changed), the files endpoints whose files would be deleted and the APIs that use it. See [Check a configuration before publishing it](docs/how-to/validate.md).
* **Versions of each API.** Every published configuration is kept as a numbered version (the 20 most recent): `GET /apis/{apiId}/versions` lists them, `GET /apis/{apiId}/versions/{version}` gives one and `POST /apis/{apiId}/versions/{version}/restore` publishes it again, with the checks of `PUT`. See [Go back to a previous version of an API](docs/how-to/versions.md).
* **State of the service.** `GET /health` (public, not logged) answers `ok` or `degraded` (the last call to some endpoint failed) with the version and uptime, for monitors. `GET /health/details` (root) and `GET /apis/{apiId}/health` (its owner) give each endpoint with its calls, errors, latencies and last success and failure, the requests by kind, the cache and the history by day; `?probe=true` also tries the SPARQL and files endpoints. The figures are kept in `data/metrics.json`, so they survive restarts. See [Deploy CRAFTS](docs/how-to/deploy.md#5-monitor-it).
* **JSON-LD, Turtle and N-Triples of the resources.** An API with `jsonld` in its configuration also answers `/resource` and `/resources` in JSON-LD, with `Accept: application/ld+json` or `?format=jsonld`; without asking for it, the JSON does not change. The keys are the same labels, and each element has a public context at `/apis/{apiId}/context.jsonld?id={element}`. The terms of most labels are deduced (`propiri`, simple `propexpr`, the datatypes of props and outputs, the terms of other APIs of the server with `jsonld`); `jsonld.terms` gives the predicates of file and REST columns, changes deduced terms or leaves labels out (`null`), and `jsonld.prefixes` declares the prefixes of its CURIEs. Labels without a term are left out, and the publication lists them in `warnings`. Values are written so that their triples are right: decimals as text, texts with a language tag as a language map, and objects as JSON literals. A term with `via` puts the value in an intermediate node, as GeoSPARQL asks for geometries (`{"@id": "geo:asWKT", "via": "geo:hasGeometry", "viaIri": "{{{iri}}}/geometry"}`: a blank node, or one with an IRI shared by the labels with the same `via` and `viaIri`). The same triples also come in Turtle (`Accept: text/turtle` or `?format=ttl`) and N-Triples (`Accept: application/n-triples` or `?format=nt`). `/query` answers with `application/sparql-results+json` when it is asked for. See [Serve resources as JSON-LD, Turtle or N-Triples](docs/how-to/jsonld.md).
* **Blank nodes and IRIs of rows.** Blank nodes are never returned as values; the query of a single label (with `limit`, `offset` or `orderBy`, or without `compactQueries`) and of a join leaves them out itself (`FILTER(!isBlank(?o))`; types and object properties keep only IRIs, `FILTER(isIRI(?o))`), so they do not use up the `limit` of a label, and compacted queries drop them on arrival (Virtuoso does not compile a `FILTER` in each branch of a `UNION`); `altResult` is not filtered, and a property path can go through them. A prop with `rows` reads each blank node of the property as a row with one value of each field (`[{"label": "value", "propiri": "...", "proptype": "datatype"}, ...]`): one level and read-only. `rowIri`, in a container of a file or REST extractor or in a prop with `rows`, gives each row an IRI instead of a blank node: a Mustache template with the values of the row, the named groups and inputs and `{{iri}}` (relative ones go after `/apis/{apiId}/id/` of the server), or `{"hash": [...]}`, an opaque IRI under `/.well-known/genid/{apiId}/` or `base`. Writes only delete what reads see: a `PUT` or `DELETE` no longer removes the blank nodes, nor the literals of an object property, that hang from a label. The input of a join without `transforms` becomes a SPARQL term by itself (an IRI, a text with its language tag, a number), with no Mustache template. When two extractors that fit the same IRI give the same container or label, their rows and values go together (before, one replaced the other). The variables of CRAFTS in queries start with `crafts_` (`?crafts_label` in compacted queries, before `?pl`), and restrictions cannot use them.
* **Any registered user can publish APIs**, within per-user quotas (number of APIs, file storage, upload size, DuckDB memory, threads, query time and rows). Root can raise them with `PATCH /users/{login}/quotas`; root's own APIs have no quotas.
* **Security hardening.** Query parameters are escaped for SPARQL and SQL, IRIs are strictly validated, file query templates may only run `SELECT` statements on a sandboxed DuckDB (no access to the server's files or network), and the APIs of non-root users cannot reach private or local network addresses (except for the hosts listed in `trustedHosts`). Internal errors are logged with a reference instead of being returned to clients.
* **Credentials and logs.** Passwords are stored as scrypt hashes (existing plaintext passwords are migrated on start). Logs keep a short hash of API tokens instead of the tokens, and analytics use an anonymous identifier that changes every day.
* **Logs and analytics.** Every log line is a flat JSON object with an `event` (`request`, `sparql`, `files`, `remote`, `http`, `slow`, `error`, `api`, `users`, `secrets`, `storage`, `security`, `publish`, `startup`, `shutdown`…), a `message` when it is meant to be read, and the `reqId` and `apiId` of the request it belongs to. Each request writes one `request` line with what was asked (`kind`: `resource`, `resources`, `query`, `files`, `api`, `apis`, `users`, `secrets`, `cache`…; `target`: the element or query; `iris`), how it ended (`status`, `error`, `timeMilliseconds`), the calls it made to each source, with their added time (`sparql`/`sparqlMs`, `files`/`filesMs`, `remote`/`remoteMs`, `http`/`httpMs` for REST endpoints, and `local` for calls to other APIs of the server), and the cache lookups of all the APIs involved (`cacheHits`, `cacheMisses`); counters that are zero are left out. At debug level each SPARQL query, query on files, call to another server and REST request is logged with its time (`ms`). Calls slower than `slowCallMs` (5 s) are logged as `slow` warnings with their query or URL. With `gaMeasurementId` and `gaApiSecret`, each request also sends an `api_call` event to Google Analytics 4, in batches (every 5 s or 25 events): dimensions `kind`, `method`, `api_id`, `target` and `status_code`; metrics `duration_ms`, `num_iris`, `cache_hits`, `cache_misses`, `sparql_queries`, `file_queries`, `remote_calls`, `http_calls`, `local_calls`, `inserted_triples` and `deleted_triples`. Requests that come from another CRAFTS (header `X-Crafts-Depth`) are logged but not sent: the server that makes them counts them. The scheme is shared with SCRAPI, which uses `raster_reads` instead of the source counters.
* **Limits.** Per-IP limits on registration, activation and failed authentications; at most 500 IRIs per call to `/resources` (configurable, with HTTP headers of up to 64 KB so that long URLs fit); file uploads are streamed to disk (up to 2 GB by default, within the owner's quota).
* **Robustness and performance.** Resources are built per request and only complete ones are cached; pages of IRIs are requested in parallel under a concurrency limit shared by every API on the same SPARQL endpoint; idle DuckDB instances are closed; responses are compressed.

* **Composition of APIs.** An endpoint of type `crafts` uses another API of the same server as a source (`{"id": "ifn4", "type": "crafts", "api": "ifn4"}`); it is called in process, with the cache, limits and endpoints of that API. A model element can be delegated to an element of the other API (`"source": {"endpoint": "ifn4", "element": "Plot"}`, read-only), and its `targets` say which labels of that element hold resources of an element of this API (`{"label": "climate", "targetId": "ClimatePixel", "embed": true}`; with `container`, a label of the rows of that container), which are embedded with it; an extractor can take some labels of the other API, renamed with `as` and with another IRI built by `source.iri` (a Mustache template with `{{iri}}`, the named groups of `match.iriRegex` and the inputs); and a query template with `calls` instead of `endpoint` and `template` calls query templates of other APIs (`args`: `"{{name}}"` passes one of its parameters) and joins their rows, each with a `source` variable; a call with `"when": "ifn4"` (or a list of parameters) is made only if that parameter (any of them) has a value other than `false`, so one template can choose its sources by parameters. An API that uses another API of the same server does not keep copies of its data: delegated elements, extractors over it and its calls are read on each request from the cache of that API, so each piece of data is cached once, by the API that produces it, and a change in it is seen at once. What comes from another server (`baseURL`) is cached in the API that uses it. `GET /apis/{apiId}/cache` shows the resources, query results and bytes of an API in the cache. An API of another user can only be used if its owner lists your login in its `composableBy` (`["alice"]`, or `["*"]` for everyone); the owner of an API and root can always use it. This is checked when the API is published and on every call. Publishing rejects APIs that do not exist or that you may not use, cycles, chains of more than 3 APIs and labels that two sources of an element give (rename them with `as`; a label repeated within one source, such as the extractors of a remote element for different IRIs, is fine). An API used by other APIs of the same owner cannot be deleted (409); the APIs of other users do not stop its deletion: what came from it stops arriving to them, and the deletion is logged.
  An API of another server (CRAFTS or SCRAPI) is used with `baseURL` instead of `api` (`{"id": "clima", "type": "crafts", "baseURL": "https://scrapi.gsic.uva.es/v2/apis/worldclim", "auth": {"secret": "clima"}}`): its resources are requested with `GET /resources` in batches of `resourcePage` IRIs (50 by default) and its query templates with `GET /query`, with `timeoutMs`, `maxConcurrentQueries` (4 by default) and, for the APIs of non-root users, the same network guard as SPARQL endpoints. Reading those APIs needs credentials: a secret of type `bearer` (a token of that API) or `basic`/`digest` (the user that owns it on that server), with the URL of the API among its `urls`. Publishing checks the elements and query templates of the other API (from its `openapi.json`, or its configuration if the credentials allow it); its cache is not cleaned in cascade, so its data are refreshed when the cache entries of this API expire. Chains of APIs across servers are cut with the `X-Crafts-Depth` header.

* **Third-party REST sources.** An endpoint of type `rest` is a REST API that answers JSON (`{"id": "wikipediaES", "type": "rest", "baseURL": "https://es.wikipedia.org/api/rest_v1"}`), with optional `headers`, `rateLimit` (`{"requests": 20, "perMs": 1000}`), `maxConcurrentQueries` (4 by default), `timeoutMs`, `maxResponseBytes`, `maxRequestsPerCall` (most requests to the endpoint in one call to the API; the resources beyond it are returned without those labels and are not cached), `errorWhen` (an SQL condition over `response` that marks a 200 answer as a failure, e.g. `"json->>'remark' LIKE 'runtime error%'"` for Overpass, which answers 200 with a remark when a query does not finish) and `auth` (a secret; with `"apiKey": {"in": "header", "name": "X-API-Key"}` or `"in": "query"`, the token of a bearer secret goes as an API key). Query templates and extractors over it describe the request with `request` (`method`, `path`, `query`, `body` with `form` or `json`, and `separator`) and map the answer with SQL over the table `response`, whose column `json` holds the JSON answer (DuckDB JSON functions: `json->>'extract'`, `json->'thumbnail'->>'source'`, `UNNEST(json_extract(json, '$.elements[*]'))`; missing fields give `NULL`). In the request, `{{name}}` can go in the path (each value encoded; `.` and `..` are not admitted, as they would climb out of `baseURL`), in the values of `query` and `body.form` and in the strings of `body.json`: a value that is a whole field goes as it is (a list joined with `separator`, `,` by default; in `body.json`, its JSON value; a field whose parameter has no value is left out), and one inside a text only admits numbers, booleans and strings of letters, digits, spaces and `_:.-`, so that it cannot change a query language such as that of Overpass. A REST extractor (`match`, `inputs`, `source.endpoint`, `request`, `template`, `labels`, `output` with `column`, `label` and `datatype`, `container`, `transforms` and `targets`, as in file extractors) makes one request per resource, or one per batch with `"batch": {"size": 50, "key": "file", "input": "file"}`: each value of the request is then the list of the values of the batch, and the column `key` of each row says whose it is (the IRI or, with `input`, the value of that named group or input). Named groups of `match.iriRegex` are URL-decoded, so a title that is already encoded in an IRI is not encoded twice. An input can also take the values of a label of the resource (`{"name": "lat", "label": "lat", "type": "number"}`): those extractors run after the other sources of the element. A 404 answer means no data; with 429 or 503 the request is retried once after `Retry-After` (up to 10 s); when a REST request fails, the resource is returned without those labels and is not cached. Every request carries the `User-Agent` of the server (`rest.userAgent`, with a contact, as Wikimedia and OSM ask), goes through the limits of the server per host (`rest.hostLimits`: Nominatim, one request per second; Overpass, two at a time) and, for the APIs of non-root users, through the network guard and the list `rest.allowedHosts`, also on redirections.

* **Writable files.** A declared file with `"writable": true` (it needs `columns` and `primaryKey`) can be written row by row. Its table is created empty when the API is published, or converted to the new declaration if it already has rows (if they do not fit, publishing fails and the API stays as it was); deleting the file leaves it empty and writable. The declaration may add:
  * `generated`: values set by the server, which clients cannot send: `"uuid"`, `"createdAt"` (kept when the row changes), `"modifiedAt"`, or a hash of some columns (`{"hash": ["geometry"], "length": 22}`: SHA-256 of their canonical JSON, RFC 8785, in base64url), so that the same content always gets the same key;
  * `checks`: `{"geometry": {"geojson": {"types": ["Polygon", "MultiPolygon"], "maxVertices": 10000, "bbox": [w, s, e, n], "precision": 6}}}` accepts a GeoJSON geometry (or a Feature, whose properties are dropped) and stores it in a canonical form (2D, coordinates rounded, rings closed);
  * `limits` (`maxRows`, 507 when the file is full; `maxRowBytes`, 413) and `snapshots` (Parquet copies kept of the previous content when the whole file is replaced with `PUT`, 5 by default).

  `PATCH /apis/{apiId}/{endpoint}/files/{alias}` with `{"upsert": [rows], "delete": [keys]}` writes rows in one transaction (a wrong row cancels the whole request). Its answer carries an `ETag` of the file, and `If-Match` makes the next write fail with 412 if the file changed meanwhile. The owner, root and the write token of the API can write.
* **Resources written in files.** A model element with `write` is read and written in the writable file of its only extractor: `POST /apis/{apiId}/resource?id=…` creates a resource whose key is set by the server (`uuid` or hash; it returns its `iri`, and posting the same content again returns 200 with the same IRI when the key is a hash), `PUT` creates (201) or replaces (200) the resource of an IRI (`If-None-Match: *` only creates it), `PATCH` changes some labels (JSON Patch: `add`, `replace` and `remove` of whole labels) and `DELETE` removes it. The mapping between IRIs and rows must be invertible, which is checked when the API is published: `match.iriTemplate` builds the IRI with exactly the named groups of `match.iriRegex`, `source.join` takes those groups to the primary key, each output is a declared column (a `JSON` column with `"datatype": "json"`), and there are no `inputs`, `container`, `transforms` or other sources. `write.operations` limits the operations (`create`, `replace`, `update`, `delete`), `write.maxBodyBytes` the size of the body (413), and `write.rateLimit` (`{"windowMs": 3600000, "max": 60}`) the writes per address with the tokens of the API (429 with `Retry-After`; the owner and root are not limited). The writes to one resource go one at a time (two `PATCH` at the same time do not lose each other's changes). Each write cleans the caches and `Last-Modified` of the API and of the APIs that share its files. For example, the geometries of the zones of Forest Explorer:

  ```json
  {"alias": "geometries", "format": "json", "writable": true,
   "columns": {"id": "VARCHAR", "geometry": "JSON", "created": "TIMESTAMP"}, "primaryKey": ["id"],
   "generated": {"id": {"hash": ["geometry"]}, "created": "createdAt"},
   "checks": {"geometry": {"geojson": {"types": ["Polygon", "MultiPolygon"], "bbox": [-31.5, 27.5, 4.5, 44]}}}}

  {"id": "Geometry", "write": {"operations": ["create"], "rateLimit": {"windowMs": 3600000, "max": 60}, "maxBodyBytes": 307200},
   "extractors": [{"match": {"iriRegex": "^https://crafts\\.gsic\\.uva\\.es/apis/zonas/geometry/(?<id>[A-Za-z0-9_-]{22})$",
                             "iriTemplate": "https://crafts.gsic.uva.es/apis/zonas/geometry/{{id}}"},
     "source": {"endpoint": "files", "file": "geometries", "join": [{"input": "id", "column": "id"}]},
     "labels": ["geometry", "created"],
     "output": [{"column": "geometry", "label": "geometry", "datatype": "json"}, {"column": "created", "label": "created"}]}]}
  ```

  This replaces the provisional store of geometries of version 3.1 (`options.geometries`, `/apis/{apiId}/geometries`), which has been removed.
* **Provenance of the data.** With `provenance=true`, `GET /apis/{apiId}/resource` and `/resources` add `_provenance` to each resource (and to each embedded one): for every label, its sources, deduced from the model (the endpoint and its type; the file and when it was uploaded, and its column or transform; the SPARQL property or path; for another API of this server, its element and the sources of the label there). The cache is not affected, the ETag ends in `-prov`, and only JSON has it. See [Show where the data of a resource comes from](docs/how-to/provenance.md).
* **Conditional writes of resources.** `GET /apis/{apiId}/resource` gives a strong `ETag` (a hash of the JSON of the resource; in JSON-LD, Turtle and N-Triples with `-ld`, `-ttl` or `-nt`), and answers 304 to `If-None-Match`. A `PUT`, `PATCH` or `DELETE` with `If-Match` is only done if the resource exists and still has one of those ETags (or with `*`, if it exists), in files and in SPARQL stores; otherwise it answers 412 with the current ETag. It is checked inside the turn of the resource, after the write rules, with the resource read again from its sources, and the answer carries the new ETag. See [How writes work](docs/explanation/writes.md).
* **Writes of resources in SPARQL stores** (elements whose endpoint has `sparqlUpdate`). Since 3.2, a `PUT` or a `DELETE` removes the values of each writable label with a pattern (`DELETE { GRAPH <g> { ?s <p> ?o } } WHERE { … }`, with the `restrictions` of the label), not by writing again the values that were read: values stored by other tools with another lexical form or datatype (`"21.0"^^xsd:decimal`, `xsd:int`, a `xsd:dateTime` with an offset, a boolean `"1"`…) are removed too. A `PATCH` on one element of a list (`/tags/2`) reads the stored terms of the label and deletes, as they are stored (`DELETE DATA`), those that give that value when read (not with a comparison in SPARQL, which fails in Virtuoso between values of different types). Labels with `altResult` and property paths are never deleted. All the deletes and inserts of a write go in one request per update endpoint (operations separated by `;`), always by `POST`, with the graph in the operations (`GRAPH <graphURI>`), so a failure does not leave the resource half written; the form parameter is `query` (Virtuoso) or `update` (`sparqlUpdate.parameter`, SPARQL 1.1 Protocol: Fuseki, GraphDB, Oxigraph…), and the answer does not need to be JSON. The writes of one resource are done one at a time. When an API is published, its test triple is written and deleted in the graph of the update endpoint. Embedded resources (`targetId` with values) are only added: a `PUT` does not remove the old values of a resource they point to, which may be shared.
* **End users who write with their own identity.** An element with `write.auth` (`{"issuer": "google", "audience": "<client ID of the app>"}`) accepts the token of a user of an app (a JWT in `Authorization: Bearer`) from an issuer declared by root in `data/config.js` (`issuers`: `issuer`, `jwksUri`, `algorithms`). CRAFTS checks its signature with the public keys of the issuer (cached, and fetched again when a new key appears), its issuer, audience and dates, and keeps only a pseudonym of the user (HMAC of the name of the issuer in the server and the subject, with a key of the server created in `data/pseudonym.key`; one per API unless `pseudonymScope` says otherwise): never the token, its subject or its email. A writable file can store it with `generated` `"subject"` (the creator, which never changes) and `"modifiedBy"`. `write.rules` says who can do each operation (`create`, `replace`, `update`, `delete`): `anyone` (without a token), `user` (any user with a valid token), `owner` (the user of the `subject` column of the row) or a role of `write.roles`, taken from a claim of the token (`{"claim": "groups", "values": ["moderators"]}`) or from a declared file of the API with pseudonyms and roles (`{"file": "users", "subject": "user", "role": "role"}`). The owner of the API, root and its write token can always do everything; without `rules`, only they write. `GET /apis/{apiId}/me` with the token of a user gives its pseudonym and roles. A user token does not read an API: when a proxy adds the token of the API, it goes in `X-Crafts-Token`, so that it does not replace the token of the user; a read token there does not get in the way of the writes of the user (without a user token, the request writes as `anyone`). `write.rateLimit.per: "subject"` limits the writes of each user.
* **Write policy in SPARQL elements.** A model element without extractors can have `write` too: its resources are written in the SPARQL endpoints of its labels, with `operations`, `rateLimit`, `maxBodyBytes`, `auth`, `rules` and `roles` as in files, and three more options. `write.owner` (`{"label": "creator", "iriTemplate": "http://example.org/user/{subject}"}`) is the label with the owner of each resource: the IRI of `iriTemplate` with the pseudonym of the user (or the pseudonym itself in a datatype property), set by the server when a user creates the resource and never set or changed by users (400); the owner of the API, root and the write token write it like any other label. `write.generated` (`{"created": "createdAt", "modified": "modifiedAt"}`) are dates set by the server. `write.blocked` (`{"element": "Person", "label": "cannotAnnotate"}`) stops users whose own resource has that label set to true (403), and a role can come from a label of that resource (`{"element": "Person", "label": "isModerator"}`). Embedded resources of an element with `owner` (annotations inside a tree): a new one belongs to the user who writes it; an existing one is only changed, or removed from the list, by its owner or by someone who controls the resource that embeds it (its owner, or a role of the rule), and otherwise is only linked; the `owner` rule matches the owner of the resource and the owner of a resource that embeds it, and deleting it also removes the links to it from those resources.

The JSON schema of API configurations is `Api` in the OpenAPI specification of CRAFTS (`/docs`); configurations are validated against it when published.


Installation
==========
CRAFTS is a Node.js web application. Create your configuration file from the template and edit it to parametrize your deployment (parameters are auto-descriptive):

```console
$ cp data/config.example.js data/config.js
```

CRAFTS requires Node.js 26 or later. Assuming `npm` is installed, launching CRAFTS just requires the following two commands:

```console
$ npm install
$ node app.js
```

DuckDB databases are stored in the `duckdb/` directory, which is created automatically.

The configuration file can be loaded from another path with the `CRAFTS_CONFIG` environment variable. Besides the usual parameters, version 3 adds:
* `trustedHosts`: hosts (or `host:port`) that the APIs of non-root users may use even if they resolve to private addresses, e.g. your own triple store.
* `defaultQuotas`: quotas of each user, which root can change per user.
* `rootLimits`: limits of the DuckDB instances of root's APIs.
* `maxIriLength` and `defaultOptions.endpoints.timeoutMs` (timeout of SPARQL requests).

* `trustProxy`: IP (or IPs) of the reverse proxy, if any (see Deployment).
* `maxIrisPerRequest`, `maxHeaderSize`, `maxUploadBytes`, `rateLimits`, `duckdbPool`, `metrics` and `validateResponses` (see `config.example.js`).
* `rest`: `userAgent`, `allowedHosts` (hosts that the APIs of non-root users may use as REST sources, e.g. `["*.wikipedia.org", "commons.wikimedia.org"]`; `null`, any public host), `hostLimits` per host (`requests`/`perMs` and `concurrency`, for all the APIs of the server), `maxResponseBytes` and `timeoutMs` (an endpoint can lower them; the time counts from when the request is sent, not while it waits for its turn) `queueTimeoutMs` (longest wait for a turn within those limits, 20 s by default: a request that waits longer is not sent and the resource is returned incomplete), `maxRequestsPerCall` (100 by default; an endpoint can lower it) and `defaultHostLimit` (limits of the hosts that are not in `hostLimits`, 20 requests per second and 8 at a time by default; `null`, no limit of the server for them).

To run the test suite (unit and integration tests, with a mock SPARQL endpoint):

```console
$ npm test
```

Alternatively, you can just try a live version of CRAFTS on [https://crafts.gsic.uva.es](https://crafts.gsic.uva.es)


Deployment
==========
CRAFTS can run behind a reverse proxy (nginx, Apache...), which terminates HTTPS and forwards the requests. In that case, set `trustProxy` in `data/config.js` to the IP of the proxy; otherwise every client is seen with the IP of the proxy, which also makes the per-IP limits apply to all clients at once. CRAFTS warns in the log if requests arrive with `X-Forwarded-For` and `trustProxy` is not set. If the proxy strips a path prefix, set it as `prepath` so that the URLs returned by CRAFTS are correct.

A systemd service keeps CRAFTS running and stops it gracefully (it waits for ongoing requests and closes DuckDB):

```ini
[Unit]
Description=CRAFTS: Configurable REST APIs over Files, Triplestores and Services
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=crafts
WorkingDirectory=/home/crafts/crafts
ExecStart=/path/to/node26/bin/node /home/crafts/crafts/app.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production
LimitNOFILE=65535
KillSignal=SIGTERM
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
```

`data/users.example.json` shows the format of the users file; it is created automatically with the root user (password `root` in `data/config.js`) if it does not exist.


Upgrading from version 2
==========
* `data/config.js` is no longer tracked by git. Before pulling version 3, back up your `data/config.js`; afterwards, compare it with `data/config.example.js`.
* The `dumpsPath` and `listDumpFileEnding` configuration parameters are no longer used, and the `dumps/` directory can be removed.
* Run `npm install` to get the new dependencies.
* API configurations are migrated automatically to schema 3 (`"schemaVersion": 3`) when the server loads them, and when they are published with `PUT /apis/{apiId}`:
  * endpoints get `type: "sparql"`; joins move to the `input`/`transforms` format;
  * credentials (`authInfo`) move to secrets of the owner of the API in `data/secrets.json`, named `{apiId}-{endpoint}` (`-update` for `sparqlUpdate`), with the URL of the endpoint in their `urls`; endpoints with the same credentials share a secret;
  * extractors move to `match`/`inputs`/`source`/`output.label`;
  * SQL query templates (`selectTemplate` + `whereTemplate`) become a single `template`;
  * placeholders take the current form: `<{{{iri}}}>`, `"{{text}}"`, `{{{name}}}` and `'{{text}}'` (SQL) become `{{name}}`, and sections over lists (`{{#iris}} <{{{.}}}>{{/iris}}`) become `{{#iris}} {{iris}}{{/iris}}`. Strings that were pasted without quotes outside an IRI are reported, since they now give a quoted literal;
  * variables of query templates become objects (`{"label": …}`).

  The previous file is kept as `apis/{apiId}.json.v2.bak` (a previous backup is never overwritten). Migrated configurations no longer contain passwords, but the backups do: delete them once everything works. To check or migrate a folder of configurations beforehand (with `--write`, stop the service first):

```console
$ npm run migrate -- path/to/apis            # report only
$ npm run migrate -- path/to/apis --write    # migrate, keeping .v2.bak copies and storing secrets
```

* If your APIs are owned by users other than root and use triple stores on private addresses, add those hosts to `trustedHosts`.
* Passwords in `data/users.json` are replaced by scrypt hashes on the first start; keep a copy of the file if you may need to go back to a previous version.
* Set `trustProxy` if CRAFTS runs behind a reverse proxy.


Training
==========
* [A quick introduction to CRAFTS](https://crafts.gsic.uva.es/CRAFTSslides.pdf)
* [A guide for using an API CRAFTS](https://crafts.gsic.uva.es/CRAFTSaccess101.pdf)
* [A guide for configuring an API CRAFTS](https://crafts.gsic.uva.es/CRAFTSconfig101.html)


Help us to improve
==========
CRAFTS is available under an Apache 2.0 license. Please send us an email to [guiveg@tel.uva.es](mailto:guiveg@tel.uva.es) if you use or plan to use CRAFTS. Drop us also a message if you have comments or suggestions for improvement.
