# Serve resources as JSON-LD

This guide turns on the JSON-LD of the resources of an API, so that `GET /resource` and `GET /resources` also answer
in JSON-LD. Linked Data clients and RDF tools then get the same data as triples. The JSON of the API does not
change: JSON-LD is a second representation of the same URLs, and a client only gets it when it asks for it.

The examples use `http://localhost:8000`, an API `forest` whose resources come from two files, and `$TOKEN`, the read
token of the API (`GET /users/{login}` gives it, in `apis.forest.readToken`). The same works for labels read from
SPARQL endpoints, third-party REST APIs and other CRAFTS APIs.

## 1. Add `jsonld` to the configuration

An API has JSON-LD when its configuration has a `jsonld` object. CRAFTS deduces the term of many labels by itself:

| In the model | Term in JSON-LD |
| --- | --- |
| `types` (without `altResult`) | `rdf:type`, with IRIs as values |
| `props` with `propiri`, or a `propexpr` that is just `<p>` or `^<p>` | that predicate (`^<p>` as `@reverse`) |
| `proptype: object`, `targetId`, an output with `datatype: iri`, a label in `targets` | the values are IRIs (`@type: @id`), and embedded resources are nodes with the context of their element |
| `datatype` of a prop, `output[].datatype` of an extractor | that datatype; `wkt` is `geo:wktLiteral` and `json` a JSON literal |
| a datatype prop without `datatype` | texts with a language tag go as a language map |
| a `crafts` extractor, or an element delegated (`source`) in an API of this server with `jsonld` | the term in that API |

The columns of files and REST answers have no predicate, so you give it in `jsonld.terms`, by element and label. A
term is a predicate (an absolute IRI or a CURIE with a prefix of `jsonld.prefixes`; `xsd`, `rdf`, `rdfs`, `owl` and
`geo`, GeoSPARQL, are already declared), `null` to leave the label out, or an object with `@id` (or `@reverse`),
`@type`, `@container` and, in a label that is a container, `fields`. A term also changes a deduced one: you can
publish a label with a predicate of another vocabulary than the one of the source.

<!-- docs-test: api forest -->
```json
{
  "schemaVersion": 3,
  "apiId": "forest",
  "versionCode": 1,
  "endpoints": [{ "id": "data", "type": "files" }],
  "model": [
    {
      "id": "Plot",
      "extractors": [
        {
          "match": { "iriRegex": "^http://example\\.org/plot/(?<id>\\d+)$", "groups": { "id": "integer" } },
          "source": { "endpoint": "data", "file": "plots", "join": [{ "input": "id", "column": "id" }] },
          "labels": ["lat", "lng", "province", "surveyed"],
          "output": [
            { "column": "lat", "label": "lat", "datatype": "xsd:decimal" },
            { "column": "lng", "label": "lng", "datatype": "xsd:decimal" },
            { "column": "province", "label": "provinceCode", "datatype": "xsd:integer" },
            { "column": "surveyed", "label": "surveyed", "datatype": "xsd:date" }
          ],
          "transforms": [
            { "operation": "mustache", "source": "provinceCode", "variable": "province", "template": "http://example.org/province/{{provinceCode}}" }
          ]
        },
        {
          "match": { "iriRegex": "^http://example\\.org/plot/(?<id>\\d+)$", "groups": { "id": "integer" } },
          "source": { "endpoint": "data", "file": "trees", "join": [{ "input": "id", "column": "plot" }] },
          "container": "trees",
          "labels": ["species", "count", "dbh"],
          "output": [
            { "column": "species", "label": "species", "datatype": "iri" },
            { "column": "count", "label": "count", "datatype": "xsd:integer" },
            { "column": "dbh", "label": "dbh", "datatype": "xsd:decimal" }
          ]
        }
      ]
    }
  ],
  "queryTemplates": [],
  "jsonld": {
    "prefixes": { "ex": "http://example.org/def/", "wgs": "http://www.w3.org/2003/01/geo/wgs84_pos#" },
    "terms": {
      "Plot": {
        "lat": "wgs:lat",
        "lng": "wgs:long",
        "province": { "@id": "ex:province", "@type": "@id" },
        "surveyed": "ex:surveyDate",
        "trees": { "@id": "ex:tree", "fields": { "species": "ex:species", "count": "ex:numberOfTrees", "dbh": "ex:meanDbh" } }
      }
    }
  }
}
```

The types of `lat`, `surveyed` and the fields of `trees` come from their outputs. `province` is made by a transform,
so it has no datatype: its term says that it is an IRI.

When the API is published, the answer of `PUT /apis/forest` has a `warnings` list with the labels that JSON-LD leaves
out, and why, for example `JSON-LD of "Plot" leaves out: trees.dbh (no predicate)`. These are left out:

- labels without a predicate: the columns of files and REST answers not in `jsonld.terms`;
- values made with `altResult` (a value of the query, not a triple of the resource);
- props with `transforms` (their values are no longer those of the endpoint);
- a `propexpr` with alternatives or sequences, which have no single predicate;
- joins, whose subject is the value of another label;
- labels from an API without `jsonld`, or from an API of another server.

Give them a term in `jsonld.terms` to publish them, or `null` to leave them out without a warning.

The data of the example:

<!-- docs-test: file plots.csv put /apis/forest/data/files/plots -->
```csv
id,lat,lng,province,surveyed
1,41.65,-4.72,47,2019-06-12
```

<!-- docs-test: file trees.csv put /apis/forest/data/files/trees -->
```csv
plot,species,count,dbh
1,http://example.org/species/PinusSylvestris,3,21.5
```

## 2. Ask for JSON-LD

Without asking for it, a resource is the JSON of always:

```
curl -H "Authorization: Bearer $TOKEN" "http://localhost:8000/apis/forest/resource?id=Plot&iri=http://example.org/plot/1"
```

<!-- docs-test: get /apis/forest/resource?id=Plot&iri=http%3A%2F%2Fexample.org%2Fplot%2F1 -->
```json
{
  "iri": "http://example.org/plot/1",
  "lat": 41.65,
  "lng": -4.72,
  "province": "http://example.org/province/47",
  "surveyed": "2019-06-12",
  "trees": { "species": "http://example.org/species/PinusSylvestris", "count": 3, "dbh": 21.5 }
}
```

With `Accept: application/ld+json`, or `?format=jsonld` (handy in a browser), the same resource in JSON-LD:

```
curl -H "Authorization: Bearer $TOKEN" -H "Accept: application/ld+json" "http://localhost:8000/apis/forest/resource?id=Plot&iri=http://example.org/plot/1"
```

<!-- docs-test: get /apis/forest/resource?id=Plot&iri=http%3A%2F%2Fexample.org%2Fplot%2F1&format=jsonld -->
```json
{
  "@context": "http://localhost:8000/apis/forest/context.jsonld?id=Plot",
  "iri": "http://example.org/plot/1",
  "lat": "41.65",
  "lng": "-4.72",
  "province": "http://example.org/province/47",
  "surveyed": "2019-06-12",
  "trees": { "species": "http://example.org/species/PinusSylvestris", "count": 3, "dbh": "21.5" }
}
```

These are its triples (in Turtle):

```
<http://example.org/plot/1> wgs:lat "41.65"^^xsd:decimal ; wgs:long "-4.72"^^xsd:decimal ;
    ex:province <http://example.org/province/47> ; ex:surveyDate "2019-06-12"^^xsd:date ;
    ex:tree [ ex:species <http://example.org/species/PinusSylvestris> ; ex:numberOfTrees 3 ; ex:meanDbh "21.5"^^xsd:decimal ] .
```

The keys are the labels of the JSON, so a client of the JSON finds the same fields. Only some values change, so that
their triples are right:

- a number with a datatype other than `xsd:double` or `xsd:integer` goes as text (`"41.65"`): as a JSON number with
  the type `xsd:decimal`, JSON-LD would write `"4.165E1"`, which is not a valid decimal;
- the texts with a language tag of a label go together as a language map, `{"es": ["Pino silvestre", "Pino albar"],
  "en": "Scots pine"}`, and as value objects (`{"@value": "Encina", "@language": "es"}`) if some have no tag;
- an object that is not a resource (a value of a `json` column, a GeoJSON) goes as a JSON literal, or as text when
  its term has a datatype, such as `geo:geoJSONLiteral`;
- the rows of a container are blank nodes (or nodes with an IRI, if a row has a field `iri`);
- the labels without a term are not there.

`GET /resources` answers `{"@context": ..., "@graph": [ ... ]}`. An API without `jsonld` answers `406` to a request
that asks only for JSON-LD, and `?format=json` gives the JSON whatever the `Accept` header says. Both representations
are sent with `Vary: Accept`.

## 3. The context

Each element has its context at `/apis/{apiId}/context.jsonld?id={element}`. It is public, like the documentation of
the API (`/apis/{apiId}/docs/`): it only describes the model, and JSON-LD processors fetch it without credentials.

```
curl "http://localhost:8000/apis/forest/context.jsonld?id=Plot"
```

<!-- docs-test: get /apis/forest/context.jsonld?id=Plot -->
```json
{
  "@context": {
    "@version": 1.1,
    "iri": "@id",
    "lat": { "@id": "http://www.w3.org/2003/01/geo/wgs84_pos#lat", "@type": "http://www.w3.org/2001/XMLSchema#decimal" },
    "lng": { "@id": "http://www.w3.org/2003/01/geo/wgs84_pos#long", "@type": "http://www.w3.org/2001/XMLSchema#decimal" },
    "province": { "@id": "http://example.org/def/province", "@type": "@id" },
    "surveyed": { "@id": "http://example.org/def/surveyDate", "@type": "http://www.w3.org/2001/XMLSchema#date" },
    "trees": {
      "@id": "http://example.org/def/tree",
      "@context": {
        "species": { "@id": "http://example.org/def/species", "@type": "@id" },
        "count": { "@id": "http://example.org/def/numberOfTrees", "@type": "http://www.w3.org/2001/XMLSchema#integer" },
        "dbh": { "@id": "http://example.org/def/meanDbh", "@type": "http://www.w3.org/2001/XMLSchema#decimal" }
      }
    }
  }
}
```

It is JSON-LD 1.1: the term of a label whose values are resources of another element carries the context of that
element (a property-scoped context), so the same label can be a different predicate in two elements. The context
changes when the API is published again; it is cached for five minutes.

## 4. Compose APIs

A `crafts` extractor and a delegated element of an API of this server take the terms of the other API, when it has
`jsonld` (an empty `{}` is enough to use only the deduced terms). Labels renamed with `as` keep the term of the
original label. For an API of another server, CRAFTS does not fetch its context: give the terms in `jsonld.terms`.

## Query templates

`/query` already answers in the SPARQL 1.1 JSON results format, whose values are RDF terms: IRIs, and literals with
their datatype and language. With `Accept: application/sparql-results+json` the answer has that media type; without
it, `application/json`, as before. File and REST templates need at least one variable (with none, every row would be
empty).
