# How CRAFTS works

This page explains what happens between a request and its answer: how an API is published, how a resource is built
from its sources, what is cached and when it is cleaned, and what keeps one API from slowing down the others. The
[how-to guides](../how-to/README.md) say how to configure each part; this page says why they behave as they do.

## The pieces

An API is a JSON configuration with three parts: **endpoints** (where the data are), a **model** (the kinds of
resources and their labels) and **query templates**. There are four kinds of endpoint:

| Type | Source | Queried with |
| --- | --- | --- |
| `sparql` | A SPARQL endpoint | SPARQL, built from the model or written in a template |
| `files` | CSV, JSON or Parquet files uploaded to the server | SQL over DuckDB tables, one per file |
| `crafts` | Another API of this server (`api`) or of another server (`baseURL`) | Its `/resources` and `/query`, in process or over HTTP |
| `rest` | A third-party service that answers JSON | HTTP requests, and SQL over each answer |

The model does not decide which IRIs are of an element: a client asks for an element and some IRIs, and each label
of the element says how to find its values for an IRI. That keeps the model small, and lets one element take labels
from several sources: the classes of a plot from a triple store, its trees from a file, its climate from SCRAPI.

The answer is the same whatever the sources: a resource is a JSON object with its `iri` and one key per label, and a
query answers in the SPARQL JSON results format. JSON-LD, Turtle and N-Triples are made from the same resources with
the terms of each label ([Serve resources as JSON-LD, Turtle or N-Triples](../how-to/jsonld.md)), so they never
disagree with the JSON.

## Publishing an API

`PUT /apis/{apiId}` goes through these steps, and the API in service only changes at the end:

1. **Migration**: configurations of earlier versions are brought to schema 3, and their credentials become secrets
   ([Migrate configurations from version 2](../how-to/migrate-v2.md)).
2. **Schema**: the configuration is validated against the schema of the [configuration reference](../reference/configuration.md).
3. **Rules beyond the schema**: names that must exist (endpoints, labels, parameters, files, elements of other APIs),
   secrets that the owner may use and whose `urls` cover the endpoint, safe regular expressions, SQL that parses as one
   `SELECT`, placeholders outside literals, invertible mappings of writable elements, composition without cycles.
4. **Test queries**: a copy of the API (`{apiId}_testing`, without compacted queries) sends a query for each label and
   template with a made-up IRI, and the test triple of each update endpoint, so that a URL, a permission or a
   property path that the store rejects shows up now and not with the first client. REST services are not called.
5. **Deployment**: the configuration is saved, the cache of the API is cleaned, the tables of new files endpoints and
   writable files are created, and the new API replaces the old one.

The answer may carry `warnings`, such as labels left out of JSON-LD for lack of a term.

## Building a resource

For a request of `/resources` with some IRIs, CRAFTS first looks for each resource in the cache. The missing ones are
built together, in stages, since some sources need the values of others:

1. **Direct sources**, all at once: the types and props of SPARQL endpoints (with the IRIs in `VALUES`, in pages of
   `resourcePage`, and the labels of an endpoint in one `UNION` query when they need nothing special); props with
   `rows`; file extractors (one SQL query per extractor for all its IRIs); REST extractors whose inputs come from the
   IRI; delegated elements and extractors over other APIs.
2. **Joins**, which read SPARQL with the values of other labels as subjects.
3. **REST extractors with inputs from labels**, such as a title that comes from a file.
4. **Embedded resources**: the values of labels with `targetId` and `embed` are resources of other elements, built in
   the same way (from the cache when they are there), and put inside.

A resource is cached only when all its sources answered. If a REST service fails, the resource goes out without those
labels and is not cached, so a later request completes it. If a SPARQL endpoint fails or a file is missing, the
request fails (502 or 504, or 404 for the file), since a resource with missing labels would look complete.

## The cache

The server has one cache for all its APIs, in memory, with a size (1 GB) and a lifetime (3 days) by default; an API
can change the lifetime of its resources and query results (`options.cache`). Its entries are complete resources, by
API, element and IRI, and the results of query templates, by their parameters. The resources without data are not
cached unless the API asks for it (`storeEmpty`), so a client that tries IRIs at random does not fill it.

It is cleaned:

- for an API, when it is published again or deleted, and with `POST /apis/{apiId}/cleanCache`;
- for every API that uses a file, when the file is uploaded, replaced, written or deleted, including the APIs that
  share it through a dataset;
- entry by entry, when it expires or when the cache is full and its least recently used entries go.

Nothing is cleaned when a SPARQL store or a REST service changes: CRAFTS cannot know. Publish the API again, or clean
its cache, after loading new data in a store.

**Composition and the cache.** An API that uses another API of the same server does not keep copies of its data:
each request reads the delegated elements, extractors and calls from the other API, which answers from its own cache.
So each piece of data is cached once, by the API that produces it, and the composed API sees a change in it at once.
What comes from another server is cached in the API that uses it, since this server is not told when it changes.

`GET /apis/{apiId}` gives a `Last-Modified` date: the latest of the configuration of the API, of its files and of the
APIs of the server that it uses. Clients that keep data of an API (Forest Explorer keeps some in the browser) use it to
know when to throw them away. It does not see changes in external stores either.

## Sharing the server

Many APIs, of many users, share one server. What keeps them apart:

- **Endpoints.** Queries to one SPARQL endpoint go at most `maxConcurrentQueries` at a time, shared by every API that
  uses it, so an API cannot flood a store that others use too. Requests to REST hosts go through limits per host for
  the whole server (`rest.hostLimits`), on top of those of each endpoint.
- **Files.** Each files endpoint, or each dataset, has its own DuckDB database, with the limits of its owner on
  memory, threads, time and rows per query (quotas that root can change per user); idle databases are closed after a
  while (`duckdbPool.idleMs`, 10 minutes). Queries run without
  access to the files or the network of the server.
- **Users.** Each user can publish up to a number of APIs and store up to a number of bytes in files. The APIs of users
  other than root cannot reach private or local addresses (unless they are in `trustedHosts`), and REST sources only
  the hosts of `rest.allowedHosts`.
- **Requests.** At most 500 IRIs per call to `/resources`, uploads streamed to disk, and limits per address on
  registrations and failed authentications.

[The security model](security.md) goes through who can do what.

## Writes

Resources can be written in writable files and in SPARQL stores with update endpoints. Writes to one resource go one
at a time, each write is one transaction (one SQL transaction, or one SPARQL request with all its deletes and
inserts), and it cleans the caches that may hold the resource. [How writes work](writes.md) explains what they do
underneath.

## What a request leaves behind

- **Logs**: each request writes one JSON line with what was asked, how it ended, its time, and the calls it made to
  each kind of source with their time and the cache hits. Calls slower than 5 s are logged as `slow` warnings with
  their query or URL.
- **Health**: each API and endpoint counts its calls, errors and latencies, and each API its requests and cache use by
  day, which `GET /health/details` and `GET /apis/{apiId}/health` show; the figures are saved in `data/metrics.json`
  and survive restarts ([Deploy CRAFTS](../how-to/deploy.md#5-monitor-it)).
- **Analytics**: optionally, an event per request to Google Analytics, with an identifier of the client that changes
  every day.
- **Provenance**: nothing. `?provenance=true` is deduced from the model when it is asked for, and does not change what
  is cached ([Show where the data of a resource comes from](../how-to/provenance.md)).
