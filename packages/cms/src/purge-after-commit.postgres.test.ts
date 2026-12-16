import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getPayload, handleEndpoints, type Config, type Payload, type SanitizedConfig } from 'payload';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';

import { createCmsConfig, withGlobalRevalidateHooks, withRevalidateHooks, type AfterResponse } from './index.js';

// When a purge reaches the site: a real Payload on a real Postgres, and a site that reads the database over a
// connection of its own the moment the purge arrives, as the page it would make then does. Next.js's `after` is the one
// thing faked: it keeps the task until the request's response is back, and throws when there is no request.
const skipped = !process.env.DATABASE_URL && !process.env.CI;
const DATABASE = `pebbletech_cms_purge_${randomBytes(4).toString('hex')}`;
const SECRET = randomBytes(32).toString('hex');

function databaseUrl(database: string): string {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is unset: CI must run this test against Postgres');
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = `/${database}`;
  return url.toString();
}

async function admin(query: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl('postgres') });
  await client.connect();
  await client.query(query).finally(() => client.end());
}

let waiting: (() => Promise<void>)[] | undefined;
const after: AfterResponse = (task) => {
  if (!waiting) throw new Error('`after` was called outside a request scope.');
  waiting.push(task);
};

describe.skipIf(skipped)('a purge and the commit of its change', () => {
  let server: Server;
  let reader: pg.Pool;
  let siteStatus = 200;
  // What the site could read when each purge arrived, and the purge's tags.
  const seen: { tags: string[]; titles: (string | null)[]; footer: string | null }[] = [];
  const logged: { msg?: string; tags?: string[] }[] = [];
  const open: Payload[] = [];
  type Cms = { config: SanitizedConfig; payloadInstanceCacheKey: string };
  let deferred: Cms;
  let direct: Cms;

  async function start(key: string, afterResponse?: AfterResponse): Promise<Cms> {
    const target = {
      siteUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      secret: SECRET,
      attempts: 1,
    };
    const anyone = { read: () => true, create: () => true, update: () => true, delete: () => true };
    const pages = withRevalidateHooks(
      { slug: 'pages', versions: { drafts: true }, access: anyone, fields: [{ name: 'title', type: 'text' }] },
      target
    );
    const footer = withGlobalRevalidateHooks(
      { slug: 'footer', access: { read: () => true, update: () => true }, fields: [{ name: 'text', type: 'text' }] },
      target
    );
    const destination = { write: (line: string) => void logged.push(JSON.parse(line)) };
    const config = await createCmsConfig({
      databaseUrl: databaseUrl(DATABASE),
      schemaPush: true,
      collections: [pages],
      globals: [footer],
      logger: { options: { level: 'error' }, destination } as never,
      afterResponse,
      // A plugin with a `custom` of its own.
      plugins: [Object.assign((incoming: Config) => ({ ...incoming, custom: { own: true } }), { order: 99 })],
    });
    open.push(await getPayload({ config, key }));
    return { config, payloadInstanceCacheKey: key };
  }

  // One request as Next.js serves it: the response, and then what `after` kept.
  async function request(cms: Cms, method: string, path: string, body?: unknown): Promise<any> {
    waiting = [];
    const response = await handleEndpoints({
      ...cms,
      request: new Request(`http://localhost:3000/api${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    });
    const json = await response.json();
    const tasks = waiting;
    waiting = undefined;
    for (const task of tasks) await task();
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}`);
    return json;
  }

  beforeAll(async () => {
    await admin(`CREATE DATABASE ${DATABASE}`);
    reader = new pg.Pool({ connectionString: databaseUrl(DATABASE) });
    server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const pages = await reader.query(`SELECT title FROM cms.pages WHERE _status = 'published' ORDER BY id`);
      const footer = await reader.query(`SELECT text FROM cms.footer`);
      seen.push({
        tags: JSON.parse(body).tags,
        titles: pages.rows.map((row) => row.title),
        footer: footer.rows[0]?.text ?? null,
      });
      res.writeHead(siteStatus).end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    deferred = await start('deferred', after);
    direct = await start('direct');
  }, 120_000);

  afterAll(async () => {
    for (const payload of open) {
      await payload.destroy();
      const { pool } = payload.db as unknown as { pool?: { ended: boolean; end(): Promise<void> } };
      if (pool && !pool.ended) await pool.end();
    }
    await reader?.end();
    if (server) await new Promise((resolve) => server.close(resolve));
    await admin(`DROP DATABASE IF EXISTS ${DATABASE}`);
  });

  beforeEach(async () => {
    await open[0]!.delete({ collection: 'pages', where: {} });
    siteStatus = 200;
    seen.length = 0;
    logged.length = 0;
  });

  const publish = async (title: string) =>
    (await request(deferred, 'POST', '/pages', { title, _status: 'published' })).doc.id as number;

  test('without afterResponse the purge arrives before the commit: the site still reads the old text', async () => {
    const id = await publish('old');
    seen.length = 0;
    await request(direct, 'PATCH', `/pages/${id}`, { title: 'new', _status: 'published' });
    expect(seen.map((s) => s.titles)).toEqual([['old']]);
  });

  test('publishing, changing, unpublishing and deleting each purge once the site can read the change', async () => {
    const id = await publish('old');
    await request(deferred, 'PATCH', `/pages/${id}`, { title: 'new', _status: 'published' });
    await request(deferred, 'PATCH', `/pages/${id}`, { _status: 'draft' });
    await request(deferred, 'PATCH', `/pages/${id}`, { _status: 'published' });
    await request(deferred, 'DELETE', `/pages/${id}`);
    expect(seen.map((s) => s.titles)).toEqual([['old'], ['new'], [], ['new'], []]);
    expect(seen.every((s) => s.tags.includes(`doc:pages:${id}`) && s.tags.includes('collection:pages'))).toBe(true);
  });

  test('a bulk edit and a bulk delete purge every document, after all of them are committed', async () => {
    const ids = [await publish('a'), await publish('b')];
    seen.length = 0;
    await request(deferred, 'PATCH', '/pages?where[id][exists]=true', { title: 'both', _status: 'published' });
    expect(seen.map((s) => s.titles)).toEqual([
      ['both', 'both'],
      ['both', 'both'],
    ]);
    await request(deferred, 'DELETE', '/pages?where[id][exists]=true');
    expect(seen.slice(2).map((s) => s.titles)).toEqual([[], []]);
    for (const purges of [seen.slice(0, 2), seen.slice(2)])
      expect(purges.map((s) => s.tags.find((tag) => tag.startsWith('doc:'))).sort()).toEqual(
        ids.map((id) => `doc:pages:${id}`).sort()
      );
  });

  test('a global purges after its commit', async () => {
    await request(deferred, 'POST', '/globals/footer', { text: 'one' });
    await request(deferred, 'POST', '/globals/footer', { text: 'two' });
    expect(seen.map((s) => [s.footer, s.tags])).toEqual([
      ['one', ['global:footer', 'site']],
      ['two', ['global:footer', 'site']],
    ]);
  });

  test('a draft save still purges nothing', async () => {
    await request(deferred, 'POST', '/pages?draft=true', { title: 'draft', _status: 'draft' });
    expect(seen).toEqual([]);
  });

  test('outside a request (a script, a migration) the purge is sent from the hook, and awaited', async () => {
    await open[0]!.create({ collection: 'pages', data: { title: 'script', _status: 'published' } as never });
    expect(seen).toHaveLength(1);
  });

  test('a purge that fails after the response does not fail the save, and is logged as before', async () => {
    siteStatus = 500;
    const id = await publish('kept');
    expect(logged).toEqual([
      expect.objectContaining({ msg: 'cache purge failed', tags: ['collection:pages', `doc:pages:${id}`] }),
    ]);
  });
});
