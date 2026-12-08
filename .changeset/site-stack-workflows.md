---
'@pebbletech/infra': minor
---

Shared site stack workflows: `site-ci.yml`, `site-deploy-staging.yml`, `site-deploy-production.yml` and `site-preview-production.yml`, called from thin stubs a site copies, and shipped in the package under `workflows/`. `checkWorkflows` reads a caller of one of them as the jobs it runs (with the caller's inputs and secret names written in) and checks the call under a new rule, `call`: a full-sha pin, `toolkit-ref` equal to it, no `secrets: inherit`, only declared inputs and secrets passed by name. New exports from `@pebbletech/infra/testing`: `SHARED_WORKFLOWS` and `toolkitWorkflowPath`.
