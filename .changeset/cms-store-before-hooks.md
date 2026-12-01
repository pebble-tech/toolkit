---
'@pebbletech/cms': patch
---

A storage collection's server-side upload is stored in R2 before the collection's own afterChange hooks run, so a purge or notice hook no longer sees a file that is not there yet.
