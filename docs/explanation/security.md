# The security model

CRAFTS is a shared service: any registered user can publish APIs, and those APIs run code-like things on the server
(SPARQL and SQL templates, requests to other servers, writes to files and triple stores). This page explains who
can do what, and what keeps one user's API from reaching the data, the network or the resources of the server
beyond what it should.

## Who is who

| Who | How they authenticate | What they can do |
| --- | --- | --- |
| Root | The `root` user (Basic) | Everything: all users, APIs, secrets, quotas and logs |
| A user | Their login and password (Basic), after activating the account by email | Publish APIs within their quotas, and read and manage their own APIs, files and secrets |
| An app or a client | The read or write token of an API (`Authorization: Bearer` or `X-Crafts-Token`) | Read the API; with the write token, also write its files and resources |
| A user of an app | Their token (a JWT) from an issuer of the server | Write resources of elements with `write.auth`, as their rules say |
| Anyone | Nothing | Register, read the documentation, and write where a rule says `anyone` |

Some consequences:

- Reading an API needs one of its tokens, or being its owner or root. Other users need the read token too, and
  `GET /apis` lists only the APIs of the user who asks (root sees all).
- Using an API of another user as a source (an endpoint `crafts` with `api`) needs the permission of its owner:
  `"composableBy": ["alice"]` (or `"*"`) in its configuration. It is checked when the API is published and on every
  call, so withdrawing it takes effect at once. The APIs of other users that use an API do not keep its owner from
  deleting it: what came from it stops arriving, and the deletion is logged.
- The write token administers: rules do not apply to it. Keep it on servers and proxies, never in a web page, unless
  the element only allows harmless operations (see [Deploy CRAFTS](../how-to/deploy.md#tokens-for-apps-in-browsers)).
- A JWT never reads or administers: it only identifies the user of a write. CRAFTS keeps a pseudonym of the user
  (an HMAC with a key of the server), never the token, its subject or email.

Passwords are stored as scrypt hashes; tokens are compared in constant time and logged only as a short hash. After
`failedAuth.limit` failed authentications, an address is blocked for a while; registration and activation are
limited per address too (`rateLimits` in `data/config.js`).

## What a published API can reach

An API configuration is checked against the schema and validated when it is published; queries that cannot work
are rejected then, not when a client calls them. While it runs:

- **SPARQL and SQL templates** never get values as text. `{{name}}` is the whole value of a parameter, written for
  its place: an escaped literal or a checked IRI in SPARQL, a bound parameter in SQL. A placeholder inside a
  literal or a quoted identifier is rejected when the API is published, and parameter values are checked against
  their type and constraints before the query runs.
- **Files** live in a DuckDB database per endpoint (or per dataset of its owner), opened with no access to the
  files of the server or the network, no extensions and its configuration locked. SQL templates may only be one
  `SELECT`. Memory, threads, time and rows are limited by the quotas of the owner of the API.
- **Network**: the endpoints of the APIs of users other than root (SPARQL, REST, other CRAFTS servers) cannot reach
  private, local, link-local or reserved addresses, checked on the address each connection actually uses (so a DNS
  name that changes to a private address is caught), and on each redirection. `trustedHosts` lists the exceptions,
  and `rest.allowedHosts` the hosts that REST sources may use.
- **Credentials** are secrets of their owner, never in configurations. A secret is only sent to the URLs it lists,
  also after a redirection, and only APIs of its owner, of the users it is shared with and of root can use it.
  Answers never include passwords or tokens.
- **Limits**: requests to each REST host and endpoint, requests per call, response sizes and times, IRIs per call,
  upload sizes and file storage are limited, so that one API cannot exhaust the server or abuse a third party.

## Writes

- Files are written only by the owner of the API, root and its write token, except the resources of elements with
  rules (`write.rules`), which apply them to each user. Every write is checked against the declared types and
  checks, runs in a transaction, and can be made conditional with `If-Match`.
- SPARQL stores are written with the credentials of the update endpoint, only in its graph, and only the labels of
  the model: property paths and computed labels are never written. Elements with `write` apply the same rules as
  files, with an owner per resource.

See [How writes work](writes.md) for what CRAFTS guarantees about them.

## What CRAFTS does not do

- It does not filter reads by user: what is written can be read by whoever can read the API.
- It does not encrypt data at rest: protect the folder of the server and its backups.
- `/apis/{apiId}/docs/` shows the structure of an API (elements, query templates and files) without a token; it
  holds no data, credentials or URLs of endpoints.
- `/apis/{apiId}/context.jsonld?id=...`, the JSON-LD context of an element in the APIs with `jsonld`, is public too:
  JSON-LD processors fetch it without credentials. It holds the labels of the element and their predicates and
  datatypes, nothing else.
