import { postgresAdapter } from '@payloadcms/db-postgres';
import { lexicalEditor } from '@payloadcms/richtext-lexical';
import { s3Storage } from '@payloadcms/storage-s3';
import { randomBytes } from 'node:crypto';
import { APIError, buildConfig } from 'payload';
import type {
  CollectionBeforeChangeHook,
  CollectionAfterOperationHook,
  CollectionBeforeOperationHook,
  CollectionConfig,
  Config,
  GlobalConfig,
  PayloadHandler,
  PayloadRequest,
  Plugin,
  SanitizedConfig,
} from 'payload';
import { validateMimeType } from 'payload/shared';

import { createLevelSplitDestination } from './logger.js';
import { MEDIA_SLUG, MEDIA_VIDEO_MIME_TYPES, createMediaCollection } from './media.js';
import { AFTER_RESPONSE, type AfterResponse } from './revalidate.js';
import { USERS_SLUG, createUsersCollection } from './users.js';

export const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_VIDEO_BYTES = 20 * 1024 * 1024;
// Payload's default for the size of a whole multipart request, and the room left above one file for the other fields.
const PAYLOAD_DEFAULT_REQUEST_SIZE_LIMIT = 50 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;
export const CMS_SCHEMA = 'cms';
const MIN_SECRET_LENGTH = 32;
// Placeholders published in templates (the base-site skeleton, create-payload-app's .env.example): never a real secret.
const KNOWN_PLACEHOLDERS = new Set(['dev-only-secret-change-in-production', 'YOUR_SECRET_HERE']);

type PoolOptions = Parameters<typeof postgresAdapter>[0]['pool'];

export interface R2StorageOptions {
  bucket: string;
  /** Only builds the default endpoint, `https://<accountId>.r2.cloudflarestorage.com`; `endpoint` replaces that. */
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  /**
   * The S3 API origin, used instead of the account's R2 one: a bare `https://host[:port]` with no credentials, path,
   * query or fragment. `http://` is accepted only when `NODE_ENV` is `development` or `test`, for a local fake R2 such
   * as MinIO. Default: from `R2_ENDPOINT` when `storage` is read from the environment, else the account endpoint.
   */
  endpoint?: string;
  /** Public origin media is read from, such as `https://media-bfa.pebbletech.my`. URLs are built from it on read. */
  mediaBaseUrl?: string;
}

export interface CmsConfigOptions {
  /** The client's own collections; users and media come first. */
  collections?: CollectionConfig[];
  globals?: GlobalConfig[];
  /** Default `['en']`; the first is the default locale. */
  locales?: string[];
  /** Extra API-key-only roles, see `createUsersCollection`. */
  serviceRoles?: string[];
  /**
   * Upload collections besides media that store files in R2. A plain slug gets signed browser uploads like media. Write
   * `{ slug, clientUploads: false }` for a collection whose files must pass its own server-side checks: the signing
   * endpoint refuses it for every user and the admin uploads through the CMS instead. `{ slug, maxBytes }` gives that
   * collection its own byte cap, for a collection of large files such as PDFs, so `maxUploadBytes` need not rise for
   * every upload: the cap holds in a signed R2 upload URL and in an upload through the CMS alike, and every other upload
   * collection, media included, keeps `maxUploadBytes`. `maxBytes` and `clientUploads: false` may be combined; not on media.
   */
  storageCollections?: (string | { slug: string; clientUploads?: false; maxBytes?: number })[];
  /** Largest file accepted, in bytes, both in a signed R2 upload URL and in an upload through the CMS. Default 10 MB. */
  maxUploadBytes?: number;
  /**
   * Opt in to video in the media collection: `video/mp4` and `video/webm` are accepted besides the images, nothing else
   * (no SVG, no QuickTime or AVI). `true` allows videos up to 20 MB; `{ maxBytes }` sets that cap. The video cap holds
   * only for those two types in media: images, and every other upload collection, keep `maxUploadBytes`, in a signed
   * R2 upload URL and in an upload through the CMS alike. Default off: media accepts raster images only.
   */
  mediaVideo?: boolean | { maxBytes?: number };
  /** Where `payload generate:types` writes, such as `packages/content/src/payload-types.ts`. */
  typesOutputFile?: string;
  /** `admin.importMap.baseDir`, normally the directory of `payload.config.ts`. */
  importMapBaseDir?: string;
  migrationDir?: string;
  /** Default: `DATABASE_URL`. */
  databaseUrl?: string;
  pool?: Omit<PoolOptions, 'connectionString'>;
  /**
   * Default: from `R2_BUCKET`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `MEDIA_BASE_URL` and the
   * optional `R2_ENDPOINT`. When given, none of those variables are read, `R2_ENDPOINT` included.
   */
  storage?: R2StorageOptions;
  /** Default: `lexicalEditor()`. */
  editor?: Config['editor'];
  sharp?: Config['sharp'];
  plugins?: Plugin[];
  /**
   * Next.js's `after` (`import { after } from 'next/server.js'`): the purges of `withRevalidateHooks` and
   * `withGlobalRevalidateHooks` are then sent once the request has been answered, which is after Payload committed the
   * change. Default: they are sent from the hook, just before the commit.
   */
  afterResponse?: AfterResponse;
  /** Merged over the admin settings this package sets (`user`, `importMap`). */
  admin?: Config['admin'];
  /**
   * Payload's `logger`, used as given. Default: Payload's own logger, except when `VERCEL` is set, where it is JSON
   * lines with error and fatal on stderr and the rest on stdout.
   */
  logger?: Config['logger'];
  /**
   * Only people read or change a user; a machine account (preview reader, service role) cannot read or update even its
   * own user, so a leaked key cannot rotate itself. Default `true`. `false` gives every signed-in user their own user.
   */
  usersArePeopleOnly?: boolean;
  /**
   * Let Payload's Postgres adapter push the collections straight into the database outside production. Default
   * `false`: migrations are the only way the schema changes, in every stage.
   */
  schemaPush?: boolean;
  /** Payload's anonymous usage telemetry. Default `false`. */
  telemetry?: boolean;
}

function devOrTest(): boolean {
  return process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
}

/**
 * `PAYLOAD_SECRET`, refused when unset, a known template placeholder or shorter than 32 characters outside development and test. In development and
 * test an unset secret becomes a random one for this process (sessions end on restart); there is no literal fallback.
 */
function payloadSecret(): string {
  const secret = process.env.PAYLOAD_SECRET;
  if (secret && secret.length >= MIN_SECRET_LENGTH && !KNOWN_PLACEHOLDERS.has(secret)) return secret;
  if (devOrTest() && !secret) return randomBytes(32).toString('hex');
  throw new Error(
    `PAYLOAD_SECRET must be set to a generated value of at least ${MIN_SECRET_LENGTH} characters (NODE_ENV=${process.env.NODE_ENV ?? 'unset'})`
  );
}

function storageFromEnv(): R2StorageOptions | undefined {
  const names = ['R2_BUCKET', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'] as const;
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length === 0) {
    return {
      bucket: process.env.R2_BUCKET!,
      accountId: process.env.R2_ACCOUNT_ID!,
      accessKeyId: process.env.R2_ACCESS_KEY_ID!,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      mediaBaseUrl: process.env.MEDIA_BASE_URL,
      // An empty R2_ENDPOINT is unset, like the other R2 variables; the option itself refuses an empty string.
      endpoint: process.env.R2_ENDPOINT || undefined,
    };
  }
  // Uploads to a serverless function's disk are lost, so outside development storage is not optional.
  if (devOrTest()) return undefined;
  throw new Error(`R2 storage needs ${missing.join(', ')} (NODE_ENV=${process.env.NODE_ENV ?? 'unset'})`);
}

/** The largest file, in bytes, a collection accepts of a MIME type: its own cap, else the video or the upload cap. */
type UploadCap = (collectionSlug: string, mimeType: string) => number;

const SIGNED_URL_PATH = '/storage-s3-generate-signed-url';

/**
 * Payload signs a browser upload for any MIME type except SVG and XML; the collection's `upload.mimeTypes` is only
 * checked for uploads through the CMS. This wraps the signing endpoint so the collection's list holds for the signed
 * PUT to R2 too, so nothing but the listed types reaches the public media origin. It also refuses a client `docPrefix`.
 */
const signOnlyAllowedTypes =
  (serverOnly: ReadonlySet<string>, uploadCap?: UploadCap): Plugin =>
  (config) => ({
    ...config,
    endpoints: (config.endpoints ?? []).map((endpoint) => {
      if (endpoint.path !== SIGNED_URL_PATH) return endpoint;
      const sign: PayloadHandler = endpoint.handler;
      const handler: PayloadHandler = async (req) => {
        if (!req.json) throw new APIError('Content-Type expected to be application/json', 400);
        const body = (await req.json()) as { collectionSlug?: unknown; mimeType?: unknown; docPrefix?: unknown };
        if (serverOnly.has(String(body.collectionSlug))) {
          throw new APIError(`${String(body.collectionSlug)} does not accept signed browser uploads`, 403);
        }
        // Payload takes `docPrefix` from the body as the key's folder. Each collection's folder is set in config, so a
        // browser may not choose one. An empty one names nothing.
        if (body.docPrefix !== undefined && body.docPrefix !== null && body.docPrefix !== '') {
          throw new APIError('docPrefix is not accepted: the upload folder is set by the CMS', 400);
        }
        const upload = req.payload.collections[String(body.collectionSlug)]?.config.upload;
        const allowed = upload && typeof upload === 'object' ? (upload.mimeTypes ?? []) : [];
        if (typeof body.mimeType !== 'string' || !validateMimeType(body.mimeType, allowed)) {
          throw new APIError(
            `File type ${JSON.stringify(body.mimeType)} is not allowed for ${String(body.collectionSlug)}`,
            400
          );
        }
        if (uploadCap) {
          const cap = uploadCap(String(body.collectionSlug), body.mimeType);
          const size = (body as { filesize?: unknown }).filesize;
          // The signed PUT is bound to the declared length, so this is the byte cap of the upload itself.
          if (typeof size !== 'number' || !(size <= cap)) {
            throw new APIError(`Exceeded file size limit for ${String(body.collectionSlug)}. Limit: ${cap} bytes`, 400);
          }
        }
        req.json = () => Promise.resolve(body);
        return sign(req);
      };
      return { ...endpoint, handler };
    }),
  });

/** The S3 endpoint: the given one, validated as a bare origin, else the account's R2 endpoint. */
function r2Endpoint(storage: R2StorageOptions): string {
  if (storage.endpoint === undefined) return `https://${storage.accountId}.r2.cloudflarestorage.com`;
  const raw = storage.endpoint;
  const allowed = devOrTest() ? 'https://host[:port] or http://host[:port]' : 'https://host[:port]';
  // The value is never echoed: it may carry credentials.
  const refuse = (why: string) =>
    new Error(`R2 endpoint ${why}; it must be a bare origin, ${allowed}, with no credentials, path, query or fragment`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw refuse('is not an absolute URL');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && devOrTest())) {
    throw refuse(`has the scheme ${url.protocol}`);
  }
  if (url.username || url.password) throw refuse('has credentials in it');
  if (url.pathname !== '/' || raw.includes('?') || raw.includes('#')) throw refuse('has a path, query or fragment');
  return url.origin;
}

function r2Plugin(
  storage: R2StorageOptions,
  endpoint: string,
  slugs: string[],
  clientUploads: boolean,
  folders = false
): Plugin {
  const base = storage.mediaBaseUrl?.replace(/\/+$/, '');
  const collection = base
    ? {
        disablePayloadAccessControl: true as const,
        generateFileURL: ({ filename, prefix }: { filename: string; prefix?: string }) =>
          [base, prefix, encodeURIComponent(filename)].filter(Boolean).join('/'),
      }
    : true;
  return storedBeforeOwnHooks(
    slugs,
    s3Storage({
      bucket: storage.bucket,
      clientUploads,
      // `prefix: slug` is the collection's own folder: every key it writes, and any prefix a caller sets on a document, stays
      // beneath it, so an upload cannot name a key another collection owns.
      collections: Object.fromEntries(
        slugs.map((slug) => [slug, folders ? { ...(collection === true ? {} : collection), prefix: slug } : collection])
      ),
      config: {
        endpoint,
        region: 'auto',
        credentials: { accessKeyId: storage.accessKeyId, secretAccessKey: storage.secretAccessKey },
        // R2 rejects the CRC32 checksums the AWS SDK adds to presigned uploads by default.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      },
    })
  );
}

// The cloud-storage plugin appends its afterChange hook (the R2 PUT) after the collection's own, so a purge or notice
// hook would run before the object exists. Hooks the plugin added, found by reference, move to the front; the rest keep
// their order.
function storedBeforeOwnHooks(slugs: string[], plugin: Plugin): Plugin {
  return async (incoming) => {
    const before = new Map(
      (incoming.collections ?? [])
        .filter((collection) => slugs.includes(collection.slug))
        .map((collection) => [collection.slug, new Set<unknown>(collection.hooks?.afterChange)])
    );
    const config = await plugin(incoming);
    return {
      ...config,
      collections: config.collections?.map((collection) => {
        const known = before.get(collection.slug);
        const hooks = collection.hooks?.afterChange;
        if (!known || !hooks) return collection;
        const added = hooks.filter((hook) => !known.has(hook));
        const rest = hooks.filter((hook) => known.has(hook));
        return { ...collection, hooks: { ...collection.hooks, afterChange: [...added, ...rest] } };
      }),
    };
  };
}

// Media and the listed collections keep the bucket root, where existing files already are. An opted-out collection is
// new, so it gets its own folder: a server-side upload is a plain PUT that replaces whatever is at its key.
// One s3Storage instance per upload mode: `clientUploads` is an instance option, and an instance with it off adds no
// signing route or browser upload handler for its collections, so they upload through the CMS only.
function storagePlugins(
  storage: R2StorageOptions,
  entries: NonNullable<CmsConfigOptions['storageCollections']>,
  uploadCap?: UploadCap
): Plugin[] {
  const serverOnly = entries
    .filter((entry) => typeof entry === 'object' && entry.clientUploads === false)
    .map((entry) => (entry as { slug: string }).slug);
  if (serverOnly.includes(MEDIA_SLUG)) {
    throw new Error(
      'storageCollections cannot opt media out of signed client uploads: the media library uploads from the browser'
    );
  }
  const signed = entries
    .map((entry) => (typeof entry === 'string' ? entry : entry.slug))
    .filter((slug) => !serverOnly.includes(slug));
  const endpoint = r2Endpoint(storage);
  return [
    r2Plugin(storage, endpoint, [MEDIA_SLUG, ...signed], true),
    ...(serverOnly.length > 0 ? [r2Plugin(storage, endpoint, serverOnly, false, true)] : []),
    signOnlyAllowedTypes(new Set(serverOnly), uploadCap),
  ];
}

// Where the size of the file as it arrived is kept for the request: Payload replaces `data.filesize` with the size of
// the resized or re-encoded copy before `beforeChange` runs. A request can run several operations, one inside another
// (a hook that writes), so each operation pushes an entry (its collection, and its file's size or undefined without a
// file) and removes it when it ends: a later operation never sees an earlier one's size, and a nested one leaves the
// outer one's alone. Payload skips `afterOperation` when an operation throws, so a failed operation (one a hook
// catches) leaves its entry behind; reading the last entry of the operation's own collection keeps that entry from
// being taken for an outer upload in another collection's.
// Not covered: a hook that catches the failure of an operation on the same collection as the outer upload leaves an
// entry the outer upload then reads. Payload gives a hook nothing per operation to tell the two apart. What it costs is
// the original-size check of that one upload, in a collection that resizes; Payload's own limit (the larger cap) holds.
const ORIGINAL_SIZE = 'pebbletechUploadOriginalSize';

/**
 * Holds the per-type cap for an upload through the CMS. Payload's own limit is the larger cap, and it has already
 * detected the file's real type by the time `beforeChange` runs, so a file cannot pick its cap by what it claims. The
 * cap is checked against the bytes that arrived, not against a smaller copy Payload made of them.
 */
function capUploads(collection: CollectionConfig, uploadCap: UploadCap): CollectionConfig {
  if (!collection.upload) return collection;
  const entries = (req: PayloadRequest) =>
    (req.context[ORIGINAL_SIZE] ??= []) as { slug: string; size: number | undefined }[];
  const ownIndex = (all: { slug: string }[]) => {
    for (let i = all.length - 1; i >= 0; i--) if (all[i]!.slug === collection.slug) return i;
    return -1;
  };
  const remember: CollectionBeforeOperationHook = ({ args, req }) => {
    entries(req).push({ slug: collection.slug, size: req.file?.size });
    return args;
  };
  const forget: CollectionAfterOperationHook = ({ result, req }) => {
    const all = entries(req);
    const own = ownIndex(all);
    if (own !== -1) all.splice(own, 1);
    return result;
  };
  const hook: CollectionBeforeChangeHook = ({ data, req }) => {
    const { filesize, mimeType } = data as { filesize?: unknown; mimeType?: unknown };
    const all = entries(req);
    const size = all[ownIndex(all)]?.size ?? filesize;
    if (typeof size === 'number' && typeof mimeType === 'string') {
      const cap = uploadCap(collection.slug, mimeType);
      if (size > cap) {
        throw new APIError(`Exceeded file size limit for ${collection.slug}. Limit: ${cap} bytes`, 400);
      }
    }
    return data;
  };
  return {
    ...collection,
    hooks: {
      ...collection.hooks,
      beforeOperation: [remember, ...(collection.hooks?.beforeOperation ?? [])],
      beforeChange: [hook, ...(collection.hooks?.beforeChange ?? [])],
      afterOperation: [...(collection.hooks?.afterOperation ?? []), forget],
    },
  };
}

// Runs after every other plugin, so an upload collection a plugin adds gets the cap too, with the hooks it brought.
const capAllUploads =
  (uploadCap: UploadCap): Plugin =>
  (config) => ({
    ...config,
    collections: config.collections?.map((collection) => capUploads(collection, uploadCap)),
  });

// Runs last too, so a plugin that sets `custom` itself does not drop it.
const keepAfterResponse =
  (afterResponse: AfterResponse): Plugin =>
  (config) => ({ ...config, custom: { ...config.custom, [AFTER_RESPONSE]: afterResponse } });

// With per-type caps, Payload's own limits must let the largest allowed file through, so the per-type check decides.
// Its multipart parser stops a file that reaches `fileSize` exactly, so one byte more is allowed, and the whole
// request may be larger than Payload's 50 MiB default when the video cap is: the file plus a megabyte of form fields.
function uploadLimits(fileSize: number, perType: boolean): NonNullable<Config['upload']> {
  if (!perType) return { limits: { fileSize } };
  return {
    limits: { fileSize: fileSize + 1 },
    requestSizeLimit: Math.max(PAYLOAD_DEFAULT_REQUEST_SIZE_LIMIT, fileSize + MULTIPART_OVERHEAD_BYTES),
  };
}

/**
 * The shared Payload config for a client site's CMS: Postgres on the `cms` schema, R2 media with browser uploads
 * capped at `maxUploadBytes`, the Lexical editor, locales, users and media, and types written with `declare: false`.
 * The site policy is on unless an option opts out: people-only users (`usersArePeopleOnly`), no schema push
 * (`schemaPush`) and no telemetry (`telemetry`).
 * Export its result as `payload.config.ts`'s default.
 */
export function createCmsConfig(options: CmsConfigOptions = {}): Promise<SanitizedConfig> {
  const secret = payloadSecret();
  const maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes <= 0) {
    throw new Error('maxUploadBytes must be a positive whole number of bytes');
  }
  const video = options.mediaVideo ?? false;
  const maxVideoBytes =
    typeof video === 'object' ? (video.maxBytes ?? DEFAULT_MAX_VIDEO_BYTES) : DEFAULT_MAX_VIDEO_BYTES;
  if (!Number.isSafeInteger(maxVideoBytes) || maxVideoBytes <= 0) {
    throw new Error('mediaVideo.maxBytes must be a positive whole number of bytes');
  }
  const collectionCaps = new Map<string, number>();
  for (const entry of options.storageCollections ?? []) {
    if (typeof entry === 'string' || entry.maxBytes === undefined) continue;
    if (entry.slug === MEDIA_SLUG) {
      throw new Error('storageCollections cannot give media a maxBytes: its caps are maxUploadBytes and mediaVideo');
    }
    if (!Number.isSafeInteger(entry.maxBytes) || entry.maxBytes <= 0) {
      throw new Error(`storageCollections ${entry.slug}: maxBytes must be a positive whole number of bytes`);
    }
    collectionCaps.set(entry.slug, entry.maxBytes);
  }
  // Payload has one cap for every upload (`upload.limits.fileSize`), so with video or a collection cap on it must be the
  // largest one, and the per-type and per-collection caps below hold the rest: a video's cap never applies to an image
  // or to another collection, and a collection's cap never applies to another collection or to media.
  const uploadCap: UploadCap | undefined =
    video || collectionCaps.size > 0
      ? (slug, mimeType) =>
          collectionCaps.get(slug) ??
          (video && slug === MEDIA_SLUG && MEDIA_VIDEO_MIME_TYPES.includes(mimeType) ? maxVideoBytes : maxUploadBytes)
      : undefined;
  const largestCap = Math.max(maxUploadBytes, ...(video ? [maxVideoBytes] : []), ...collectionCaps.values());
  const locales = options.locales ?? ['en'];
  if (locales.length === 0) throw new Error('locales must name at least one locale');
  const storage = options.storage ?? storageFromEnv();
  const cmsUrl = process.env.CMS_URL;

  return buildConfig({
    secret,
    serverURL: cmsUrl,
    ...(cmsUrl ? { csrf: [cmsUrl] } : {}),
    admin: {
      ...options.admin,
      user: USERS_SLUG,
      ...(options.importMapBaseDir
        ? { importMap: { ...options.admin?.importMap, baseDir: options.importMapBaseDir } }
        : {}),
    },
    collections: [
      createUsersCollection({ serviceRoles: options.serviceRoles, peopleOnly: options.usersArePeopleOnly ?? true }),
      createMediaCollection({ video: Boolean(video) }),
      ...(options.collections ?? []),
    ],
    globals: options.globals,
    ...(options.logger
      ? { logger: options.logger }
      : process.env.VERCEL
        ? { logger: { options: { level: 'info' }, destination: createLevelSplitDestination() } }
        : {}),
    editor: options.editor ?? lexicalEditor(),
    localization: { locales, defaultLocale: locales[0]!, fallback: true },
    // autoGenerate off: outside production Payload otherwise spawns `payload generate:types` on every start, which in a
    // test, a script or a directory without the config never exits. Types come from an explicit `payload generate:types`.
    typescript: {
      autoGenerate: false,
      declare: false,
      ...(options.typesOutputFile ? { outputFile: options.typesOutputFile } : {}),
    },
    upload: uploadLimits(largestCap, Boolean(uploadCap)),
    db: postgresAdapter({
      schemaName: CMS_SCHEMA,
      push: options.schemaPush ?? false,
      migrationDir: options.migrationDir,
      pool: { ...options.pool, connectionString: options.databaseUrl ?? process.env.DATABASE_URL },
    }),
    sharp: options.sharp,
    telemetry: options.telemetry ?? false,
    plugins: [
      ...(storage ? storagePlugins(storage, options.storageCollections ?? [], uploadCap) : []),
      ...(options.plugins ?? []),
      ...(uploadCap ? [capAllUploads(uploadCap)] : []),
      ...(options.afterResponse ? [keepAfterResponse(options.afterResponse)] : []),
    ],
  });
}
