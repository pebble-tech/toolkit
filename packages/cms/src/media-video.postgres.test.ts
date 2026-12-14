import { randomBytes } from 'node:crypto';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { createLocalReq, getPayload, handleEndpoints, type Payload, type Plugin, type SanitizedConfig } from 'payload';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { DEFAULT_MAX_UPLOAD_BYTES, DEFAULT_MAX_VIDEO_BYTES, createCmsConfig, seedFirstAdmin } from './index.js';

// Video in the media collection, through the CMS: a real Payload on a real Postgres, driven through Payload's own REST
// handler. R2 is the AWS SDK's HTTPS request, answered 200 and recorded. Skipped without DATABASE_URL, as in CI it fails.

const skipped = !process.env.DATABASE_URL && !process.env.CI;
const SUFFIX = randomBytes(4).toString('hex');
const PASSWORD = randomBytes(12).toString('hex');
const MB = 1024 * 1024;

// The smallest real containers. An MP4 is an `ftyp` box (brand `isom`) then a `free` box that fills the rest, the
// box structure Payload checks; `mp4(n)` is n bytes long. A WebM is an EBML header whose DocType is `webm`. Payload
// sniffs the type from these bytes, so they are what the server sees from a browser upload of such a file.
const u32 = (n: number) => Buffer.from([n >>> 24, n >>> 16, n >>> 8, n].map((byte) => byte & 255));
const mp4 = (size = 64, brand = 'isom') =>
  Buffer.concat([
    u32(24),
    Buffer.from('ftyp'),
    Buffer.from(brand),
    u32(512),
    Buffer.from(brand),
    Buffer.from('iso2'),
    u32(size - 24),
    Buffer.from('free'),
    Buffer.alloc(size - 32),
  ]);
const WEBM = Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x88, 0x42, 0x82, 0x84]),
  Buffer.from('webm'),
  Buffer.from([0x42, 0x87, 0x81, 0x04]),
]);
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

// Set by a test that wants the `thumbs` hook to write to media in the middle of an upload.
let nestedMediaId: number | undefined;

// A collection a site's own plugin adds: it is not in `collections`, so only a cap applied after plugins reaches it.
const pluginAddedUploads: Plugin = (config) => ({
  ...config,
  collections: [
    ...(config.collections ?? []),
    { slug: 'plugdocs', upload: { disableLocalStorage: true, mimeTypes: ['video/mp4', 'image/png'] }, fields: [] },
  ],
});

async function startSite(name: string, options: { mediaVideo?: boolean | { maxBytes: number } }): Promise<Site> {
  const database = `pebbletech_cms_video_${name}_${SUFFIX}`;
  await sql('postgres', `CREATE DATABASE ${database}`);
  let payload: Payload | undefined;
  try {
    const config = await createCmsConfig({
      databaseUrl: databaseUrl(database),
      schemaPush: true,
      collections: [
        { slug: 'docs', upload: { mimeTypes: ['video/mp4', 'image/png'] }, fields: [] },
        // Payload shrinks every image here to 64 px wide before it stores it.
        {
          slug: 'thumbs',
          upload: { disableLocalStorage: true, mimeTypes: ['image/png'], resizeOptions: { width: 64 } },
          fields: [],
          // Payload resizes the file before this runs. With `nestedMediaId` set, the hook writes to media on the same request.
          hooks: {
            beforeValidate: [
              async ({ data, req }) => {
                if (nestedMediaId !== undefined) {
                  // A write that fails and is caught: the operation never ends cleanly, and the upload goes on.
                  await req.payload
                    .update({ collection: 'media', id: nestedMediaId, data: { alt: 'nested' }, req })
                    .catch(() => undefined);
                }
                return data;
              },
            ],
          },
        },
      ],
      plugins: [pluginAddedUploads],
      sharp,
      storageCollections: ['docs'],
      mediaVideo: options.mediaVideo,
      storage: {
        bucket: `video-${name}`,
        accountId: 'test-account',
        accessKeyId: 'test-key',
        secretAccessKey: 'test-secret',
        mediaBaseUrl: 'https://media.example',
      },
    });
    payload = await getPayload({ config });
    const email = 'admin@example.com';
    const call = async (path: string, body: unknown, auth?: string) => {
      const response = await handleEndpoints({
        config,
        request: new Request(`http://localhost:3000/api${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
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
    // The caller never receives a site to stop, so a start that fails drops what it made before it rethrows.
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

describe.skipIf(skipped)('video in the media collection, uploaded through the CMS', { timeout: 60_000 }, () => {
  let on: Site;

  beforeAll(async () => {
    on = await startSite('on', { mediaVideo: true });
  }, 120_000);

  afterAll(() => stop(on));
  test('media stores an MP4 and a WebM without resizing them', async () => {
    for (const [file, type, name] of [
      [mp4(), 'video/mp4', 'clip.mp4'],
      [WEBM, 'video/webm', 'clip.webm'],
    ] as const) {
      const res = await upload(on, 'media', file, type, name);
      expect(res.status).toBe(201);
      const { doc } = JSON.parse(res.text);
      expect(doc.mimeType).toBe(type);
      // Only the original is written: no resized copy is made of a video.
      expect(res.puts).toHaveLength(1);
      expect(doc.url).toBe(`https://media.example${res.puts[0]}`);
      expect(res.puts[0]).toMatch(new RegExp(`^/${name.split('.')[0]}(-\\d+)?\\.${name.split('.')[1]}$`));
      expect(doc.sizes ?? {}).toEqual({});
    }
  });

  test('media still refuses SVG, QuickTime and AVI', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
    const mov = mp4(64, 'qt  ');
    const avi = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([0x24, 0, 0, 0]),
      Buffer.from('AVI LIST'),
      Buffer.alloc(8),
    ]);
    for (const [file, type, name] of [
      [svg, 'image/svg+xml', 'x.svg'],
      [mov, 'video/quicktime', 'x.mov'],
      [avi, 'video/x-msvideo', 'x.avi'],
    ] as const) {
      const res = await upload(on, 'media', file, type, name);
      expect(res.status).toBe(400);
      expect(res.puts).toEqual([]);
    }
  });

  test('a video is capped at 20 MB and an image stays at 10 MB', async () => {
    expect(DEFAULT_MAX_VIDEO_BYTES).toBe(20 * MB);
    const fifteen = await upload(on, 'media', mp4(15 * MB), 'video/mp4', 'fifteen.mp4');
    expect(fifteen.status).toBe(201);
    const exact = await upload(on, 'media', mp4(DEFAULT_MAX_VIDEO_BYTES - 1), 'video/mp4', 'exact.mp4');
    expect(exact.status).toBe(201);
    const bigVideo = await upload(on, 'media', mp4(DEFAULT_MAX_VIDEO_BYTES + 1), 'video/mp4', 'over.mp4');
    // Payload's own limit, the larger cap, answers 413 before the file is read through.
    expect(bigVideo.status).toBe(413);
    expect(bigVideo.puts).toEqual([]);

    // A PNG with its real header, padded to just over 10 MB (trailing bytes after IEND do not change its type).
    const bigImage = await upload(on, 'media', paddedPng(DEFAULT_MAX_UPLOAD_BYTES + 1), 'image/png', 'over.png');
    expect(bigImage.status).toBe(400);
    expect(bigImage.puts).toEqual([]);
    // An image cannot take the video cap by claiming to be a video: the type Payload detects decides.
    const disguised = await upload(on, 'media', paddedPng(15 * MB), 'video/mp4', 'disguised.mp4');
    expect(disguised.status).toBe(400);
    expect(disguised.puts).toEqual([]);
  });

  test('the video cap does not raise the cap of another upload collection', async () => {
    const ok = await upload(on, 'docs', paddedPng(DEFAULT_MAX_UPLOAD_BYTES), 'image/png', 'ok.png');
    expect(ok.status).toBe(201);
    const over = await upload(on, 'docs', mp4(15 * MB), 'video/mp4', 'over.mp4');
    expect(over.status).toBe(400);
    expect(over.puts).toEqual([]);
  });

  test('the video cap does not raise the cap of a collection a plugin adds', async () => {
    const ok = await upload(on, 'plugdocs', paddedPng(DEFAULT_MAX_UPLOAD_BYTES), 'image/png', 'ok.png');
    expect(ok.status).toBe(201);
    const over = await upload(on, 'plugdocs', mp4(15 * MB), 'video/mp4', 'over.mp4');
    expect(over.status).toBe(400);
  });

  test('an image is held to its cap by the bytes that arrived, not by the smaller copy Payload makes', async () => {
    const size = 2400;
    const big = await sharp(randomBytes(size * size * 3), { raw: { width: size, height: size, channels: 3 } })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(big.length).toBeGreaterThan(DEFAULT_MAX_UPLOAD_BYTES);
    expect(big.length).toBeLessThan(DEFAULT_MAX_VIDEO_BYTES);
    const res = await upload(on, 'thumbs', big, 'image/png', 'big.png');
    expect(res.status).toBe(400);
    const small = await upload(on, 'thumbs', PNG, 'image/png', 'small.png');
    expect(small.status).toBe(201);
  });

  test('a video of exactly the cap is accepted through the CMS', async () => {
    const res = await upload(on, 'media', mp4(DEFAULT_MAX_VIDEO_BYTES), 'video/mp4', 'exact.mp4');
    expect(res.status).toBe(201);
  });

  // `nestedMediaId` names a document that exists or one that does not: the nested write succeeds or fails.
  test.each([
    [
      'succeeds',
      async () =>
        (JSON.parse((await upload(on, 'media', PNG, 'image/png', 'nested.png')).text).doc as { id: number }).id,
    ],
    ['fails', async () => 987654321],
  ])(
    'a media write a hook runs on the same request, which %s, does not clear the size of the upload around it',
    async (_outcome, id) => {
      nestedMediaId = await id();
      try {
        const size = 2400;
        const big = await sharp(randomBytes(size * size * 3), { raw: { width: size, height: size, channels: 3 } })
          .png({ compressionLevel: 0 })
          .toBuffer();
        // Over the image cap as it arrived, under it once Payload shrinks it: the nested media update must not hide that.
        const res = await upload(on, 'thumbs', big, 'image/png', 'big.png');
        expect(res.status).toBe(400);
        expect(res.text).toContain('Exceeded file size limit');
      } finally {
        nestedMediaId = undefined;
      }
    }
  );

  test('a size remembered from one operation on a request is not used by a later operation that has no file', async () => {
    // One request carries several operations (a hook or an endpoint that writes more than once): `req.context` is shared.
    const image = await upload(on, 'media', PNG, 'image/png', 'small.png');
    const { id } = JSON.parse(image.text).doc as { id: number };
    const req = await createLocalReq({}, on.payload);
    const r2 = fakeR2();
    try {
      // The first operation uploads a 15 MB video, so the request now remembers 15 MB.
      const big = mp4(15 * MB);
      await on.payload.create({
        collection: 'media',
        data: { alt: 'video' },
        file: { data: big, mimetype: 'video/mp4', name: 'remembered.mp4', size: big.length },
        req,
      });
      // The second changes the alt text of the small image: no file, so the size left by the first is not its size.
      const updated = await on.payload.update({ collection: 'media', id, data: { alt: 'renamed' }, req });
      expect(updated.alt).toBe('renamed');
    } finally {
      r2.restore();
    }
  });

  // The signed path end to end: Payload signs a PUT for the declared type and size, the browser PUTs to R2 (here the
  // test does, into the fake), then creates the document by naming the uploaded object. Payload reads the object back
  // from R2 and checks its real bytes.
  const sign = async (filename: string, body: Buffer, mimeType: string, extra: Record<string, unknown> = {}) => {
    const response = await handleEndpoints({
      config: on.config,
      request: new Request('http://localhost:3000/api/storage-s3-generate-signed-url', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: on.auth },
        body: JSON.stringify({ collectionSlug: 'media', filename, mimeType, filesize: body.length, ...extra }),
      }),
    });
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text || 'null') };
  };
  // The browser's PUT to the signed URL (into the fake), then the document create that names the uploaded object.
  const createSigned = async (
    signed: { url: string; clientUploadContext: unknown; filename: string },
    body: Buffer,
    mimeType: string,
    filename = signed.filename
  ) => {
    const key = new URL(signed.url).pathname;
    kept.set(key, body);
    keptTypes.set(key, mimeType);
    const form = new FormData();
    form.append(
      'file',
      JSON.stringify({ filename, mimeType, size: body.length, clientUploadContext: signed.clientUploadContext })
    );
    form.append('_payload', JSON.stringify({ alt: 'x', filename, mimeType, filesize: body.length }));
    const r2 = fakeR2();
    try {
      const created = await handleEndpoints({
        config: on.config,
        request: new Request('http://localhost:3000/api/media', {
          method: 'POST',
          headers: { authorization: on.auth },
          body: form,
        }),
      });
      return { status: created.status, text: await created.text(), key };
    } finally {
      r2.restore();
    }
  };
  const signedUpload = async (body: Buffer, mimeType: string, filename: string) => {
    const signed = await sign(filename, body, mimeType);
    expect(signed.status).toBe(200);
    return createSigned(signed.json, body, mimeType);
  };

  test('a real MP4 signed, PUT and created is stored as a video', async () => {
    const created = await signedUpload(mp4(), 'video/mp4', 'real.mp4');
    expect(created.status).toBe(201);
    expect(JSON.parse(created.text).doc.mimeType).toBe('video/mp4');
    // The fake sees a delete: removing the document removes its object, so a refused upload staying put is observed.
    expect(kept.has(created.key)).toBe(true);
    const r2 = fakeR2();
    try {
      await on.payload.delete({ collection: 'media', id: JSON.parse(created.text).doc.id });
    } finally {
      r2.restore();
    }
    expect(kept.has(created.key)).toBe(false);
  });

  test('a PNG declared as a 15 MB video is signed, then refused when the document is created', async () => {
    const created = await signedUpload(paddedPng(15 * MB), 'video/mp4', 'disguised.mp4');
    // Payload read the object back, saw a PNG, and held it to the image cap.
    expect(created.status).toBe(400);
    expect(created.text).toContain('Exceeded file size limit');
    // The refusal does not delete what the browser already PUT: it stays in the bucket.
    expect(kept.has(created.key)).toBe(true);
  });

  test('an SVG declared as a video is signed, then refused when the document is created', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
    const created = await signedUpload(svg, 'video/mp4', 'script.mp4');
    expect(created.text).toContain('is not allowed');
    expect(created.status).toBe(400);
    expect(kept.has(created.key)).toBe(true);
  });

  // The key of a signed upload is Payload's, not this package's: `<uuid>/<filename>`, a fresh uuid for each sign. These
  // tests pin that for media, so a Payload upgrade that changes the shape or reuses a key fails here.
  describe('the key of a signed media upload', () => {
    const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
    const keyOf = (name: string) => new RegExp(`^/?${UUID}/${name.replace('.', '\\.')}$`);
    const removeDoc = async (id: number) => {
      const r2 = fakeR2();
      try {
        await on.payload.delete({ collection: 'media', id });
      } finally {
        r2.restore();
      }
    };

    test('is <uuid v4>/<filename>, and the public URL carries it', async () => {
      const created = await signedUpload(PNG, 'image/png', 'shape.png');
      expect(created.status).toBe(201);
      expect(created.key).toMatch(keyOf('shape.png'));
      const { doc } = JSON.parse(created.text);
      expect(doc.filename).toBe('shape.png');
      expect(doc.url).toBe(`https://media.example${created.key}`);
    });

    test('differs for every sign of the same name, with the first document live and after it is deleted', async () => {
      const first = await signedUpload(PNG, 'image/png', 'cover.png');
      expect(first.status).toBe(201);
      expect(first.key).toMatch(keyOf('cover.png'));
      const bytes = Buffer.from(kept.get(first.key)!);

      // A live document of the same name: Payload's clash rule renames the second to cover-1.png, under a new uuid.
      const second = await signedUpload(paddedPng(200), 'image/png', 'cover.png');
      expect(second.status).toBe(201);
      expect(second.key).toMatch(keyOf('cover-1.png'));
      expect(second.key).not.toBe(first.key);
      expect(kept.get(first.key)).toEqual(bytes);

      // Once the first is deleted its object goes, and the same name signs a different key, not the old one.
      await removeDoc(JSON.parse(first.text).doc.id);
      expect(kept.has(first.key)).toBe(false);
      const again = await signedUpload(PNG, 'image/png', 'cover.png');
      expect(again.status).toBe(201);
      expect(again.key).toMatch(keyOf('cover.png'));
      expect(again.key).not.toBe(first.key);
      expect(kept.has(second.key)).toBe(true);

      // Deleting a document deletes the object at its signed key, and only that one.
      await removeDoc(JSON.parse(again.text).doc.id);
      expect(kept.has(again.key)).toBe(false);
      expect(kept.has(second.key)).toBe(true);
    });

    test('cannot be steered by a client docPrefix or a path in the filename', async () => {
      for (const docPrefix of ['other', '../..', '/']) {
        const refused = await sign('steer.png', PNG, 'image/png', { docPrefix });
        expect(refused.status).toBe(400);
        expect(refused.text).toContain('docPrefix');
      }
      // A path in the filename is not a folder choice: the key is still one uuid folder and the base name.
      const signed = await sign('other/steer.png', PNG, 'image/png');
      expect(signed.status).toBe(200);
      expect(new URL(signed.json.url).pathname).toMatch(keyOf('steer.png'));
    });

    test('is tied to the filename the sign response returned: a raw name after a clash is refused', async () => {
      const first = await signedUpload(PNG, 'image/png', 'clash.png');
      expect(first.status).toBe(201);
      const signed = await sign('clash.png', PNG, 'image/png');
      expect(signed.status).toBe(200);
      // Payload answers the clashing name with the one it signed for, and the create must use that one.
      expect(signed.json.filename).toBe('clash-1.png');
      const raw = await createSigned(signed.json, PNG, 'image/png', 'clash.png');
      expect(raw.status).toBe(400);
      expect(raw.text).toContain('Client upload reference does not match this request');
      const named = await createSigned(signed.json, PNG, 'image/png');
      expect(named.status).toBe(201);
      expect(named.key).toMatch(keyOf('clash-1.png'));
    });
  });
});

describe.skipIf(skipped)('a site that fails to start', () => {
  test('leaves no database behind', async () => {
    await expect(startSite('failed', { mediaVideo: { maxBytes: -1 } })).rejects.toThrow('mediaVideo.maxBytes');
    const client = new pg.Client({ connectionString: databaseUrl('postgres') });
    await client.connect();
    try {
      const found = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
        `pebbletech_cms_video_failed_${SUFFIX}`,
      ]);
      expect(found.rowCount).toBe(0);
    } finally {
      await client.end();
    }
  });
});
