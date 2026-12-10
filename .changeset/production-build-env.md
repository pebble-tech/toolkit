---
'@pebbletech/infra': minor
---

`site-deploy-production.yml` takes a `build-env` input (a JSON object of plain strings, default `{}`) for the site build,
so a site can set a public build variable such as `VITE_POSTHOG_KEY` for production. It is checked like `site-build.yml`'s
input, and a name the deploy sets or GitHub reserves is refused. The variables reach only the site build step: not the
CMS build, the migration, `pulumi up`, the seed or the deploys. A caller that passes nothing runs as before.
