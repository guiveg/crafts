# Read resources from a SPARQL endpoint

This guide publishes the resources of a SPARQL store as an API: trees and their species, with their classes, names
in several languages, heights, links between them and the rows of blank nodes, and a query of the trees of a city. It
also explains what CRAFTS asks the store, so that a model can be written with its cost in mind.

The examples use a store at `http://localhost:8890/sparql` (the port of Virtuoso) and the graph
`http://example.org/graph/trees`. Any SPARQL 1.1 endpoint will do: change both to yours.

## 1. The data

The graph has three trees, two species and their families:

<!-- docs-test: triples http://example.org/graph/trees -->
```turtle
@prefix ex: <http://example.org/def/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

<http://example.org/tree/1> a ex:Tree ;
  rdfs:label "Encina de la plaza"@es, "Holm oak of the square"@en ;
  ex:species <http://example.org/species/quercus-ilex> ;
  ex:height "8.5"^^xsd:decimal ;
  ex:planted "1998-03-21"^^xsd:date ;
  ex:city "Valladolid" .

<http://example.org/tree/2> a ex:Tree, ex:Monument ;
  rdfs:label "Pino del parque"@es ;
  ex:species <http://example.org/species/pinus-pinea> ;
  ex:height "14.2"^^xsd:decimal ;
  ex:city "Valladolid" ;
  ex:measurement [ ex:year 2015 ; ex:height "12.9"^^xsd:decimal ] ,
                 [ ex:year 2025 ; ex:height "14.2"^^xsd:decimal ] .

<http://example.org/tree/3> a ex:Tree ;
  ex:species <http://example.org/species/pinus-pinea> ;
  ex:height "11.0"^^xsd:decimal ;
  ex:city "Madrid" .

<http://example.org/species/quercus-ilex> a ex:Species ;
  rdfs:label "Quercus ilex" ;
  ex:family <http://example.org/family/fagaceae> .

<http://example.org/species/pinus-pinea> a ex:Species ;
  rdfs:label "Pinus pinea" ;
  ex:family <http://example.org/family/pinaceae> .

<http://example.org/family/fagaceae> rdfs:label "Fagaceae" .
<http://example.org/family/pinaceae> rdfs:label "Pinaceae" .
```

## 2. The configuration

The whole API, which the next sections go through:

<!-- docs-test: api trees -->
```json
{
  "schemaVersion": 3,
  "apiId": "trees",
  "versionCode": 1,
  "endpoints": [
    {
      "id": "store",
      "type": "sparql",
      "sparqlURI": "http://localhost:8890/sparql",
      "graphURI": "http://example.org/graph/trees"
    }
  ],
  "model": [
    {
      "id": "Tree",
      "types": [
        { "label": "types", "endpoint": "store" },
        {
          "label": "isMonument",
          "endpoint": "store",
          "restrictions": [ "FILTER(?o = <http://example.org/def/Monument>)" ],
          "altResult": "(true AS ?isMonument)",
          "altVariable": "isMonument"
        }
      ],
      "props": [
        { "label": "name", "endpoint": "store", "proptype": "datatype", "propiri": "http://www.w3.org/2000/01/rdf-schema#label" },
        {
          "label": "nameEs",
          "endpoint": "store",
          "proptype": "datatype",
          "propiri": "http://www.w3.org/2000/01/rdf-schema#label",
          "restrictions": [ "FILTER(lang(?o) = 'es')" ]
        },
        { "label": "height", "endpoint": "store", "proptype": "datatype", "propiri": "http://example.org/def/height" },
        { "label": "planted", "endpoint": "store", "proptype": "datatype", "propiri": "http://example.org/def/planted" },
        { "label": "city", "endpoint": "store", "proptype": "datatype", "propiri": "http://example.org/def/city" },
        {
          "label": "species",
          "endpoint": "store",
          "proptype": "object",
          "propiri": "http://example.org/def/species",
          "targetId": "Species",
          "embed": true
        },
        {
          "label": "measurements",
          "endpoint": "store",
          "proptype": "object",
          "propiri": "http://example.org/def/measurement",
          "rows": [
            { "label": "year", "proptype": "datatype", "propiri": "http://example.org/def/year" },
            { "label": "height", "proptype": "datatype", "propiri": "http://example.org/def/height" }
          ]
        }
      ],
      "joins": [
        {
          "label": "family",
          "type": "sparql",
          "endpoint": "store",
          "input": { "source": { "label": "species" } },
          "proptype": "object",
          "propiri": "http://example.org/def/family"
        }
      ]
    },
    {
      "id": "Species",
      "props": [
        { "label": "name", "endpoint": "store", "proptype": "datatype", "propiri": "http://www.w3.org/2000/01/rdf-schema#label" },
        {
          "label": "trees",
          "endpoint": "store",
          "proptype": "object",
          "propexpr": "^<http://example.org/def/species>",
          "targetId": "Tree"
        },
        {
          "label": "familyName",
          "endpoint": "store",
          "proptype": "datatype",
          "propexpr": "<http://example.org/def/family>/<http://www.w3.org/2000/01/rdf-schema#label>"
        }
      ]
    }
  ],
  "queryTemplates": [
    {
      "id": "treesInCity",
      "endpoint": "store",
      "description": "Trees of a city, tallest first",
      "parameters": [
        { "label": "city", "type": "string" },
        { "label": "minHeight", "type": "number", "optional": true }
      ],
      "variables": [ { "label": "tree" }, { "label": "height" } ],
      "template": "PREFIX ex: <http://example.org/def/> SELECT ?tree ?height WHERE { ?tree a ex:Tree ; ex:city {{city}} ; ex:height ?height . {{#minHeight}}FILTER (?height >= {{minHeight}}){{/minHeight}} } ORDER BY DESC(?height)"
    }
  ]
}
```

Publish it as in the [tutorial](../tutorials/first-api.md#3-publish-the-api):

```sh
curl -u alice -X PUT -H 'Content-Type: application/json' --data-binary @trees.json http://localhost:8000/apis/trees
```

When an API is published, CRAFTS sends a test query to each endpoint and one for each label and query template,
with a made-up IRI, so a wrong URL, a graph without permission or a property path that the store does not
understand show up at once. `"notest": true` in an element or a template skips its test queries.

**The endpoint.** `sparqlURI` is the URL of the queries and `graphURI` the default graph (`default-graph-uri`); without
it, the store uses its own default graph, which in Virtuoso is the union of all of them. Queries go by `GET`, or by
`POST` with `"httpMethod": "POST"` (long ones always go by `POST`). A store that asks for credentials gets them from
a secret: `"auth": {"secret": "trees"}` (see [Keep credentials in secrets](secrets.md)).

## 3. Types and properties

An element of the model is a kind of resource. CRAFTS does not decide which IRIs belong to it: a client asks for
`Tree` with any IRI, and gets what the labels of `Tree` find about it.

- **`types`**: the classes of the resource (`?s a ?o`) in a label. With `"inferred": true` it also gives their
  superclasses (`rdfs:subClassOf*`).
- **`props`**: a property in a label. `propiri` is the predicate; `propexpr` is a SPARQL property path instead (an
  inverse `^<…>`, or a sequence `<…>/<…>`). `proptype` says what the values are: `datatype` for literals and `object`
  for IRIs (needed to write the property; an `object` label keeps only IRIs).

Every label has an `endpoint`, so one element can take labels from several stores.

<!-- docs-test: get /apis/trees/resource?id=Tree&iri=http%3A%2F%2Fexample.org%2Ftree%2F1 -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/trees/resource?id=Tree&iri=http://example.org/tree/1'
```

```json
{
  "iri": "http://example.org/tree/1",
  "types": "http://example.org/def/Tree",
  "name": [ { "en": "Holm oak of the square" }, { "es": "Encina de la plaza" } ],
  "nameEs": { "es": "Encina de la plaza" },
  "height": 8.5,
  "planted": "1998-03-21",
  "city": "Valladolid",
  "species": {
    "iri": "http://example.org/species/quercus-ilex",
    "name": "Quercus ilex",
    "trees": "http://example.org/tree/1",
    "familyName": "Fagaceae"
  },
  "family": "http://example.org/family/fagaceae"
}
```

How the values come out:

- IRIs and texts are strings; numbers (`xsd:decimal`, `xsd:integer`, `xsd:double`…) are JSON numbers and booleans
  are `true` or `false`; dates and other datatypes keep their lexical form (`"1998-03-21"`).
- A text with a language tag is an object with the tag as key (`{"es": "Encina de la plaza"}`), so the language is
  not lost; several of them are a list of such objects.
- A label with one value gives that value, and with several a list (`"options": {"singletonArrays": "keep"}` always
  gives lists). The values of a label have no order: a store can return them in any order.
- Blank nodes are never values. Properties whose values are blank nodes are read with `rows` (section 4).
- Labels without values are not in the resource, and an IRI without any data gives a resource with only its `iri`
  (section 7).

## 4. Links between resources

A label whose values are resources of another element names it in `targetId`. With `"embed": true`, the response
brings those resources inside, as `species` above; without it, only their IRIs, as `trees` of `Species`. Embedded
resources are read with all the labels of their element, so `embed` is best kept for small resources that the client
always needs.

Property paths follow links in the other direction or across several of them without another element:
`"propexpr": "^<http://example.org/def/species>"` gives the trees of a species, and
`"<http://example.org/def/family>/<http://www.w3.org/2000/01/rdf-schema#label>"` the name of its family.

**Rows of blank nodes.** The measurements of tree 2 are blank nodes, each with a year and a height. A prop with `rows`
reads each of them as an object with one value per field:

<!-- docs-test: get /apis/trees/resource?id=Tree&iri=http%3A%2F%2Fexample.org%2Ftree%2F2 -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/trees/resource?id=Tree&iri=http://example.org/tree/2'
```

```json
{
  "iri": "http://example.org/tree/2",
  "types": [ "http://example.org/def/Monument", "http://example.org/def/Tree" ],
  "isMonument": true,
  "name": { "es": "Pino del parque" },
  "nameEs": { "es": "Pino del parque" },
  "height": 14.2,
  "city": "Valladolid",
  "species": {
    "iri": "http://example.org/species/pinus-pinea",
    "name": "Pinus pinea",
    "trees": [ "http://example.org/tree/3", "http://example.org/tree/2" ],
    "familyName": "Pinaceae"
  },
  "measurements": [
    { "year": 2015, "height": 12.9 },
    { "year": 2025, "height": 14.2 }
  ],
  "family": "http://example.org/family/pinaceae"
}
```

`rows` go one level deep and are read-only. `rowIri` gives each row an IRI instead of a blank node in JSON-LD and
Turtle (see [Serve resources as JSON-LD, Turtle or N-Triples](jsonld.md#7-blank-nodes-of-sparql-endpoints)).

## 5. Choose the values

Four options of a label change its query:

- **`restrictions`**: SPARQL patterns added to the query, over `?s` (the resource) and `?o` (the value). `nameEs`
  keeps the texts in Spanish with `FILTER(lang(?o) = 'es')`; a pattern can also join other triples, such as
  `"?o <http://example.org/def/status> <http://example.org/def/Valid>"`.
- **`altResult`** and **`altVariable`**: the label takes the values of another projection instead of `?o`.
  `isMonument` is `true` when the resource has the class `ex:Monument`, and is not there otherwise.
- **`orderBy`**, **`limit`** and **`offset`**: the order and the slice of the values of each resource, such as the
  last five observations (`"orderBy": "DESC(?o)", "limit": 5`).

Labels with `altResult`, `orderBy`, `limit` or `offset` need queries of their own; with `limit` or `offset`, one per
resource (section 9).

`extends` reuses the labels of another element: `{"id": "Monument", "extends": "Tree", "props": [...]}` has all the
labels of `Tree` and its own.

## 6. Labels of other resources: joins

A join reads a label with the values of another label as subjects, instead of the resource itself. `family` takes
the IRIs of `species` and reads their `ex:family`:

```json
{ "label": "family", "type": "sparql", "endpoint": "store", "input": { "source": { "label": "species" } },
  "proptype": "object", "propiri": "http://example.org/def/family" }
```

Each value of the input becomes a SPARQL term by itself: an IRI, a text with its language tag, a number. With
`transforms`, the result must be one, such as an IRI built from a code with a `mustache` template
(`"<http://example.org/species/{{species}}>"`); inputs that are not valid terms are left out. The input can also be a
label of the rows of a container (`"source": {"label": "species", "container": "trees"}`), or `iri`, the resource
itself.

Joins run after the types, props and extractors of the element, since they need their values. So a join can take its
subjects from a file or a REST source, which a property path cannot: the codes of species of a CSV file, turned into
IRIs of a thesaurus.

## 7. Several resources at once

`/resources` reads up to 500 IRIs in one call (`options.maxIris` lowers it for an API), one `iris` parameter per IRI:

<!-- docs-test: get /apis/trees/resources?id=Species&iris=http%3A%2F%2Fexample.org%2Fspecies%2Fquercus-ilex&iris=http%3A%2F%2Fexample.org%2Fspecies%2Fabies-alba -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/trees/resources?id=Species&iris=http://example.org/species/quercus-ilex&iris=http://example.org/species/abies-alba'
```

```json
[
  {
    "iri": "http://example.org/species/quercus-ilex",
    "name": "Quercus ilex",
    "trees": "http://example.org/tree/1",
    "familyName": "Fagaceae"
  },
  { "iri": "http://example.org/species/abies-alba" }
]
```

The resources come in the order of the request. An IRI that the store does not know gives only its `iri`, as
`abies-alba`.

## 8. Query templates

A query template on a SPARQL endpoint is a SPARQL `SELECT` with parameters:

- `{{city}}` stands for the whole value, written for its type: a `string` is an escaped literal (`"Valladolid"`; a
  language tag or datatype can follow, `{{city}}@es`), an `iri` is `<…>`, numbers and booleans are written as such,
  and a list gives its values separated by spaces (`VALUES ?species { {{species}} }`). Inside an IRI
  (`<http://example.org/{{inventory}}/Tree>`) the value is percent-encoded. A placeholder cannot go inside a literal:
  use `CONCAT`.
- `{{#minHeight}}…{{/minHeight}}` is only included when the parameter has a value, and `{{^minHeight}}…{{/minHeight}}`
  when it has none.
- Parameters have a type and may declare `default`, `min`, `max`, `enum`, `pattern` and `maxItems`; wrong values are
  rejected with 400 before the query is sent.
- `variables` lists the variables of the results; their types come from the store. `define` puts text before the
  query, such as a Virtuoso `define input:inference "…"`.

<!-- docs-test: get /apis/trees/query?id=treesInCity&city=Valladolid -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/trees/query?id=treesInCity&city=Valladolid'
```

```json
{
  "head": { "vars": [ "tree", "height" ] },
  "results": {
    "bindings": [
      {
        "tree": { "type": "uri", "value": "http://example.org/tree/2" },
        "height": { "type": "literal", "value": "14.2", "datatype": "http://www.w3.org/2001/XMLSchema#decimal" }
      },
      {
        "tree": { "type": "uri", "value": "http://example.org/tree/1" },
        "height": { "type": "literal", "value": "8.5", "datatype": "http://www.w3.org/2001/XMLSchema#decimal" }
      }
    ]
  },
  "query": "PREFIX ex: <http://example.org/def/> SELECT ?tree ?height WHERE { ?tree a ex:Tree ; ex:city \"Valladolid\" ; ex:height ?height .  } ORDER BY DESC(?height)"
}
```

The answer is the store's, in the [SPARQL 1.1 JSON results format](https://www.w3.org/TR/sparql11-results-json/),
with the query that was run. CRAFTS sends the query as it is, without adding a `LIMIT`: give it one if the results
can be many, since the store may cut them (Virtuoso stops at its `ResultSetMaxRows`). The results are cached like
resources (`options.cache.queryTTL`). A common pattern is a template that finds IRIs (the trees of a city, of a map view) and a call to
`/resources` that reads them.

## 9. What CRAFTS asks the store

The labels of an element are read for many resources at once, with the IRIs in a `VALUES` clause (`resourcePage`
IRIs per query, 100 by default), and the labels that need nothing special go together in one query, a `UNION` with
one branch per label (`options.compactQueries`, on by default). For the trees above, the main query is:

```sparql
PREFIX n0: <http://example.org/tree/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX n1: <http://example.org/def/>
SELECT DISTINCT ?s ?crafts_label ?o
WHERE {
VALUES ?s { n0:1 n0:2 }
{ ?s a ?o .
 BIND("types" AS ?crafts_label) }
UNION { ?s rdfs:label ?o .
 BIND("name" AS ?crafts_label) }
UNION { ?s rdfs:label ?o .
FILTER(lang(?o) = 'es')
 BIND("nameEs" AS ?crafts_label) }
UNION { ?s n1:height ?o .
 BIND("height" AS ?crafts_label) }
UNION { ?s n1:planted ?o .
 BIND("planted" AS ?crafts_label) }
UNION { ?s n1:city ?o .
 BIND("city" AS ?crafts_label) }
UNION { ?s n1:species ?o .
 BIND("species" AS ?crafts_label) }
} LIMIT 10000
```

Outside production (`NODE_ENV` other than `production`), the console log shows every query with its time.

Pages of values beyond the `limit` of the endpoint (10,000 rows by default) are asked for with `OFFSET`. On top of
it, each label with `altResult`, each prop with `rows` and each join have a query of their own, still for a
page of IRIs; a label with `limit` or `offset` has one per resource, which is the expensive case. Embedded resources
are read in the same way, after the resources that point to them.

Other things worth knowing:

- Queries to one endpoint go at most `maxConcurrentQueries` at a time (4 by default), shared by every API of the server
  that uses it, so a busy API does not flood the store.
- Complete resources are cached (1 GB and 3 days for the whole server by default; `options.cache` changes the lifetime
  for an API), so a second request does not reach the store. A change in the store is seen when the entry expires, or
  at once if the API is published again or its owner cleans its cache (`POST /apis/{apiId}/cleanCache`).
- When the store fails or does not answer in time, the request fails (502 or 504) instead of returning resources
  with missing labels, and `GET /health` reports it (see [Deploy CRAFTS](deploy.md#5-monitor-it)).
- The query of a single label leaves blank nodes out in SPARQL (`FILTER(!isBlank(?o))`, and `isIRI` for types and
  object properties), so they do not use up its `limit`.

[How CRAFTS works](../explanation/architecture.md) puts this together with files, other APIs and REST sources.
