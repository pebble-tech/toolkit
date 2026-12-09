---
'@pebbletech/infra': minor
---

`pebble-infra site bootstrap` and `pebble-infra site domains` move the client sites' shared `infra/bootstrap/admin.ts`
into the package: the one-time setup of a site's Neon branches, R2 buckets, DNS records, GitHub environments and first
admin login, and Vercel's TXT challenges after a deploy. The behaviour is the sites' own: each CLI keeps its own login,
`site bootstrap` holds no token, and only `site domains` takes one, `VERCEL_TOKEN`, sent to api.vercel.com only, secrets go stdin to stdin and are never printed, every step checks before it creates,
`--dry-run` makes real reads, and every `cf` call is pinned to the site's `cloudflareAccountId`. `site.json` is read
from `--config <path>`, else `infra/bootstrap/site.json` in the working directory or the nearest parent, not from next to
the running module. The output of `pass-cli` and `gh` is now checked for the keys it reads: a shape that is not the
expected one, including a `branch_policies` that is not a list, stops the run with the key path and the type found,
never a value. A login whose title is listed with no readable folder stops the run instead of minting a second one.
