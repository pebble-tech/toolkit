---
'@pebbletech/cms': minor
---

Add `hashStoredUploadNames`, a `beforeChange` hook that names an upload from the bytes Payload stores (after a crop,
resize or `formatOptions` conversion) instead of the bytes the browser sent, and renames each generated image size from
its own bytes. Two crops of one original now get two names. `hashStaffUploadNames` is unchanged.
