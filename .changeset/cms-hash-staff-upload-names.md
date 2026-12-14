---
'@pebbletech/cms': minor
---

New `hashStaffUploadNames({ skipRoles })`, a `beforeOperation` hook for an upload collection: a new file's stored name
becomes `<readable base>-<first 8 hex of the sha256 of its bytes>.<ext>`, so a changed picture never reuses a cached
URL. Uploads by a role in `skipRoles` (an importer that names its own files) keep their name. `readableBase` and
`hashedStaffName`, the two functions it uses, are exported too. A site that carries its own copy (bfa-web's Photos)
imports this one; stored names for new uploads keep the same format.
