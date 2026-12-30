# How writes work

CRAFTS writes resources in two very different stores: tables of DuckDB (writable files) and graphs of SPARQL
stores. This page explains what each write does underneath, what it guarantees, and where the two differ. The
guides show how to configure them: [files](../how-to/write-files.md), [SPARQL](../how-to/write-sparql.md) and
[users of an app](../how-to/user-writes.md).

## The same operations on both

A resource is written with `PUT` (the whole resource), `PATCH` (a JSON Patch) and `DELETE` on
`/apis/{apiId}/resource?id={element}&iri={iri}`, and, in files with a key set by the server, created with `POST`.
For both stores:

- **One at a time per resource.** The writes to one resource read it, decide and write without another write to it
  in between, so two `PATCH` at the same time do not lose each other's changes. This holds within one server
  process.
- **The policy is checked against the current resource**, inside that turn: whether it exists (create or replace),
  who owns it, and what the rules allow.
- **Conditional writes.** `GET` of a resource gives a strong `ETag`, a hash of its JSON. A `PUT`, `PATCH` or
  `DELETE` with `If-Match` is only done if the resource still has that ETag (checked in the same turn, after the
  rules, with the resource read again from its sources); otherwise it answers 412 with the current ETag, and the
  client reads the resource again and decides. So two people editing the same resource do not overwrite each
  other's changes without knowing. The answer of a write with `If-Match` carries the new ETag.
- **Caches follow.** A write cleans the cache of the API (and, for files, of the APIs that share them) and moves its
  `Last-Modified`, so clients see the change at once.

## Files: rows of a table

A writable file is a DuckDB table with a primary key. A resource is one row; the IRI and the key are each other's
image, which is why the mapping must be invertible.

- Each write is a **transaction**, queued with the other writes to the same database: a `PATCH` of rows with a
  wrong value writes nothing.
- Values are **checked against their declared types** (and GeoJSON checks), and the server fills `generated`
  columns: the key, the dates and the users.
- The file has an **ETag** that changes with every write; `If-Match` makes a write conditional (412).
- **Limits** in the declaration (`maxRows`, `maxRowBytes`) and in the element (`maxBodyBytes`, `rateLimit`) keep a
  file from growing without control.

## SPARQL: triples of a graph

A resource is the set of triples of its labels in the graph of the update endpoint. CRAFTS cannot rely on how a
value was written before (another tool, another version, a store that normalizes values), so it does not delete by
writing again the values that it read:

- **Whole labels are deleted by pattern.** A `PUT` or a `DELETE` removes every value of each writable label with a
  `DELETE … WHERE` on its pattern and restrictions, whatever their lexical form or datatype. Only what reads see is deleted:
  blank nodes are never removed (reads never return them), nor literals in types and object properties. Props with
  `rows` (blank nodes read as rows) are read-only and never deleted.
- **One value of a list** (`PATCH /tags/2`) is found among the terms stored for the label, by converting them as
  reads do, and deleted exactly as stored; numbers are deleted by their value, since some stores (Virtuoso) return a
  long decimal rounded.
- **One request per update endpoint.** The deletes and inserts of a write go together, separated by `;`, so a
  failure does not leave the resource half written. Labels in several update endpoints are not atomic between
  them.
- **Only what the model writes.** Labels with a single property, direct or inverse, are written; property paths and
  computed labels (`altResult`) are not, so they are never deleted either.
- **Embedded resources are added, not replaced**, because they may be shared (a creator, a species), except those
  that the writer controls in elements with an owner, whose labels are rewritten.

Stores differ: Virtuoso, for example, raises an error when a filter compares values of different types, which is
why CRAFTS compares values in JavaScript rather than in SPARQL. `scripts/check-sparql-update.js` runs the writes of
the tests against a real store before an upgrade.

## Where they differ

| | Files | SPARQL |
| --- | --- | --- |
| Unit | A row of a table | The triples of the labels of a resource in a graph |
| Atomicity | A transaction per write | One request per update endpoint |
| Conditional writes | `If-Match` with the ETag of the resource, or of the file for rows | `If-Match` with the ETag of the resource |
| Owner of a resource | A column with `"generated": "subject"` | The label of `write.owner` |
| Dates set by the server | `generated` of the declaration | `write.generated` of the element |
| Key set by the server (`POST`) | `uuid` or a hash | — (the client gives the IRI) |
| Embedded resources | — | Added; controlled by the owner of the resource that embeds them |
