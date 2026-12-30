# Serve resources as JSON-LD, Turtle or N-Triples

This guide turns on the RDF representations of the resources of an API, so that `GET /resource` and
`GET /resources` also answer in JSON-LD, Turtle and N-Triples. Linked Data clients and RDF tools then get the same
data as triples. The JSON of the API does not change: these are other representations of the same URLs, and a client
only gets one when it asks for it.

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
`@type`, `@container`, `@language` (the language of texts that have none, such as those of a label `labelEs`) and,
in a label that is a container, `fields`. A term also changes a deduced one: you can publish a label with a predicate
of another vocabulary than the one of the source. A label that is a container in one extractor and plain values in
another (the species of an original patch, and those of an aggregated one with their percentages) takes the same
term: the rows go as nodes with `fields`, and the plain values with the `@type` of the term.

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

Its triples are in section 3 below, in Turtle.

The keys are the labels of the JSON, so a client of the JSON finds the same fields. Only some values change, so that
their triples are right:

- a number with a datatype other than `xsd:double` or `xsd:integer` goes as text (`"41.65"`): as a JSON number with
  the type `xsd:decimal`, JSON-LD would write `"4.165E1"`, which is not a valid decimal;
- the texts with a language tag of a label go together as a language map, `{"es": ["Pino silvestre", "Pino albar"],
  "en": "Scots pine"}`, and as value objects (`{"@value": "Encina", "@language": "es"}`) if some have no tag;
- an object that is not a resource (a value of a `json` column, a GeoJSON) goes as a JSON literal, or as text when
  its term has a datatype, such as `geo:geoJSONLiteral`;
- the rows of a container are blank nodes, or nodes with an IRI if they have one (see `rowIri` below);
- the labels without a term are not there.

`GET /resources` answers `{"@context": ..., "@graph": [ ... ]}`. An API without `jsonld` answers `406` to a request
that asks only for JSON-LD, and `?format=json` gives the JSON whatever the `Accept` header says. All the representations
are sent with `Vary: Accept`.

## 3. Ask for Turtle or N-Triples

The same triples also come in Turtle, with `Accept: text/turtle` or `?format=ttl`, and in N-Triples, with
`Accept: application/n-triples` or `?format=nt`. They are made from the same terms as the JSON-LD, so the three give
the same graph, and they need no context:

```
curl -H "Authorization: Bearer $TOKEN" -H "Accept: text/turtle" "http://localhost:8000/apis/forest/resource?id=Plot&iri=http://example.org/plot/1"
```

<!-- docs-test: get /apis/forest/resource?id=Plot&iri=http%3A%2F%2Fexample.org%2Fplot%2F1&format=ttl -->
```turtle
@prefix ex: <http://example.org/def/> .
@prefix wgs: <http://www.w3.org/2003/01/geo/wgs84_pos#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

<http://example.org/plot/1>
	wgs:lat 41.65 ;
	wgs:long -4.72 ;
	ex:province <http://example.org/province/47> ;
	ex:surveyDate "2019-06-12"^^xsd:date ;
	ex:tree [
		ex:species <http://example.org/species/PinusSylvestris> ;
		ex:numberOfTrees 3 ;
		ex:meanDbh 21.5
	] .
```

Turtle declares only the prefixes it uses (those of `jsonld.prefixes` and `xsd`, `rdf`, `rdfs`, `owl` and `geo`),
groups the triples of each subject and writes the rows of a container that have no IRI inside `[ ]`. N-Triples has
one triple per line, with full IRIs, and the rows as blank nodes `_:b0`, `_:b1`… of that document: it suits bulk
loads, such as `ld_dir` or `TTLP` in Virtuoso.

```
curl -H "Authorization: Bearer $TOKEN" "http://localhost:8000/apis/forest/resource?id=Plot&iri=http://example.org/plot/1&format=nt"
```

<!-- docs-test: get /apis/forest/resource?id=Plot&iri=http%3A%2F%2Fexample.org%2Fplot%2F1&format=nt -->
```ntriples
<http://example.org/plot/1> <http://www.w3.org/2003/01/geo/wgs84_pos#lat> "41.65"^^<http://www.w3.org/2001/XMLSchema#decimal> .
<http://example.org/plot/1> <http://www.w3.org/2003/01/geo/wgs84_pos#long> "-4.72"^^<http://www.w3.org/2001/XMLSchema#decimal> .
<http://example.org/plot/1> <http://example.org/def/province> <http://example.org/province/47> .
<http://example.org/plot/1> <http://example.org/def/surveyDate> "2019-06-12"^^<http://www.w3.org/2001/XMLSchema#date> .
_:b0 <http://example.org/def/species> <http://example.org/species/PinusSylvestris> .
_:b0 <http://example.org/def/numberOfTrees> "3"^^<http://www.w3.org/2001/XMLSchema#integer> .
_:b0 <http://example.org/def/meanDbh> "21.5"^^<http://www.w3.org/2001/XMLSchema#decimal> .
<http://example.org/plot/1> <http://example.org/def/tree> _:b0 .
```

`GET /resources` gives the triples of all the resources in one document. A value that is not a valid IRI (for
instance, one with a space) gives no triple, as in JSON-LD processors. An API without `jsonld` answers `406`.

To check that a store loads them, `scripts/check-rdf-load.js` takes the endpoint and the credentials of a published
API with `sparqlUpdate`. It writes test triples, reads them as a resource and deletes them; then, one format at a
time, it uploads the Turtle, N-Triples and JSON-LD (with the context inside) of the resource with the Graph Store
protocol, compares the triples with the original ones and deletes them. JSON-LD only gives warnings: not every store
reads it, and some read it badly (the JSON-LD reader of Virtuoso 7 does not know property-scoped contexts, `@reverse`
or language maps), so the script also tries a flattened JSON-LD 1.0 document, without context. Load Turtle or
N-Triples into a store; JSON-LD is for clients and conformant processors.

It works in the graph of the endpoint (or the one of `--graph`), with resources of its own, so the user of the store
only needs to write there. For Virtuoso, the Graph Store URL is the update URL with `/sparql-graph-crud-auth` (give
another with `--gsp`), and it must be in the `urls` of the secret:

```
node scripts/check-rdf-load.js educawood educawood
```

## 4. The context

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

## 5. Normalize property paths

A label read with a property path that has alternatives or a sequence, such as the scientific name of a species
taken from seven predicates of different inventories (`<…/ifnTop/acceptedNameWithoutAuthor>|<…/ifn4/acceptedNameWithoutAuthor>|…`)
or a WKT reached through a geometry (`<geo:hasGeometry>/<geo:asWKT>`), has no single predicate, so JSON-LD leaves it
out. Its term in `jsonld.terms` gives it one, and JSON-LD then says the same thing whatever source the value came from:

```json
"jsonld": {
  "prefixes": { "dwc": "http://rs.tdwg.org/dwc/terms/" },
  "terms": { "Species": { "scientificName": "dwc:scientificName" } }
}
```

The term is a statement of the author of the API about the values of the label (here, that each one is a
`dwc:scientificName` of the resource), not a triple of the endpoint: the same goes for a sequence, whose term is a
shortcut of the path. The datatype deduced from the property (its `datatype`, or texts with a language tag) is kept.

## 6. IRIs for the rows of containers

The rows of a container are blank nodes: they have no IRI, so they cannot be asked for or linked from elsewhere.
`rowIri`, in an extractor with `container` (of files or REST) or in a property with `rows`, gives each row an IRI, as
RDF 1.1 suggests for blank nodes (skolemization). It is a Mustache template with the values of the row (all its
outputs, also those not in `labels`), the named groups and inputs of the extractor, and `{{iri}}`, the IRI of the
resource. Each value is encoded as a part of a path (`{{{name}}}` goes as it is):

```json
"container": "infoSpeciesStock",
"rowIri": "stock/{{plotId}}/{{speciesCode}}"
```

A template that does not give an absolute IRI goes after the space of the API, here
`https://crafts.gsic.uva.es/apis/ifn4/id/stock/01-0001/21`; an absolute one, such as `"{{{iri}}}#stock-{{speciesCode}}"`
or `"https://example.org/ifn4/stock/{{plotId}}/{{speciesCode}}"`, goes as it is. Each row then has an `iri` field, in
JSON too, and in JSON-LD it is a node with that IRI. A row with a value of the template missing keeps no IRI.

The IRI has to tell rows apart: when the file declares a `primaryKey`, the publication warns if the IRI does not
depend on all its columns (the columns of the join are known from the IRI of the resource). To ask for one row as a
resource, add an element whose `match.iriRegex` recognises that IRI and joins the file by the same columns.

Without a natural key, `{"hash": ["field", ...]}` makes the IRI from a SHA-256 of the IRI of the resource and those
values (by default, every field of the row), after `{scheme}://{authority}/.well-known/genid/{apiId}/` or the `base`
you give. It is stable while the data do not change, but opaque: it cannot be asked for. In REST sources, prefer the
IRIs of the third party when its answer has identifiers (`"https://www.openstreetmap.org/node/{{osmId}}"`): a hash
changes when the third party changes the values.

## 7. Blank nodes of SPARQL endpoints

A blank node has no identity outside one answer of the endpoint, so CRAFTS never returns one as a value. The query
of a single label (one with `limit`, `offset` or `orderBy`, or any label without `compactQueries`) and of a join
leaves them out itself (`FILTER(!isBlank(?o))`, and `FILTER(isIRI(?o))` in types and object properties), so they do
not count in the `limit` of a label; compacted queries (a `UNION` of labels) drop them when they arrive, because
Virtuoso does not compile a `FILTER` in each branch of a `UNION`. A property path can go through them
(`<geo:hasGeometry>/<geo:asWKT>`), and an `altResult` is not filtered (`(true as ?hasGeometry)` works over a
geometry that is a blank node).

When a blank node groups several values that go together, such as a measure with its value and its unit, a property
with `rows` reads each blank node as a row, with one value of each field, like the rows of a container:

```json
{ "label": "measures", "propiri": "http://example.org/def/measure", "proptype": "object", "endpoint": "s",
  "rows": [ { "label": "value", "propiri": "http://qudt.org/schema/qudt/numericValue", "proptype": "datatype", "datatype": "xsd:decimal" },
            { "label": "unit", "propiri": "http://qudt.org/schema/qudt/unit", "proptype": "object" } ] }
```

gives `"measures": [ { "value": 23.5, "unit": "http://qudt.org/vocab/unit/M" } ]`, and in JSON-LD the terms of its
fields come from their predicates. It is one level (a field that is itself a blank node is left out), one value per
field, and read-only: PUT and PATCH reject the label, and a PUT does not delete its blank nodes. With `rowIri`, each
row gets an IRI as above.

## 8. Geometries with GeoSPARQL

GeoSPARQL does not hang a geometry from the resource: the resource has a geometry node (`geo:hasGeometry`), and
the node has its serializations (`geo:asWKT`, `geo:asGeoJSON`). A term with `via` builds that node: the label keeps
its predicate in `@id` and goes, through `via`, into a node of its own. Without `viaIri` the node is a blank node;
with it, the node has an IRI made from the one of the resource, and labels with the same `via` and `viaIri` share
it:

```json
"jsonld": {
  "terms": {
    "Plot": {
      "wkt": { "@id": "geo:asWKT", "via": "geo:hasGeometry", "viaIri": "{{{iri}}}/geometry" },
      "geojson": { "@id": "geo:asGeoJSON", "@type": "geo:geoJSONLiteral", "via": "geo:hasGeometry", "viaIri": "{{{iri}}}/geometry" }
    }
  }
}
```

An output with `datatype: wkt` already has the type `geo:wktLiteral`. The triples of a plot are then:

```turtle
<http://example.org/plot/1>
	geo:hasGeometry <http://example.org/plot/1/geometry> .

<http://example.org/plot/1/geometry>
	geo:asWKT "POINT(-4.72 41.65)"^^geo:wktLiteral ;
	geo:asGeoJSON "{\"type\":\"Point\",\"coordinates\":[-4.72,41.65]}"^^geo:geoJSONLiteral .
```

In JSON-LD the label is an object with the node and its value, `"wkt": {"iri": "http://example.org/plot/1/geometry",
"value": "POINT(-4.72 41.65)"}`, whose context says what `value` is; the JSON of the API does not change. `via` is
not for `@reverse` terms or containers, and `"via": null` drops it from a term.

## 9. Compose APIs

A `crafts` extractor and a delegated element of an API of this server take the terms of the other API, when it has
`jsonld` (an empty `{}` is enough to use only the deduced terms). Labels renamed with `as` keep the term of the
original label. A label that the other API leaves out on purpose (`null`) is left out here too, without a warning.
For an API of another server, CRAFTS does not fetch its context: give the terms in `jsonld.terms`.

## Query templates

`/query` already answers in the SPARQL 1.1 JSON results format, whose values are RDF terms: IRIs, and literals with
their datatype and language. With `Accept: application/sparql-results+json` the answer has that media type; without
it, `application/json`, as before. File and REST templates need at least one variable (with none, every row would be
empty).
