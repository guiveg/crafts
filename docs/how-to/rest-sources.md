# Use a third-party REST API as a source

A REST service that answers JSON, such as Wikipedia, OpenStreetMap or a service of your own, can give labels of
resources and run query templates. This guide adds the summary and the picture of each species from Wikipedia to a
file of species. CRAFTS makes the requests, reads each answer with SQL, and keeps the results in its cache.

## 1. The configuration

<!-- docs-test: api species -->
```json
{
  "schemaVersion": 3,
  "apiId": "species",
  "versionCode": 1,
  "endpoints": [
    {
      "id": "data",
      "type": "files",
      "files": [ { "alias": "species", "format": "csv", "columns": { "species": "VARCHAR", "name": "VARCHAR", "wiki": "VARCHAR" }, "primaryKey": [ "species" ] } ]
    },
    {
      "id": "wikipedia",
      "type": "rest",
      "baseURL": "https://en.wikipedia.org/api/rest_v1",
      "rateLimit": { "requests": 10, "perMs": 1000 },
      "timeoutMs": 10000
    }
  ],
  "model": [
    {
      "id": "Species",
      "extractors": [
        {
          "match": { "iriRegex": "^http://example\\.org/species/(?<species>[A-Za-z]+)$" },
          "source": { "endpoint": "data", "file": "species", "join": [ { "input": "species", "column": "species" } ] },
          "labels": [ "name", "wikiTitle" ],
          "output": [ { "column": "name", "label": "name" }, { "column": "wiki", "label": "wikiTitle" } ]
        },
        {
          "inputs": [ { "name": "title", "label": "wikiTitle" } ],
          "source": { "endpoint": "wikipedia" },
          "request": { "path": "/page/summary/{{title}}" },
          "template": "SELECT json->>'extract' AS summary, json->'thumbnail'->>'source' AS image FROM response",
          "labels": [ "summary", "image" ],
          "output": [ { "column": "summary", "label": "summary" }, { "column": "image", "label": "image", "datatype": "iri" } ]
        }
      ]
    }
  ],
  "queryTemplates": [
    {
      "id": "summary",
      "endpoint": "wikipedia",
      "description": "Summary of a page of Wikipedia",
      "parameters": [ { "label": "title", "type": "string", "pattern": "^[A-Za-z_]+$" } ],
      "request": { "path": "/page/summary/{{title}}" },
      "template": "SELECT json->>'title' AS title, json->>'extract' AS extract FROM response",
      "variables": [ { "label": "title", "type": "string" }, { "label": "extract", "type": "string" } ]
    }
  ]
}
```

The file has the scientific name of each species and the title of its page in Wikipedia, if it has one:

<!-- docs-test: file species.csv put /apis/species/data/files/species -->
```csv
species,name,wiki
PinusPinea,Pinus pinea,Pinus_pinea
QuercusIlex,Quercus ilex,Quercus_ilex
AbiesPinsapo,Abies pinsapo,
```

## 2. The endpoint

An endpoint of type `rest` is the start of the URLs (`baseURL`); each request adds its `path` and query to it. Its
other fields, all optional:

- `rateLimit`: at most `requests` requests every `perMs` milliseconds to this endpoint, and `maxConcurrentQueries` at a
  time (4 by default). Follow the rules of the service: Wikipedia asks for moderation, Nominatim for one request per
  second.
- `timeoutMs` and `maxResponseBytes`: the time and size of each answer (the server has its own limits, which these can
  only lower).
- `maxRequestsPerCall`: the most requests to this endpoint in one call to the API (100 by default). Resources beyond it
  are returned without the labels of the endpoint, and are not cached, so a later call completes them.
- `headers`: fixed headers of every request, such as `Accept-Language` (not `User-Agent`, `Authorization`, `Cookie`,
  `Host` or `Content-Length`).
- `auth`: a secret with the credentials (`basic`, `digest` or `bearer`). With `"apiKey": {"in": "header", "name":
  "X-API-Key"}` (or `"in": "query"`), the token of a bearer secret goes as an API key instead of `Authorization:
  Bearer`. See [Keep credentials in secrets](secrets.md).
- `errorWhen`: an SQL condition over the answer that marks a `200` as a failure. Overpass answers `200` with a remark
  when a query does not finish in time: `"json->>'remark' LIKE 'runtime error%'"`.

## 3. Labels from a REST service

A REST extractor makes one request per resource and maps the answer to labels:

- **`match`** and **`inputs`** give the values of the request, as in file extractors: the named groups of
  `match.iriRegex`, and inputs built from them with a Mustache template (`{"name": "title", "template":
  "{{genus}}_{{species}}"}`). An input can also take the values of a label of the resource (`{"name": "title",
  "label": "wikiTitle"}`): those extractors run after the other sources of the element, here the file. A resource
  without a value for an input makes no request, as `AbiesPinsapo`. Without `match`, the extractor applies to every
  IRI of the element.
- **`request`**: the HTTP request (below).
- **`template`**: one SQL `SELECT` over the table `response`, whose column `json` holds the JSON answer. The JSON
  functions of DuckDB reach into it: `json->>'extract'` is a text, `json->'thumbnail'->>'source'` a nested one, and
  `UNNEST(json_extract(json, '$.items[*]'))` gives a row per element of a list. A missing field is `NULL`, and the
  label is not there.
- **`labels`**, **`output`**, **`container`**, **`transforms`** and **`targets`**, as in file extractors.

Wikipedia answers the summaries of the two pages like this (shortened):

<!-- docs-test: response https://en.wikipedia.org/api/rest_v1/page/summary/Pinus_pinea -->
```json
{
  "title": "Pinus pinea",
  "extract": "Pinus pinea, the stone pine, is a pine native to the Mediterranean.",
  "thumbnail": { "source": "https://upload.wikimedia.org/stone-pine-320.jpg" }
}
```

<!-- docs-test: response https://en.wikipedia.org/api/rest_v1/page/summary/Quercus_ilex -->
```json
{
  "title": "Quercus ilex",
  "extract": "Quercus ilex, the evergreen oak or holm oak, is a large evergreen oak."
}
```

and the resources take what they need from them:

<!-- docs-test: get /apis/species/resources?id=Species&iris=http%3A%2F%2Fexample.org%2Fspecies%2FPinusPinea&iris=http%3A%2F%2Fexample.org%2Fspecies%2FQuercusIlex&iris=http%3A%2F%2Fexample.org%2Fspecies%2FAbiesPinsapo -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/species/resources?id=Species&iris=http://example.org/species/PinusPinea&iris=http://example.org/species/QuercusIlex&iris=http://example.org/species/AbiesPinsapo'
```

```json
[
  {
    "iri": "http://example.org/species/PinusPinea",
    "name": "Pinus pinea",
    "wikiTitle": "Pinus_pinea",
    "summary": "Pinus pinea, the stone pine, is a pine native to the Mediterranean.",
    "image": "https://upload.wikimedia.org/stone-pine-320.jpg"
  },
  {
    "iri": "http://example.org/species/QuercusIlex",
    "name": "Quercus ilex",
    "wikiTitle": "Quercus_ilex",
    "summary": "Quercus ilex, the evergreen oak or holm oak, is a large evergreen oak."
  },
  { "iri": "http://example.org/species/AbiesPinsapo", "name": "Abies pinsapo" }
]
```

**Batches.** A service that takes several values in one request, such as the action API of Wikimedia Commons
(`titles=File:A.jpg|File:B.jpg`), is better called once for many resources. With `"batch": {"size": 50, "key":
"file", "input": "file"}`, each value of the request is the list of the values of up to 50 resources, joined with
`separator` (`"|"` for Commons), and the column `key` of each row of the SQL says whose it is (the value of that input,
or the IRI without `input`):

```json
{
  "match": { "iriRegex": "^http://example\\.org/image/(?<file>.+)$" },
  "source": { "endpoint": "commons" },
  "request": { "query": { "action": "query", "format": "json", "formatversion": "2", "prop": "imageinfo",
                          "iiprop": "extmetadata", "titles": "{{file}}" }, "separator": "|" },
  "batch": { "size": 50, "key": "file", "input": "file" },
  "template": "SELECT p->>'title' AS file, p->'imageinfo'->0->'extmetadata'->'LicenseShortName'->>'value' AS license FROM (SELECT UNNEST(json_extract(json, '$.query.pages[*]')) AS p FROM response)",
  "labels": [ "license" ],
  "output": [ { "column": "license", "label": "license" } ]
}
```

## 4. Query templates over a REST service

A query template on a `rest` endpoint has a `request` and a `template` over its `response`, and its `variables` need a
`type`, as in files:

<!-- docs-test: get /apis/species/query?id=summary&title=Pinus_pinea -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/species/query?id=summary&title=Pinus_pinea'
```

```json
{
  "head": { "link": [], "vars": [ "title", "extract" ] },
  "results": {
    "distinct": false,
    "ordered": true,
    "bindings": [
      {
        "title": { "type": "literal", "datatype": "http://www.w3.org/2001/XMLSchema#string", "value": "Pinus pinea" },
        "extract": { "type": "literal", "datatype": "http://www.w3.org/2001/XMLSchema#string", "value": "Pinus pinea, the stone pine, is a pine native to the Mediterranean." }
      }
    ]
  },
  "query": "SELECT json->>'title' AS title, json->>'extract' AS extract FROM response"
}
```

## 5. The request

`request` has a `method` (`GET` by default, or `POST`), a `path`, a `query` (an object of parameters) and a `body`,
either a form (`"body": {"form": {"data": "…"}}`) or JSON (`"body": {"json": {…}}`). `{{name}}` can go in the path, in
the values of `query` and `body.form`, and in the strings of `body.json`, where `name` is a parameter of the template
or a named group or input of the extractor:

- A placeholder that is a whole value goes as it is, encoded where it goes: in the path, each value as one segment
  (`.` and `..` are refused, since they would climb out of `baseURL`); a list joined with `separator` (`,` by
  default); in `body.json`, its JSON value. A field whose parameter has no value is left out.
- A placeholder inside a text (`"[out:json];way(id:{{ids}});out tags;"`, a query of Overpass) only admits numbers,
  booleans and strings of letters, digits, spaces and `_:.-`, so that a value cannot change the language it goes in.
- `{{#name}}…{{/name}}` and `{{^name}}…{{/name}}` include a part or not, as in the templates.
- Named groups of `match.iriRegex` are URL-decoded first, so a title that is already encoded in an IRI is not encoded
  twice.

## 6. When the service fails

- `404` means that there are no data: the labels are not there, and it is not an error.
- `429` and `503` are retried once, after `Retry-After` (up to 10 s).
- Any other failure (an error, a timeout, an answer that is not JSON, `errorWhen`) leaves the resource without the
  labels of that request, and it is not cached, so the next call tries again. A query template answers with an error
  (502).

## 7. What the server adds

- Every request carries the `User-Agent` of the server (`rest.userAgent` in `data/config.js`, with a way to contact
  you, as Wikimedia and OpenStreetMap ask).
- `rest.hostLimits` sets limits per host for all the APIs of the server, such as one request per second to Nominatim
  or two at a time to Overpass; other hosts get `rest.defaultHostLimit` (20 requests per second and 8 at a time by
  default). A request that waits more than `rest.queueTimeoutMs` (20 s) for its turn is not sent.
- For the APIs of users other than root, only the hosts of `rest.allowedHosts` can be used (also after a redirection),
  and never private or local addresses.
- Publishing checks the SQL of the templates and the placeholders of the requests, but does not call the service.

See [Deploy CRAFTS](deploy.md) for these settings.
