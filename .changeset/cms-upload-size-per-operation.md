---
'@pebbletech/cms': patch
---

The per-type upload cap keeps the size of the upload it belongs to for the length of that operation, so a size left in
`req.context` by an earlier operation on the same request is not used by a later one, and an operation a hook runs inside
an upload does not clear the outer upload's size. The README now says what the signed upload path checks (the declared
type and size, then the real type at create) and that a refused signed upload leaves its file in the bucket.
