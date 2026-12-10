---
'@pebbletech/cms': patch
---

The per-type upload cap no longer reads a size left in `req.context` by an earlier operation on the same request: an
operation with no file is held to the size of its own document. The README now says what the signed upload path checks
(the declared type and size) and that a refused signed upload leaves its file in the bucket.
