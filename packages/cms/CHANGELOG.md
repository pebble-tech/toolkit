# @pebbletech/cms

## 0.11.0

### Minor Changes

- 1b8e65d: `createCmsConfig({ afterResponse: after })`, with Next.js's `after`, sends the cache purges of `withRevalidateHooks` and
  `withGlobalRevalidateHooks` once the request has been answered, which is after Payload committed the change, so a page
  made right after a publish no longer keeps the old text. Without the option, and outside a request, nothing changes.

### Patch Changes

- Updated dependencies [31630a5]
  - @pebbletech/cms-site@0.2.0

## 0.10.0

### Minor Changes

- a5f2377: Add `hashStoredUploadNames`, a `beforeChange` hook that names an upload from the bytes Payload stores (after a crop,
  resize or `formatOptions` conversion) instead of the bytes the browser sent, and names each generated image size from the main
  file's final name. Two crops of one original now get two names. `hashStaffUploadNames` is unchanged.

## 0.9.0

### Minor Changes

- a5b9910: New `hashStaffUploadNames({ skipRoles })`, a `beforeOperation` hook for an upload collection: a new file's stored name
  becomes `<readable base>-<first 8 hex of the sha256 of its bytes>.<ext>`, so a changed picture never reuses a cached
  URL. Uploads by a role in `skipRoles` (an importer that names its own files) keep their name. `readableBase` and
  `hashedStaffName`, the two functions it uses, are exported too. A site that carries its own copy (bfa-web's Photos)
  imports this one; stored names for new uploads keep the same format.

## 0.8.1

### Patch Changes

- 891dc6e: The signed-upload endpoint refuses a `docPrefix` in the request body with a 400. Payload takes it from the browser as
  the folder of the object key; each collection's folder is set in the CMS config, so a browser may not choose one. An
  empty `docPrefix` is still accepted, and the admin UI sends none for these collections.

## 0.8.0

### Minor Changes

- 490da68: `storageCollections` takes `{ slug, maxBytes }`: one upload collection gets its own byte cap (for example PDFs up to
  100 MB) in a signed upload URL and in an upload through the CMS, while every other upload collection and media keep
  `maxUploadBytes`. A `maxBytes` that is not a positive whole number throws when the config is built. Existing entries
  (a slug, or `{ slug, clientUploads: false }`) behave as before.

## 0.7.1

### Patch Changes

- f97cdbf: The per-type upload cap keeps the size of the upload it belongs to for the length of that operation, so a size left in
  `req.context` by an earlier operation on the same request is not used by a later one, and an operation a hook runs inside
  an upload does not clear the outer upload's size. The README now says what the signed upload path checks (the declared
  type and size, then the real type at create) and that a refused signed upload leaves its file in the bucket.

## 0.7.0

### Minor Changes

- e7366b2: `createCmsConfig` takes `mediaVideo`, an opt-in for MP4 and WebM in the media collection. Videos may be up to 20 MB
  (`mediaVideo: { maxBytes }` changes it); images and other upload collections keep `maxUploadBytes`, in a signed upload
  URL and in an upload through the CMS. Off by default: media stays raster-only. Also exports `DEFAULT_MAX_VIDEO_BYTES`.

## 0.6.0

### Minor Changes

- f775680: `createCmsConfig` now carries the site security policy by default: users are people only (a machine account cannot read or change even its own user), Payload's Postgres schema push is off, and telemetry is off. Opt out with `usersArePeopleOnly: false`, `schemaPush: true` or `telemetry: true`. `createUsersCollection` takes `peopleOnly` (off by default there). New `closeFirstAdminDoor` for a site's `proxy.ts` answers 404 for the first-admin paths. New `@pebbletech/cms/testing` entry: `requireLocalDatabaseServer`, `requireLocalUrl`, `isLocalHost`, a fake R2 (`startFakeR2`, `fakeR2Client`) and `createRestClient`, which takes the site's Payload route handlers as arguments.

## 0.5.3

### Patch Changes

- f2e8b44: `@pebbletech/cms/site` now re-exports `@pebbletech/cms-site` (same names, same behaviour). Sites should import `@pebbletech/cms-site`, which has no peers.
- Updated dependencies [f2e8b44]
  - @pebbletech/cms-site@0.1.0

## 0.5.2

### Patch Changes

- 6f71236: On Vercel, Payload's logs are JSON lines and errors go to stderr, so Vercel shows them as errors. Pass `logger` to `createCmsConfig` to use your own.

## 0.5.1

### Patch Changes

- ba151a6: A storage collection's server-side upload is stored in R2 before the collection's own afterChange hooks run, so a purge or notice hook no longer sees a file that is not there yet.

## 0.5.0

### Minor Changes

- 85f2422: `createCmsConfig` takes an R2 endpoint: `storage.endpoint`, or `R2_ENDPOINT` when storage is read from the environment. The
  option wins over the variable, and both replace the default `https://<accountId>.r2.cloudflarestorage.com`; with neither
  set, nothing changes. The value must be a bare `https://host[:port]` origin and is refused with credentials, a path,
  a query or a fragment. `http://` is accepted only when `NODE_ENV` is `development` or `test`, for a local fake R2 such
  as MinIO. `accountId` stays required.

## 0.4.0

### Minor Changes

- 3a5937b: A failed cache purge is retried. The revalidate hooks try each batch up to 3 times (`attempts`) with exponential
  backoff and jitter, only for a network error, a timeout, a 5xx or a 429; any other 4xx fails at once. Each try is signed
  afresh and a batch already accepted is not resent. A purge that gives up is logged at error level with its tags,
  attempts and status, and passed to the new optional `onGiveUp`. `sendPurge` still tries once unless `attempts` is set,
  and now throws a `PurgeError`. The README also says to opt every collection a less-trusted caller can create in out of
  `storageCollections` with `clientUploads: false`.

## 0.3.0

### Minor Changes

- 4b53863: `storageCollections` entries may now be `{ slug, clientUploads: false }`. That collection still stores in R2 but is
  uploaded through the CMS only: the signing endpoint refuses it with 403 for every user, including a create-only API
  key, and the admin uploads through the server so the collection's own checks run. A plain slug behaves as before.
  An opted-out collection is stored in its own folder, `<slug>/`, so a new upload's key and URL include it and a server-side
  upload cannot overwrite a media object. Media and plain-slug collections keep their keys and URLs. Adding the option adds
  a `prefix` column to that collection, which needs a migration. `media` is refused as an opted-out entry.

## 0.2.0

### Minor Changes

- fdfd17e: `notifySlackOnCreate` takes an async message builder as well as a sync one, so a notice can look something up (such as
  a running count) before it formats. A throw or rejection while building is logged and never fails the create.

## 0.1.0

### Minor Changes

- 513ef25: First release: `createCmsConfig()` (Postgres on schema `cms`, R2 browser uploads capped at 10 MB by default, Lexical,
  locales, `declare: false` types, no start without `PAYLOAD_SECRET` outside development and test), users with admin,
  editor and preview-reader roles and the first-admin guard with `seedFirstAdmin`, the media collection,
  `withRevalidateHooks()` for signed purge, preview and live-preview links, access helpers (including `adminOrEditorOnly` and `submissionAccess` for create-only service keys), the Slack poster with the
  stamp notice preset, and `@pebbletech/cms/site` for the marketing app to verify purges and preview links.
