CRAFTS: Configurable REST APIs For Triple Stores
==========
CRAFTS (Configurable REST APIs For Triple Stores) is a configurable generator of REST APIs to simplify access to triple stores.
CRAFTS allows knowledge engineers to configure REST APIs over multiple triple stores. 
Web developers can then use a CRAFTS API to read and write Linked Open Data. 
CRAFTS automatically handles the translation of API calls into SPARQL queries, delivering results in JSON format. 
Since version 3, a CRAFTS API can also integrate tabular data files (CSV, JSON or Parquet) alongside SPARQL endpoints.
The API of CRAFTS is uniform, domain-independent, and described with the OpenAPI specification. 


Please cite CRAFTS as:

> G. Vega-Gorgojo, "CRAFTS: Configurable REST APIs for Triple Stores," in IEEE Access, vol. 10, pp. 32426-32441, 2022, doi: 10.1109/ACCESS.2022.3160610.

[Get the publication PDF](https://ieeexplore.ieee.org/document/9737489)

Target audience
==========
* Web developers struggling with Linked Open Data
* Semantic Web practitioners


Key features
==========
* Generic approach for creating REST APIs over Linked Open Data
* Expose RDF resources through a CRAFTS API
* Read and write operations over RDF resources
* Easy formulation of parametrized SPARQL queries
* Access to multiple triple stores
* "Files" endpoints: upload CSV, JSON or Parquet files and query them with [DuckDB](https://duckdb.org)
* Integration of SPARQL and file data in the same resource model


What's new in version 3
==========
* **Files endpoints.** Besides `sparql` endpoints, an API configuration can declare endpoints of type `files`. Files uploaded to such an endpoint are materialized as DuckDB tables, one per file.
* **File management.** Files are created or replaced, listed, downloaded and deleted through the API:
  * `GET /apis/{apiId}/{endpoint}/files` — list the files of an endpoint
  * `GET /apis/{apiId}/{endpoint}/files/{alias}` — download a file
  * `PUT /apis/{apiId}/{endpoint}/files/{alias}` — create or replace a file (`text/csv`, `application/json` or `application/vnd.apache.parquet`)
  * `DELETE /apis/{apiId}/{endpoint}/files/{alias}` — delete a file
* **Extractors over files.** Resource models can include extractors bound to a files endpoint. An extractor joins IRI parameters with file columns (`inputJoin`), maps columns to output variables (`output`), and applies the usual transforms and targets. CRAFTS translates it into SQL queries over DuckDB, so a single resource can combine data from SPARQL and file endpoints.
* **Parametrized SQL queries.** Query templates over a files endpoint are written in SQL (DuckDB dialect) with Mustache parameters, just like SPARQL query templates.
* **Graceful shutdown.** On `SIGTERM`/`SIGINT` the server stops accepting requests, waits for ongoing ones and closes the DuckDB instances.
* **Removed:** dumps (`/apis/{apiId}/dumps`) are no longer supported.
* **Any registered user can publish APIs**, within per-user quotas (number of APIs, file storage, upload size, DuckDB memory, threads, query time and rows). Root can raise them with `PATCH /users/{login}/quotas`; root's own APIs have no quotas.
* **Security hardening.** Query parameters are escaped for SPARQL and SQL, IRIs are strictly validated, file query templates may only run `SELECT` statements on a sandboxed DuckDB (no access to the server's files or network), and the APIs of non-root users cannot reach private or local network addresses (except for the hosts listed in `trustedHosts`). Internal errors are logged with a reference instead of being returned to clients.
* **Credentials and logs.** Passwords are stored as scrypt hashes (existing plaintext passwords are migrated on start). Logs keep a short hash of API tokens instead of the tokens, and analytics use an anonymous identifier that changes every day.
* **Limits.** Per-IP limits on registration, activation and failed authentications; at most 500 IRIs per call to `/resources` (configurable, with HTTP headers of up to 64 KB so that long URLs fit); file uploads are streamed to disk (up to 2 GB by default, within the owner's quota).
* **Robustness and performance.** Resources are built per request and only complete ones are cached; pages of IRIs are requested in parallel under a concurrency limit shared by every API on the same SPARQL endpoint; idle DuckDB instances are closed; responses are compressed.

Files endpoints are read-only beyond whole-file replacement: row-level updates are not supported yet.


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
* `maxIrisPerRequest`, `maxHeaderSize`, `maxUploadBytes`, `rateLimits`, `duckdbPool` and `validateResponses` (see `config.example.js`).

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
Description=CRAFTS: Configurable REST APIs For Triple Stores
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
* API configurations of version 2 are migrated automatically when the server loads them (endpoints get `type: "sparql"`; joins move to the new `input`/`transforms` format). The previous file is kept as `apis/{apiId}.json.v2.bak`. To check or migrate a folder of configurations beforehand:

```console
$ npm run migrate -- path/to/apis            # report only
$ npm run migrate -- path/to/apis --write    # migrate, keeping .v2.bak copies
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
