import { createHash, randomBytes } from 'node:crypto';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { getPayload, type Payload } from 'payload';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { createCmsConfig, hashStaffUploadNames, hashStoredUploadNames } from './index.js';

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
function fakeR2(): { puts: string[]; bodies: Map<string, Buffer>; restore: () => void } {
  const puts: string[] = [];
  const bodies = new Map<string, Buffer>();
  const spy = vi.spyOn(https, 'request').mockImplementation(((options: https.RequestOptions, onResponse: never) => {
    const chunks: Buffer[] = [];
    const request = new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(Buffer.from(chunk));
        done();
      },
      final(done) {
        if (options.method === 'PUT') {
          const path = String(options.path).split('?')[0]!;
          puts.push(path);
          bodies.set(path, Buffer.concat(chunks));
        }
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
    bodies,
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
        sharp,
        collections: [
          {
            // Payload converts to webp and makes a thumbnail after the browser's bytes arrive: the stored bytes differ.
            slug: 'crops',
            upload: {
              mimeTypes: ['image/png', 'image/webp'],
              formatOptions: { format: 'webp' },
              imageSizes: [{ name: 'thumb', width: 2 }],
            },
            hooks: { beforeChange: [hashStoredUploadNames({ skipRoles: ['importer'] })] },
            fields: [],
          },
          {
            slug: 'sent',
            upload: { mimeTypes: ['image/png', 'image/webp'], formatOptions: { format: 'webp' } },
            hooks: { beforeOperation: [hashStaffUploadNames()] },
            fields: [],
          },
          {
            slug: 'pictures',
            upload: { mimeTypes: ['image/png'] },
            hooks: { beforeOperation: [hashStaffUploadNames({ skipRoles: ['importer'] })] },
            fields: [],
          },
        ],
        storageCollections: [
          { slug: 'pictures', clientUploads: false },
          { slug: 'crops', clientUploads: false },
          { slug: 'sent', clientUploads: false },
        ],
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

  // An 8x8 picture of noise, so every crop of it is different bytes.
  const original = () =>
    sharp(randomBytes(8 * 8 * 3), { raw: { width: 8, height: 8, channels: 3 } })
      .png()
      .toBuffer();
  const sha8Of = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').slice(0, 8);

  async function upload(collection: string, bytes: Buffer, crop?: { width: number; height: number }) {
    const r2 = fakeR2();
    try {
      const doc = (await payload!.create({
        collection: collection as never,
        data: {},
        file: { data: bytes, name: 'Cover Photo.png', mimetype: 'image/png', size: bytes.length },
        overrideAccess: true,
        ...(crop && {
          req: {
            query: {
              uploadEdits: {
                crop: { x: 0, y: 0, width: crop.width, height: crop.height, unit: 'px' },
                widthInPixels: crop.width,
                heightInPixels: crop.height,
              },
            },
          } as never,
        }),
      })) as unknown as { filename: string; sizes?: { thumb?: { filename?: string } } };
      return { doc, puts: r2.puts, bodies: r2.bodies };
    } finally {
      r2.restore();
    }
  }

  test('the stored name and the R2 key carry the hash of the stored bytes, not the sent bytes', async () => {
    const sent = await original();
    const { doc, puts, bodies } = await upload('crops', sent);
    const key = puts.find((path) => path.endsWith(`/crops/${doc.filename}`))!;
    expect(doc.filename).toMatch(/^cover-photo-[0-9a-f]{8}\.webp$/);
    expect(doc.filename).toBe(`cover-photo-${sha8Of(bodies.get(key)!)}.webp`);
    expect(doc.filename).not.toContain(sha8Of(sent));
    expect(puts.some((path) => path.endsWith(`/crops/${doc.sizes!.thumb!.filename}`))).toBe(true);
    expect(doc.sizes!.thumb!.filename).toBe(`${doc.filename.replace(/\.webp$/, '')}-thumb.png`);
  });

  test('two crops of one original are stored under two names, the same crop under one', async () => {
    const sent = await original();
    const wide = await upload('crops', sent, { width: 6, height: 6 });
    const small = await upload('crops', sent, { width: 3, height: 3 });
    const again = await upload('crops', sent, { width: 3, height: 3 });
    expect(wide.doc.filename).not.toBe(small.doc.filename);
    // The same stored bytes for a second document: `filename` is unique, so it counts up as Payload does.
    expect(again.doc.filename).toBe(small.doc.filename.replace(/\.webp$/, '-1.webp'));
    // Their thumbnails do not share a key either, so deleting one document leaves the other's.
    expect(again.doc.sizes!.thumb!.filename).not.toBe(small.doc.sizes!.thumb!.filename);
    const keyOf = (result: Awaited<ReturnType<typeof upload>>) =>
      result.puts.find((path) => path.endsWith(`/crops/${result.doc.filename}`))!;
    expect(wide.bodies.get(keyOf(wide))).not.toEqual(small.bodies.get(keyOf(small)));
    expect(small.doc.filename).toBe(`cover-photo-${sha8Of(small.bodies.get(keyOf(small))!)}.webp`);
  });

  test('hashing the sent bytes gives two crops of one original the same name', async () => {
    const sent = await original();
    const wide = await upload('sent', sent, { width: 6, height: 6 });
    const small = await upload('sent', sent, { width: 3, height: 3 });
    expect(wide.doc.filename).toContain(sha8Of(sent));
    expect(small.doc.filename).toContain(sha8Of(sent));
  });
});
