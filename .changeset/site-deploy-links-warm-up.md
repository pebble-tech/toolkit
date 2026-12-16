---
'@pebbletech/infra': minor
---

`site-deploy.mjs prepare` keeps a symlink from one function of the Build Output to another, as Nitro writes for stored
pages (ISR), and still refuses every other symlink. `site-deploy-production.yml` has a `warm-up` job beside the smoke: it
asks the released site for each page of its sitemap once, slowly, and can never fail a release.
