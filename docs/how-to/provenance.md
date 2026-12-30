# Show where the data of a resource comes from

With `provenance=true`, `GET /apis/{apiId}/resource` and `/resources` add `_provenance` to each resource, and to
each resource it embeds: for every label, the list of its sources. An app can show it next to the data ("plots of
the IFN4, file uploaded on …"), and whoever maintains an API can check from which extractor a value comes.

```
GET /apis/forestexp/resource?id=PlotInfoIfn4&iri=https://datos.iepnb.es/recurso/sector-publico/medio-ambiente/ifn4/plot/plot-47-0029&provenance=true
```

```json
{
  "iri": "https://datos.iepnb.es/recurso/sector-publico/medio-ambiente/ifn4/plot/plot-47-0029",
  "altitudeM": 852,
  "plotClass": "https://datos.iepnb.es/recurso/sector-publico/medio-ambiente/ifn4/code/plotClass-A",
  "_provenance": {
    "altitudeM": [{"endpoint": "ifn4", "type": "crafts", "api": "ifn4", "element": "PlotInfo",
      "iri": "https://datos.iepnb.es/recurso/sector-publico/medio-ambiente/ifn4/plot/plot-47-0029",
      "sources": [{"endpoint": "ifn4files", "type": "files", "file": "parcelas", "column": "altitud",
        "updatedAt": "2026-12-30T12:01:21.845Z"}]}],
    "plotClass": [{"endpoint": "ifn4", "type": "crafts", "api": "ifn4", "element": "PlotInfo",
      "iri": "https://datos.iepnb.es/recurso/sector-publico/medio-ambiente/ifn4/plot/plot-47-0029",
      "sources": [{"endpoint": "ifn4files", "type": "files", "file": "pcparcelas", "transform": "mustache",
        "from": "Cla", "updatedAt": "2026-12-30T12:01:18.600Z"}]}]
  }
}
```

## What each source says

Every source has the `endpoint` of the API it comes from and its `type`, and then:

| type | fields |
|---|---|
| `sparql` | `url` and `graph` of the endpoint; `property` (the `propiri`) or `path` (the `propexpr`); `computed` with `altResult`; in a join, `input`, the label its inputs come from. A type comes from `rdf:type` |
| `files` | `file` (the alias) and `updatedAt`, when it was uploaded or written last; `column` if the label is a column, or `transform` (the operation) and `from` (the column it starts from) if a transform makes it. A container gives the file of its rows |
| `rest` | `url`, the `baseURL` of the endpoint |
| `crafts` | `api` (an API of this server) or `url` (of another server) and `element`; `label`, the original one, if it was renamed with `as`. With an API of this server, also `iri`, the resource in the other API (the same one, or the one `source.iri` makes), and `sources`, the sources of that label there, which can be of another API in turn |

The sources come from the model, not from the data: they are those that give the label in the element (and in the
elements it extends), and of the extractors only those whose `iriRegex` matches the IRI of the resource, as when the
data is extracted. When several extractors give the same label or container (rows of a file and of another one),
all of them are listed. The labels of a delegated element come from the other API; with an API of another server,
CRAFTS does not ask it for its sources.

## What it does not change

The same request without `provenance` answers as always, and the cache is not affected: the sources are added to
each answer. The `ETag` is that of the resource with `-prov` at the end, so `If-None-Match` tells both
representations apart and an `If-Match` with it is valid for writes. Only JSON has it: with JSON-LD, Turtle or
N-Triples (`Accept` or `format`) the request is refused (400).
