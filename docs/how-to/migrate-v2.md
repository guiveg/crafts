# Migrate configurations from version 2

Configurations of CRAFTS 2 keep working in version 3: the server migrates them to schema 3 when it loads them, and
when they are published. This guide shows what changes, how to see it before upgrading, and what to check after. For
the server itself (its configuration, backups and checks after an upgrade), see [Deploy CRAFTS](deploy.md#6-after-an-upgrade).

## 1. What changes

A configuration of version 2 with credentials and query templates:

```json
{
  "apiId": "trees",
  "versionCode": 4,
  "endpoints": [
    {
      "id": "store",
      "sparqlURI": "https://sparql.example.org/sparql-auth",
      "graphURI": "http://example.org/graph/trees",
      "authInfo": { "user": "crafts_trees", "password": "…", "type": "digest" }
    }
  ],
  "model": [
    { "id": "Tree", "props": [ { "label": "height", "endpoint": "store", "proptype": "datatype", "propiri": "http://example.org/def/height" } ] }
  ],
  "queryTemplates": [
    {
      "id": "treesOfSpecies",
      "endpoint": "store",
      "parameters": [ { "label": "species", "type": "iri" }, { "label": "city", "type": "string" } ],
      "variables": [ "tree" ],
      "template": "SELECT ?tree WHERE { ?tree <http://example.org/def/species> <{{{species}}}> ; <http://example.org/def/city> \"{{city}}\" . }"
    },
    {
      "id": "treesOfSpeciesList",
      "endpoint": "store",
      "parameters": [ { "label": "species", "type": "iri[]" } ],
      "variables": [ "tree" ],
      "template": "SELECT ?tree WHERE { VALUES ?sp { {{#species}} <{{{.}}}>{{/species}} } ?tree <http://example.org/def/species> ?sp . }"
    }
  ]
}
```

becomes:

<!-- docs-test: schema -->
```json
{
  "schemaVersion": 3,
  "apiId": "trees",
  "versionCode": 4,
  "endpoints": [
    {
      "id": "store",
      "sparqlURI": "https://sparql.example.org/sparql-auth",
      "graphURI": "http://example.org/graph/trees",
      "type": "sparql",
      "auth": { "secret": "trees-store" }
    }
  ],
  "model": [
    { "id": "Tree", "props": [ { "label": "height", "endpoint": "store", "proptype": "datatype", "propiri": "http://example.org/def/height" } ] }
  ],
  "queryTemplates": [
    {
      "id": "treesOfSpecies",
      "endpoint": "store",
      "parameters": [ { "label": "species", "type": "iri" }, { "label": "city", "type": "string" } ],
      "variables": [ { "label": "tree" } ],
      "template": "SELECT ?tree WHERE { ?tree <http://example.org/def/species> {{species}} ; <http://example.org/def/city> {{city}} . }"
    },
    {
      "id": "treesOfSpeciesList",
      "endpoint": "store",
      "parameters": [ { "label": "species", "type": "iri[]" } ],
      "variables": [ { "label": "tree" } ],
      "template": "SELECT ?tree WHERE { VALUES ?sp { {{#species}} {{species}}{{/species}} } ?tree <http://example.org/def/species> ?sp . }"
    }
  ]
}
```

In detail:

- **`schemaVersion: 3`** is added, and endpoints get `"type": "sparql"`.
- **Credentials** leave the configuration: `authInfo` becomes a secret of the owner of the API, named
  `{apiId}-{endpoint}` (`-update` for the credentials of `sparqlUpdate`), with the URL of the endpoint in its `urls`,
  and the endpoint names it with `auth`. Endpoints with the same credentials share one secret. See
  [Keep credentials in secrets](secrets.md).
- **Placeholders** take their current form. `{{name}}` is now the whole value, written for its type (an IRI with its
  angle brackets, an escaped literal with its quotes, a number), so `<{{{species}}}>`, `"{{city}}"`, `{{{name}}}` and
  `'{{text}}'` (in SQL) become `{{name}}`, and a section that went through a list (`{{#species}} <{{{.}}}>{{/species}}`)
  becomes `{{#species}} {{species}}{{/species}}`. A string that was pasted without quotes outside an IRI is reported,
  since it now gives a quoted literal: check those templates by hand.
- **Variables** of query templates become objects (`{"label": "tree"}`), which may have a `type`.
- **Joins** move to the `input` and `transforms` format, and the **extractors** of the first versions 3 to `match`,
  `inputs`, `source` and `output.label`.
- **SQL templates** of the first versions 3 (`selectTemplate` and `whereTemplate`) become a single `template`, with
  the values as bound parameters.

Configurations that are already in schema 3 are left as they are, except for placeholders that are no longer valid,
so the migration can be run any number of times.

## 2. See it before upgrading

With the code of version 3 in a folder of its own (and `npm install` done there), `npm run migrate` reports what would
change in a folder of configurations, without touching it:

```sh
npm run migrate -- path/to/apis
```

```
trees.json: needs migration from v2
  - endpoints.store: credentials moved to secret "trees-store"
  - queryTemplates.treesOfSpecies: placeholders updated ({{x}} is now the whole value: <iri>, "string", number or bound SQL parameter)
  - queryTemplates.treesOfSpeciesList: placeholders updated ({{x}} is now the whole value: <iri>, "string", number or bound SQL parameter)
  - endpoint credentials go to the secret "trees-store" (data/secrets.json)

1 file(s) need migration. Run again with --write to apply (with the service stopped), or just start CRAFTS.
```

The script reads the configuration of the server (`data/config.js`, or the file of `CRAFTS_CONFIG`); in a fresh
folder, the example will do for the report: `CRAFTS_CONFIG=data/config.example.js npm run migrate -- path/to/apis`.

Copy the `apis/` folder of the server and run it on the copy: a configuration that is reported as invalid after the
migration needs fixing before the upgrade, since the server would not load it.

## 3. Migrate

There is nothing else to do: when version 3 starts, it migrates each configuration of `apis/`, keeps the previous file
as `apis/{apiId}.json.v2.bak` (an older backup is never overwritten) and stores the credentials in `data/secrets.json`.
To migrate a folder without starting the server, stop the service first, so that it does not overwrite
`data/secrets.json` with its own copy:

```sh
npm run migrate -- path/to/apis --write
```

Configurations published later with `PUT /apis/{apiId}` in the format of version 2 are migrated in the same way, so
clients that publish APIs do not have to change at once.

## 4. After migrating

- **Delete the backups.** The migrated configurations no longer have passwords, but the `.v2.bak` copies do: delete
  them once the APIs work.
- **Queries.** Run each query template with the parameters that its clients use, above all those with strings, and
  compare the results with version 2. `query` in each answer shows the query as it was sent.
- **Resources.** `scripts/compare-resources.js` compares the resources of two versions with the same data (see
  [Deploy CRAFTS](deploy.md#6-after-an-upgrade)).
- **Who reads.** In version 3 an API is read with one of its tokens, or by its owner or root with their user and
  password. Apps that read an API without a token need its read token (`readToken` of `GET /users/{login}`).
- **Writes.** Updates to SPARQL stores go by `POST` and name their graph. Check them against your store with
  `node scripts/check-sparql-update.js` (see [Write resources in a SPARQL store](write-sparql.md#3-check-the-writes-against-your-store)).
- **Private stores.** If the APIs belong to users other than root and use triple stores on private addresses, add
  those hosts to `trustedHosts` in `data/config.js`: in version 3, the APIs of other users cannot reach private
  addresses otherwise.
- **Dumps** (`/apis/{apiId}/dumps`) are gone. Turtle and N-Triples of the resources
  ([Serve resources as JSON-LD, Turtle or N-Triples](jsonld.md)) or the files of files endpoints cover most of what
  they were used for.
