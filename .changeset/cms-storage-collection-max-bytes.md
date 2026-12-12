---
'@pebbletech/cms': minor
---

`storageCollections` takes `{ slug, maxBytes }`: one upload collection gets its own byte cap (for example PDFs up to
100 MB) in a signed upload URL and in an upload through the CMS, while every other upload collection and media keep
`maxUploadBytes`. A `maxBytes` that is not a positive whole number throws when the config is built. Existing entries
(a slug, or `{ slug, clientUploads: false }`) behave as before.
