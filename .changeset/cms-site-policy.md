---
'@pebbletech/cms': minor
---

`createCmsConfig` now carries the site security policy by default: users are people only (a machine account cannot read or change even its own user), Payload's Postgres schema push is off, and telemetry is off. Opt out with `usersArePeopleOnly: false`, `schemaPush: true` or `telemetry: true`. `createUsersCollection` takes `peopleOnly` (off by default there). New `closeFirstAdminDoor` for a site's `proxy.ts` answers 404 for the first-admin paths. New `@pebbletech/cms/testing` entry: `requireLocalDatabaseServer`, `requireLocalUrl`, `isLocalHost`, a fake R2 (`startFakeR2`, `fakeR2Client`) and `createRestClient`, which takes the site's Payload route handlers as arguments.
