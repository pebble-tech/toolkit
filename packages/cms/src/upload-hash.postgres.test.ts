import { createHash, randomBytes } from 'node:crypto';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { getPayload, type Payload } from 'payload';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { createCmsConfig, hashStaffUploadNames } from './index.js';

// A staff upload's stored name through the CMS: a real Payload on a real Postgres, the hook on an upload collection
// stored in R2 (the AWS SDK's HTTPS request, answered 200 and recorded). Skipped without DATABASE_URL, as in CI it fails.

const skipped = !process.env.DATABASE_URL && !process.env.CI;
const SUFFIX = randomBytes(4).toString('hex');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

function databaseUrl(database: string): string {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is unset: CI must run this test against Postgres');
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = `/${database}`;
  return url.toString();
}

async function sql(database: string, query: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl(database) });
  await client.connect();
  try {
    await client.query(query);
  } finally {
    await client.end();
  }
}

// Every PUT to R2 is recorded by path and answered 200; nothing else is read back.
function fakeR2(): { puts: string[]; restore: () => void } {
  const puts: string[] = [];
  const spy = vi.spyOn(https, 'request').mockImplementation(((options: https.RequestOptions, onResponse: never) => {
    const request = new Writable({
      write(_chunk: Buffer, _encoding, done) {
        done();
      },
      final(done) {
        if (options.method === 'PUT') puts.push(String(options.path).split('?')[0]!);
        (onResponse as (res: unknown) => void)(
          Object.assign(Readable.from([]), { statusCode: 200, statusMessage: 'OK', headers: { 'content-length': '0' } })
        );
        done();
      },
    });
    return Object.assign(request, { setTimeout: () => request, setNoDelay: () => {}, setSocketKeepAlive: () => {} });
  }) as never);
  syncBuiltinESMExports();
  return {
    puts,
    restore: () => {
      spy.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

describe.skipIf(skipped)('hashStaffUploadNames on an upload collection', { timeout: 120_000 }, () => {
  const database = `pebbletech_cms_hash_${SUFFIX}`;
  let payload: Payload | undefined;

  beforeAll(async () => {
    await sql('postgres', `CREATE DATABASE ${database}`);
    try {
      const config = await createCmsConfig({
        databaseUrl: databaseUrl(database),
        schemaPush: true,
        collections: [
          {
            slug: 'pictures',
            upload: { mimeTypes: ['image/png'] },
            hooks: { beforeOperation: [hashStaffUploadNames({ skipRoles: ['importer'] })] },
            fields: [],
          },
        ],
        storageCollections: [{ slug: 'pictures', clientUploads: false }],
        storage: {
          bucket: 'hash-bucket',
          accountId: 'test-account',
          accessKeyId: 'test-key',
          secretAccessKey: 'test-secret',
          mediaBaseUrl: 'https://media.example',
        },
      });
      payload = await getPayload({ config });
    } catch (error) {
      await sql('postgres', `DROP DATABASE IF EXISTS ${database}`);
      throw error;
    }
  }, 120_000);

  afterAll(async () => {
    if (payload) {
      await payload.destroy();
      const pool = (payload.db as unknown as { pool?: { ended: boolean; end(): Promise<void> } }).pool;
      if (pool && !pool.ended) await pool.end();
    }
    await sql('postgres', `DROP DATABASE IF EXISTS ${database}`);
  });

  test('a new file is stored under a name that carries the hash of its bytes', async () => {
    const r2 = fakeR2();
    try {
      const doc = await payload!.create({
        collection: 'pictures' as never,
        data: {},
        file: { data: PNG, name: 'My Cover!.png', mimetype: 'image/png', size: PNG.length },
        overrideAccess: true,
      });
      const sha8 = createHash('sha256').update(PNG).digest('hex').slice(0, 8);
      expect((doc as unknown as { filename: string }).filename).toBe(`my-cover-${sha8}.png`);
      expect(r2.puts.some((path) => path.endsWith(`/pictures/my-cover-${sha8}.png`))).toBe(true);
    } finally {
      r2.restore();
    }
  });
});
