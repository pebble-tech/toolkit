---
'@pebbletech/infra': patch
---

The shared `site-ci.yml` checks the CMS migrations with `pnpm exec pebble-site-guard cms-migrations [base-sha]` instead of the site's own `scripts/check-cms-migrations.sh`, which a site deletes when it adopts `@pebbletech/cms-site`. A site calling `site-ci.yml` lists `@pebbletech/cms-site` in its root `package.json`, where `pnpm exec` runs.
