# CRAFTS documentation

CRAFTS (Configurable REST APIs over Files, Triplestores and Services) publishes REST APIs over SPARQL endpoints,
tabular files (CSV, JSON, Parquet), other CRAFTS APIs and third-party REST services. An API is a JSON configuration:
CRAFTS answers its requests by translating them into SPARQL and SQL queries, and returns JSON (and, if the API asks
for it, JSON-LD, Turtle or N-Triples).

This documentation is for CRAFTS 3. It follows the [Diátaxis](https://diataxis.fr/) structure: tutorials to learn
by doing, how-to guides for a given task, reference to look things up, and explanations of how CRAFTS works.

## Tutorials

- [Your first API: trees in a CSV file](tutorials/first-api.md): publish an API over a file, read its resources
  and run a query.

## How-to guides

Read data:

- [Read resources from a SPARQL endpoint](how-to/read-sparql.md): types, properties, property paths, links between
  resources, rows of blank nodes, restrictions, joins and SPARQL query templates, and what CRAFTS asks the store.
- [Declare files and write SQL query templates](how-to/files-sql.md): declared files and their checks, datasets,
  extractors from rows to labels, and query templates in the SQL of DuckDB.
- [Use a third-party REST API as a source](how-to/rest-sources.md): REST endpoints and their limits, extractors and
  query templates with SQL over the answer, batches, and what happens when the service fails.
- [Compose APIs](how-to/compose.md): delegated elements, labels of other APIs, calls to their query templates, and APIs
  of other servers.
- [Keep credentials in secrets](how-to/secrets.md): create, use, share, change and delete the credentials of endpoints.

Write data:

- [Write rows and resources in files](how-to/write-files.md): writable files, rows in transactions and resources
  created, replaced, updated and deleted through `/resource`.
- [Write resources in a SPARQL store](how-to/write-sparql.md): update endpoints, what each write does, checking
  them against your store, and an owner for each resource.
- [Let the users of an app write with their own identity](how-to/user-writes.md): issuers, tokens of users, rules
  and roles.

Serve and run:

- [Serve resources as JSON-LD, Turtle or N-Triples](how-to/jsonld.md): the context of each element, deduced and
  configured terms, and how values become triples.
- [Show where the data of a resource comes from](how-to/provenance.md): `_provenance`, the sources of each label
  of a resource (endpoint, file and its date, SPARQL property, other API).
- [Deploy CRAFTS](how-to/deploy.md): server configuration, reverse proxy and tokens for apps in browsers, service,
  backups and upgrades.
- [Migrate configurations from version 2](how-to/migrate-v2.md): what changes, how to see it before upgrading, and
  what to check after.

## Reference

- [Configuration](reference/configuration.md): every field of an API configuration, generated from the schema
  that validates them.
- HTTP API: the OpenAPI specification of the server, served at `/docs/` by every CRAFTS server; each API has its
  own at `/apis/{apiId}/docs/`.

## Explanation

- [The security model](explanation/security.md): who can do what, and what keeps a published API from reaching
  more than it should.
- [How CRAFTS works](explanation/architecture.md): publishing an API, building a resource from its sources, the
  cache, and what keeps APIs from getting in each other's way.
- [How writes work](explanation/writes.md): what writes in files and SPARQL stores do underneath and what they
  guarantee.

## About this documentation

The pages are Markdown in `docs/` of the repository, and are published as a website at
[guiveg.github.io/crafts](https://guiveg.github.io/crafts/) with [VitePress](https://vitepress.dev): `npm install` and
`npm run dev` in `docs/` serve it locally, and `.github/workflows/docs.yml` publishes it on every push to `v3` that
changes `docs/`. The configuration reference is generated with
`node scripts/docs-reference.js` from `openapi/schemas/api.yaml`, and the tutorials are run as tests
(`test/docs.test.js`): a request in a tutorial whose answer changes makes the tests fail. The guides are tested
the same way: their configurations are published (or checked against the schema, when their endpoints do not exist
in the tests), their writes are sent, and their SPARQL stores and REST services are simulated with the data and
answers shown in the page.
