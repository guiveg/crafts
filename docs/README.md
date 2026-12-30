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

- [Write rows and resources in files](how-to/write-files.md): writable files, rows in transactions and resources
  created, replaced, updated and deleted through `/resource`.
- [Write resources in a SPARQL store](how-to/write-sparql.md): update endpoints, what each write does, checking
  them against your store, and an owner for each resource.
- [Let the users of an app write with their own identity](how-to/user-writes.md): issuers, tokens of users, rules
  and roles.
- [Serve resources as JSON-LD, Turtle or N-Triples](how-to/jsonld.md): the context of each element, deduced and
  configured terms, and how values become triples.
- [Show where the data of a resource comes from](how-to/provenance.md): `_provenance`, the sources of each label
  of a resource (endpoint, file and its date, SPARQL property, other API).
- [Deploy CRAFTS](how-to/deploy.md): server configuration, reverse proxy and tokens for apps in browsers, service,
  backups and upgrades.

More guides are planned: see the [list of guides](how-to/README.md).

## Reference

- [Configuration](reference/configuration.md): every field of an API configuration, generated from the schema
  that validates them.
- HTTP API: the OpenAPI specification of the server, served at `/docs/` by every CRAFTS server; each API has its
  own at `/apis/{apiId}/docs/`.

## Explanation

- [The security model](explanation/security.md): who can do what, and what keeps a published API from reaching
  more than it should.
- [How writes work](explanation/writes.md): what writes in files and SPARQL stores do underneath and what they
  guarantee.

In preparation: the architecture (sources, cache and composition).

## About this documentation

The pages are Markdown in `docs/` of the repository. The configuration reference is generated with
`node scripts/docs-reference.js` from `openapi/schemas/api.yaml`, and the tutorials are run as tests
(`test/docs.test.js`): a request in a tutorial whose answer changes makes the tests fail. The guides are tested
the same way: their configurations are published (or checked against the schema, when their SPARQL endpoints do not
exist in the tests) and their writes are sent.
