# Write rows and resources in files

This guide makes a file of a files endpoint writable, writes rows in it, and then serves those rows as resources
that clients create, replace, update and delete with `/resource`. It uses a small API of notes about trees. The
examples use `http://localhost:8000`, an API `notes`, and `$WRITE`, the write token of the API (`GET
/users/{login}` gives it, in `apis.notes.writeToken`).

Who can write: the owner of the API, root and the write token. To let the users of an app write with their own
identity, see [Let the users of an app write](user-writes.md).

## 1. Declare a writable file

A file is writable when its declaration says `"writable": true`. It needs `columns`, with their DuckDB types, and a
`primaryKey`. The table is created empty when the API is published; you do not upload it first.

<!-- docs-test: api notes -->
```json
{
  "schemaVersion": 3,
  "apiId": "notes",
  "versionCode": 1,
  "endpoints": [
    {
      "id": "store",
      "type": "files",
      "files": [
        {
          "alias": "notes",
          "format": "json",
          "writable": true,
          "columns": { "id": "VARCHAR", "tree": "VARCHAR", "text": "VARCHAR", "tags": "VARCHAR[]", "created": "TIMESTAMP" },
          "primaryKey": ["id"],
          "generated": { "id": "uuid", "created": "createdAt" },
          "limits": { "maxRows": 100000, "maxRowBytes": 4096 }
        }
      ]
    }
  ],
  "model": [
    {
      "id": "Note",
      "write": { "operations": ["create", "replace", "update", "delete"], "maxBodyBytes": 4096 },
      "extractors": [
        {
          "match": {
            "iriRegex": "^http://example\\.org/note/(?<id>[0-9a-f-]{36})$",
            "iriTemplate": "http://example.org/note/{{id}}"
          },
          "source": { "endpoint": "store", "file": "notes", "join": [{ "input": "id", "column": "id" }] },
          "labels": ["tree", "text", "tags", "created"],
          "output": [
            { "column": "tree", "label": "tree", "datatype": "iri" },
            { "column": "text", "label": "text" },
            { "column": "tags", "label": "tags" },
            { "column": "created", "label": "created" }
          ]
        }
      ]
    }
  ],
  "queryTemplates": []
}
```

The declaration may add:

- `generated`: columns that the server fills and clients cannot send. `"uuid"` (a new identifier), `"createdAt"`
  (kept when the row changes), `"modifiedAt"`, a hash of other columns (`{"hash": ["geometry"], "length": 22}`, the
  SHA-256 of their canonical JSON, RFC 8785, in base64url: the same content always gets the same key), and, for the
  users of an app, `"subject"` and `"modifiedBy"`.
- `checks`: `{"geometry": {"geojson": {"types": ["Polygon"], "maxVertices": 10000, "bbox": [w, s, e, n], "precision": 6}}}`
  accepts a GeoJSON geometry (or a Feature, whose properties are dropped) and stores it in a canonical form.
- `limits`: `maxRows` (a write that would pass it fails with 507) and `maxRowBytes` (413).
- `snapshots`: how many Parquet copies of the previous content are kept when the whole file is replaced with `PUT`
  (5 by default).

If the file already has rows when you add `writable` or change its columns, CRAFTS converts the table to the new
declaration; if the rows do not fit, publishing fails and the API stays as it was.

## 2. Write rows

`PATCH /apis/notes/store/files/notes` writes rows in one transaction: `upsert` inserts or replaces rows by their
key, and `delete` removes rows by their key. A wrong row cancels the whole request.

<!-- docs-test: write 200 patch /apis/notes/store/files/notes -->
```json
{
  "upsert": [
    { "id": "00000000-0000-4000-8000-000000000001", "tree": "http://example.org/tree/2", "text": "Leaning to the north", "tags": ["inclined"] }
  ]
}
```

```bash
curl -X PATCH -H "Authorization: Bearer $WRITE" -H 'Content-Type: application/json' \
  --data @rows.json http://localhost:8000/apis/notes/store/files/notes
```

The answer says how many rows were inserted, updated and deleted, and carries an `ETag` of the file. Send it back in
`If-Match` and the next write fails with 412 if someone changed the file in between:

```bash
curl -X PATCH -H "Authorization: Bearer $WRITE" -H 'If-Match: "s0dTqRTwJm-MJ0z4"' ...
```

A value that does not fit its column, or a column that the server fills (`created`), gives 400. A generated key
(`id`) can be given to write that row, as above; without it, `upsert` creates a row with a new key.

## 3. Serve the rows as resources

The element `Note` has `write`, so its resources are written in the file of its only extractor. CRAFTS checks when
the API is published that the mapping between IRIs and rows can be inverted: `match.iriTemplate` builds the IRI with
exactly the named groups of `match.iriRegex`, `source.join` takes those groups to the primary key, and each output is
a declared column, with no `inputs`, `container`, `transforms` or other sources.

Create a note with `POST`: the server sets its key (`uuid` here) and answers with its IRI.

<!-- docs-test: write 201 post /apis/notes/resource?id=Note -->
```json
{ "tree": "http://example.org/tree/3", "text": "Nest in the crown", "tags": ["birds"] }
```

```bash
curl -X POST -H "Authorization: Bearer $WRITE" -H 'Content-Type: application/json' \
  --data '{"tree": "http://example.org/tree/3", "text": "Nest in the crown", "tags": ["birds"]}' \
  'http://localhost:8000/apis/notes/resource?id=Note'
```

`PUT` with an IRI creates the resource (201) or replaces it (200); with `If-None-Match: *` it only creates it.
`PATCH` changes some labels with a JSON Patch (`add`, `replace` and `remove` of whole labels), and `DELETE` removes
the resource:

<!-- docs-test: write 200 put /apis/notes/resource?id=Note&iri=http%3A%2F%2Fexample.org%2Fnote%2F00000000-0000-4000-8000-000000000001 -->
```json
{ "tree": "http://example.org/tree/2", "text": "Leaning to the north, about 10 degrees", "tags": ["inclined"] }
```

<!-- docs-test: write 200 patch /apis/notes/resource?id=Note&iri=http%3A%2F%2Fexample.org%2Fnote%2F00000000-0000-4000-8000-000000000001 -->
```json
[ { "op": "replace", "path": "/tags", "value": ["inclined", "checked"] } ]
```

<!-- docs-test: write 200 delete /apis/notes/resource?id=Note&iri=http%3A%2F%2Fexample.org%2Fnote%2F00000000-0000-4000-8000-000000000001 -->

A label that is part of the IRI (the key) or that the server fills cannot be sent (400), and the `iri` of a `PUT`
body must be the one of the request.

To avoid overwriting a change made by someone else since you read the resource, send its `ETag` (from `GET`) in
`If-Match`: the write is only done if the resource has not changed, and otherwise it answers 412 with the current
ETag. `If-Match: *` only requires that it exists. The answer of the write carries the new ETag:

```
curl -i -u owner 'http://localhost:8000/apis/notes/resource?id=Note&iri=…'          # ETag: "kq3…"
curl -u owner -X PATCH -H 'If-Match: "kq3…"' -H 'Content-Type: application/json-patch+json' \
  --data '[ { "op": "replace", "path": "/text", "value": "Nest in the crown, empty" } ]' \
  'http://localhost:8000/apis/notes/resource?id=Note&iri=…'
```

## 4. Limit the writes

`write` limits what clients can do with the resources of the element:

- `operations`: the ones allowed (`create`, `replace`, `update`, `delete`; all by default). Others answer 405.
- `maxBodyBytes`: the largest body (413).
- `rateLimit`: `{"windowMs": 3600000, "max": 60}` allows 60 writes per hour from each address (429 with
  `Retry-After`). The owner of the API and root, with their user and password, are not limited; the tokens of the
  API are.

For example, the geometries of the zones of Forest Explorer only allow `create` from a browser, through a reverse
proxy that adds the write token (see [Deploy CRAFTS](deploy.md)): their key is a hash of the geometry, so posting the
same polygon twice gives the same IRI (200 the second time) and nobody can change or delete a geometry.

## 5. What to keep in mind

- Each write cleans the cache and the `Last-Modified` of the API and of the APIs that share its files (`dataset`).
- Writes to one file go one at a time, and the writes to one resource read, decide and write without another write
  in between, so two `PATCH` at the same time do not lose each other's changes.
- `PUT /apis/{apiId}/{endpoint}/files/{alias}` still replaces the whole file with an upload (keeping `snapshots`
  copies), and `DELETE` leaves a writable file empty, but still writable.
- The rows are in the DuckDB database of the endpoint (`duckdb/{apiId}/{endpoint}.duckdb`, or the one of its
  dataset): back it up with the rest of the server data.
