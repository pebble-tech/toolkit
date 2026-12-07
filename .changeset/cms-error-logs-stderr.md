---
'@pebbletech/cms': patch
---

Outside development and test, Payload's logs are JSON lines and errors go to stderr, so Vercel shows them as errors. Pass `logger` to `createCmsConfig` to use your own.
