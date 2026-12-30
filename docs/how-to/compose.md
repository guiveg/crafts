# Compose APIs

An API can use other APIs as sources: serve the resources of another API as its own, take some of their labels, and
call their query templates. This guide builds `forest`, an API over two inventories that are APIs of their own,
`inv2019` and `inv2009`, and a file of species. It ends with APIs of other servers, such as SCRAPI.

Composing keeps each source in one place: the inventories are published and updated by themselves, and `forest`
only says how they fit together.

## 1. The APIs to compose

Two inventories of plots, each over its files, with the same query template. `inv2019` has plots and their trees:

<!-- docs-test: api inv2019 -->
```json
{
  "schemaVersion": 3,
  "apiId": "inv2019",
  "versionCode": 1,
  "endpoints": [
    {
      "id": "data",
      "type": "files",
      "files": [
        { "alias": "plots", "format": "csv", "columns": { "plot": "INTEGER", "province": "VARCHAR", "surveyed": "DATE" }, "primaryKey": [ "plot" ] },
        { "alias": "trees", "format": "csv", "columns": { "plot": "INTEGER", "tree": "INTEGER", "species": "VARCHAR", "dbh": "DOUBLE" }, "primaryKey": [ "plot", "tree" ] }
      ]
    }
  ],
  "model": [
    {
      "id": "Plot",
      "extractors": [
        {
          "match": { "iriRegex": "^http://example\\.org/ifn4/plot/(?<plot>\\d+)$", "groups": { "plot": "integer" } },
          "source": { "endpoint": "data", "file": "plots", "join": [ { "input": "plot", "column": "plot" } ] },
          "labels": [ "province", "surveyed" ],
          "output": [ { "column": "province", "label": "province" }, { "column": "surveyed", "label": "surveyed", "datatype": "xsd:date" } ]
        },
        {
          "match": { "iriRegex": "^http://example\\.org/ifn4/plot/(?<plot>\\d+)$", "groups": { "plot": "integer" } },
          "source": { "endpoint": "data", "file": "trees", "join": [ { "input": "plot", "column": "plot" } ] },
          "container": "trees",
          "labels": [ "species", "dbh" ],
          "output": [ { "column": "species", "label": "species" }, { "column": "dbh", "label": "dbh", "datatype": "xsd:decimal" } ],
          "transforms": [ { "operation": "mustache", "source": "species", "variable": "species", "template": "http://example.org/species/{{species}}" } ]
        }
      ]
    }
  ],
  "queryTemplates": [
    {
      "id": "plotsInProvince",
      "endpoint": "data",
      "parameters": [ { "label": "province", "type": "string" } ],
      "variables": [ { "label": "plot", "type": "iri" }, { "label": "surveyed", "type": "date" } ],
      "template": "SELECT 'http://example.org/ifn4/plot/' || plot AS plot, surveyed FROM plots WHERE province = {{province}} ORDER BY plot"
    }
  ]
}
```

<!-- docs-test: file plots.csv put /apis/inv2019/data/files/plots -->
```csv
plot,province,surveyed
1,47,2019-06-12
2,47,2019-07-03
3,40,2020-05-28
```

<!-- docs-test: file trees.csv put /apis/inv2019/data/files/trees -->
```csv
plot,tree,species,dbh
1,1,PinusSylvestris,21.5
1,2,QuercusIlex,18.2
2,1,PinusSylvestris,40.1
```

`inv2009` is the previous inventory, with the same plots under other IRIs (`http://example.org/ifn3/plot/1`) and
only their survey dates:

<!-- docs-test: api inv2009 -->
```json
{
  "schemaVersion": 3,
  "apiId": "inv2009",
  "versionCode": 1,
  "endpoints": [
    {
      "id": "data",
      "type": "files",
      "files": [
        { "alias": "plots", "format": "csv", "columns": { "plot": "INTEGER", "province": "VARCHAR", "surveyed": "DATE" }, "primaryKey": [ "plot" ] }
      ]
    }
  ],
  "model": [
    {
      "id": "Plot",
      "extractors": [
        {
          "match": { "iriRegex": "^http://example\\.org/ifn3/plot/(?<plot>\\d+)$", "groups": { "plot": "integer" } },
          "source": { "endpoint": "data", "file": "plots", "join": [ { "input": "plot", "column": "plot" } ] },
          "labels": [ "province", "surveyed" ],
          "output": [ { "column": "province", "label": "province" }, { "column": "surveyed", "label": "surveyed", "datatype": "xsd:date" } ]
        }
      ]
    }
  ],
  "queryTemplates": [
    {
      "id": "plotsInProvince",
      "endpoint": "data",
      "parameters": [ { "label": "province", "type": "string" } ],
      "variables": [ { "label": "plot", "type": "iri" }, { "label": "surveyed", "type": "date" } ],
      "template": "SELECT 'http://example.org/ifn3/plot/' || plot AS plot, surveyed FROM plots WHERE province = {{province}} ORDER BY plot"
    }
  ]
}
```

<!-- docs-test: file plots.csv put /apis/inv2009/data/files/plots -->
```csv
plot,province,surveyed
1,47,2008-05-20
2,47,2008-06-02
```

## 2. The composed API

`forest` uses both inventories through endpoints of type `crafts`, and has a file of its own with the species:

<!-- docs-test: api forest -->
```json
{
  "schemaVersion": 3,
  "apiId": "forest",
  "versionCode": 1,
  "endpoints": [
    { "id": "ifn4", "type": "crafts", "api": "inv2019" },
    { "id": "ifn3", "type": "crafts", "api": "inv2009" },
    {
      "id": "data",
      "type": "files",
      "files": [ { "alias": "species", "format": "csv", "columns": { "species": "VARCHAR", "name": "VARCHAR", "family": "VARCHAR" }, "primaryKey": [ "species" ] } ]
    }
  ],
  "model": [
    {
      "id": "Plot",
      "source": { "endpoint": "ifn4", "element": "Plot" },
      "targets": [ { "label": "species", "container": "trees", "targetId": "Species", "embed": true } ]
    },
    {
      "id": "Species",
      "extractors": [
        {
          "match": { "iriRegex": "^http://example\\.org/species/(?<species>[A-Za-z]+)$" },
          "source": { "endpoint": "data", "file": "species", "join": [ { "input": "species", "column": "species" } ] },
          "labels": [ "name", "family" ],
          "output": [ { "column": "name", "label": "name" }, { "column": "family", "label": "family" } ]
        }
      ]
    },
    {
      "id": "PlotSurveys",
      "extractors": [
        {
          "source": { "endpoint": "ifn4", "element": "Plot" },
          "output": [ { "label": "surveyed" }, { "label": "province" } ]
        },
        {
          "match": { "iriRegex": "^http://example\\.org/ifn4/plot/(?<plot>\\d+)$" },
          "source": { "endpoint": "ifn3", "element": "Plot", "iri": "http://example.org/ifn3/plot/{{plot}}" },
          "output": [ { "label": "surveyed", "as": "previousSurvey" } ]
        }
      ]
    }
  ],
  "queryTemplates": [
    {
      "id": "plotsInProvince",
      "description": "Plots of a province in the inventories asked for",
      "calls": [
        { "endpoint": "ifn4", "query": "plotsInProvince", "args": { "province": "{{province}}" }, "when": "ifn4" },
        { "endpoint": "ifn3", "query": "plotsInProvince", "args": { "province": "{{province}}" }, "when": "ifn3" }
      ],
      "parameters": [
        { "label": "province", "type": "string" },
        { "label": "ifn4", "type": "boolean", "default": true },
        { "label": "ifn3", "type": "boolean", "optional": true }
      ],
      "variables": [ { "label": "plot", "type": "iri" }, { "label": "surveyed", "type": "date" }, { "label": "source", "type": "string" } ]
    }
  ]
}
```

<!-- docs-test: file species.csv put /apis/forest/data/files/species -->
```csv
species,name,family
PinusSylvestris,Pinus sylvestris,Pinaceae
QuercusIlex,Quercus ilex,Fagaceae
```

An endpoint `{"type": "crafts", "api": "inv2019"}` is another API of the same server. CRAFTS calls it in process, not
through HTTP, with the cache, limits and endpoints of that API.

## 3. Serve the resources of another API

An element with `source` is delegated: its resources are those of an element of the other API, with all their labels.
`Plot` of `forest` is `Plot` of `inv2019`. Delegated elements are read-only.

`targets` connect a delegated element with the elements of this API: the values of `species` in the rows of `trees`
are resources of `Species`, a file of `forest` that `inv2019` knows nothing about, and with `embed` they come inside:

<!-- docs-test: get /apis/forest/resource?id=Plot&iri=http%3A%2F%2Fexample.org%2Fifn4%2Fplot%2F1 unordered -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/forest/resource?id=Plot&iri=http://example.org/ifn4/plot/1'
```

```json
{
  "iri": "http://example.org/ifn4/plot/1",
  "province": "47",
  "surveyed": "2019-06-12",
  "trees": [
    {
      "species": { "iri": "http://example.org/species/PinusSylvestris", "name": "Pinus sylvestris", "family": "Pinaceae" },
      "dbh": 21.5
    },
    {
      "species": { "iri": "http://example.org/species/QuercusIlex", "name": "Quercus ilex", "family": "Fagaceae" },
      "dbh": 18.2
    }
  ]
}
```

Without `container`, a target is a label of the resource itself (`{"label": "province", "targetId": "Province"}`).

## 4. Take some labels of another API

An extractor over a `crafts` endpoint takes the labels of `output` from an element of the other API, and can give
them another name with `as`. `source.iri` asks the other API for another IRI, built with a Mustache template from
`{{iri}}`, the named groups of `match.iriRegex` and the inputs; without it, the IRI is the same. `PlotSurveys` puts
together the survey of 2019 and the one of 2009 of the same plot:

<!-- docs-test: get /apis/forest/resources?id=PlotSurveys&iris=http%3A%2F%2Fexample.org%2Fifn4%2Fplot%2F1&iris=http%3A%2F%2Fexample.org%2Fifn4%2Fplot%2F3 -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/forest/resources?id=PlotSurveys&iris=http://example.org/ifn4/plot/1&iris=http://example.org/ifn4/plot/3'
```

```json
[
  { "iri": "http://example.org/ifn4/plot/1", "surveyed": "2019-06-12", "province": "47", "previousSurvey": "2008-05-20" },
  { "iri": "http://example.org/ifn4/plot/3", "surveyed": "2020-05-28", "province": "40" }
]
```

Plot 3 was not in the previous inventory, so it has no `previousSurvey`. These extractors mix with labels of any
other source: SPARQL props, files, REST services. Without `match`, an extractor applies to every IRI.

Two sources of one element cannot give the same label (the publication says which): rename one with `as`.

## 5. Call the query templates of other APIs

A template with `calls` instead of `endpoint` and `template` calls templates of other APIs and puts their rows
together, each with a `source` variable that says which endpoint it comes from:

- `args` are the parameters of the other template: `"{{province}}"` passes a parameter of this one (left out when it
  has no value, so the other template takes its default), and any other value goes as it is.
- With `when`, a call is only made if that parameter has a value other than `false` (with a list of parameters, any of
  them). One template can thus choose its sources by parameters, as `ifn4` and `ifn3` here.

<!-- docs-test: get /apis/forest/query?id=plotsInProvince&province=47&ifn4=false&ifn3=true -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/forest/query?id=plotsInProvince&province=47&ifn4=false&ifn3=true'
```

```json
{
  "head": { "link": [], "vars": [ "plot", "surveyed", "source" ] },
  "results": {
    "distinct": false,
    "ordered": false,
    "bindings": [
      {
        "plot": { "type": "uri", "value": "http://example.org/ifn3/plot/1" },
        "surveyed": { "type": "literal", "datatype": "http://www.w3.org/2001/XMLSchema#date", "value": "2008-05-20" },
        "source": { "type": "literal", "value": "ifn3" }
      },
      {
        "plot": { "type": "uri", "value": "http://example.org/ifn3/plot/2" },
        "surveyed": { "type": "literal", "datatype": "http://www.w3.org/2001/XMLSchema#date", "value": "2008-06-02" },
        "source": { "type": "literal", "value": "ifn3" }
      }
    ]
  },
  "query": "ifn3: SELECT 'http://example.org/ifn3/plot/' || plot AS plot, surveyed FROM plots WHERE province = $province ORDER BY plot"
}
```

`query` lists the query of each call that was made, after the name of its endpoint. The `variables` of the template
are the `vars` of the answer (`source` is added if they do not have it), and each row keeps the values that the other
template gave, so the templates that are called should have the same variables.

## 6. Rules of composition

When an API is published, CRAFTS checks that:

- the APIs it uses exist and you may use them. An API of another user can only be used if its owner lists you in its
  `composableBy` (`["alice"]`, or `["*"]` for everyone); the owner of an API and root can always use it. This is
  checked again on every call, so removing a login from `composableBy` takes effect at once;
- the elements, labels and query templates it names exist in the other API;
- there are no cycles, nor chains of more than 3 APIs;
- no label comes from two sources of an element.

An API used by other APIs of the same owner cannot be deleted while they use it (409, with the APIs that use it).
The APIs of other users do not stop its deletion: what came from it stops arriving to them, and the deletion is
logged.

**Cache.** An API does not keep copies of the data of the APIs of its server: delegated elements, extractors and calls
are read on each request from the cache of the API that produces them. Each piece of data is cached once, by its API,
and when that API changes (an upload, a new configuration) the composed one sees it at once.

**JSON-LD and provenance.** The terms of the labels that come from another API with `jsonld` are deduced from it
([Serve resources as JSON-LD, Turtle or N-Triples](jsonld.md#9-compose-apis)), and `?provenance=true` shows, for each
of those labels, the element of the other API and its own sources
([Show where the data of a resource comes from](provenance.md)).

## 7. APIs of other servers

An endpoint with `baseURL` instead of `api` is an API of another CRAFTS or SCRAPI server, such as the climate of
SCRAPI:

```json
{
  "id": "clima",
  "type": "crafts",
  "baseURL": "https://scrapi.gsic.uva.es/v2/apis/worldclim",
  "auth": { "secret": "scrapi-worldclim" },
  "resourcePage": 50,
  "timeoutMs": 20000
}
```

It is used in the same way, with these differences:

- Its resources are asked for with `GET /resources`, in batches of `resourcePage` IRIs (50 by default), and its query
  templates with `GET /query`, at most `maxConcurrentQueries` at a time (4 by default).
- Reading it needs credentials: a secret of type `bearer` with a token of that API, or `basic` or `digest` with the
  user that owns it on that server, with the URL of the API in its `urls` (see [Keep credentials in
  secrets](secrets.md)).
- Publishing checks its elements and templates from its `openapi.json` (or from its configuration, if the credentials
  allow it).
- What comes from it is cached in this API, so a change there is seen when the entries here expire.
- For the APIs of users other than root, the same network guard as SPARQL endpoints applies: no private or local
  addresses unless they are in `trustedHosts`.
- Chains of APIs across servers are cut with the `X-Crafts-Depth` header, so two servers that use each other do not
  call each other for ever.
