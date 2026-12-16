# @pebbletech/cms-site

## 0.2.0

### Minor Changes

- 31630a5: Stored pages (Vercel ISR) for a client site: `/stored-pages` (the list and a page's headers), `/nitro`
  (`withStoredPages`), `/server` (`answerRequest`, `answerPurge`, `cacheServerFn`, `neverStore`) and `/testing` (the built site behind a
  stand-in for Vercel, with the checks every site needs). `@tanstack/react-start` and `@vercel/functions` are optional peers that only `/server` loads. A site that does not import these entries is unchanged.

## 0.1.0

### Minor Changes

- f2e8b44: New package. The peer-free site side of the CMS wire: signed purge and preview (moved from `@pebbletech/cms/site`), the `@pebbletech/cms-site/vite` containment plugin and the `pebble-site-guard` bin (containment, output, migrations with an explicit dialect, cms-migrations and tests-guard), run against the consumer's repository.
