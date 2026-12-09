// `@pebbletech/cms/testing`: what a site's CMS tests share. Imports nothing from Payload or Next, and no site config.
export { isLocalHost, requireLocalDatabaseServer, requireLocalUrl } from './local-guards.js';
export { FAKE_R2_DEFAULT_BUCKET, FAKE_R2_DEFAULT_PORT, fakeR2Client, fakeR2Port, startFakeR2 } from './fake-r2.js';
export type { FakeR2Client, FakeR2Options } from './fake-r2.js';
export { createRestClient } from './rest-client.js';
export type { RestClientOptions, RestHandler } from './rest-client.js';
