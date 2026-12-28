# Let the users of an app write with their own identity

With the write token, every write of an app looks the same to CRAFTS, and a token in a browser serves anyone who
sees it. This guide lets each user of an app write with their own identity instead: the app signs in its users with
an identity provider (Google, for example), sends their token (a JWT) with each write, and CRAFTS checks it, keeps a
pseudonym of the user and applies rules per resource: anyone can create, each user changes what is theirs,
moderators change everything.

It works the same for resources written in files (see [Write rows and resources in files](write-files.md)) and in
SPARQL stores (see [Write resources in a SPARQL store](write-sparql.md)).

## 1. Declare the issuer in the server

Only root declares issuers, in `data/config.js`, and APIs name them. An API cannot make CRAFTS fetch keys from any
URL.

```js
issuers: {
	google: {
		issuer: [ "https://accounts.google.com", "accounts.google.com" ],
		jwksUri: "https://www.googleapis.com/oauth2/v3/certs",
		algorithms: [ "RS256" ]
	}
}
```

- `issuer`: the `iss` accepted (Google uses both forms). For Firebase Authentication, it is
  `https://securetoken.google.com/<project>`, with `jwksUri`
  `https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com`.
- `algorithms`: RS256 by default; RS384, RS512, PS256, ES256 and ES384 are also accepted (never `none` or HS*).
- `clockToleranceS`: margin for `exp`, `nbf` and `iat` (60 s by default). `jwksMinRefreshS`: the least time between
  two requests of the keys (60 s).

CRAFTS caches the keys as their `Cache-Control` says (between 1 minute and 1 day) and asks again when a token comes
with a key it does not know.

## 2. Give the element a policy

The element says which issuer and audience its tokens come from (`write.auth`) and who can do each operation
(`write.rules`). For a file of tree notes:

<!-- docs-test: api notes -->
```json
{
  "schemaVersion": 3, "apiId": "notes", "versionCode": 1,
  "endpoints": [{ "id": "store", "type": "files", "files": [
    { "alias": "notes", "format": "json", "writable": true,
      "columns": { "id": "VARCHAR", "text": "VARCHAR", "author": "VARCHAR", "editor": "VARCHAR", "created": "TIMESTAMP" },
      "primaryKey": ["id"],
      "generated": { "id": "uuid", "author": "subject", "editor": "modifiedBy", "created": "createdAt" } },
    { "alias": "users", "format": "json", "writable": true,
      "columns": { "user": "VARCHAR", "role": "VARCHAR" }, "primaryKey": ["user", "role"] }
  ] }],
  "model": [{
    "id": "Note",
    "write": {
      "auth": { "issuer": "google", "audience": "1234567890-abc.apps.googleusercontent.com" },
      "rules": { "create": ["user"], "update": ["owner", "moderator"], "delete": ["owner", "moderator"] },
      "roles": { "moderator": { "file": "users", "subject": "user", "role": "role" } },
      "rateLimit": { "windowMs": 3600000, "max": 100, "per": "subject" }
    },
    "extractors": [{
      "match": { "iriRegex": "^http://example\\.org/note/(?<id>[0-9a-f-]{36})$", "iriTemplate": "http://example.org/note/{{id}}" },
      "source": { "endpoint": "store", "file": "notes", "join": [{ "input": "id", "column": "id" }] },
      "labels": ["text", "author", "created"],
      "output": [{ "column": "text", "label": "text" }, { "column": "author", "label": "author" }, { "column": "created", "label": "created" }]
    }]
  }],
  "queryTemplates": []
}
```

- `audience`: the `aud` of the tokens; for Google, the client ID of the app.
- `rules`: for each operation (`create`, `replace`, `update`, `delete`; `replace` takes the rule of `update` if it has
  none), a list of who can do it:
  - `anyone`: no token needed;
  - `user`: any user with a valid token;
  - `owner`: the user who created the resource (in files, the column with `"generated": "subject"`; in SPARQL, the
    label of `write.owner`);
  - the name of a role of `roles`.
- An operation without a rule is only for the owner of the API, root and the write token of the API, who can
  always do everything. Without `rules`, only they write.
- `roles`, from one of three sources:
  - a claim of the token: `{"claim": "groups", "values": ["moderators"]}`;
  - a declared file with pseudonyms and roles: `{"file": "users", "subject": "user", "role": "role"}` (in the
    endpoint of the element, or in `"endpoint"`), written by the owner of the API like any other writable file;
  - in SPARQL elements, a label of the resource of the user that is true: `{"element": "Person", "label":
    "isModerator"}` (see [Write resources in a SPARQL store](write-sparql.md)).
- `rateLimit.per: "subject"` counts the writes of each user instead of each address.

When the API is published, CRAFTS checks that the issuer exists in the server, the roles and their files and
columns exist, and every rule makes sense (`owner` needs a creator column and is not valid for `create`).

## 3. Write from the app

The app sends the token of the user in `Authorization: Bearer`:

```bash
curl -X POST -H "Authorization: Bearer $ID_TOKEN" -H 'Content-Type: application/json' \
  --data '{"text": "Nest in the crown"}' 'https://crafts.example.org/apis/notes/resource?id=Note'
```

CRAFTS checks the signature of the token with the keys of the issuer, its issuer, audience and dates, and computes a
pseudonym of the user: an HMAC of the issuer name, the subject (`sub`) and the API, with a key of the server. The
token, its subject and the email of the user are never stored. The pseudonym goes to the `subject` column when the
user creates a row (it never changes) and to `modifiedBy` on every write; clients cannot set either.

The answers:

- 401: no token, or a token that is not valid (bad signature, another issuer or audience, expired).
- 403: a valid token whose user is not allowed by the rule (for example, changing a note of someone else).
- 404: the resource does not exist (a `DELETE` answers 403 instead if the rule would not let the user delete it, so
  that nobody learns which resources exist).
- 429: too many writes.

`GET /apis/notes/me?id=Note` with the token answers with the pseudonym and the roles of the user in that element:

```json
{ "subject": "kM3wYV0bZqk9XjE2l7hF4A", "element": "Note", "roles": [] }
```

The app uses it to know what the user can do, and the owner of the API to give roles: write a row with the
pseudonym and the role in the `users` file.

## 4. Reads and the token of the API

A user token is only for writes: reading an API still needs its read token, a CRAFTS user, or nothing more if the
reads go through a proxy that adds the token. When a reverse proxy adds the token of the API to the requests of a
browser, it must put it in `X-Crafts-Token`, so that it does not replace the token of the user in `Authorization`
(see [Deploy CRAFTS](deploy.md)). There, the read token does not get in the way: with a user token, the user
writes with their identity, and without one, the request writes as `anyone`. The write token of the API, in either
header, makes the request an administrative one, to which the rules do not apply.

## 5. Keep the pseudonym key

The key of the pseudonyms is created in `data/pseudonym.key` the first time a token is checked. Back it up and keep
it: with another key, the pseudonyms already stored no longer match anyone. The same user has different pseudonyms
in different APIs; to share them among the APIs of an app, give them the same `write.auth.pseudonymScope`.
