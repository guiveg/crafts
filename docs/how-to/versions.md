# Go back to a previous version of an API

Every time a configuration is published, with `PUT /apis/{apiId}` or by going back to a version, CRAFTS keeps it as
a numbered version of the API. The owner of the API and root can list those versions, read any of them and publish
one again. The 20 most recent are kept.

The examples use `http://localhost:8000` and an API `trees` (the one of the
[first tutorial](../tutorials/first-api.md)) owned by `alice`.

## 1. See the versions

The answer of `PUT` says which version it published (`"version": 3`). `GET /apis/{apiId}/versions` lists them, newest
first:

```sh
curl -u alice http://localhost:8000/apis/trees/versions
```

```json
[
  { "version": 3, "savedAt": "2027-01-12T10:31:05.112Z", "savedBy": "alice", "versionCode": 3, "current": true },
  { "version": 2, "savedAt": "2027-01-10T17:02:44.530Z", "savedBy": "alice", "versionCode": 2 },
  { "version": 1, "savedAt": "2027-01-08T09:15:20.004Z", "savedBy": "alice", "versionCode": 1 }
]
```

`current` marks the one published now. Publishing the same configuration again does not add a version. An API
published before versions existed gets two at its next publication: the configuration it had (`savedBy` is `null`,
and `savedAt` the date of its file) and the new one.

`GET /apis/{apiId}/versions/{version}` gives one of them, with its whole configuration in `config`:

```sh
curl -u alice http://localhost:8000/apis/trees/versions/2
```

## 2. Check what going back would change

Going back publishes that configuration again, so it changes what `PUT` would change. To see it first, send its
`config` to the [validation](validate.md), here with `jq`:

```sh
curl -s -u alice http://localhost:8000/apis/trees/versions/2 | jq .config > trees-v2.json
curl -u alice -X POST -H 'Content-Type: application/json' --data-binary @trees-v2.json http://localhost:8000/apis/trees/validate
```

Its answer lists the elements, query templates and endpoints that would be added, removed or changed, the files
endpoints whose files would be deleted, and the APIs that use something it removes.

## 3. Go back

```sh
curl -u alice -X POST http://localhost:8000/apis/trees/versions/2/restore
```

```json
{
  "status": 200,
  "message": "API \"trees\" has been updated",
  "location": "/apis/trees",
  "url": "http://localhost:8000/apis/trees",
  "restoredFrom": 2,
  "version": 4
}
```

It goes through the same checks as `PUT`: if the version uses an endpoint, a secret or another API that is no
longer there, the answer is `400` and nothing changes. Otherwise it is published as a new version (here the 4th),
so going back can itself be undone by restoring version 3.

## 4. What is kept and where

- Only configurations are versioned, not the files of files endpoints: going back to a version with a files
  endpoint that the current one removed brings back the endpoint, empty. Files have their own `snapshots`
  ([Write rows and resources in files](write-files.md)).
- Versions are in `apis/.versions/{apiId}/`, one JSON file each. `apiVersions: { keep: 20 }` in `data/config.js`
  changes how many are kept per API; `keep: 0` keeps none.
- Deleting an API deletes its versions.
