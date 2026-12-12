---
'@pebbletech/cms': patch
---

The signed-upload endpoint refuses a `docPrefix` in the request body with a 400. Payload takes it from the browser as
the folder of the object key; each collection's folder is set in the CMS config, so a browser may not choose one. An
empty `docPrefix` is still accepted, and the admin UI sends none for these collections.
