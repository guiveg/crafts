# Your first API: trees in a CSV file

In this tutorial you publish a small API over a CSV file of trees. At the end, each tree has its own resource
(`http://example.org/tree/2` gives its species, height and city) and a query returns the trees of a city, tallest
first. It takes about fifteen minutes and needs nothing but `curl`.

You need an account on a CRAFTS 3 server. On your own installation, the root user of `data/config.js` will do; on a
shared server, register with `POST /users` and follow the activation email. The examples use
`http://localhost:8000` and the user `alice`: change both to yours.

The two files of this tutorial are next to this page: [`trees.json`](first-api/trees.json), the configuration of the
API, and [`trees.csv`](first-api/trees.csv), the data.

## 1. The data

`trees.csv` has one tree per row:

<!-- docs-test: file trees.csv put /apis/trees/data/files/trees -->
```csv
id,species,height,city
1,Quercus ilex,8.5,Valladolid
2,Pinus pinea,14.2,Valladolid
3,Populus nigra,21.4,Valladolid
4,Platanus hispanica,18.3,Madrid
```

## 2. The configuration

An API has three parts: where the data comes from (`endpoints`), the kinds of resources it serves (`model`) and the
queries it offers (`queryTemplates`). This is `trees.json`:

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
      "description": "Trees of a city, tallest first",
      "endpoint": "data",
      "parameters": [
        { "label": "city", "type": "string" },
        { "label": "minHeight", "type": "number", "optional": true, "min": 0 }
      ],
      "variables": [
        { "label": "tree", "type": "iri" },
        { "label": "species", "type": "string" },
        { "label": "height", "type": "number" }
      ],
      "template": "SELECT 'http://example.org/tree/' || id AS tree, species, height FROM trees WHERE city = {{city}} {{#minHeight}}AND height >= {{minHeight}}{{/minHeight}} ORDER BY height DESC"
    }
  ]
}
```

What each part does:

- **`endpoints`**: one endpoint of type `files`, called `data`, with one declared file. Declaring the columns makes
  CRAFTS read the CSV with those types and reject uploads that do not fit; the primary key must be unique.
- **`model`**: one element, `Tree`. Its extractor says which IRIs are trees (`match.iriRegex`), takes the number out of
  the IRI (the named group `id`), finds the row with that `id` (`source.join`) and turns three columns into labels of
  the resource (`output`).
- **`queryTemplates`**: one SQL query over the file, which is a table named after its alias. `{{city}}` and
  `{{minHeight}}` are the parameters, always passed to DuckDB as bound values; the part between `{{#minHeight}}` and
  `{{/minHeight}}` is only included when `minHeight` is given.

Every field is described in the [configuration reference](../reference/configuration.md).

## 3. Publish the API

```sh
curl -u alice -X PUT -H 'Content-Type: application/json' --data-binary @trees.json http://localhost:8000/apis/trees
```

`curl` asks for the password. CRAFTS validates the configuration and answers `201` with the location of the new API.
If something is wrong, the answer is `400` with a message that says where. To check a configuration without
publishing it, send it to `/apis/trees/validate` with `POST` ([Check a configuration before publishing
it](../how-to/validate.md)).

## 4. Upload the data

```sh
curl -u alice -X PUT -H 'Content-Type: text/csv' --data-binary @trees.csv http://localhost:8000/apis/trees/data/files/trees
```

The answer (`201`) says that the file has 4 rows. Uploading it again replaces it.

## 5. Get your token

Reading an API takes a token. Your user record has one for each of your APIs:

```sh
curl -u alice http://localhost:8000/users/alice
```

Look for `apis.trees.readToken` in the answer and keep it in a variable:

```sh
TOKEN=...  # the readToken of the API trees
```

There is also a `writeToken`, for apps that write data. Keep both secret: whoever has a token can use the API as you.

## 6. Read a resource

<!-- docs-test: get /apis/trees/resource?id=Tree&iri=http://example.org/tree/2 -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/trees/resource?id=Tree&iri=http://example.org/tree/2'
```

```json
{
  "iri": "http://example.org/tree/2",
  "species": "Pinus pinea",
  "height": 14.2,
  "city": "Valladolid"
}
```

Several resources at once, with `/resources` and one `iris` parameter per IRI:

<!-- docs-test: get /apis/trees/resources?id=Tree&iris=http://example.org/tree/1&iris=http://example.org/tree/4 -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/trees/resources?id=Tree&iris=http://example.org/tree/1&iris=http://example.org/tree/4'
```

```json
[
  {
    "iri": "http://example.org/tree/1",
    "species": "Quercus ilex",
    "height": 8.5,
    "city": "Valladolid"
  },
  {
    "iri": "http://example.org/tree/4",
    "species": "Platanus hispanica",
    "height": 18.3,
    "city": "Madrid"
  }
]
```

An IRI that matches the element but has no row gives a resource with only its `iri`.

## 7. Run the query

<!-- docs-test: get /apis/trees/query?id=treesInCity&city=Valladolid&minHeight=10 -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/trees/query?id=treesInCity&city=Valladolid&minHeight=10'
```

The answer follows the [SPARQL 1.1 JSON results format](https://www.w3.org/TR/sparql11-results-json/), whatever the
source of the data, and also carries the query that was run:

```json
{
  "head": { "link": [], "vars": ["tree", "species", "height"] },
  "results": {
    "distinct": false,
    "ordered": true,
    "bindings": [
      {
        "tree": { "type": "uri", "value": "http://example.org/tree/3" },
        "species": { "type": "literal", "datatype": "http://www.w3.org/2001/XMLSchema#string", "value": "Populus nigra" },
        "height": { "type": "literal", "datatype": "http://www.w3.org/2001/XMLSchema#double", "value": "21.4" }
      },
      {
        "tree": { "type": "uri", "value": "http://example.org/tree/2" },
        "species": { "type": "literal", "datatype": "http://www.w3.org/2001/XMLSchema#string", "value": "Pinus pinea" },
        "height": { "type": "literal", "datatype": "http://www.w3.org/2001/XMLSchema#double", "value": "14.2" }
      }
    ]
  },
  "query": "SELECT 'http://example.org/tree/' || id AS tree, species, height FROM trees WHERE city = $city AND height >= $minHeight ORDER BY height DESC"
}
```

Leave out `city` and the answer is `400`: the parameter is required. A `minHeight` below 0 is rejected too.

<!-- docs-test: status 400 get /apis/trees/query?id=treesInCity -->
<!-- docs-test: status 400 get /apis/trees/query?id=treesInCity&city=Valladolid&minHeight=-1 -->

## 8. See the documentation of your API

Every API gets an OpenAPI specification generated from its configuration, at
`http://localhost:8000/apis/trees/openapi.json`, and an interactive page at `http://localhost:8000/apis/trees/docs/`.
There you can try `Tree` and `treesInCity` from the browser, with your token.

## What next

- Change the data: upload a new `trees.csv` and read again. The cache of the API is cleaned on every upload.
- Change the configuration: edit `trees.json` and publish it again with the same `PUT` (raising `versionCode` is a good habit: it is the version shown in its OpenAPI).
- Add labels from a SPARQL endpoint, from another API or from a REST service: see the [how-to guides](../how-to/README.md).
