# @pebbletech/cms

The Payload CMS wiring every Pebble client site shares: the config, users and roles, media on R2, signed cache purge,
signed preview links, access helpers and a Slack notice for submissions. Collections, globals, migrations and the seed
stay in each client's `apps/cms`.

```sh
pnpm add @pebbletech/cms payload @payloadcms/db-postgres @payloadcms/storage-s3 @payloadcms/richtext-lexical
```

Node `>=24.22.3`. The Payload packages are peer dependencies, marked optional. The main entry imports no Next.js.

`apps/marketing` and `@site/content` should use [`@pebbletech/cms-site`](../cms-site/README.md) instead of
`@pebbletech/cms/site`: it has no peers, so the site's containment guards (`pebble-site-guard`) need no exemption for
it, and they refuse `@pebbletech/cms` outside `apps/cms`.

| Entry | For | Imports |
|---|---|---|
| `@pebbletech/cms` | `apps/cms` | Payload and its adapters |
| `@pebbletech/cms/site` | the same as `@pebbletech/cms-site`, kept for compatibility: verify a purge or preview link, cache tags | `@pebbletech/cms-site` (`node:crypto` only) |
| `@pebbletech/cms/testing` | `apps/cms` tests: local-server guards, a fake R2, a REST client | `node:` built-ins only |

## Config

```ts
// apps/cms/src/payload.config.ts
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCmsConfig } from '@pebbletech/cms';
import sharp from 'sharp';

import { Products } from './collections/Products';

const dirname = path.dirname(fileURLToPath(import.meta.url));

export default createCmsConfig({
  collections: [Products],
  locales: ['en', 'ms', 'zh'],
  importMapBaseDir: dirname,
  typesOutputFile: path.resolve(dirname, '../../../packages/content/src/payload-types.ts'),
  migrationDir: path.resolve(dirname, 'migrations'),
  sharp,
});
```

`createCmsConfig` returns Payload's `buildConfig` result with:

- Postgres on schema `cms` (`DATABASE_URL`, or `databaseUrl` and `pool`).
- R2 through `@payloadcms/storage-s3` with `clientUploads`: the browser gets a signed PUT URL and sends the file
  straight to R2. Settings come from `R2_BUCKET`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (or the
  `storage` option). With `MEDIA_BASE_URL` set, media URLs are built from it when read and never stored.
- The S3 endpoint is `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com` unless you set `R2_ENDPOINT` (or
  `storage.endpoint`, which wins and means no `R2_*` variable is read). It must be a bare origin, `https://host[:port]`:
  no credentials, path, query or fragment, or it throws. `http://host[:port]` is accepted only when `NODE_ENV` is
  `development` or `test`, for a local fake R2 such as MinIO. `R2_ACCOUNT_ID` stays required and only builds the default
  endpoint. The endpoint does not affect `MEDIA_BASE_URL`; media URLs never derive from either.
- An upload cap, `maxUploadBytes`, default 10 MB. Payload refuses to sign an upload URL for a larger file and signs
  `Content-Length` into the URL, so R2 refuses a different size. Uploads through the CMS itself are capped the same.
- Video in media, opt in: `mediaVideo: true` makes media accept `video/mp4` and `video/webm` besides the raster
  images, and nothing else (no SVG, no QuickTime, no AVI). Off by default, so media stays raster-only. Videos may be up
  to 20 MB (`mediaVideo: { maxBytes }` sets that); images, and every other upload collection, stay at `maxUploadBytes`.
  The per-type cap holds in a signed upload URL (the declared size, which is signed into the URL, is checked against the
  file's type) and in an upload through the CMS (checked on the type Payload detects from the file, not the one it
  claims). Payload has one global cap, so with video on that global cap is the larger of the two; the checks above are
  what keep the video cap off images. A video is stored as it is: it gets no resized copies.
  To adopt it, a site sets `mediaVideo: true` in `createCmsConfig`; nothing else changes. The media host must answer
  `Range` requests for a browser to seek: R2's custom domain and Cloudflare do (206 with `Content-Range`), and the one
  rule `pebble-infra site bootstrap` puts in front of the media host (`media-cache-<product>`) leaves ranges alone (a
  test pins that). Neither is proven by a test here, because no real cloud call is made: they are R2 and Cloudflare
  behaviour. Play a video with a plain `<video src>`; the bucket's CORS rule allows only the CMS to PUT, so a
  `crossorigin` video would need a GET rule for the site's origin.
- A byte cap for one storage collection: `storageCollections: [{ slug: 'documents', maxBytes: 100 * 1024 * 1024 }]`. That
  collection takes files up to `maxBytes` of any type its `upload.mimeTypes` lists (such as PDFs); every other upload
  collection, and media images, keep `maxUploadBytes`. It holds in a signed upload URL (the declared size) and in an
  upload through the CMS (the bytes that arrived), the same way as the video cap. Payload's own global limits take the
  largest cap, so the per-collection check is what refuses. `maxBytes` must be a positive whole number or `createCmsConfig`
  throws; media cannot take one (use `maxUploadBytes` and `mediaVideo`); it may be combined with `clientUploads: false`.
  A plain slug is unchanged. It does not add a type: the collection's `mimeTypes` still decide what is accepted.
  Vercel refuses request bodies over 4.5 MB, so a cap above 4.5 MB needs signed uploads: `clientUploads: false` with a
  bigger cap is unreachable from a browser on Vercel.
- Signed uploads only for the collection's `upload.mimeTypes`. Payload itself checks that list only for uploads through
  the CMS, so this package wraps the signing endpoint to check it for browser uploads too. That check reads the type and
  size the browser declares, not the file: the bytes go to R2 without passing through the CMS. R2 holds the PUT to the
  signed length, and Payload checks the file when the browser then creates the document: it reads the object back, holds
  its real type to the collection's list and applies the cap for that type. That cap check uses the size the create
  request declares, not a size read from the stored object. A file that fails there is refused, but it is already in the
  public bucket and the refusal does not delete it (a test pins this): a PNG declared as `video/mp4`, or an SVG, sits in
  the bucket, and so does a file whose document is never created. Each such file can be as large as the cap signed for
  its declared type: with the defaults, 20 MB for a video when `mediaVideo` is on and 10 MB otherwise (a larger
  `mediaVideo.maxBytes` or `maxUploadBytes` raises that). Signing for media is staff-only; another collection in
  `storageCollections` signs under its own create access, which may be wider (an API key that can only create). Nothing in
  this package removes these files and it sets no bucket lifecycle rule; a rule that expires objects by age would also
  expire files in use. An operator who wants them gone lists the bucket and deletes only the keys that no document in any
  upload collection names: other upload collections store their files in the same bucket, so a comparison with media
  alone would delete their live files. Skip objects younger than 24 hours: an object is in the bucket before its
  document exists, so a recent one may still be about to be used.
- The key of a signed upload is Payload's: `<uuid>/<filename>`, a new uuid v4 for every sign, so a re-upload never reuses a
  key, and a name that clashes with a live document is signed as `<name>-1`. A test pins this (`media-video.postgres.test.ts`).
- `typescript.autoGenerate: false`. Outside production Payload otherwise spawns `payload generate:types` on every
  start, and in a test, a script or a directory without the config that process never exits. Run
  `payload generate:types` yourself, under a timeout (`timeout 120 pnpm payload generate:types`).
- The Lexical editor (`editor` overrides it), localization over `locales` (default `['en']`, the first is the default,
  with fallback), `typescript.declare: false`.
- The site policy, on unless you opt out (see Site policy below): people-only users, no schema push, no telemetry.
- `users` and `media` before the client's collections; `serverURL` and `csrf` from `CMS_URL` when set.

It refuses to start:

| When | Outside `NODE_ENV=development` or `test` | In development or test |
|---|---|---|
| `PAYLOAD_SECRET` unset | throws | a random secret for this process |
| `PAYLOAD_SECRET` shorter than 32 characters or a known template placeholder | throws | throws |
| any `R2_*` setting missing | throws, naming them | media on local disk |

There is no fallback secret. `next build` runs with `NODE_ENV=production` and loads the config, so a CI build that has
no real secrets sets throwaway values, such as `PAYLOAD_SECRET=$(openssl rand -hex 32)`.

On Vercel (`VERCEL` is set), Payload logs JSON lines, with errors (level 50 and up) on stderr and the rest on stdout, so Vercel shows them as errors. Payload still logs some errors, such as `ValidationError` and `NotFound`, at info by its own `loggingLevels`, which a site can change in its config. Everywhere else, including `pnpm dev` and CLI commands such as `payload migrate`, Payload keeps its own logger. Pass `logger` to `createCmsConfig` (the same value as Payload's `logger`) to replace ours.

## Site policy

`createCmsConfig` makes three security choices every site wants, so a site does not patch them on in a plugin:

| Option | Default | What it does | Opt out |
|---|---|---|---|
| `usersArePeopleOnly` | `true` | An admin reads and changes every user, an editor only themselves, a machine account (preview reader, service role) nobody, not even itself. Without it every signed-in user reads and updates their own user, so a leaked key could rotate itself. API-key login still works: Payload finds the user with `overrideAccess`. | `false` |
| `schemaPush` | `false` | Payload's Postgres adapter pushes the collections straight into the database outside production. Off, migrations are the only way the schema changes, in every stage. A test database with no migrations sets `true`. | `true` |
| `telemetry` | `false` | Payload's anonymous usage telemetry. | `true` |

`createUsersCollection({ peopleOnly: true })` is the same rule for a hand-built users collection; it is off by default there.

The legacy `media.prefix` column is not part of this: it depends on each site's migration history, so a site that has it
keeps its own plugin.

## Users and roles

| Role | Admin panel | API key | Can |
|---|---|---|---|
| `admin` | yes | no | everything, including users and roles |
| `editor` | yes | no | content and media; sees and edits only their own user, never a role |
| `preview-reader` | no | yes | read drafts, for the marketing app's preview (`CMS_PREVIEW_API_KEY`) |
| `serviceRoles` you add, such as `stamp-submitter` | no | yes | what your collections' access gives the role |

Only the preview reader and service roles can hold an API key; saving an admin or editor with one fails.

Access helpers: `anyone`, `isAdmin`, `isStaff` (admin or editor), `allowRoles(...roles)`, `publishedOrPreview` (staff
and the preview reader read everything, everyone else only `_status: published`), `adminOnlyField`, `hasRole(user, ...roles)`.

A collection only staff may read, such as form submissions, takes `adminOrEditorOnly` (the same as `isStaff`) for
`read`. A collection a service key fills takes `submissionAccess('stamp-submitter')`: that role may only create, and
admins and editors read, update and delete. Nobody else reads it, over REST or GraphQL. Name the role in
`serviceRoles` and give the key's user that role.

### First admin

`/admin/create-first-user` would let whoever reaches a fresh database first become admin. `firstAdminGuard`, on the
users collection, refuses every user create while the collection is empty (403), unless the create carries the seed
context, which only server code can set. The release job runs the seed:

```ts
// apps/cms/src/seed.ts, run with `payload run src/seed.ts`
import { seedFirstAdmin } from '@pebbletech/cms';
import { getPayload } from 'payload';

import config from './payload.config';

const payload = await getPayload({ config });
const { created } = await seedFirstAdmin(payload); // FIRST_ADMIN_EMAIL, FIRST_ADMIN_PASSWORD (12+), only when users is empty
payload.logger.info(created ? 'first admin created' : 'users exist; seed skipped');
process.exit(0);
```

Close the door at the edge too, in `apps/cms/src/proxy.ts`. `closeFirstAdminDoor` answers 404 for
`/admin/create-first-user` and `/api/users/first-register` in any spelling (percent-encoded, upper case, `;params`, `..`,
doubled or trailing slashes) and returns `undefined` for everything else. It imports nothing from Next. Next reads
`config` statically, so the site writes it out:

```ts
import { closeFirstAdminDoor } from '@pebbletech/cms';
import { NextResponse, type NextRequest } from 'next/server';

export const proxy = (request: NextRequest) => closeFirstAdminDoor(request) ?? NextResponse.next();

// Every path: a narrower matcher is matched before any decoding, so `/ADMIN/...` would skip the proxy.
export const config = { matcher: '/(.*)' };
```

## Purge on publish

```ts
import { withRevalidateHooks, withGlobalRevalidateHooks } from '@pebbletech/cms';

export const Pages = withRevalidateHooks({ slug: 'pages', versions: { drafts: true }, fields: [/* … */] });
export const SiteSettings = withGlobalRevalidateHooks({ slug: 'site-settings', fields: [/* … */] });
```

After a change that publishes or unpublishes (any change when drafts are off) and after a delete, the hook posts a
signed purge to `${MARKETING_URL}/api/revalidate` with `REVALIDATE_SECRET`, and `x-vercel-protection-bypass` set to
`VERCEL_PROTECTION_BYPASS_MARKETING`. A draft save or autosave sends nothing. Default tags: `collection:<slug>`,
`doc:<slug>:<id>` and `doc:<slug>:<slug field>` for the new and previous version; a global sends `global:<slug>` and
`site`. A tag the receiver would refuse (empty, or over 256 characters, as a long slug makes) is left out and the rest
still purge. A failed purge does not fail the save (see Retries). In development and test with nothing configured it is
skipped.

### After the commit

Every hook Payload has for a change or a delete runs before it commits the transaction (3.94.2: `afterChange`,
`afterDelete` and `afterOperation`, then `commitTransaction`), and it has none that runs after. A purge sent from a hook
can therefore reach the site a moment too early: a page made in that moment reads the old text and keeps it until the
next purge. Payload answers a request only after the commit, so give `createCmsConfig` Next.js's `after` and the purges
wait for the response:

```ts
// apps/cms/src/payload.config.ts
import { after } from 'next/server';

export default createCmsConfig({ afterResponse: after /* … */ });
```

It covers every collection and global of the config: publish, unpublish, delete, bulk edits and bulk deletes. On Vercel
the function stays alive until the purge is done, the save no longer waits for the site, and a purge that gives up is
logged and passed to `onGiveUp` the same way. `after` is best effort: a function that dies in that moment takes the
purge with it. Outside a request (`payload run`, a migration, a test) `after` throws and
the purge is sent from the hook, before the commit, as it is without `afterResponse`; nothing else is sure to run before
such a process ends. A page the site was already making when the purge arrived can still be stored with the old text. For
both, the site's own expiry is the limit.

Wire format:

| Part | Value |
|---|---|
| Body | `{"tags":["…"],"ts":<unix seconds>}`, sent as the exact bytes signed |
| `x-pb-timestamp` | the same `ts` |
| `x-pb-signature` | HMAC-SHA256 hex over `${ts}.${rawBody}` |

The marketing route verifies it with `verifyPurgeRequest`, which refuses (401) a timestamp more than 5 minutes from
its clock either way, a signature that does not match (constant-time compare), and a body whose `ts` is not the signed
one; 400 for a body without a non-empty list of tags; 500 when the secret is unset.

```ts
// apps/marketing/src/routes/api.revalidate.ts
import { verifyPurgeRequest } from '@pebbletech/cms/site';

POST: async ({ request }) => {
  const result = await verifyPurgeRequest(request, { secret: process.env.REVALIDATE_SECRET });
  if (!result.ok) return new Response(result.reason, { status: result.status });
  await invalidateByTag(result.tags);
  return Response.json({ revalidated: true, tags: result.tags });
};
```

### Retries

A lost purge leaves a page stale under its long cache until the next publish, so the hooks retry. Each batch of tags
gets up to 3 tries (`attempts`). A network error, a timeout, a 5xx or a 429 is tried again after a backoff of `250 ms`
doubling to at most `2 s` (`baseDelayMs`, `maxDelayMs`), randomised between half and all of it. Any other 4xx (a bad
signature, a refused body) will not heal, so it fails at once. Every try is signed afresh, so its timestamp is inside
the receiver's 5 minute window, and a batch the site accepted is never sent again. The receiver treats a purge as
idempotent, so a retry after a lost answer only purges twice.

The retries run where the purge is sent: after the response with `afterResponse`, for which the host keeps the function
alive, else inside the hook, which Payload awaits. In the hook the save waits when the site is failing: at worst
`attempts` requests of `timeoutMs` (10 s) plus the delays; lower `timeoutMs` to shorten that. The hook never throws.

A purge that gives up is logged at error level as `cache purge failed` with `tags`, `attempts` and `status`, and passed
to `onGiveUp`, which can raise an alert. The tags are the ones not purged: the failed batch and any after it.

```ts
withRevalidateHooks(Pages, {
  attempts: 4,
  onGiveUp: ({ tags, attempts, error }) => notifyOps(`purge gave up after ${attempts}: ${tags.join(', ')}`),
});
```

`sendPurge(tags, target)` is exported and tries once unless `attempts` is set; it throws a `PurgeError` (`tags`,
`attempts`, `status`) when a batch gives up.

`collectionTag`, `docTag`, `globalTag` and `SITE_CACHE_TAG` are in `@pebbletech/cms/site` for the site's cache tags.

## Preview links

```ts
import { livePreviewLink, previewLink } from '@pebbletech/cms';

const path = (doc) => (doc.slug ? `/${doc.slug}` : null);
admin: { preview: previewLink({ path }), livePreview: { url: livePreviewLink({ path }) } }
```

Both give `${MARKETING_URL}/preview?path=<path>&exp=<unix seconds>&sig=<HMAC-SHA256 hex over ${path}.${exp}>` with
`PREVIEW_SECRET`, valid for an hour, or no link when either is unset. Only a site-relative path (one leading `/`) can
be signed. The site checks it with `verifyPreview(request.url, { secret: process.env.PREVIEW_SECRET })`, then reads
drafts with the preview reader's key. Previews stay behind Vercel Authentication: the link carries no bypass secret.

## Slack

```ts
import { formatStampNotice, notifySlackOnCreate } from '@pebbletech/cms';

hooks: {
  afterChange: [
    notifySlackOnCreate((doc) =>
      formatStampNotice({ stampUrl, note: doc.note, count, createdAt: doc.createdAt, albumUrl, removeUrl, stage })
    ),
  ],
}
```

`postToSlack(message)` posts text or Block Kit to `SLACK_WEBHOOK_URL`, sends nothing when it is unset (staging may post
nowhere), and refuses a URL that is not `https://hooks.slack.com/`. `notifySlackOnCreate` runs it on create only and
logs a failure instead of failing the create. Its message builder may be async, for a lookup such as a running count
before formatting; a throw or rejection is logged the same way. `formatStampNotice` is the stamp preset: one section that reads like a
postcard arriving, with the stamp image, the sender's note quoted (escaped, so it cannot make links or mentions),
`Stamp #N`, the time in Malaysia (`Asia/Kuala_Lumpur`), a link to the album and a small "remove" link to the stamp in
the admin. Any stage but `prod` is tagged, such as `[staging]`. An optional `details` object (`name`, `company`, `email`, `phone`,
`business`, `stuck`, `tried`, `links`) adds a labelled line for each field present, in the same block. Every visitor
field is made inert: `&`, `<` and `>` are escaped, so `<!channel>`, `<@U…>` and `<url|text>` stay text, and `@channel`,
`@here` and `@everyone` get a zero-width space. The note is cut at 500 characters, each detail at 300, and the whole
section at Slack's 3000.

## Media

`media` holds raster images only (AVIF, GIF, JPEG, PNG, WebP; no SVG, which can carry script) with required alt text.
Anyone reads; admins and editors upload, edit and delete. Other upload collections that store in R2 go in
`storageCollections`.

A slug there gets signed browser uploads like media: the browser PUTs the file straight to R2, so the collection's
server-side checks (hooks, file validation) never see it, and any user who may create in the collection can get a
signed URL, including a create-only API key. Only the MIME types the collection lists are signed. A collection whose
files must pass its own checks opts out with an object entry:

```ts
createCmsConfig({
  storageCollections: ['gallery', { slug: 'stamps', clientUploads: false }],
});
```

`stamps` is stored in R2 but uploaded through the CMS only. The signing endpoint answers 403 for it to every user, and
the admin sends its files to the server instead of R2. The upload is stored before the collection's own `afterChange`
hooks run, so a purge or notice hook there finds the file already in R2. Because the file is stored first, a hook that
throws after it leaves the stored file in place while the document save rolls back, and a replacement under the same
filename overwrites the old object. Write a hook that can fail so it does not throw; `withRevalidateHooks` and
`notifySlackOnCreate` log their failures and never throw.

An opted-out collection also gets its own folder in the bucket, named by its slug: its files are stored at
`stamps/<filename>`, their URLs under `MEDIA_BASE_URL` include `/stamps/`, and a `prefix` set on a document stays
beneath it. A server-side upload replaces whatever object is at its key, so without the folder a create-only key could
upload a file named like a media file and overwrite it. `media` cannot opt out. Media and the plain-slug collections
keep the bucket root, where their existing files are, so their keys and URLs do not change; a plain-slug collection
that a create-only key can write to shares that root with media, so opt it out (a new folder) when that matters.

Opt out every collection where a less-trusted caller can create (a create-only API key, a public form) with
`{ slug, clientUploads: false }`. The root overwrite works both ways: a creator in a listed collection can set a
`prefix` such as `stamps` and overwrite an opted-out collection's object too. Keep a collection listed only when its
creators can already edit media.

## Staff upload names

`hashStaffUploadNames({ skipRoles })` returns a `beforeOperation` hook for an upload collection. A new file's stored
name becomes `<readable base>-<first 8 hex of the sha256 of its bytes>.<ext>`, so `Summer Cover.PNG` is stored as
`summer-cover-1a2b3c4d.png`. Without it, deleting `cover.webp` and uploading a different `cover.png` reuses the key
`cover.webp`, and browsers and the CDN keep showing the old picture at that URL.

```ts
import { hashStaffUploadNames } from '@pebbletech/cms';

export const Photos: CollectionConfig = {
  slug: 'photos',
  hooks: { beforeOperation: [hashStaffUploadNames({ skipRoles: ['importer'] })] },
  upload: {},
  fields: [],
};

// The files must go through the CMS for the hook to see them, so the collection opts out of signed browser uploads.
createCmsConfig({ collections: [Photos], storageCollections: [{ slug: 'photos', clientUploads: false }] });
```

The readable base is the name without its extension, accents stripped, lowercased, other characters turned into `-`,
at most 60 characters, and `photo` when nothing is left. The extension is kept only when it is `.` and 1 to 5 lowercase
letters or digits, so the name never carries a path. Only a new file is renamed: a save with no file, a temp file (no
bytes in memory) and an upload by a role in `skipRoles` keep their name. Payload then applies its own extension
conversion and `-1` clash rule after the hook. `readableBase` and `hashedStaffName` are exported for tests and scripts.

The hook runs only for a file that goes through the CMS. A collection in `storageCollections` gets signed browser
uploads by default: the browser PUTs the file straight to R2 and the hook never sees it, so its name is not hashed. List
a collection that uses this hook as `{ slug: 'photos', clientUploads: false }` (see Media), as above.

Do not add the hook to a collection whose importer already names files `<slug>-<sha8>` unless the importer's role is in
`skipRoles`: a second hash would change every key it set.

### Hash the stored bytes: `hashStoredUploadNames`

`hashStaffUploadNames` hashes the bytes the browser sent. Payload changes them afterwards: a crop or resize from the
admin's image editor, the collection's `resizeOptions` and `formatOptions`, and every `imageSizes` file. Two crops of
one original so share a name, and a deleted-then-recropped upload reuses a key with different bytes, the cache problem
the hash is for.

`hashStoredUploadNames({ skipRoles })` is a `beforeChange` hook, which runs after Payload processed the file and before
the storage plugin uploads it. It names the file `<readable base of the sent name>-<sha8 of the stored bytes>.<ext>`,
with the extension Payload settled on (`.webp` after a `formatOptions` conversion), and names each generated size
from the main file's final name (`cover-1a2b3c4d-thumb.png`, after its `imageSizes` name), so two documents never share a size key. The format is the one above, so an upload that is not cropped or
converted keeps the name `hashStaffUploadNames` gave it. `filename` is unique, so the same stored bytes uploaded for a
second document are stored as `<name>-1`. A re-crop that hands the stored name back (an update whose file name is the stored name)
(`cover-1a2b3c4d.png`) drops that hash before adding the new one, so the name never grows. An `imageSizes` name that
starts with digits (`'2'`, `'1-thumb'`), or two names that reduce to one (`card_sm`, `card-sm`), throws on the first upload,
because their keys would collide.

```ts
export const Photos: CollectionConfig = {
  slug: 'photos',
  hooks: { beforeChange: [hashStoredUploadNames({ skipRoles: ['importer'] })] }, // replaces the beforeOperation hook
  upload: { formatOptions: { format: 'webp' } },
  fields: [],
};
```

Use it instead of `hashStaffUploadNames`, not with it. The same rules hold: the collection is `clientUploads: false`, a
temp file and a skipped role keep their name. It also needs the storage plugin's default of no local files
(`disableLocalStorage`), because Payload writes local files under its own name before the hook runs. To adopt, swap the
hook in the collection config; no stored key changes for a file that is not cropped or converted.

A site that carries its own copy (bfa-web's `Photos.ts` has `readableBase`, `hashedStaffName` and `hashStaffUpload`)
deletes it and imports `hashStaffUploadNames`. The format is the same, so a new upload gets the same stored key as
before and no migration is needed.

## Testing

`@pebbletech/cms/testing` is for a site's `apps/cms` tests. It imports no Payload, no Next and no site config.

```ts
import {
  createRestClient,
  fakeR2Client,
  requireLocalDatabaseServer,
  requireLocalUrl,
  startFakeR2,
} from '@pebbletech/cms/testing';
```

- `requireLocalDatabaseServer(url, env?)` throws unless a `postgresql://` URL reaches a Postgres on this machine: one
  host, localhost or a local socket folder, only harmless parameters, no literal `#`, and no `PGHOSTADDR`, `PGSERVICE` or `PGSERVICEFILE`
  in `env` that would send libpq elsewhere. Call it with `PG_ADMIN_URL` in a global setup that creates and drops
  databases. `requireLocalUrl(label, url)` does the same for a CMS URL a test signs in to or uploads to. Neither puts the
  value in the message, because it may hold a password.
- `startFakeR2({ port?, bucket? })` is an in-memory R2 at the S3 boundary: it keeps each PUT, with its Content-Type, by its path-style key,
  serves GET and HEAD of a kept object (with the Content-Type it was PUT with, `application/octet-stream` if none), answers S3's 404 otherwise and forgets on DELETE. Point `R2_ENDPOINT` at
  `http://127.0.0.1:<port>` (the default port is `FAKE_R2_PORT` or 45391). Start it in a global setup and ask it from a
  test with `fakeR2Client({ port?, bucket? })`, where `bucket` must be the bucket the CMS uploads to (default
  `test-bucket`; the fake serves any bucket named in the path): `has(key)`, `get(key)`, `keys(prefix)` and `failDeletes(on, only?)`, which makes
  deletes answer 500, such as a thumbnail's.
  The fake is faithful for the requests the CMS and its S3 client make: path-style PUT, GET, HEAD and DELETE of a key,
  S3's 404 NoSuchKey, `If-None-Match: *` on PUT, and keys with dots or percent-encoding taken literally. It is not an
  S3: no listing API, multipart, ranges, ACLs or signature checks, and it never refuses a request for its credentials.
  Do not widen it for a case the CMS does not send; a test that needs more uses a real S3-compatible server.
- `createRestClient({ handlers, origin? })` calls the CMS REST API the way a browser does, through Payload's own Next
  route handlers. The site passes its handlers, so the package never imports `@payload-config`:

```ts
import config from '@payload-config';
import { REST_DELETE, REST_GET, REST_PATCH, REST_POST } from '@payloadcms/next/routes';
import { createRestClient } from '@pebbletech/cms/testing';

export const rest = createRestClient({
  handlers: { GET: REST_GET(config), POST: REST_POST(config), PATCH: REST_PATCH(config), DELETE: REST_DELETE(config) },
});
const headers = await rest.signIn('admin@example.com', password);
const res = await rest.get('/api/pages?depth=1', headers); // also post, patch, delete, postForm
```
