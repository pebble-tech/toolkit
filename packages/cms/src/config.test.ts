import type { PostgresAdapter } from '@payloadcms/db-postgres';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { DEFAULT_MAX_UPLOAD_BYTES, DEFAULT_MAX_VIDEO_BYTES, createCmsConfig } from './index.js';
import type { CmsConfigOptions } from './index.js';

const strong = 'p'.repeat(40);
const r2 = { bucket: 'bfa-media', accountId: 'acct', accessKeyId: 'AKID', secretAccessKey: 'shh' };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('PAYLOAD_SECRET', () => {
  test.each(['production', 'staging', ''])('NODE_ENV=%j refuses to start with no secret', async (env) => {
    vi.stubEnv('NODE_ENV', env);
    vi.stubEnv('PAYLOAD_SECRET', '');
    expect(() => createCmsConfig({ storage: r2 })).toThrow(
      'PAYLOAD_SECRET must be set to a generated value of at least 32 characters'
    );
  });

  test('production refuses a short secret, such as the skeleton fallback literal', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PAYLOAD_SECRET', 'dev-only-secret-change-in-production');
    expect(() => createCmsConfig({ storage: r2 })).toThrow('PAYLOAD_SECRET must be set');
  });

  test('production uses the secret it is given', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PAYLOAD_SECRET', strong);
    expect((await createCmsConfig({ storage: r2 })).secret).toBe(strong);
  });

  test('development and test with no secret get a random one per start, never a fixed value', async () => {
    vi.stubEnv('PAYLOAD_SECRET', '');
    vi.stubEnv('NODE_ENV', 'development');
    const first = (await createCmsConfig()).secret;
    vi.stubEnv('NODE_ENV', 'test');
    const second = (await createCmsConfig()).secret;
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(first).not.toBe(second);
  });
});

describe('logger', () => {
  test('on Vercel Payload logs through the stdout/stderr split destination', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PAYLOAD_SECRET', strong);
    vi.stubEnv('VERCEL', '1');
    const logger = (await createCmsConfig({ storage: r2 })).logger;
    expect(logger).toMatchObject({ options: { level: 'info' }, destination: { write: expect.any(Function) } });
  });

  test.each(['development', 'test', 'production'])(
    'NODE_ENV=%s without VERCEL leaves Payload its own logger',
    async (env) => {
      vi.stubEnv('NODE_ENV', env);
      vi.stubEnv('PAYLOAD_SECRET', strong);
      vi.stubEnv('VERCEL', '');
      expect((await createCmsConfig({ storage: r2 })).logger).toBeUndefined();
    }
  );

  test('the logger option replaces ours', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PAYLOAD_SECRET', strong);
    vi.stubEnv('VERCEL', '1');
    const logger = { options: { level: 'warn' } };
    expect((await createCmsConfig({ storage: r2, logger })).logger).toBe(logger);
  });
});

describe('R2 storage', () => {
  test('production refuses to start without the R2 settings, naming the missing ones', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PAYLOAD_SECRET', strong);
    vi.stubEnv('R2_BUCKET', 'bfa-media');
    for (const name of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) vi.stubEnv(name, '');
    expect(() => createCmsConfig()).toThrow('R2 storage needs R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY');
  });

  test('with R2 configured, media gets the signed browser-upload endpoint', async () => {
    const config = await createCmsConfig({ storage: r2 });
    expect(config.endpoints.map((endpoint) => endpoint.path)).toContain('/storage-s3-generate-signed-url');
  });
});

describe('R2 endpoint', () => {
  // The S3 client is cached per bucket for the process, so every case uses its own bucket. The host of the signed PUT URL
  // is the endpoint the client was built with; signing makes no network call. Only the request's user and its Payload
  // lookups are supplied here, with a database that finds no existing file: the built config, its media collection and
  // the signing endpoint are the real ones.
  const signedUrl = async (config: Awaited<ReturnType<typeof createCmsConfig>>) => {
    const media = config.collections.find((collection) => collection.slug === 'media')!;
    const body = { collectionSlug: 'media', filename: 'a.png', filesize: 10, mimeType: 'image/png' };
    const req = {
      user: { id: 1, role: 'editor' },
      json: () => Promise.resolve(body),
      payload: { config, collections: { media: { config: media } }, db: { findOne: () => Promise.resolve(null) } },
    };
    const sign = config.endpoints.find((endpoint) => endpoint.path === '/storage-s3-generate-signed-url')!;
    return new URL(((await (await sign.handler(req as never)).json()) as { url: string }).url);
  };
  let count = 0;
  const signedHost = async (options: { endpoint?: string }) => {
    count += 1;
    const bucket = `endpoint-bucket-${count}`;
    return { bucket, url: await signedUrl(await createCmsConfig({ storage: { ...r2, bucket, ...options } })) };
  };

  test('without an endpoint the client uses the account endpoint', async () => {
    const { bucket, url } = await signedHost({});
    expect(url.origin).toBe(`https://${bucket}.acct.r2.cloudflarestorage.com`);
  });

  test('the endpoint option is the client endpoint', async () => {
    const { bucket, url } = await signedHost({ endpoint: 'https://s3.example.test:9000' });
    expect(url.origin).toBe(`https://${bucket}.s3.example.test:9000`);
  });

  test('R2_ENDPOINT is the default when storage is read from the environment', async () => {
    vi.stubEnv('R2_BUCKET', 'endpoint-bucket-env');
    vi.stubEnv('R2_ACCOUNT_ID', 'acct');
    vi.stubEnv('R2_ACCESS_KEY_ID', 'AKID');
    vi.stubEnv('R2_SECRET_ACCESS_KEY', 'shh');
    vi.stubEnv('R2_ENDPOINT', 'https://env.example.test');
    const url = await signedUrl(await createCmsConfig());
    expect(url.origin).toBe('https://endpoint-bucket-env.env.example.test');
  });

  test('the option wins over R2_ENDPOINT, and both win over the account id', async () => {
    vi.stubEnv('R2_ENDPOINT', 'https://env.example.test');
    const { bucket, url } = await signedHost({ endpoint: 'https://option.example.test' });
    expect(url.origin).toBe(`https://${bucket}.option.example.test`);
  });

  test('http is accepted in test, for a local fake R2, and refused in production', async () => {
    const { bucket, url } = await signedHost({ endpoint: 'http://localhost:9000' });
    expect(url.origin).toBe(`http://${bucket}.localhost:9000`);
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PAYLOAD_SECRET', strong);
    expect(() => createCmsConfig({ storage: { ...r2, endpoint: 'http://localhost:9000' } })).toThrow(
      'R2 endpoint has the scheme http:'
    );
  });

  test.each([
    ['an empty string', '', 'is not an absolute URL'],
    ['a relative value', 'example.test', 'is not an absolute URL'],
    ['a scheme other than https', 'ftp://example.test', 'has the scheme ftp:'],
    ['credentials', 'https://user:pass@example.test', 'has credentials in it'],
    ['a user name alone', 'https://user@example.test', 'has credentials in it'],
    ['a path', 'https://example.test/bucket', 'has a path, query or fragment'],
    ['a query', 'https://example.test?x=1', 'has a path, query or fragment'],
    ['a fragment', 'https://example.test/#x', 'has a path, query or fragment'],
  ])('%s is refused', (_name, endpoint, message) => {
    expect(() => createCmsConfig({ storage: { ...r2, endpoint } })).toThrow(`R2 endpoint ${message}`);
  });

  test('a refused endpoint is not echoed, so credentials in it stay out of logs', () => {
    expect(() => createCmsConfig({ storage: { ...r2, endpoint: 'https://user:hunter2@example.test' } })).toThrow(
      /^((?!hunter2).)*$/s
    );
  });
});

describe('storageCollections', () => {
  const uploadCollection = (slug: string) => ({ slug, upload: true, fields: [] });
  const clientUploadSlugs = (config: Awaited<ReturnType<typeof createCmsConfig>>) =>
    ((config.admin.components?.providers ?? []) as { clientProps?: { collectionSlug?: string } }[])
      .map((provider) => provider.clientProps?.collectionSlug)
      .filter(Boolean);

  test('a plain slug gets browser uploads like media; one that opts out is uploaded through the CMS only', async () => {
    const config = await createCmsConfig({
      storage: r2,
      collections: [uploadCollection('plain'), uploadCollection('server-only')],
      storageCollections: ['plain', { slug: 'server-only', clientUploads: false }],
    });
    expect(clientUploadSlugs(config)).toEqual(['media', 'plain']);
    expect(
      config.endpoints.filter((endpoint) => endpoint.path?.startsWith('/storage-s3-generate-signed-url'))
    ).toHaveLength(1);
    const stored = (slug: string) => config.collections.find((collection) => collection.slug === slug)?.upload;
    expect(stored('server-only')).toMatchObject({ disableLocalStorage: true });
  });
});

describe('storageCollections media', () => {
  test('media cannot opt out of signed client uploads', () => {
    expect(() =>
      createCmsConfig({ storage: r2, storageCollections: [{ slug: 'media', clientUploads: false }] })
    ).toThrow('cannot opt media out of signed client uploads');
  });
});

describe('shape', () => {
  test('types are written with declare: false; locales default to en; uploads cap at 10 MB', async () => {
    const config = await createCmsConfig({ typesOutputFile: '/tmp/payload-types.ts' });
    expect(config.typescript).toMatchObject({
      autoGenerate: false,
      declare: false,
      outputFile: '/tmp/payload-types.ts',
    });
    expect(config.localization).toMatchObject({ defaultLocale: 'en', localeCodes: ['en'], fallback: true });
    expect(DEFAULT_MAX_UPLOAD_BYTES).toBe(10 * 1024 * 1024);
    expect(config.upload.limits?.fileSize).toBe(DEFAULT_MAX_UPLOAD_BYTES);
    expect(config.admin.user).toBe('users');
  });

  test('locales, the upload cap and the client collections are options', async () => {
    const config = await createCmsConfig({
      locales: ['en', 'ms', 'zh'],
      maxUploadBytes: 1024,
      collections: [{ slug: 'products', fields: [{ name: 'sku', type: 'text' }] }],
    });
    expect(config.localization).toMatchObject({ defaultLocale: 'en', localeCodes: ['en', 'ms', 'zh'] });
    expect(config.upload.limits?.fileSize).toBe(1024);
    expect(config.collections.map((collection) => collection.slug).slice(0, 3)).toEqual(['users', 'media', 'products']);
  });

  test('importMapBaseDir keeps the other admin.importMap settings it is given', async () => {
    const config = await createCmsConfig({
      importMapBaseDir: '/app/src',
      admin: { importMap: { importMapFile: '/app/src/app/(payload)/admin/importMap.js' } },
    });
    expect(config.admin.importMap).toMatchObject({
      baseDir: '/app/src',
      importMapFile: '/app/src/app/(payload)/admin/importMap.js',
    });
  });

  test('a cap that is not a positive whole number of bytes is refused', () => {
    expect(() => createCmsConfig({ maxUploadBytes: 0 })).toThrow('maxUploadBytes');
    expect(() => createCmsConfig({ maxUploadBytes: Number.POSITIVE_INFINITY })).toThrow('maxUploadBytes');
  });

  test('a service role may not reuse a base role name', () => {
    expect(() => createCmsConfig({ serviceRoles: ['admin'] })).toThrow(
      'serviceRoles may not repeat a base role: admin'
    );
  });
});

describe('site policy', () => {
  const usersAccess = async (options: Parameters<typeof createCmsConfig>[0] = {}) =>
    (await createCmsConfig(options)).collections.find((collection) => collection.slug === 'users')!.access!;
  const asUser = (role: string) => ({ req: { user: { id: 7, role } } }) as never;

  test('users are people only: an admin reads everyone, an editor only themselves, a machine account nobody', async () => {
    const access = await usersAccess({ serviceRoles: ['stamp-submitter'] });
    for (const operation of [access.read!, access.update!]) {
      expect(await operation(asUser('admin'))).toBe(true);
      expect(await operation(asUser('editor'))).toEqual({ id: { equals: 7 } });
      expect(await operation(asUser('preview-reader'))).toBe(false);
      expect(await operation(asUser('stamp-submitter'))).toBe(false);
      expect(await operation({ req: { user: null } } as never)).toBe(false);
    }
  });

  test('usersArePeopleOnly: false gives every signed-in user their own user again', async () => {
    const access = await usersAccess({ usersArePeopleOnly: false });
    expect(await access.read!(asUser('preview-reader'))).toEqual({ id: { equals: 7 } });
    expect(await access.update!(asUser('preview-reader'))).toEqual({ id: { equals: 7 } });
  });

  test('the Postgres adapter does not push the schema unless asked for', async () => {
    const push = async (options: Parameters<typeof createCmsConfig>[0] = {}) =>
      ((await createCmsConfig(options)).db.init({ payload: {} as never }) as PostgresAdapter).push;
    expect(await push()).toBe(false);
    expect(await push({ schemaPush: true })).toBe(true);
  });

  test('telemetry is off unless asked for', async () => {
    expect((await createCmsConfig()).telemetry).toBe(false);
    expect((await createCmsConfig({ telemetry: true })).telemetry).toBe(true);
  });
});

describe('video in media', () => {
  const MB = 1024 * 1024;
  let count = 0;
  // The real signing endpoint of a built config, asked for a signed PUT. Signing makes no network call.
  const sign = async (
    mediaVideo: CmsConfigOptions['mediaVideo'],
    body: { collectionSlug?: string; filename: string; mimeType: string; filesize: number }
  ) => {
    count += 1;
    const config = await createCmsConfig({
      mediaVideo,
      collections: [{ slug: 'docs', upload: { mimeTypes: ['video/mp4', 'image/png'] }, fields: [] }],
      storageCollections: ['docs'],
      storage: { ...r2, bucket: `video-bucket-${count}` },
    });
    const collections = Object.fromEntries(
      config.collections.map((collection) => [collection.slug, { config: collection }])
    );
    const req = {
      user: { id: 1, role: 'editor' },
      json: () => Promise.resolve({ collectionSlug: 'media', ...body }),
      payload: { config, collections, db: { findOne: () => Promise.resolve(null) } },
    };
    const endpoint = config.endpoints.find((e) => e.path === '/storage-s3-generate-signed-url')!;
    const response = await Promise.resolve(endpoint.handler(req as never)).catch(
      (error: { status?: number; message: string }) => error
    );
    return response instanceof Response
      ? {
          status: response.status,
          json: (await response.json()) as { headers: Record<string, string>; message?: string },
        }
      : { status: response.status ?? 500, json: { headers: {}, message: response.message } };
  };
  const mp4 = (filesize: number, collectionSlug = 'media') => ({
    collectionSlug,
    filename: 'clip.mp4',
    mimeType: 'video/mp4',
    filesize,
  });
  const png = (filesize: number, collectionSlug = 'media') => ({
    collectionSlug,
    filename: 'a.png',
    mimeType: 'image/png',
    filesize,
  });

  test('by default media lists raster images only and every upload is capped at 10 MB', async () => {
    const config = await createCmsConfig({ storage: r2 });
    const upload = config.collections.find((collection) => collection.slug === 'media')!.upload;
    expect(upload && typeof upload === 'object' ? upload.mimeTypes : []).not.toContain('video/mp4');
    expect(config.upload.limits?.fileSize).toBe(DEFAULT_MAX_UPLOAD_BYTES);
  });

  test('by default a signed upload of an MP4 is refused, whatever its size', async () => {
    for (const size of [100, 15 * MB]) {
      const res = await sign(undefined, mp4(size));
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.json)).toContain('is not allowed for media');
    }
  });

  test('with video on, media lists MP4 and WebM beside the images and nothing else', async () => {
    const config = await createCmsConfig({ storage: r2, mediaVideo: true });
    const upload = config.collections.find((collection) => collection.slug === 'media')!.upload;
    expect(upload && typeof upload === 'object' ? upload.mimeTypes : []).toEqual([
      'image/avif',
      'image/gif',
      'image/jpeg',
      'image/png',
      'image/webp',
      'video/mp4',
      'video/webm',
    ]);
    expect(DEFAULT_MAX_VIDEO_BYTES).toBe(20 * MB);
    // One byte over: the multipart parser stops a file that reaches the limit, and the per-type check holds the cap.
    expect(config.upload.limits?.fileSize).toBe(20 * MB + 1);
  });

  test('with video on, a signed upload of an MP4 or a WebM is accepted, up to 20 MB', async () => {
    for (const [mimeType, filename] of [
      ['video/mp4', 'clip.mp4'],
      ['video/webm', 'clip.webm'],
    ]) {
      for (const filesize of [100, 15 * MB, 20 * MB]) {
        const res = await sign(true, { filename, mimeType, filesize });
        expect([mimeType, filesize, res.status]).toEqual([mimeType, filesize, 200]);
        expect(res.json.headers['Content-Length']).toBe(String(filesize));
      }
    }
  });

  test('with video on, a signed video above 20 MB is refused and an image stays at 10 MB', async () => {
    expect((await sign(true, mp4(20 * MB + 1))).status).toBe(400);
    expect((await sign(true, png(10 * MB))).status).toBe(200);
    const over = await sign(true, png(10 * MB + 1));
    expect(over.status).toBe(400);
    expect(JSON.stringify(over.json)).toContain('Exceeded file size limit');
    // Another upload collection keeps the image cap too, even for a type it lists.
    expect((await sign(true, mp4(15 * MB, 'docs'))).status).toBe(400);
    expect((await sign(true, mp4(10 * MB, 'docs'))).status).toBe(200);
  });

  test('with video on, a signed upload of SVG, QuickTime or AVI is still refused', async () => {
    for (const [filename, mimeType] of [
      ['x.svg', 'image/svg+xml'],
      ['x.mov', 'video/quicktime'],
      ['x.avi', 'video/x-msvideo'],
    ]) {
      expect((await sign(true, { filename, mimeType, filesize: 100 })).status).toBe(400);
    }
  });

  test('the video cap is an option, and a signed upload holds to it', async () => {
    expect((await sign({ maxBytes: 5 * MB }, mp4(5 * MB))).status).toBe(200);
    expect((await sign({ maxBytes: 5 * MB }, mp4(5 * MB + 1))).status).toBe(400);
    // A video cap below the image cap never lowers images, and never raises them.
    expect((await sign({ maxBytes: 5 * MB }, png(10 * MB))).status).toBe(200);
    expect((await sign({ maxBytes: 40 * MB }, png(10 * MB + 1))).status).toBe(400);
    expect(() => createCmsConfig({ mediaVideo: { maxBytes: 0 } })).toThrow('mediaVideo.maxBytes');
  });

  test("Payload's request-size ceiling grows with a large video cap and stays bounded", async () => {
    const small = await createCmsConfig({ storage: r2, mediaVideo: true });
    expect(small.upload.requestSizeLimit).toBe(50 * MB);
    const big = await createCmsConfig({ storage: r2, mediaVideo: { maxBytes: 100 * MB } });
    expect(big.upload.requestSizeLimit).toBe(101 * MB);
    expect(big.upload.limits?.fileSize).toBe(100 * MB + 1);
    // With video off, Payload's own defaults stand.
    expect((await createCmsConfig({ storage: r2 })).upload.requestSizeLimit).toBeUndefined();
  });
});

describe('a byte cap on a storage collection', () => {
  const MB = 1024 * 1024;
  const pdfs = { slug: 'documents', upload: { mimeTypes: ['application/pdf'] }, fields: [] };

  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'a maxBytes of %s throws at config build',
    (maxBytes) => {
      expect(() =>
        createCmsConfig({ storage: r2, collections: [pdfs], storageCollections: [{ slug: 'documents', maxBytes }] })
      ).toThrow('storageCollections documents: maxBytes must be a positive whole number of bytes');
    }
  );

  test('media takes no collection cap: its caps are maxUploadBytes and mediaVideo', () => {
    expect(() => createCmsConfig({ storage: r2, storageCollections: [{ slug: 'media', maxBytes: MB }] })).toThrow(
      'media'
    );
  });

  test('Payload takes the largest cap, and without a maxBytes nothing changes', async () => {
    const capped = await createCmsConfig({
      storage: r2,
      collections: [pdfs],
      storageCollections: [{ slug: 'documents', maxBytes: 100 * MB }],
    });
    expect(capped.upload.limits?.fileSize).toBe(100 * MB + 1);
    expect(capped.upload.requestSizeLimit).toBe(101 * MB);
    const plain = await createCmsConfig({ storage: r2, collections: [pdfs], storageCollections: ['documents'] });
    expect(plain.upload.limits?.fileSize).toBe(DEFAULT_MAX_UPLOAD_BYTES);
    expect(plain.upload.requestSizeLimit).toBeUndefined();
    // An entry that only opts out of client uploads sets no cap either.
    const serverOnly = await createCmsConfig({
      storage: r2,
      collections: [pdfs],
      storageCollections: [{ slug: 'documents', clientUploads: false }],
    });
    expect(serverOnly.upload.limits?.fileSize).toBe(DEFAULT_MAX_UPLOAD_BYTES);
  });

  test('a capped collection that also opts out of client uploads is still server-only', async () => {
    const config = await createCmsConfig({
      storage: r2,
      collections: [pdfs],
      storageCollections: [{ slug: 'documents', clientUploads: false, maxBytes: 100 * MB }],
    });
    expect(config.upload.limits?.fileSize).toBe(100 * MB + 1);
    expect(config.collections.find((collection) => collection.slug === 'documents')?.upload).toMatchObject({
      disableLocalStorage: true,
    });
  });
});
