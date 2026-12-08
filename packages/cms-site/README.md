# @pebbletech/cms-site

What a Pebble client site (`apps/marketing`, `@site/content`) needs from the CMS wire, with **no peer dependencies**:
no Payload, no Next.js, no database. Its code imports `node:crypto` and nothing else, so the site's containment checks
need no exemption for it. It also ships the repository guards every site runs, so they stop being copied between sites.

```sh
pnpm add @pebbletech/cms-site
```

Node `>=22.14`. The package has one dependency, `yaml`, which only the `containment` guard reads.

| Part | For |
|---|---|
| `@pebbletech/cms-site` | verify a purge or preview link, sign and build them, cache tags |
| `@pebbletech/cms-site/vite` | `siteContainment()`, the Vite plugin that fails the build on Next.js, Payload or `@pebbletech/cms` |
| `pebble-site-guard` (bin) | the repository guards below, run in the site's own repository |

`@pebbletech/cms/site` re-exports `@pebbletech/cms-site`, with the same names and behaviour, so a site can move over
whenever it likes. A site that runs the guards must move: `@pebbletech/cms` is refused outside `apps/cms`, its `/site`
entry included.

## Signing

`signPurge`, `verifyPurge`, `verifyPurgeRequest`, `signPreview`, `buildPreviewUrl`, `verifyPreview` and the tag
helpers (`collectionTag`, `docTag`, `globalTag`, `SITE_CACHE_TAG`), as documented in
[`@pebbletech/cms`](../cms/README.md). Both ends of a wire import the same code.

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
tarball URL). `@pebbletech/cms-site` is allowed: it has no peers, so there is no exemption to maintain.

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
