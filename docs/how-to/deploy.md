# Deploy CRAFTS

This guide puts a CRAFTS 3 server in production behind a reverse proxy: the server configuration, the proxy (with
tokens added for the apps that run in browsers), the service, what to back up, and the checks after an upgrade. The
installation itself is in the [README](https://github.com/guiveg/crafts/blob/v3/README.md#installation).

## 1. Configure the server

Copy `data/config.example.js` to `data/config.js` and set at least:

- `port`, and `scheme`, `authority` and `prepath`: the public address of the server (`https`,
  `crafts.example.org`, and the path prefix if the proxy serves CRAFTS under one, such as `/crafts`). CRAFTS uses
  them for the URLs and `Location` headers of its answers.
- `root` and `rootEmail`: the password of root is only used to create `data/users.json` the first time; it is
  stored as a scrypt hash. Change it afterwards with `PUT /users/root`.
- `smtpServer`: the mail server for the activation emails of new users.
- `trustProxy`: the IP (or IPs) of the reverse proxy. Without it, every client is seen with the IP of the proxy,
  and the limits per address (registration, failed authentications, writes) apply to all clients at once.
- `maxHeaderSize`: the largest URL and headers (64 KB, for calls to `/resources` with many IRIs). The proxy must
  accept them too.
- `defaultQuotas`: the quotas of every user but root (APIs, secrets, file storage, uploads, DuckDB memory and
  threads, query time and rows). Root changes them per user with `PATCH /users/{login}/quotas`.
- `trustedHosts`: hosts that the APIs of users other than root may reach even if they resolve to private addresses,
  such as your own triple store. Every other private, local or link-local address is blocked for them.
- `rest.allowedHosts`, `rest.userAgent` and `rest.hostLimits`, if APIs use third-party REST sources.
- `issuers`, if apps let their users write with their own identity (see
  [Let the users of an app write](user-writes.md)).

Run CRAFTS with `NODE_ENV=production`: responses are then not validated against the OpenAPI specification (it is
costly with large answers; `validateResponses` turns it on) and logs go to `logs/` only.

## 2. Put a reverse proxy in front

The proxy terminates HTTPS and forwards the requests, with the address of the client. With nginx:

```nginx
# long /resources URLs
large_client_header_buffers 4 64k;

location /crafts/ {
    proxy_pass http://127.0.0.1:8888/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # uploads of files: as large as maxUploadBytes, streamed to CRAFTS
    client_max_body_size 2g;
    proxy_request_buffering off;
    proxy_read_timeout 300s;
}
```

### Tokens for apps in browsers

A token in the code of a web page serves anyone who reads it. When an app must read an API without its users having
an account, let the proxy add the token on the server side, and only to the requests that need it. The proxy puts
it in `X-Crafts-Token`, so that it does not replace the token of a user in `Authorization`, and CRAFTS takes it as
the token of the request.

For example, Forest Explorer reads the API `forestexp` with its read token, and creates geometries of zones in the
API `zonas`, whose element `Geometry` only allows `create`. The write token of `zonas` is added only to `GET` and
`POST` of `/apis/zonas/resource?id=Geometry`:

```nginx
map "$request_method:$arg_id" $zonas_token {
    default                  "";
    "~^(GET|POST):Geometry$" "<write token of zonas>";
}

location = /crafts/apis/zonas/resource {
    proxy_pass http://127.0.0.1:8888/apis/zonas/resource;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Crafts-Token $zonas_token;   # an empty value is not sent
}

location /crafts/apis/forestexp/ {
    proxy_pass http://127.0.0.1:8888/apis/forestexp/;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Crafts-Token "<read token of forestexp>";
}
```

Give such an element a `write.rateLimit` and a `write.maxBodyBytes`: the token makes every browser an authorized
writer. If the tokens leak, regenerate them with `POST /apis/{apiId}/tokens` and update the proxy.

## 3. Run it as a service

The [README](https://github.com/guiveg/crafts/blob/v3/README.md#deployment) has a systemd unit. CRAFTS stops gracefully on `SIGTERM`: it stops
accepting requests, waits for the ongoing ones, closes the DuckDB databases and sends the pending analytics. Keep
`TimeoutStopSec` above the longest request.

## 4. Back up

Everything CRAFTS keeps is in its working folder:

| Path | What | Notes |
| --- | --- | --- |
| `data/config.js` | Configuration of the server | Not in git; has the SMTP password |
| `data/users.json` | Users, password hashes, API tokens and quotas | |
| `data/secrets.json` | Credentials of the endpoints | Not in git; keep it private |
| `data/pseudonym.key` | Key of the pseudonyms of app users | Created on first use; without it, stored pseudonyms match no one |
| `data/metrics.json` | Figures of `/health/details` and their history by day | Saved every 5 minutes and on shutdown; losing it only loses the history |
| `apis/` | Published API configurations, and in `apis/.versions/` their previous versions | |
| `duckdb/` | Files of files endpoints, written rows, and `.snapshots/` of replaced writable files | Copy it with the service stopped, or download each file (`GET …/files/{alias}?format=parquet`) |
| `logs/` | Logs, rotated daily | |

## 5. Monitor it

`GET /health` is public and is not logged, so a monitor can call it every few seconds. It answers `200` while the
service is up, with `status` `ok`, or `degraded` when the last call to some endpoint of an API failed (it names no
API or endpoint), and the version and uptime:

```
curl https://crafts.example.org/health
{"status":"ok","version":"3.2.0","startedAt":"2027-01-08T09:00:00.000Z","uptimeSeconds":86400}
```

`GET /health/details` (root) gives, since `since`, each API with each of its endpoints (calls, errors,
mean, median, 95th percentile and maximum latency, last success and last failure, with its message), its requests by
kind (`resource`, `resources`, `query`, `files`… with their 4xx and 5xx) and its use of the cache; and the global
cache (entries, bytes, hits and misses), the databases of files and the memory of the process. The owner of an API
sees the same for it at `GET /apis/{apiId}/health`. With `?probe=true`, the SPARQL endpoints (`ASK {}`) and files
endpoints (`SELECT 1`) are also tried at that moment; REST endpoints and those of other CRAFTS servers only have what
was observed, so as not to call third parties.

The figures are saved in `data/metrics.json` every 5 minutes and when the service stops, and loaded when it starts,
so they survive restarts and upgrades: `since` is the first start they cover and `restarts` the starts after it
(`startedAt` and `uptimeSeconds` are still those of the running process). Each API also has `days`, its last 30 days
newest first (`?days=N` for more or fewer, up to the 90 kept; `?days=0` for none), each with its requests, their 5xx
(`errors`) and 4xx, the calls to its endpoints and their errors, and its cache hits and misses. Days are UTC. The last
failure of an endpoint before a restart is still shown, but it only makes the service `degraded` again if the
endpoint fails in the new process. `POST /health/reset` (root) sets everything to zero. To keep the figures only in
memory, as before, set `metrics: { file: null }` in `data/config.js`; `saveMs` and `historyDays` change how often
they are saved and how many days are kept.

How to read them:

- `endpoints` has one entry per endpoint of the API's configuration, used or not. `count` is the number of calls the
  API made to it, not of requests: one request for 20 resources may make several calls, and one answered from the
  cache makes none. `errors` counts the failed ones, `meanMs` and `maxMs` cover all calls, `p50Ms` and `p95Ms` the
  last 256.
- An endpoint of another API of the same server (`type: crafts` without `url`) is called in process: its entry counts
  those calls and their whole time, while what the other API does to answer them (its SPARQL queries, files and cache)
  is counted in that API's own figures. An endpoint of another CRAFTS server is called over HTTP and counted the same
  way.
- `requests` counts the HTTP requests the API received, by kind; their latency includes the calls they made.
- `cache` counts the lookups of this API in the cache: resources of its own elements and results of calls to other
  servers. A composed API whose elements all come from other APIs of the server makes no lookups of resources: those
  are counted in the APIs it calls.

## 6. After an upgrade

- API configurations are migrated to the current schema when the server loads them. The migration of version 2
  keeps the previous file as `apis/{apiId}.json.v2.bak`, which still has the passwords: delete those copies once
  the APIs work.
- Since version 3.2, the provisional store of geometries of 3.1 is gone: publish the API of the geometries as a
  writable file (see [Write rows and resources in files](write-files.md)) right after deploying, since the previous
  configuration no longer loads.
- Since version 3.2, updates to SPARQL stores go by `POST` and name their graph. Check them against your store with
  `node scripts/check-sparql-update.js <apiId> <endpointId>` (see
  [Write resources in a SPARQL store](write-sparql.md#3-check-the-writes-against-your-store)).
- Since version 3.2, resources also come in Turtle and N-Triples. Check that your store loads them, with the same
  triples they came from, with `node scripts/check-rdf-load.js <apiId> <endpointId>` (see
  [Serve resources as JSON-LD, Turtle or N-Triples](jsonld.md#3-ask-for-turtle-or-n-triples)).
- Before deploying a new version, compare the resources it gives with those of the version in production, with
  the same data. Check out the old version in another folder (`git worktree add ~/crafts3-old v3`, with a link to
  `node_modules`), and, in the folder of the service:

  ```
  node scripts/compare-resources.js species Species --sample=50 --code=$HOME/crafts3-old --out=old.json
  node scripts/compare-resources.js species Species --same-as=old.json --out=new.json
  node scripts/compare-resources.js --diff old.json new.json
  ```

  `--sample` takes IRIs from the SPARQL endpoint of the element (`--iris=<file>` takes them from a file, one per
  line), and `--diff` lists the labels that differ, whatever the order of their values. Nothing is written in the
  folder of the service, other than the logs.
- Look at `logs/error-*.log` after starting: an API that cannot be loaded is reported there, and the others keep
  working.
