import { createHash } from 'node:crypto';
import type { CollectionBeforeChangeHook, CollectionBeforeOperationHook } from 'payload';

import { hasRole } from './access.js';

/**
 * The readable part of a stored upload name: the name without its extension, accents stripped, lowercased, every run of
 * characters outside `a-z0-9` turned into one `-`, trimmed, at most 60 characters, `photo` when nothing is left.
 */
export function readableBase(name: string): string {
  const dot = name.lastIndexOf('.');
  const base = (dot > 0 ? name.slice(0, dot) : name)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return base || 'photo';
}

/**
 * The stored name of a staff upload: `<readable base>-<sha8>` and the extension, kept only when it is `.` and 1 to 5
 * lowercase letters or digits.
 */
export function hashedStaffName(name: string, bytes: Buffer): string {
  const dot = name.lastIndexOf('.');
  const raw = dot > 0 ? name.slice(dot).toLowerCase() : '';
  // An extension that is not `.` and 1 to 5 letters or digits (`./../x`, `.png/x`) is dropped, so the name can never
  // carry a path. The base is already only [a-z0-9-] (readableBase).
  const ext = /^\.[a-z0-9]{1,5}$/.test(raw) ? raw : '';
  const sha8 = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
  return `${readableBase(name)}-${sha8}${ext}`;
}

export interface HashStaffUploadNamesOptions {
  /** Roles whose uploads keep their name, such as an importer that already names its files by a hash of its own. */
  skipRoles?: readonly string[];
}

/**
 * A `beforeOperation` hook for an upload collection: a new file's stored name carries a hash of its bytes,
 * `<readable base>-<first 8 hex of the sha256>.<ext>`. Without it, deleting `cover.webp` and uploading a different
 * `cover.png` reuses the key `cover.webp`, and browsers and the CDN keep showing the old picture at that URL. Payload
 * then applies its own extension conversion and adds `-1` on a clash, both after this hook (it reads `file.name`, then
 * makes the name safe). A hash of digits only is counted up by Payload's clash rule rather than suffixed with `-1`:
 * still a new name, nothing overwritten.
 *
 * Only a new file is renamed (a create or update that carries a file with its bytes in memory). A save with no file,
 * a temp file (no bytes in memory) and an upload by a role in `skipRoles` keep their name. The hook only sees a file
 * that goes through the CMS: a storage collection must be `clientUploads: false`, or the browser's signed upload skips
 * it. It hashes the bytes the browser sent, so two crops of one original share a name: use `hashStoredUploadNames` when
 * the collection crops, resizes or converts. Do not add the hook to a collection whose importer already names files `<slug>-<sha8>` unless the importer's
 * role is in `skipRoles`, or every key it set would change.
 */
export function hashStaffUploadNames(options: HashStaffUploadNamesOptions = {}): CollectionBeforeOperationHook {
  const skipRoles = options.skipRoles ?? [];
  return ({ args, operation, req }) => {
    if (operation !== 'create' && operation !== 'update') return args;
    const file = req.file;
    if (!file?.data?.length || hasRole(req.user, ...skipRoles)) return args;
    file.name = hashedStaffName(file.name, file.data);
    return args;
  };
}

// `filename` is unique. Payload's own `-1` clash rule ran on the name before the hash, so the same stored bytes uploaded
// twice (the same picture for two documents) would now fail validation; count up the same way it does.
async function freeFilename(
  name: string,
  slug: string,
  own: { id?: unknown } | undefined,
  req: Parameters<CollectionBeforeChangeHook>[0]['req']
): Promise<string> {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 0; ; n++) {
    if (n > 1000) throw new Error(`hashStoredUploadNames: no free filename for ${name} after 1000 tries`);
    const candidate = n === 0 ? name : `${stem}-${n}${ext}`;
    const { totalDocs } = await req.payload.find({
      collection: slug as never,
      where: { filename: { equals: candidate }, ...(own?.id ? { id: { not_equals: own.id } } : {}) } as never,
      limit: 1,
      depth: 0,
      pagination: false,
      overrideAccess: true,
      req,
    });
    if (totalDocs === 0) return candidate;
  }
}

// A size key is `<main stem>-<readableBase(size name)>`. A base that starts with digits equals the `-<n>` clash suffix of a second
// document's main file (or its size key), and two names with one base (`card_sm`, `card-sm`) would share a key, so both are refused.
function assertDistinctSizeNames(upload: unknown): void {
  const sizes =
    (typeof upload === 'object' && upload ? (upload as { imageSizes?: { name: string }[] }).imageSizes : []) ?? [];
  const seen = new Map<string, string>();
  for (const { name } of sizes) {
    const base = readableBase(name);
    if (/^\d+(-|$)/.test(base)) {
      throw new Error(
        `hashStoredUploadNames: image size "${name}" starts with digits; rename it (such as "size-${name}")`
      );
    }
    const other = seen.get(base);
    if (other !== undefined) {
      throw new Error(
        `hashStoredUploadNames: image sizes "${other}" and "${name}" both reduce to "${base}"; rename one`
      );
    }
    seen.set(base, name);
  }
}

/**
 * A `beforeChange` hook for an upload collection: the stored name carries a hash of the bytes Payload will store, not the
 * bytes the browser sent. Payload processes the file in `generateFileData`, before any `beforeChange` hook: a crop or
 * resize from the admin's `EditUpload`, the collection's `resizeOptions` and `formatOptions`, and each `imageSizes`
 * file. A hook at that point sees the result in `req.file.data` and `req.payloadUploadSizes`, and the storage plugin
 * uploads (in its `afterChange`) under `data.filename` and `data.sizes[name].filename`, so renaming them here renames
 * the keys. Two crops of one original so get two names; `hashStaffUploadNames`, which hashes the sent bytes, gives them
 * one.
 *
 * The name is `<readable base of the sent name>-<sha8 of the stored bytes>.<extension Payload settled on>`, so a
 * `formatOptions` conversion to webp gives `.webp`, and Payload's `-1` clash suffix never reaches the base. Each
 * generated size is named from the main file's final name (`cover-<sha8>-thumb.png`), so no two documents, and no two sizes of one document, share a key. The format is the same as
 * `hashStaffUploadNames`, so a site that swaps one for the other keeps its names for an uncropped, unconverted upload.
 *
 * A hash Payload's re-crop hands back inside the sent name (`cover-1a2b3c4d.png`) is dropped before the new one is added.
 * An image size whose name starts with digits, or two sizes whose names reduce to one, throw on the first upload.
 * `filename` is unique, so the same stored bytes uploaded for a second document are stored as `<name>-1`, as Payload
 * does for a clash.
 *
 * Use it instead of `hashStaffUploadNames`, not with it. A save with no new file, a temp file (no bytes in memory), a
 * browser-signed upload and an upload by a role in `skipRoles` keep the name Payload gave them. The collection must
 * not keep local files (`disableLocalStorage`, the storage plugin's default): Payload writes those under the name it
 * chose before this hook runs. The storage collection must be `clientUploads: false`.
 */
export function hashStoredUploadNames(options: HashStaffUploadNamesOptions = {}): CollectionBeforeChangeHook {
  const skipRoles = options.skipRoles ?? [];
  return async ({ collection, data, operation, originalDoc, req }) => {
    if (operation !== 'create' && operation !== 'update') return data;
    const file = req.file;
    if (!file?.data?.length || file.clientUploadContext || hasRole(req.user, ...skipRoles)) return data;
    if (typeof data.filename !== 'string') return data;
    assertDistinctSizeNames(collection.upload);
    // A re-crop with no new file refetches the stored `cover-<sha8>.png` (the name is the stored document's own): drop the
    // hash it carries, or the name grows. A new upload keeps whatever its name ends in.
    const refetch =
      operation === 'update' && (originalDoc as { filename?: unknown } | undefined)?.filename === file.name;
    const sent = readableBase(refetch ? file.name.replace(/-[0-9a-f]{8}(-\d+)?(?=\.[^.]*$|$)/i, '') : file.name);
    const dot = data.filename.lastIndexOf('.');
    const hashed = hashedStaffName(`${sent}${dot > 0 ? data.filename.slice(dot) : ''}`, file.data);
    const filename = await freeFilename(hashed, collection.slug, originalDoc, req);
    const next: Record<string, unknown> = { ...data, filename };
    // A size is named from the main file's final name, which is unique to the document: the same size bytes under two
    // documents (identical uploads, or two crops with one thumbnail) must not share a key, or deleting one document
    // deletes the other's thumbnail.
    const stem = filename.slice(0, filename.lastIndexOf('.') > 0 ? filename.lastIndexOf('.') : undefined);
    const sizes = data.sizes as Record<string, { filename?: string | null } | undefined> | undefined;
    const buffers = req.payloadUploadSizes;
    if (sizes && buffers) {
      next.sizes = Object.fromEntries(
        Object.entries(sizes).map(([name, size]) => {
          if (!size?.filename || !buffers[name]) return [name, size];
          const ext = /(\.[a-z0-9]{1,5})$/i.exec(size.filename)?.[1]?.toLowerCase() ?? '';
          return [name, { ...size, filename: `${stem}-${readableBase(name)}${ext}` }];
        })
      );
    }
    return next;
  };
}
