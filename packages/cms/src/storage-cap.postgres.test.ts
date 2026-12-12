import { randomBytes } from 'node:crypto';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { getPayload, handleEndpoints, type Payload, type SanitizedConfig } from 'payload';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { createCmsConfig, seedFirstAdmin } from './index.js';

// A per-collection upload cap for a storage collection (`documents`, PDFs up to 100 MB) next to media at the default
// 10 MB: a real Payload on a real Postgres, driven through Payload's own REST handler. R2 is the AWS SDK's HTTPS request, answered 200 and recorded. Skipped without DATABASE_URL, as in CI it fails.

const skipped = !process.env.DATABASE_URL && !process.env.CI;
const SUFFIX = randomBytes(4).toString('hex');
const PASSWORD = randomBytes(12).toString('hex');
const MB = 1024 * 1024;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);
// A PNG padded to the given size: trailing bytes after IEND do not change its detected type.
const paddedPng = (size: number) => Buffer.concat([PNG, Buffer.alloc(size - PNG.length)]);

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

// R2 as the AWS SDK reaches it: its HTTPS request, answered from memory. A PUT is kept by path and recorded; a GET is
// answered from what is kept (with a Range, the slice asked for), 404 otherwise. `kept` is also where a test stands in
// for the browser's own PUT to a signed URL.
const kept = new Map<string, Buffer<ArrayBufferLike>>();
const keptTypes = new Map<string, string>();

function fakeR2(): { puts: string[]; restore: () => void } {
  const puts: string[] = [];
  const spy = vi.spyOn(https, 'request').mockImplementation(((options: https.RequestOptions, onResponse: never) => {
    const chunks: Buffer[] = [];
    const request = new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk);
        done();
      },
      final(done) {
        const path = String(options.path).split('?')[0]!;
        let status = 200;
        let body: Buffer<ArrayBufferLike> = Buffer.alloc(0);
        const headers: Record<string, string> = {};
        if (options.method === 'PUT') {
          puts.push(path);
          kept.set(path, Buffer.concat(chunks));
          keptTypes.set(path, String((options.headers as Record<string, unknown>)?.['content-type'] ?? ''));
        } else if (options.method === 'DELETE') {
          kept.delete(path);
          keptTypes.delete(path);
          status = 204;
        } else if (options.method === 'GET' || options.method === 'HEAD') {
          const object = kept.get(path);
          const range = /^bytes=(\d+)-(\d*)$/.exec(String((options.headers as Record<string, unknown>)?.range ?? ''));
          if (!object) status = 404;
          else if (range) {
            const end = range[2] ? Number(range[2]) : object.length - 1;
            body = object.subarray(Number(range[1]), end + 1);
            status = 206;
            headers['content-range'] = `bytes ${range[1]}-${Number(range[1]) + body.length - 1}/${object.length}`;
          } else body = object;
          headers['content-length'] = String(body.length);
          if (keptTypes.get(path)) headers['content-type'] = keptTypes.get(path)!;
        }
        const response = Object.assign(Readable.from(body.length ? [body] : []), {
          statusCode: status,
          statusMessage: status === 404 ? 'Not Found' : 'OK',
          headers,
        });
        (onResponse as (res: unknown) => void)(response);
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

interface Site {
  database: string;
  config: SanitizedConfig;
  payload: Payload;
  auth: string;
}

const DOCUMENTS_CAP = 100 * MB;
// A PDF the way Payload checks one: the `%PDF-` magic, and an `xref` and `%%EOF` in the last kilobyte.
const PDF_TAIL = Buffer.from('\nxref\n0 1\ntrailer\n%%EOF\n');
const pdf = (size: number) =>
  Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(size - 9 - PDF_TAIL.length, 0x20), PDF_TAIL]);

async function startSite(): Promise<Site> {
  const database = `pebbletech_cms_cap_${SUFFIX}`;
  await sql('postgres', `CREATE DATABASE ${database}`);
  let payload: Payload | undefined;
  try {
    const config = await createCmsConfig({
      databaseUrl: databaseUrl(database),
      schemaPush: true,
      collections: [
        { slug: 'documents', upload: { mimeTypes: ['application/pdf'] }, fields: [] },
        { slug: 'sealed', upload: { mimeTypes: ['application/pdf'] }, fields: [] },
      ],
      storageCollections: [
        { slug: 'documents', maxBytes: DOCUMENTS_CAP },
        { slug: 'sealed', clientUploads: false, maxBytes: DOCUMENTS_CAP },
      ],
      storage: {
        bucket: 'cap-bucket',
        accountId: 'test-account',
        accessKeyId: 'test-key',
        secretAccessKey: 'test-secret',
        mediaBaseUrl: 'https://media.example',
      },
    });
    payload = await getPayload({ config });
    const email = 'admin@example.com';
    const call = async (path: string, body: unknown) => {
      const response = await handleEndpoints({
        config,
        request: new Request(`http://localhost:3000/api${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      });
      return { status: response.status, json: JSON.parse((await response.text()) || 'null') };
    };
    await seedFirstAdmin(payload, { email, password: PASSWORD });
    const login = await call('/users/login', { email, password: PASSWORD });
    if (login.status !== 200) throw new Error(`login answered ${login.status}`);
    return { database, config, payload, auth: `JWT ${login.json.token}` };
  } catch (error) {
    await stop({ database, payload });
    throw error;
  }
}
async function stop(site?: { database: string; payload?: Payload }): Promise<void> {
  if (!site) return;
  if (site.payload) {
    await site.payload.destroy();
    const pool = (site.payload.db as unknown as { pool?: { ended: boolean; end(): Promise<void> } }).pool;
    if (pool && !pool.ended) await pool.end();
  }
  await sql('postgres', `DROP DATABASE IF EXISTS ${site.database}`);
}

const upload = async (site: Site, collection: string, file: Buffer, type: string, name: string) => {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(file)], { type }), name);
  form.append('_payload', JSON.stringify({ alt: 'x' }));
  const r2 = fakeR2();
  try {
    const response = await handleEndpoints({
      config: site.config,
      request: new Request(`http://localhost:3000/api/${collection}`, {
        method: 'POST',
        headers: { authorization: site.auth },
        body: form,
      }),
    });
    return { status: response.status, text: await response.text(), puts: r2.puts };
  } finally {
    r2.restore();
  }
};

describe.skipIf(skipped)('a per-collection upload cap on a storage collection', { timeout: 120_000 }, () => {
  let site: Site;

  beforeAll(async () => {
    site = await startSite();
  }, 120_000);

  afterAll(() => stop(site));

  const sign = async (
    collectionSlug: string,
    mimeType: string,
    filesize: number,
    filename = 'file.bin',
    extra: Record<string, unknown> = {}
  ) => {
    const response = await handleEndpoints({
      config: site.config,
      request: new Request('http://localhost:3000/api/storage-s3-generate-signed-url', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: site.auth },
        body: JSON.stringify({ collectionSlug, filename, mimeType, filesize, ...extra }),
      }),
    });
    return { status: response.status, text: await response.text() };
  };

  test('signing a PDF for documents holds to its own cap: 90 MB is signed, 101 MB is refused', async () => {
    expect((await sign('documents', 'application/pdf', 90 * MB, 'a.pdf')).status).toBe(200);
    expect((await sign('documents', 'application/pdf', DOCUMENTS_CAP, 'a.pdf')).status).toBe(200);
    const over = await sign('documents', 'application/pdf', 101 * MB, 'a.pdf');
    expect(over.status).toBe(400);
    expect(over.text).toContain('Exceeded file size limit');
  });

  test('a client docPrefix is refused for every storage collection, and signing without one still works', async () => {
    for (const [slug, type] of [
      ['documents', 'application/pdf'],
      ['media', 'image/png'],
    ] as const) {
      for (const docPrefix of ['other', '../..', '/']) {
        const refused = await sign(slug, type, 1000, 'a.bin', { docPrefix });
        expect(refused.status).toBe(400);
        expect(refused.text).toContain('docPrefix');
      }
      expect((await sign(slug, type, 1000, 'a.bin')).status).toBe(200);
      // An empty prefix names nothing, so it is the same as none.
      expect((await sign(slug, type, 1000, 'a.bin', { docPrefix: '' })).status).toBe(200);
    }
  });

  test('the documents cap does not leak: an 11 MB image signed for media is refused, 10 MB is signed', async () => {
    expect((await sign('media', 'image/png', 10 * MB, 'a.png')).status).toBe(200);
    const over = await sign('media', 'image/png', 11 * MB, 'a.png');
    expect(over.status).toBe(400);
    expect(over.text).toContain('Exceeded file size limit');
  });

  test('a collection with a cap and clientUploads: false is never signed, whatever the size', async () => {
    const refused = await sign('sealed', 'application/pdf', 1000, 'a.pdf');
    expect(refused.status).toBe(403);
    expect(refused.text).toContain('does not accept signed browser uploads');
  });

  test("an image is still refused for documents by the collection's type list", async () => {
    const refused = await sign('documents', 'image/png', 1000, 'a.png');
    expect(refused.status).toBe(400);
    expect(refused.text).toContain('is not allowed for documents');
  });

  test("Payload's global limit is the largest cap, so the per-collection check is what refuses", async () => {
    expect(site.config.upload.limits?.fileSize).toBe(DOCUMENTS_CAP + 1);
    expect(site.config.upload.requestSizeLimit).toBe(DOCUMENTS_CAP + MB);
    // 11 MB is under Payload's own limit and over media's cap: only the per-slug check refuses it.
    const res = await upload(site, 'media', paddedPng(11 * MB), 'image/png', 'eleven.png');
    expect(res.status).toBe(400);
    expect(res.text).toContain('Exceeded file size limit for media');
    expect(res.puts).toEqual([]);
  });

  // The signed path end to end: sign, PUT into the fake R2, create the document by naming the object.
  const signedCreate = async (body: Buffer, mimeType: string, filename: string) => {
    const signed = await sign('documents', mimeType, body.length, filename);
    expect(signed.status).toBe(200);
    const { url, clientUploadContext } = JSON.parse(signed.text) as { url: string; clientUploadContext: unknown };
    const key = new URL(url).pathname;
    kept.set(key, body);
    keptTypes.set(key, mimeType);
    const form = new FormData();
    form.append('file', JSON.stringify({ filename, mimeType, size: body.length, clientUploadContext }));
    form.append('_payload', JSON.stringify({ filename, mimeType, filesize: body.length }));
    const r2 = fakeR2();
    try {
      const created = await handleEndpoints({
        config: site.config,
        request: new Request('http://localhost:3000/api/documents', {
          method: 'POST',
          headers: { authorization: site.auth },
          body: form,
        }),
      });
      return { status: created.status, text: await created.text() };
    } finally {
      r2.restore();
    }
  };

  test('a 12 MB PDF signed, PUT and created is stored; a PNG declared as a PDF is refused at create', async () => {
    const created = await signedCreate(pdf(12 * MB), 'application/pdf', 'spec.pdf');
    expect(created.status).toBe(201);
    expect(JSON.parse(created.text).doc.mimeType).toBe('application/pdf');
    const disguised = await signedCreate(paddedPng(12 * MB), 'application/pdf', 'disguised.pdf');
    expect(disguised.status).toBe(400);
  });

  test('an upload through the CMS follows the same caps: a 12 MB PDF to documents, a 12 MB PNG to media', async () => {
    const ok = await upload(site, 'documents', pdf(12 * MB), 'application/pdf', 'twelve.pdf');
    expect(ok.status).toBe(201);
    expect(ok.puts).toHaveLength(1);
    const over = await upload(site, 'media', paddedPng(12 * MB), 'image/png', 'twelve.png');
    expect(over.status).toBe(400);
    expect(over.puts).toEqual([]);
    // A PDF over the collection's own cap is refused too (Payload's limit, one byte above it, answers 413).
    const huge = await upload(site, 'documents', pdf(DOCUMENTS_CAP + 2), 'application/pdf', 'huge.pdf');
    expect(huge.status).toBe(413);
  });
});
