---
'@pebbletech/cms-site': minor
---

Stored pages (Vercel ISR) for a client site: `/stored-pages` (the list and a page's headers), `/nitro`
(`withStoredPages`), `/server` (`answerRequest`, `answerPurge`, `cacheServerFn`, `neverStore`) and `/testing` (the built site behind a
stand-in for Vercel, with the checks every site needs). `@tanstack/react-start` and `@vercel/functions` are optional peers that only `/server` loads. A site that does not import these entries is unchanged.
