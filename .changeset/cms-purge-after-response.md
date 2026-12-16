---
'@pebbletech/cms': minor
---

`createCmsConfig({ afterResponse: after })`, with Next.js's `after`, sends the cache purges of `withRevalidateHooks` and
`withGlobalRevalidateHooks` once the request has been answered, which is after Payload committed the change, so a page
made right after a publish no longer keeps the old text. Without the option, and outside a request, nothing changes.
