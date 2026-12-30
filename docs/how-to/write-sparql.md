# Write resources in a SPARQL store

This guide makes the resources of a model element writable in a SPARQL store, checks the writes against the real
store, and, optionally, lets the users of an app write with their own identity, with an owner for each resource.
The example is a small app of trees and their annotations, close to EducaWood.

## 1. Give the endpoint an update endpoint

An element is writable in SPARQL when the endpoints of its labels have `sparqlUpdate`: where updates go, which may
be another URL with credentials (in Virtuoso, `/sparql-auth` with a user that can write the graph).

```json
{
  "id": "trees",
  "type": "sparql",
  "sparqlURI": "https://sparql.example.org/sparql",
  "graphURI": "http://example.org/graph/trees",
  "sparqlUpdate": {
    "sparqlURI": "https://sparql.example.org/sparql-auth",
    "auth": { "secret": "trees-update" }
  }
}
```

- `graphURI`: the graph that is read and written (the update endpoint takes the one of the endpoint unless it has
  its own). Every update names it (`GRAPH <…>`), so nothing is written to the default graph.
- `auth`: a secret with the credentials (`digest` for Virtuoso), whose `urls` include the update URL. See the
  [secrets](../../README.md) section of the README.
- `parameter`: the form parameter of the updates, `query` by default (Virtuoso) or `update` (the SPARQL 1.1
  Protocol: Fuseki, GraphDB, Oxigraph…). Updates always go by `POST`, so their data never end up in URLs or logs.

When the API is published, CRAFTS writes and deletes a test triple (`<http://prueba.es/s> <http://prueba.es/p>
<http://prueba.es/o>`) in that graph, so a wrong URL or missing permissions show up at once.

## 2. Write resources

Without anything else, the owner of the API, root and its write token write the resources of every element whose
labels are in an endpoint with `sparqlUpdate`:

- `PUT /apis/{apiId}/resource?id=Tree&iri=…` with the whole resource creates it (201) or replaces it (200).
- `PATCH` with a JSON Patch changes some labels: `add`, `replace` and `remove` of a whole label (`/height`) or of one
  element of a list (`/tags/2`, `/tags/-` to add one at the end).
- `DELETE` removes the resource.
- With `If-Match` and the `ETag` of a `GET`, any of them is only done if the resource has not changed since (412
  with the current ETag otherwise), as in files (see
  [Write rows and resources in files](write-files.md#3-serve-the-rows-as-resources)).

What is written:

- Types and properties with a single property (`propiri`, or `propexpr` with one IRI, direct or inverse `^<…>`).
  Property paths (`<a>/<b>`) and labels with `altResult` are read but never written, and a `PUT` body with them is
  rejected.
- Values with the datatype of the label (`"datatype": "xsd:date"`), or one inferred from the JSON value: integers
  `xsd:integer`, other numbers `xsd:decimal` or `xsd:double`, booleans `xsd:boolean`, complete ISO 8601 strings
  `xsd:dateTime`, `http(s)` URLs `xsd:anyURI`, objects `{"es": "Encina"}` literals with a language.
- Embedded resources (a label with `targetId` whose values are objects) are written with the resource, but only
  added: a `PUT` does not remove the old values of a resource they point to, which may be shared (a creator, a
  species). An element with an owner changes this (below).

How it is written, so that the store ends as reads see it:

- A `PUT` or a `DELETE` removes the values of each label with a pattern (`DELETE { GRAPH <g> { ?s <p> ?o } } WHERE
  { … }`, with the `restrictions` of the label, in the same graph): values stored by other tools with another
  lexical form or datatype (`"21.0"^^xsd:decimal`, `xsd:int`, a `xsd:dateTime` with an offset, a boolean `"1"`) are
  removed too, and values that the model does not see (another language, a type that a restriction leaves out) stay.
- A `PATCH` of one element of a list reads the terms stored for the label and deletes, as they are stored, those
  that give that value when read; numbers, by their value. No comparison is made in SPARQL, which fails in Virtuoso
  between values of different types.
- All the deletes and inserts of a write go in one request per update endpoint, so a failure does not leave the
  resource half written, and the writes to one resource go one at a time.

## 3. Check the writes against your store

Stores differ in what they accept and how they normalize values. `scripts/check-sparql-update.js` runs the same
writes as the tests against the endpoint of a published API, with its credentials:

```bash
node scripts/check-sparql-update.js educawood educawood
node scripts/check-sparql-update.js educawood educawood --verbose   # with every query and update
```

Run it in the folder of the server (it reads `data/` and `apis/` but changes nothing there). It writes a few
resources with IRIs and predicates of its own (`http://crafts-check.example/<random>/…`), in the graph of the update
endpoint or in the one of `--graph=<IRI>`, deletes them at the end (unless `--keep`) and checks that nothing is
left. It ends with 0 when every check passes.

## 4. Let the users of an app write, with an owner per resource

An element with `write` and without extractors is written in SPARQL with the same policy as resources in files (see
[Let the users of an app write](user-writes.md)): `operations`, `rateLimit`, `maxBodyBytes`, `auth`, `rules` and
`roles`. Three more options tie the resources to their users:

<!-- docs-test: schema -->
```json
{
  "schemaVersion": 3, "apiId": "trees", "versionCode": 1,
  "endpoints": [{
    "id": "trees", "type": "sparql", "sparqlURI": "https://sparql.example.org/sparql",
    "graphURI": "http://example.org/graph/trees",
    "sparqlUpdate": { "sparqlURI": "https://sparql.example.org/sparql-auth", "auth": { "secret": "trees-update" } }
  }],
  "model": [
    { "id": "Person", "props": [
      { "label": "nick", "propiri": "http://xmlns.com/foaf/0.1/nick", "proptype": "datatype", "endpoint": "trees" },
      { "label": "isModerator", "propiri": "http://example.org/isModerator", "proptype": "datatype", "endpoint": "trees" },
      { "label": "cannotAnnotate", "propiri": "http://example.org/cannotAnnotate", "proptype": "datatype", "endpoint": "trees" }
    ] },
    { "id": "Tree",
      "write": {
        "auth": { "issuer": "google", "audience": "1234567890-abc.apps.googleusercontent.com" },
        "owner": { "label": "creator", "iriTemplate": "http://example.org/user/{subject}" },
        "generated": { "created": "createdAt", "modified": "modifiedAt" },
        "rules": { "create": ["user"], "update": ["user"], "replace": ["owner", "moderator"], "delete": ["owner", "moderator"] },
        "roles": { "moderator": { "element": "Person", "label": "isModerator" } },
        "blocked": { "element": "Person", "label": "cannotAnnotate" }
      },
      "types": [{ "label": "types", "endpoint": "trees" }],
      "props": [
        { "label": "creator", "propiri": "http://purl.org/dc/terms/creator", "proptype": "object", "targetId": "Person", "endpoint": "trees" },
        { "label": "created", "propiri": "http://purl.org/dc/terms/created", "proptype": "datatype", "endpoint": "trees" },
        { "label": "modified", "propiri": "http://purl.org/dc/terms/modified", "proptype": "datatype", "endpoint": "trees" },
        { "label": "height", "propiri": "http://example.org/heightInMeters", "proptype": "datatype", "datatype": "xsd:decimal", "endpoint": "trees" },
        { "label": "annotations", "propiri": "http://example.org/hasAnnotation", "proptype": "object", "targetId": "Annotation", "embed": true, "endpoint": "trees" }
      ] },
    { "id": "Annotation",
      "write": {
        "auth": { "issuer": "google", "audience": "1234567890-abc.apps.googleusercontent.com" },
        "owner": { "label": "creator", "iriTemplate": "http://example.org/user/{subject}" },
        "generated": { "created": "createdAt" },
        "rules": { "create": ["user"], "update": ["owner"], "replace": ["owner"], "delete": ["owner", "moderator"] },
        "roles": { "moderator": { "element": "Person", "label": "isModerator" } }
      },
      "props": [
        { "label": "creator", "propiri": "http://purl.org/dc/terms/creator", "proptype": "object", "endpoint": "trees" },
        { "label": "created", "propiri": "http://purl.org/dc/terms/created", "proptype": "datatype", "endpoint": "trees" },
        { "label": "text", "propiri": "http://example.org/text", "proptype": "datatype", "endpoint": "trees" }
      ] }
  ],
  "queryTemplates": []
}
```

- `owner`: the label with the owner of each resource. In an object property, the IRI of `iriTemplate` with the
  pseudonym of the user in `{subject}` (here, `http://example.org/user/kM3wYV0bZqk9XjE2l7hF4A`); in a datatype
  property, the pseudonym itself. CRAFTS sets it when a user creates the resource; a user cannot set it or change
  it (400). The owner of the API, root and the write token write it like any other label, for example to migrate
  existing data.
- `generated`: `createdAt` (fixed when the resource is created) and `modifiedAt` (every write), as `xsd:dateTime`,
  always set by the server.
- `blocked`: users whose own resource (the IRI of `owner.iriTemplate`) has that label set to true cannot write
  (403).
- A role can come from a label of the resource of the user that is true, such as `isModerator` of their `Person`.

The `owner` rule matches the owner of the resource and also the owner of a resource that embeds it: whoever owns a
tree controls its annotations. For embedded resources of an element with `owner`, written by a user:

- a new one (an annotation added to a tree) belongs to the user who writes it;
- an existing one is only changed, or removed from the list, by its owner or by someone who controls the resource
  that embeds it (its owner, or a role of the rule). Anyone else only links it: its data stay as they were. When it
  is changed, the labels that come in the body replace its old values instead of adding to them;
- its owner and the owner of the tree can delete it directly (`DELETE …?id=Annotation`), and deleting it also
  removes the links to it from the resources that embed it.

With the configuration above, any user adds annotations to any tree (`update: user`, which also lets them change
the other labels of the tree; give `update` a narrower rule if that is not wanted), each annotation is of its
author, the author of a tree corrects or removes the annotations of its tree, and moderators replace and delete
anything. When the API is published, CRAFTS checks that the owner is a direct property that can be written (an
object property needs `iriTemplate` with `{subject}`), that `generated` labels are datatype properties, and that the
elements and labels of roles and `blocked` exist.
