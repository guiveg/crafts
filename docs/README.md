# CRAFTS documentation

CRAFTS (Configurable REST APIs For Triple Stores) publishes REST APIs over SPARQL endpoints, tabular files
(CSV, JSON, Parquet), other CRAFTS APIs and third-party REST services. An API is a JSON configuration: CRAFTS
answers its requests by translating them into SPARQL and SQL queries, and returns JSON.

This documentation is for CRAFTS 3. It follows the [Diátaxis](https://diataxis.fr/) structure: tutorials to learn
by doing, how-to guides for a given task, reference to look things up, and explanations of how CRAFTS works.

## Tutorials

- [Your first API: trees in a CSV file](tutorials/first-api.md): publish an API over a file, read its resources
  and run a query.

## How-to guides

See the [list of guides](how-to/README.md), in preparation.

## Reference

- [Configuration](reference/configuration.md): every field of an API configuration, generated from the schema
  that validates them.
- HTTP API: the OpenAPI specification of the server, served at `/docs/` by every CRAFTS server; each API has its
  own at `/apis/{apiId}/docs/`.

## Explanation

In preparation: architecture (sources, cache and composition), the security model (users, tokens, secrets and
quotas), and resources written in files.

## About this documentation

The pages are Markdown in `docs/` of the repository. The configuration reference is generated with
`node scripts/docs-reference.js` from `openapi/schemas/api.yaml`, and the tutorials are run as tests
(`test/docs.test.js`): a request in a tutorial whose answer changes makes the tests fail.
