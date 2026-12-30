# Keep credentials in secrets

The credentials of an endpoint (a user and password of a triple store, a token of another API, an API key of a REST
service) never go in the configuration of an API. They are kept as secrets on the server, and the configuration
names them. So a configuration can be shared, kept in git or shown with `GET /apis/{apiId}`, and a password is changed
in one place.

## 1. Create a secret

Each secret belongs to a user, who manages it under `/users/{login}/secrets`. A secret for the Virtuoso of the trees,
with a user that can read and write its graph:

```sh
curl -u alice -X PUT -H 'Content-Type: application/json' http://localhost:8000/users/alice/secrets/trees-store --data '{
  "type": "digest",
  "user": "crafts_trees",
  "password": "…",
  "urls": [ "https://sparql.example.org/" ]
}'
```

```json
{ "status": 201, "message": "Secret \"alice/trees-store\" has been created" }
```

- **`type`**: `digest` or `basic`, with `user` and `password` (Virtuoso uses digest), or `bearer`, with a `token`: an
  API token of CRAFTS or SCRAPI, or the key of a REST service.
- **`urls`**: the URL prefixes the secret can be sent to (scheme, host, port and path, cut at `/`). An endpoint whose
  URL is not under one of them cannot use it, and the credentials never follow a redirection outside them. List
  several to use one token with several APIs of a server.
- **`sharedWith`**: other users that can use the secret in their APIs (below).

A `PUT` to an existing secret replaces it. If it has the same type, the password or the token can be left out to
keep the current one, so the `urls` can be changed without typing the password again; `sharedWith` is replaced too,
so send it again if it had one.

Each user can have up to 10 secrets (the `maxSecrets` quota, which root can raise).

## 2. Use it in an API

An endpoint names the secret with `auth`:

<!-- docs-test: schema -->
```json
{
  "schemaVersion": 3,
  "apiId": "trees",
  "versionCode": 1,
  "endpoints": [
    {
      "id": "store",
      "type": "sparql",
      "sparqlURI": "https://sparql.example.org/sparql",
      "graphURI": "http://example.org/graph/trees",
      "auth": { "secret": "trees-store" },
      "sparqlUpdate": {
        "sparqlURI": "https://sparql.example.org/sparql-auth",
        "auth": { "secret": "trees-store" }
      }
    }
  ],
  "model": [
    { "id": "Tree", "props": [ { "label": "height", "endpoint": "store", "proptype": "datatype", "propiri": "http://example.org/def/height" } ] }
  ],
  "queryTemplates": []
}
```

The same `auth` goes in `sparqlUpdate`, in `crafts` endpoints with a `baseURL` (a token of the other API, or the user
that owns it there) and in `rest` endpoints (with `apiKey`, a bearer token goes as an API key in a header or a query
parameter: see [Use a third-party REST API as a source](rest-sources.md#2-the-endpoint)).

Without `owner`, the secret is looked up among those of the owner of the API, and then among those of root. So the
same configuration can be published on several servers, each with its own secret of that name. Publishing fails if
the secret does not exist or its `urls` do not cover the URL of the endpoint:

```json
{ "status": 400, "message": "Invalid API configuration: endpoint \"store\": secret \"trees-store\" does not exist" }
```

## 3. See your secrets

`GET /users/alice/secrets` lists them and `GET /users/alice/secrets/trees-store` gives one. Answers never include
passwords or tokens, and say which APIs use each secret:

```json
{
  "owner": "alice",
  "name": "trees-store",
  "type": "digest",
  "urls": [ "https://sparql.example.org/" ],
  "sharedWith": [],
  "user": "crafts_trees",
  "usedBy": [ "trees" ]
}
```

Root sees the secrets of every user with `GET /secrets`.

## 4. Change or delete a secret

A secret cannot be changed in a way that would break an API that uses it, nor deleted while one does (409):

```json
{ "status": 409, "message": "Secret \"alice/trees-store\" is used by: trees" }
```

```json
{
  "status": 409,
  "message": "The secret is used by APIs that would stop working: trees (endpoint \"store\": https://sparql.example.org/sparql would not be in the urls)"
}
```

Change the APIs first (another secret, or none), then the secret. `DELETE /users/alice/secrets/trees-store` deletes
it. When a user is deleted, their secrets are deleted too.

## 5. Share a secret

With `"sharedWith": ["bob"]`, bob can use the secret of alice in his APIs, naming its owner:

```json
{ "auth": { "secret": "trees-store", "owner": "alice" } }
```

bob uses it without seeing it: he cannot read it (403), and it is not among his own. Removing him from `sharedWith`
is refused while one of his APIs uses it, like any other change that would break an API.

## 6. Where secrets are kept

Secrets are stored in `data/secrets.json`, which git does not track. Back it up with the rest of `data/` (see
[Deploy CRAFTS](deploy.md)), and keep it readable only by the user of the service.

When CRAFTS 3 starts with a `data/secrets.json` of the old format (`{name: {user, password, type, users}}`), it
migrates it: the secrets become root's, `users` becomes `sharedWith`, and their `urls` are taken from the endpoints of
the APIs that use them. A secret that no API uses gets none, and cannot be used until they are set. The previous file
is kept as `data/secrets.json.v1.bak`. Configurations of version 2 with credentials in them are migrated to secrets
as well: see [Migrate configurations from version 2](migrate-v2.md).
