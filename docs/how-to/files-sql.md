# Declare files and write SQL query templates

This guide publishes two CSV files, forest plots and their trees, as resources and as a query. It covers declared
files and their checks, the extractors that turn rows into labels, and query templates in SQL. The
[tutorial](../tutorials/first-api.md) does the same with a single file in fewer words; this page goes through the
options.

Files are kept by the server: each upload becomes a table of [DuckDB](https://duckdb.org), which CRAFTS queries with
SQL. For files that clients write row by row, see [Write rows and resources in files](write-files.md).

## 1. The files

`plots.csv` is separated by semicolons, has dates as day/month/year and a column of names in JSON:

<!-- docs-test: file plots.csv put /apis/forest/data/files/plots -->
```csv
plot;province;lat;lng;surveyed;names
1;47;41.65;-4.72;12/06/2019;"{""es"": ""Parcela del monte"", ""en"": ""Hill plot""}"
2;47;41.70;-4.80;03/07/2019;
3;40;41.20;-4.10;28/05/2020;
```

`trees.csv` has a row per tree, with the code of its species:

<!-- docs-test: file trees.csv put /apis/forest/data/files/trees -->
```csv
plot,tree,species,dbh,height
1,1,21,21.5,9.2
1,2,21,33.0,11.4
1,3,45,18.2,
2,1,26,40.1,15.0
```

## 2. The configuration

<!-- docs-test: api forest -->
```json
{
  "schemaVersion": 3,
  "apiId": "forest",
  "versionCode": 1,
  "endpoints": [
    {
      "id": "data",
      "type": "files",
      "files": [
        {
          "alias": "plots",
          "format": "csv",
          "columns": { "plot": "INTEGER", "province": "VARCHAR", "lat": "DOUBLE", "lng": "DOUBLE", "surveyed": "DATE", "names": "JSON" },
          "primaryKey": [ "plot" ],
          "csv": { "delimiter": ";", "dateformat": "%d/%m/%Y" }
        },
        {
          "alias": "trees",
          "format": "csv",
          "columns": { "plot": "INTEGER", "tree": "INTEGER", "species": "VARCHAR", "dbh": "DOUBLE", "height": "DOUBLE" },
          "primaryKey": [ "plot", "tree" ]
        }
      ]
    }
  ],
  "model": [
    {
      "id": "Plot",
      "extractors": [
        {
          "match": { "iriRegex": "^http://example\\.org/plot/(?<plot>\\d+)$", "groups": { "plot": "integer" } },
          "source": { "endpoint": "data", "file": "plots", "join": [ { "input": "plot", "column": "plot" } ] },
          "labels": [ "province", "lat", "lng", "surveyed", "name" ],
          "output": [
            { "column": "province", "label": "province" },
            { "column": "lat", "label": "lat", "datatype": "xsd:decimal" },
            { "column": "lng", "label": "lng", "datatype": "xsd:decimal" },
            { "column": "surveyed", "label": "surveyed", "datatype": "xsd:date" },
            { "column": "names", "label": "name", "datatype": "json" }
          ],
          "transforms": [
            { "operation": "mustache", "source": "province", "variable": "province", "template": "http://example.org/province/{{province}}" }
          ]
        },
        {
          "match": { "iriRegex": "^http://example\\.org/plot/(?<plot>\\d+)$", "groups": { "plot": "integer" } },
          "source": { "endpoint": "data", "file": "trees", "join": [ { "input": "plot", "column": "plot" } ] },
          "container": "trees",
          "labels": [ "species", "dbh", "height" ],
          "output": [
            { "column": "species", "label": "species" },
            { "column": "dbh", "label": "dbh", "datatype": "xsd:decimal" },
            { "column": "height", "label": "height", "datatype": "xsd:decimal" }
          ],
          "transforms": [
            { "operation": "map", "source": "species", "variable": "species",
              "mappings": { "21": "http://example.org/species/PinusSylvestris", "26": "http://example.org/species/PinusNigra", "45": "http://example.org/species/QuercusIlex" } }
          ]
        }
      ]
    }
  ],
  "queryTemplates": [
    {
      "id": "plotsInProvinces",
      "endpoint": "data",
      "description": "Plots of some provinces, with their number of trees",
      "parameters": [
        { "label": "provinces", "type": "string[]", "maxItems": 10, "pattern": "^\\d{2}$" },
        { "label": "minTrees", "type": "integer", "optional": true, "min": 1 }
      ],
      "variables": [
        { "label": "plot", "type": "iri" },
        { "label": "surveyed", "type": "date" },
        { "label": "trees", "type": "integer" }
      ],
      "template": "SELECT 'http://example.org/plot/' || p.plot AS plot, p.surveyed, count(t.tree) AS trees FROM plots p LEFT JOIN trees t USING (plot) WHERE list_contains({{provinces}}, p.province) GROUP BY p.plot, p.surveyed {{#minTrees}}HAVING count(t.tree) >= {{minTrees}}{{/minTrees}} ORDER BY p.plot"
    }
  ]
}
```

Publish it, then upload each file to `/apis/forest/data/files/{alias}` with its media type:

```sh
curl -u alice -X PUT -H 'Content-Type: application/json' --data-binary @forest.json http://localhost:8000/apis/forest
curl -u alice -X PUT -H 'Content-Type: text/csv' --data-binary @plots.csv http://localhost:8000/apis/forest/data/files/plots
curl -u alice -X PUT -H 'Content-Type: text/csv' --data-binary @trees.csv http://localhost:8000/apis/forest/data/files/trees
```

## 3. Declare the files

A `files` endpoint takes any file uploaded to it, as CSV (`text/csv`), JSON (`application/json`, an array of objects)
or Parquet (`application/vnd.apache.parquet`). Without a declaration, DuckDB guesses the type of each column, which
goes wrong as soon as a code such as `"01"` becomes the number 1. Declaring a file in `files` fixes that:

- **`alias`**: its name in the URL and as a table in SQL (lowercase letters, digits and `_`).
- **`format`**: the only media type accepted for it.
- **`columns`**: the DuckDB type of each column: `VARCHAR`, `INTEGER`, `BIGINT`, `DOUBLE`, `DECIMAL(10,2)`, `BOOLEAN`,
  `DATE`, `TIMESTAMP`, `JSON`, lists such as `INTEGER[]`… Columns that are not declared are still detected.
- **`primaryKey`**: columns whose values are unique and not empty in every upload. It is also the `PRIMARY KEY` of the
  table, whose index makes lookups by key fast, as the extractors of the model do.
- **`csv`**: how to read the CSV: `delimiter`, `header`, `quote`, `escape`, `nullstr`, `skip`, and `dateformat` and
  `timestampformat` in the format of DuckDB (`%d/%m/%Y`).

An upload that does not fit its declaration is rejected with 422 and the file stays as it was. For instance, a
`trees.csv` with tree 1 of plot 1 twice:

```json
{ "status": 422, "message": "The primary key (plot, tree) has repeated values, e.g. 1/1" }
```

and a JSON upload of a file declared as CSV:

```json
{ "status": 422, "message": "File \"trees\" is declared as csv, not json" }
```

The rest of the files API:

- `GET /apis/forest/data/files` lists the files with their rows, size and dates (`updatedAt` is also the date that
  [provenance](provenance.md) shows).
- `GET /apis/forest/data/files/plots` downloads a file in its format, or in another with `?format=csv`, `json` or
  `parquet`.
- `DELETE /apis/forest/data/files/plots` deletes it.

Uploads go to disk as they arrive, so a file can be as large as the quota of its owner allows (50 MB per upload and
200 MB in all by default; root can raise them). Every upload cleans the cache of the API.

**Datasets.** Files endpoints of several APIs of the same owner with the same `"dataset": "ifn4"` share their files:
a file is uploaded once, through any of them, and counted once in the quota. Every API that uses the dataset sees the
upload, and their caches are cleaned. A dataset is deleted when no API uses it.

## 4. Turn rows into labels

An element takes labels from a file with an **extractor**:

- **`match.iriRegex`** says which IRIs it applies to. Its named groups (`(?<plot>\d+)`) are the values to look up, with
  the types of `match.groups` (`integer`, `number` or `string`, the default). An IRI that does not match, or whose
  group does not fit its type, is not looked up.
- **`inputs`** build more values from the groups with a Mustache template, such as a code
  (`{"name": "code", "template": "P{{plot}}"}`), which `source.join` can use like a group.
- **`source.join`** pairs groups or inputs with columns: the rows of the resource are those where they are equal.
- **`output`** maps columns to labels. `datatype` says how the value comes out: an XSD datatype (`xsd:decimal`,
  `xsd:date`…, which is also its datatype in [JSON-LD and Turtle](jsonld.md)), `iri`, `wkt` for a geometry, or `json`
  for the value of a `JSON` column as it is (an object, a list, a text or a number).
- **`labels`** lists the labels that the extractor gives.
- **`transforms`** change the values after the query: `mustache` builds a text from the values of the row (here, the
  IRI of a province from its code), `map` translates codes into any JSON value, `regex` replaces with a regular
  expression, and `toNumber`, `toString`, `lowercase`, `uppercase` and `trim` do what they say.
- **`container`** puts each row in an object of a label, instead of the labels of the resource, for files with several
  rows per resource. `targets` say which labels are resources of another element (`{"label": "species",
  "targetId": "Species", "embed": true}`).

<!-- docs-test: get /apis/forest/resource?id=Plot&iri=http%3A%2F%2Fexample.org%2Fplot%2F1 unordered -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/forest/resource?id=Plot&iri=http://example.org/plot/1'
```

```json
{
  "iri": "http://example.org/plot/1",
  "province": "http://example.org/province/47",
  "lat": 41.65,
  "lng": -4.72,
  "surveyed": "2019-06-12",
  "name": { "es": "Parcela del monte", "en": "Hill plot" },
  "trees": [
    { "species": "http://example.org/species/PinusSylvestris", "dbh": 21.5, "height": 9.2 },
    { "species": "http://example.org/species/PinusSylvestris", "dbh": 33, "height": 11.4 },
    { "species": "http://example.org/species/QuercusIlex", "dbh": 18.2 }
  ]
}
```

Empty values (`NULL`) are left out, as the height of the third tree and the name of plot 2. Rows have no order: a
client that needs one sorts them, or the API gives each row a field to sort by.

For each request, an extractor runs one SQL query for all the IRIs that it matches, joined to the file by its key.
The labels of an element can come from several extractors and files, and also from SPARQL endpoints, other APIs and
REST services ([Read resources from a SPARQL endpoint](read-sparql.md)); a SPARQL join can even use the values of a
file as its subjects.

## 5. Query templates in SQL

A query template on a files endpoint is one SQL `SELECT` in the dialect of DuckDB, where each file is a table named
after its alias:

- `{{provinces}}` is a bound parameter (`$provinces`), never text pasted into the query, so it cannot change it.
  Lists are lists of DuckDB (`list_contains({{provinces}}, p.province)`). A placeholder cannot go inside a quoted
  literal: build texts with `||` or `concat`.
- `{{#minTrees}}…{{/minTrees}}` is included when the parameter has a value, and `{{^minTrees}}…{{/minTrees}}` when it
  has none; an optional parameter without a value is `NULL`.
- Parameters have a type (`iri`, `string`, `number`, `integer`, `boolean`, or a list such as `string[]`) and may
  declare `default`, `min`, `max`, `enum`, `pattern` and `maxItems`; wrong values are rejected with 400 before the
  query runs. `pattern` and `maxItems` above accept up to 10 province codes of two digits.
- Every variable needs a `type`, since the result has to say what each value is: `iri`, `string`, `number` (with the
  XSD type of the column), `integer`, `boolean`, `date`, `dateTime` (in UTC) or `json` (a literal `rdf:JSON` with the
  JSON text of a `JSON` column, a list or a struct).

<!-- docs-test: get /apis/forest/query?id=plotsInProvinces&provinces=47&minTrees=2 -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/forest/query?id=plotsInProvinces&provinces=47&minTrees=2'
```

```json
{
  "head": { "link": [], "vars": [ "plot", "surveyed", "trees" ] },
  "results": {
    "distinct": false,
    "ordered": true,
    "bindings": [
      {
        "plot": { "type": "uri", "value": "http://example.org/plot/1" },
        "surveyed": { "type": "literal", "datatype": "http://www.w3.org/2001/XMLSchema#date", "value": "2019-06-12" },
        "trees": { "type": "literal", "datatype": "http://www.w3.org/2001/XMLSchema#integer", "value": "3" }
      }
    ]
  },
  "query": "SELECT 'http://example.org/plot/' || p.plot AS plot, p.surveyed, count(t.tree) AS trees FROM plots p LEFT JOIN trees t USING (plot) WHERE list_contains($provinces, p.province) GROUP BY p.plot, p.surveyed HAVING count(t.tree) >= $minTrees ORDER BY p.plot"
}
```

A list goes in the query string as one parameter per value (`provinces=47&provinces=40`) or separated by commas
(`provinces=47,40`).

<!-- docs-test: status 400 get /apis/forest/query?id=plotsInProvinces&provinces=Valladolid -->

The same query gives its rows as CSV with `format=csv`, as NDJSON (one JSON object per line) with `format=ndjson`,
or as a Parquet file with `format=parquet`:

<!-- docs-test: get /apis/forest/query?id=plotsInProvinces&provinces=47&minTrees=1&format=csv -->
```sh
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8000/apis/forest/query?id=plotsInProvinces&provinces=47&minTrees=1&format=csv'
```

```csv
plot,surveyed,trees
http://example.org/plot/1,2019-06-12,3
http://example.org/plot/2,2019-07-03,1
```

DuckDB writes these files itself, with the columns of the `SELECT` as it outputs them, and CRAFTS sends them as
they are written, without turning the rows into JSON. So they have no maximum of rows (the JSON answer has the
`maxQueryRows` of the owner of the API), only the time limit of the query; they are not cached. The `Accept` header
does the same (`text/csv`, `application/x-ndjson`, `application/vnd.apache.parquet`), and is the only way when a
template has a parameter called `format`. Templates over SPARQL and REST endpoints, and those with `calls`, also have
`csv` and `ndjson`, made from their results (the CSV with the values only, as in the SPARQL CSV format, and lines
ending in CRLF), but not `parquet`.

## 6. What runs where

- When the API is published, each template is parsed by DuckDB, and must be a single `SELECT`; the tables and columns
  it names are checked when it runs (a file that is not uploaded gives 404).
- Queries run in a DuckDB without access to the files or the network of the server: a query that reads
  another file, such as `read_csv('/etc/passwd')`, is refused with 403.
- Each owner's DuckDB has limits of memory, threads, time (30 s by default) and rows (100,000 by default): a query
  that goes beyond them fails instead of slowing down the server. Root can change them per user, and root's own APIs
  have higher ones.
- Results are cached like resources (`options.cache.queryTTL`) and an upload cleans them.
