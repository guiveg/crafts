# Check a configuration before publishing it

`POST /apis/{apiId}/validate` runs on a configuration the same checks as publishing it with `PUT /apis/{apiId}`
(schema, secrets, a test of the endpoints, model and composition), but saves and deploys nothing. If `PUT` would
fail, it answers with the same `400` or `403` and the same message. If `PUT` would publish it, it answers `200` and
says what would change in the API that is published now: elements, query templates and endpoints added, removed and
changed, the files endpoints whose files would be deleted, and the APIs of the server that use it.

The examples use `http://localhost:8000` and an API `trees`, the one of the
[first tutorial](../tutorials/first-api.md), which another API, `parks`, uses through a `crafts` endpoint.

## 1. The published APIs

`trees` has one files endpoint, an element `Tree` and a query template `treesInCity`:

<!-- docs-test: api trees -->
```json
{
  "schemaVersion": 3,
  "apiId": "trees",
  "versionCode": 1,
  "endpoints": [
    {
      "id": "data",
      "type": "files",
      "files": [
        {
          "alias": "trees",
          "format": "csv",
          "columns": { "id": "INTEGER", "species": "VARCHAR", "height": "DOUBLE", "city": "VARCHAR" },
          "primaryKey": ["id"]
        }
      ]
    }
  ],
  "model": [
    {
      "id": "Tree",
      "extractors": [
        {
          "match": { "iriRegex": "^http://example\\.org/tree/(?<id>\\d+)$", "groups": { "id": "integer" } },
          "source": { "endpoint": "data", "file": "trees", "join": [{ "input": "id", "column": "id" }] },
          "labels": ["species", "height", "city"],
          "output": [
            { "column": "species", "label": "species" },
            { "column": "height", "label": "height", "datatype": "xsd:decimal" },
            { "column": "city", "label": "city" }
          ]
        }
      ]
    }
  ],
  "queryTemplates": [
    {
      "id": "treesInCity",
      "endpoint": "data",
      "parameters": [{ "label": "city", "type": "string" }],
      "variables": [
        { "label": "tree", "type": "iri" },
        { "label": "species", "type": "string" },
        { "label": "height", "type": "number" }
      ],
      "template": "SELECT 'http://example.org/tree/' || id AS tree, species, height FROM trees WHERE city = {{city}} ORDER BY height DESC"
    }
  ]
}
```

<!-- docs-test: file trees.csv put /apis/trees/data/files/trees -->
```csv
id,species,height,city
1,Quercus ilex,8.5,Valladolid
2,Pinus pinea,14.2,Valladolid
```

`parks` takes `Tree` and `treesInCity` from it:

<!-- docs-test: api parks -->
```json
{
  "schemaVersion": 3,
  "apiId": "parks",
  "versionCode": 1,
  "endpoints": [{ "id": "trees", "type": "crafts", "api": "trees" }],
  "model": [{ "id": "ParkTree", "source": { "endpoint": "trees", "element": "Tree" } }],
  "queryTemplates": [
    {
      "id": "parkTrees",
      "calls": [{ "endpoint": "trees", "query": "treesInCity", "args": { "city": "{{city}}" } }],
      "parameters": [{ "label": "city", "type": "string" }],
      "variables": [
        { "label": "tree", "type": "iri" },
        { "label": "species", "type": "string" },
        { "label": "height", "type": "number" }
      ]
    }
  ]
}
```

## 2. Validate a change

The new version of `trees` renames the template `treesInCity` to `cityTrees`. Before publishing it, send it to
`/validate` exactly as you would to `PUT`:

```sh
curl -u alice -X POST -H 'Content-Type: application/json' --data-binary @trees.json http://localhost:8000/apis/trees/validate
```

<!-- docs-test: validate trees -->
```json
{
  "schemaVersion": 3,
  "apiId": "trees",
  "versionCode": 2,
  "endpoints": [
    {
      "id": "data",
      "type": "files",
      "files": [
        {
          "alias": "trees",
          "format": "csv",
          "columns": { "id": "INTEGER", "species": "VARCHAR", "height": "DOUBLE", "city": "VARCHAR" },
          "primaryKey": ["id"]
        }
      ]
    }
  ],
  "model": [
    {
      "id": "Tree",
      "extractors": [
        {
          "match": { "iriRegex": "^http://example\\.org/tree/(?<id>\\d+)$", "groups": { "id": "integer" } },
          "source": { "endpoint": "data", "file": "trees", "join": [{ "input": "id", "column": "id" }] },
          "labels": ["species", "height", "city"],
          "output": [
            { "column": "species", "label": "species" },
            { "column": "height", "label": "height", "datatype": "xsd:decimal" },
            { "column": "city", "label": "city" }
          ]
        }
      ]
    }
  ],
  "queryTemplates": [
    {
      "id": "cityTrees",
      "endpoint": "data",
      "parameters": [{ "label": "city", "type": "string" }],
      "variables": [
        { "label": "tree", "type": "iri" },
        { "label": "species", "type": "string" },
        { "label": "height", "type": "number" }
      ],
      "template": "SELECT 'http://example.org/tree/' || id AS tree, species, height FROM trees WHERE city = {{city}} ORDER BY height DESC"
    }
  ]
}
```

The configuration is valid, and the answer says what `PUT` would change and what it would break:

```json
{
  "status": 200,
  "message": "The configuration is valid: PUT would update API \"trees\"",
  "created": false,
  "changes": {
    "endpoints": { "added": [], "removed": [], "changed": [] },
    "model": { "added": [], "removed": [], "changed": [] },
    "queryTemplates": { "added": ["cityTrees"], "removed": ["treesInCity"], "changed": [] },
    "other": ["versionCode"]
  },
  "usedBy": ["parks"],
  "warnings": ["the API \"parks\" uses the query \"treesInCity\", which this configuration removes"]
}
```

Nothing has been published: `trees` still has `treesInCity`, and `parks` still works. Keeping the old template
next to the new one, or changing `parks` first, would remove the warning.

## 3. Read the answer

- `created` is `true` when the API does not exist yet: `PUT` would create it, and there are no `changes`.
- `changes` compares, by `id`, the endpoints, elements (`model`) and query templates of the configuration with those
  of the published API. `changed` lists the ones with the same `id` and anything different inside. `other` lists the
  other top-level keys that change (`versionCode`, `options`, `jsonld`, `composableBy`…).
- `usedBy` lists the APIs of the server that use this one, directly or through others.
- `warnings` has the warnings of publishing it (as in the answer of `PUT`, such as labels that JSON-LD leaves out),
  plus:
  - each files endpoint that `PUT` would remove, or move to another `dataset`: its files and written rows would be
    deleted;
  - each element or query template that it removes and an API of `usedBy` asks for by name. Labels that another
    API takes from an element are not compared: validate that API again after the change.

An invalid configuration gets the answer `PUT` would give, such as `400` with
`Invalid API configuration: Duplicate id "Tree" in model[0] and model[1]`.

## 4. What to keep in mind

- The same users can validate as can publish: the owner of the API and root, or anyone for a new API (within their
  quota of APIs).
- The checks are real: SPARQL endpoints get their test queries and, if they have `sparqlUpdate`, a test insertion
  and deletion, as when publishing. Files are not uploaded or changed.
- A configuration of version 2 with credentials inside (`authInfo`) cannot be validated, because `PUT` would first
  move them to secrets that do not exist yet. Create the secrets ([Keep credentials in secrets](secrets.md)) and
  refer to them with `auth`, or publish it once with `PUT`.
