import { createHash } from 'node:crypto';
import type { CollectionBeforeOperationHook } from 'payload';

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
 * it. Do not add the hook to a collection whose importer already names files `<slug>-<sha8>` unless the importer's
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
