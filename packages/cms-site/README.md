# @pebbletech/cms-site

What a Pebble client site (`apps/marketing`, `@site/content`) needs from the CMS wire: no Payload, no Next.js, no
database. Its signing code imports `node:crypto` and nothing else, so the site's containment checks need no exemption for
it. It keeps the site's pages stored on Vercel ([Stored pages](#stored-pages)). It also ships the repository guards every site runs, so they stop being copied between sites.

```sh
pnpm add @pebbletech/cms-site
```

Node `>=22.14`. The package has one dependency, `yaml`, which only the `containment` guard reads, and two optional peers,
`@tanstack/react-start` and `@vercel/functions`, which only `/server` loads.

| Part | For |
|---|---|
| `@pebbletech/cms-site` | verify a purge or preview link, sign and build them, cache tags |
| `@pebbletech/cms-site/vite` | `siteContainment()`, the Vite plugin that fails the build on Next.js, Payload or `@pebbletech/cms` |
| `@pebbletech/cms-site/stored-pages` | the list of stored pages and a page's headers; imports nothing, so the Nitro config and the browser load it |
| `@pebbletech/cms-site/nitro` | `withStoredPages()`, the site's Nitro config with its stored pages |
| `@pebbletech/cms-site/server` | what a request, a purge and a link click do, for TanStack Start on Vercel |
| `@pebbletech/cms-site/testing` | the built site behind a stand-in for Vercel, and the checks every site needs |
| `pebble-site-guard` (bin) | the repository guards below, run in the site's own repository |

`@pebbletech/cms/site` re-exports `@pebbletech/cms-site`, with the same names and behaviour, so a site can move over
whenever it likes. A site that runs the guards must move: `@pebbletech/cms` is refused outside `apps/cms`, its `/site`
entry included.

## Signing

`signPurge`, `verifyPurge`, `verifyPurgeRequest`, `signPreview`, `buildPreviewUrl`, `verifyPreview` and the tag
helpers (`collectionTag`, `docTag`, `globalTag`, `SITE_CACHE_TAG`), as documented in
[`@pebbletech/cms`](../cms/README.md). Both ends of a wire import the same code.

## Stored pages

Vercel keeps one durable copy of each listed page (Incremental Static Regeneration), so a visitor almost never waits for
the CMS, a publish refreshes the copies, and they stay when the CMS is down. A site supplies three things: the pages, the
one address that is indexed, and each page's tags.

```ts
// apps/marketing/src/stored-pages.ts: imports nothing of the app, because nitro.config.ts loads it
import { defineStoredPages } from '@pebbletech/cms-site/stored-pages';

export const storedPages = defineStoredPages({
  origin: 'https://www.example.com',
  pages: ['/', '/posts/:slug', '/sitemap.xml'],
});
```

```ts
// apps/marketing/nitro.config.ts
export default defineNitroConfig(
  withStoredPages(storedPages, { preset: 'vercel', vercel: { config: { runtime: 'nodejs24.x' } } })
);
```

```ts
// apps/marketing/src/start.ts: the first request middleware
const site = createMiddleware({ type: 'request' }).server(({ request, next }) =>
  answerRequest(storedPages, request, async () => (await next()).response)
);
export const startInstance = createStart(() => ({ requestMiddleware: [site] }));
```

```ts
// apps/marketing/src/routes/api.revalidate.ts
server: { handlers: { POST: ({ request }) => answerPurge(request) } },
```

```tsx
// Each page route, and the root route with the tags of what every page shows
headers: ({ matches }) => storedPageHeaders(matches, [SITE_CACHE_TAG, collectionTag('posts')]),
```

The site's own redirects go inside `answerRequest`'s callback. A handler that is not a page (`/sitemap.xml`) sets
`Vercel-Cache-Tag` itself, once it has everything.

What holds, and what a site must do for it:

- **Only listed pages are stored.** `defineStoredPages` throws on a page that could take in `/preview`, `/api`,
  `/_serverFn`, `/ingest` or `/robots.txt` (`/:slug` could), and `withStoredPages` on a route rule that stores anything
  itself. Inside an ISR function every other path gets a 503 before the site runs, so a crafted address cannot store a
  draft.
- **An incomplete page is not stored.** A loader returns `degraded: true` when it goes on without something it could not
  read, and `degraded: false` when it has everything. A page whose loaders say neither is not stored: every visitor gets a
  503 with the page in it, which the checks below show at once.
- **`noindex` is decided by host, in front of the functions.** One copy serves every host, so a stored page must not name
  the host that asked: build canonical links and the sitemap from `storedPages.origin`. Every host but that one gets
  `X-Robots-Tag: noindex, nofollow`. A deployment whose `MARKETING_URL` is unset or a Pebble host says it on every answer
  as well. A listed page that says `noindex` on the real site, in a header or in its HTML, is not stored.
- **A stored page may not depend on the request.** One copy serves every query string, and the function does not see it.
  Anything that reads the query, a cookie or a header belongs in the browser.
- **A 404 is stored, and every purge deletes it**, so a page published later is there on the next request. Pages that exist
  are marked stale: the next visitor gets the old copy at once, the one after gets the new page.
- **A copy lives for a day at most before it is made again**, in the background, should a purge get lost.

For a stored page the deploy ships one marked copy of the server function and links the others to it. The toolkit's
`site-deploy-production.yml` takes such links from `@pebbletech/infra@0.15.0` on and refuses them before, **after** it has
deployed the CMS: move the site's workflow pins first, or in the same pull request.

`cacheServerFn(tags)` keeps the data of a link click on the CDN, best effort. Call it last in each public read, and never
in one that can return a draft.

### The checks

```ts
import { buildSite, startOutput, checkNoindexByHost /* … */ } from '@pebbletech/cms-site/testing';

const built = buildSite(marketingDirectory, { VITE_POSTHOG_KEY: '' }); // vite build, a few seconds
const site = startOutput(built.out); // CMS_URL, MARKETING_URL and the secrets come from process.env

await checkNoindexByHost(site, storedPages, ['/', '/posts/first']);
```

| Check | Fails when |
|---|---|
| `checkOnlyListedPagesAreStored` | another path is ISR, a function does not mark its requests, or the host route is not first |
| `checkNoindexByHost` | a page is not stored, is `noindex` on the real host or indexable on another, or names the host that asked |
| `checkIncompleteIsNotStored` | a page made while the CMS fails is stored, or the old copy is lost |
| `checkDraftIsNeverStored` | a signed preview is stored, or a crafted address shows it |
| `checkNotFoundClearsOnPublish` | an address stays a 404 after its page is published |

They run the built site behind a stand-in that follows Vercel's docs and does the worst where those are silent. Whether a
purge reaches the copies on Vercel itself only a deployment shows: publish on staging and look for `x-vercel-cache: STALE`,
then `HIT` with the new text.

## The rule

Next.js and Payload live only in the CMS app (`apps/cms`). `@pebbletech/cms` is part of that: it builds the Payload
config. Nothing else of the site may install, resolve, bundle or deploy any of them. Three guards hold it, each on a
different thing, so one cannot be bypassed through another:

1. **What the build resolves**: the Vite plugin.
2. **What pnpm installs**: `pebble-site-guard containment`.
3. **What gets deployed**: `pebble-site-guard output`.

### `pebble-site-guard`

Every command runs against the **consumer's** repository, in the current directory (or the root you name), and never
against this package's folder.

```sh
pnpm exec pebble-site-guard containment [root] [--cms-dir apps/cms]
```

Reads `pnpm-lock.yaml` (the closure of every importer but the CMS app, through links, aliases, catalogs, overrides,
`packageExtensions` and a pnpmfile) and every `package.json` outside the CMS app. Refuses `next`, `payload`,
`@payloadcms/*`, `@pebbletech/cms` and `@site/cms` as a dependency of any kind, bundled, aliased, overridden or in an
`imports` target; a path into the CMS app; and anything that does not come from the registry (`file:`, `link:`, git,
tarball URL). `@pebbletech/cms-site` is allowed: it needs none of them, so there is no exemption to maintain.

```sh
pnpm exec pebble-site-guard output [dir]     # default .vercel/output
```

Refuses a `node_modules/{next,payload,@payloadcms}` in a build's output and any import, `import()` or `require` call
left in it that names one of them. It parses with Vite's `parseAst` from the site's own install, so run it where Vite
is installed (after `vite build`).

This one is a **best-effort scan**, not a proof: it recognises the loads written as literals in the output (a static
import or export, `import('x')`, `require('x')`, and a call through `createRequire`, including a namespace member or a
local alias of it). A computed specifier, or a `createRequire` result stored and returned through another function, is
not recognised, and no static scan could recognise every such indirection. Flagging every `createRequire` would refuse
legitimate uses in bundled dependencies. The Vite plugin (what gets bundled) and `containment` (what gets installed)
are what close that gap; `output` is the last check on what is shipped.

```sh
pnpm exec pebble-site-guard migrations --dialect payload-up|drizzle-sql [--dir <folder>] <base-sha>
```

Expand and contract: a migration a pull request adds or changes must not drop or tighten what the release still
serving traffic uses (`DROP TABLE`, `DROP COLUMN`, renames, a column type change, `SET NOT NULL`, `NOT NULL` without a
default, a unique index on an existing table) unless the file carries `-- contract: <why it is safe>`. The **dialect
is required** because it says where the SQL is, and reading the wrong place would pass a destructive migration:

| `--dialect` | Reads | Default `--dir` |
|---|---|---|
| `payload-up` | the `up()` function of Payload's TypeScript migrations (`*.ts`, not `index.ts`); `down()` always drops | `apps/cms/src/migrations` |
| `drizzle-sql` | the whole of drizzle-kit's `*.sql` files | none: `--dir` is required |

The base must be in the clone (`fetch-depth: 0`): an unavailable base fails the guard instead of reading as "no
migrations changed".

```sh
PG_ADMIN_URL=postgresql://… pnpm exec pebble-site-guard cms-migrations [--cms-dir apps/cms] [base-sha]
```

The CMS app's collections and its committed migrations agree, and the PR's migrations apply on top of main's, on a
throwaway database it creates and drops. Needs `psql`, `openssl` and `pnpm` on the PATH. Migrations main already has
must not change. The site's `payload.config.ts` must pass `process.env.CMS_MIGRATION_DIR` (when set) as `migrationDir`, which
is how the check points Payload at main's copy of the migrations.

```sh
pnpm exec pebble-site-guard tests-guard <base-sha> [label...]
```

A pull request must not delete a test file or lower the number of assertions in a changed or deleted test or test
helper, unless a label `tests-reduced` is passed. Fails on an unavailable base, and on a test renamed to a name its
runner does not collect.

Exit status: `0` clean, `1` refused, `2` bad usage.

### The Vite plugin

```ts
// apps/marketing/vite.config.ts
import { siteContainment } from '@pebbletech/cms-site/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    // First, so it sees what the other plugins resolve. `root` is the workspace root: the folder with pnpm-workspace.yaml.
    siteContainment({ root: fileURLToPath(new URL('../..', import.meta.url)) }),
    // ...
  ],
});
```

`root` is required and is never guessed: the plugin throws when `<root>/apps/cms` (or `cmsDir`) does not exist, so a
wrong root cannot leave the CMS app unguarded. It takes the real path of every module the bundler resolves or loads, in
every environment and in dev and build, and fails on a file of `next`, `payload` or `@payloadcms/*`, a file under the
CMS app, or any file of `@pebbletech/cms`. Real paths see through relative paths, aliases, symlinks and hoisting. It
imports nothing, Vite's types included.

## Tests

The hostile cases (every way the guards promise to refuse) run in this repository against a fixture workspace
(`test-fixtures/workspace`), so a site no longer carries them. A site keeps its own build, output and route checks.
