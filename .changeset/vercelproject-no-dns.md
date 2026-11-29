---
'@pebbletech/infra': minor
---

`VercelProject`'s stage `domain` takes `{ hostname, dns: false }` in place of `{ hostname, zoneId }`. The domain is
bound in Vercel (the same `<name>-domain` resource, so switching never replaces it) and no Cloudflare record or Vercel
domain config lookup is made, for a repo that holds no Cloudflare token and whose bootstrap makes the record. Leaving
out both `zoneId` and `dns: false` is a type error and refused at runtime. The `zoneId` form is unchanged.
