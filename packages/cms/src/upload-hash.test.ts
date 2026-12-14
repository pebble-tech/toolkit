import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { CollectionBeforeChangeHook, CollectionBeforeOperationHook } from 'payload';
import { describe, expect, test } from 'vitest';

import { hashStaffUploadNames, hashStoredUploadNames, hashedStaffName, readableBase } from './index.js';

const sha8 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').slice(0, 8);

describe('readableBase', () => {
  test.each([
    ['Summer Cover (Final)!.JPG', 'summer-cover-final'],
    ['Café Ñandú.jpeg', 'cafe-nandu'],
    ['生肖系列.jpg', 'photo'],
    ['___.jpg', 'photo'],
    ['.jpg', 'jpg'],
    ['', 'photo'],
    [`${'a'.repeat(120)}.jpg`, 'a'.repeat(60)],
    [`${'a'.repeat(59)} b.jpg`, 'a'.repeat(59)],
    ['no-extension', 'no-extension'],
    ['two.dots.in.name.png', 'two-dots-in-name'],
  ])('%s -> %s', (name, base) => {
    expect(readableBase(name)).toBe(base);
  });
});

test('the source holds the combining-mark range as escapes, with no raw non-ASCII character', () => {
  const source = readFileSync(new URL('./upload-hash.ts', import.meta.url), 'utf8');
  expect(source).toContain(String.raw`/[\u0300-\u036f]/g`);
  expect(/[^\x00-\x7f]/.test(source)).toBe(false);
});

describe('hashedStaffName', () => {
  const bytes = Buffer.from('some bytes');
  const h = sha8(bytes);

  test.each([
    ['a.png/../../x', `a-png-${h}`],
    ['cover.png/x', `cover-${h}`],
    ['../../media/evil.png', `media-evil-${h}.png`],
    ['..\\..\\evil.PNG', `evil-${h}.png`],
    ['photo.toolongext', `photo-${h}`],
    ['holiday.JPG', `holiday-${h}.jpg`],
    ['.png', `png-${h}`],
    ['', `photo-${h}`],
    ['Café Ñandú.PNG', `cafe-nandu-${h}.png`],
  ])('%s -> %s', (name, stored) => {
    expect(hashedStaffName(name, bytes)).toBe(stored);
  });

  test('the same bytes give the same hash under any name, and different bytes give a different name', () => {
    expect(hashedStaffName('a.png', bytes).endsWith(`-${h}.png`)).toBe(true);
    expect(hashedStaffName('b.png', bytes).endsWith(`-${h}.png`)).toBe(true);
    expect(hashedStaffName('a.png', Buffer.from('other bytes'))).not.toBe(hashedStaffName('a.png', bytes));
  });
});

describe('hashStaffUploadNames', () => {
  const bytes = Buffer.from('picture bytes');
  type Args = Parameters<CollectionBeforeOperationHook>[0];
  const run = (
    operation: string,
    file: { name: string; data?: Buffer } | undefined,
    role = 'editor',
    skipRoles: string[] = ['importer']
  ) => {
    const req = { file, user: { role } };
    hashStaffUploadNames({ skipRoles })({ args: {}, operation, req } as unknown as Args);
    return file?.name;
  };

  test('renames a new file on create and on update', () => {
    expect(run('create', { name: 'Cover.PNG', data: bytes })).toBe(`cover-${sha8(bytes)}.png`);
    expect(run('update', { name: 'Cover.PNG', data: bytes })).toBe(`cover-${sha8(bytes)}.png`);
  });

  test('leaves a temp file (no bytes in memory) alone', () => {
    expect(run('create', { name: 'Cover.PNG', data: Buffer.alloc(0) })).toBe('Cover.PNG');
    expect(run('create', { name: 'Cover.PNG' })).toBe('Cover.PNG');
  });

  test('leaves an upload by a skipped role alone, and renames one by any other role', () => {
    expect(run('create', { name: 'Cover.PNG', data: bytes }, 'importer')).toBe('Cover.PNG');
    expect(run('create', { name: 'Cover.PNG', data: bytes }, 'admin')).toBe(`cover-${sha8(bytes)}.png`);
  });

  test('renames every role when no role is skipped', () => {
    expect(run('create', { name: 'Cover.PNG', data: bytes }, 'importer', [])).toBe(`cover-${sha8(bytes)}.png`);
  });

  test('leaves an operation with no file alone', () => {
    expect(run('update', undefined)).toBeUndefined();
  });

  test('ignores other operations', () => {
    expect(run('read', { name: 'Cover.PNG', data: bytes })).toBe('Cover.PNG');
    expect(run('delete', { name: 'Cover.PNG', data: bytes })).toBe('Cover.PNG');
  });

  test('returns the args it was given', () => {
    const args = { marker: true };
    const result = hashStaffUploadNames()({
      args,
      operation: 'create',
      req: { file: { name: 'a.png', data: bytes } },
    } as unknown as Args);
    expect(result).toBe(args);
  });
});

describe('hashStoredUploadNames', () => {
  // What Payload hands a `beforeChange` hook after `generateFileData`: `data.filename` is its own name for the file, and
  // `req.file.data` holds the bytes it will store (cropped, resized or converted), not the bytes the browser sent.
  type Args = Parameters<CollectionBeforeChangeHook>[0];
  const stored = Buffer.from('cropped bytes');
  const thumb = Buffer.from('thumb bytes');
  const run = async (
    over: {
      operation?: string;
      file?: Record<string, unknown>;
      data?: Record<string, unknown>;
      role?: string;
      sizes?: Record<string, Buffer>;
      taken?: string[];
      imageSizes?: { name: string }[];
      own?: string;
      ownFilename?: string;
    } = {},
    skipRoles: string[] = ['importer']
  ) => {
    const req = {
      file: 'file' in over ? over.file : { name: 'Cover.PNG', data: stored },
      user: { role: over.role ?? 'editor' },
      payloadUploadSizes: over.sizes,
    };
    const data = over.data ?? { filename: 'Cover.webp' };
    const taken = over.taken ?? [];
    return (await hashStoredUploadNames({ skipRoles })({
      collection: { slug: 'pictures', upload: { imageSizes: over.imageSizes ?? [] } },
      data,
      operation: over.operation ?? 'create',
      originalDoc: over.own ? { id: over.own, filename: over.ownFilename } : undefined,
      req: {
        ...req,
        payload: {
          find: ({ where }: { where: { filename: { equals: string } } }) =>
            Promise.resolve({ totalDocs: taken.includes(where.filename.equals) ? 1 : 0 }),
        },
      },
    } as unknown as Args)) as Record<string, unknown>;
  };

  test('names the file from the stored bytes and keeps the extension Payload settled on', async () => {
    expect((await run()).filename).toBe(`cover-${sha8(stored)}.webp`);
    expect((await run({ operation: 'update' })).filename).toBe(`cover-${sha8(stored)}.webp`);
  });

  test('two crops of one original get two names, the same stored bytes get one', async () => {
    const cropA = (await run({ file: { name: 'Cover.PNG', data: Buffer.from('crop a') } })).filename;
    const cropB = (await run({ file: { name: 'Cover.PNG', data: Buffer.from('crop b') } })).filename;
    const cropAgain = (await run({ file: { name: 'Cover.PNG', data: Buffer.from('crop a') } })).filename;
    expect(cropA).not.toBe(cropB);
    expect(cropAgain).toBe(cropA);
  });

  test('the sent hook gives two crops of one original the same name, which is what this hook is for', async () => {
    const sent = Buffer.from('the original');
    const once = { name: 'Cover.PNG', data: sent };
    hashStaffUploadNames()({ args: {}, operation: 'create', req: { file: once } } as never);
    const twice = { name: 'Cover.PNG', data: sent };
    hashStaffUploadNames()({ args: {}, operation: 'create', req: { file: twice } } as never);
    expect(once.name).toBe(twice.name);
  });

  test("Payload's -1 clash suffix does not reach the base", async () => {
    expect((await run({ data: { filename: 'Cover-1.webp' } })).filename).toBe(`cover-${sha8(stored)}.webp`);
  });

  test("names each generated size from the main file's final name, so a clash on the main file reaches its sizes", async () => {
    const result = await run({
      data: {
        filename: 'Cover.webp',
        sizes: { thumb: { filename: 'Cover-300x200.webp', width: 300 }, card: { filename: null } },
      },
      sizes: { thumb },
    });
    expect(result.sizes).toEqual({
      thumb: { filename: `cover-${sha8(stored)}-thumb.webp`, width: 300 },
      card: { filename: null },
    });
    const same = await run({
      data: {
        filename: 'Cover.webp',
        sizes: {
          thumb: { filename: 'Cover-300x200.webp' },
          square: { filename: 'Cover-300x200.webp' },
        },
      },
      sizes: { thumb, square: thumb },
    });
    const names = Object.values(same.sizes as Record<string, { filename: string }>).map((size) => size.filename);
    expect(new Set(names).size).toBe(2);
    const clash = await run({
      data: { filename: 'Cover.webp', sizes: { thumb: { filename: 'Cover-300x200.webp' } } },
      sizes: { thumb },
      taken: [`cover-${sha8(stored)}.webp`],
    });
    expect(clash.sizes).toEqual({ thumb: { filename: `cover-${sha8(stored)}-1-thumb.webp` } });
  });

  test('counts up like Payload when the stored bytes are already a document, but not for the document itself', async () => {
    const name = `cover-${sha8(stored)}.webp`;
    expect((await run({ taken: [name] })).filename).toBe(`cover-${sha8(stored)}-1.webp`);
    expect((await run({ taken: [name, `cover-${sha8(stored)}-1.webp`] })).filename).toBe(
      `cover-${sha8(stored)}-2.webp`
    );
    expect((await run({ operation: 'update', own: 'doc-1' })).filename).toBe(name);
  });

  test('refuses an image size that starts with digits, and two sizes whose names reduce to one', async () => {
    await expect(run({ imageSizes: [{ name: '2' }] })).rejects.toThrow(/starts with digits/);
    await expect(run({ imageSizes: [{ name: '1-thumb' }] })).rejects.toThrow(/starts with digits/);
    await expect(run({ imageSizes: [{ name: 'card_sm' }, { name: 'card-sm' }] })).rejects.toThrow(/both reduce/);
    expect((await run({ imageSizes: [{ name: 'card' }, { name: 'thumb' }] })).filename).toBe(
      `cover-${sha8(stored)}.webp`
    );
  });

  test('a re-crop of a stored file keeps one hash in the name instead of stacking them', async () => {
    const recrop = (name: string) =>
      run({ operation: 'update', own: 'doc-1', ownFilename: name, file: { name, data: stored } });
    expect((await recrop('cover-aaaa1111.png')).filename).toBe(`cover-${sha8(stored)}.webp`);
    expect((await recrop('cover-aaaa1111-2.png')).filename).toBe(`cover-${sha8(stored)}.webp`);
    const long = `${'a'.repeat(56)}-aaaa1111.png`;
    expect((await recrop(long)).filename).toBe(`${'a'.repeat(56)}-${sha8(stored)}.webp`);
  });

  test('a new upload whose name ends like a hash keeps it', async () => {
    expect((await run({ file: { name: 'img-12345678.jpg', data: stored } })).filename).toBe(
      `img-12345678-${sha8(stored)}.webp`
    );
  });

  test('stops looking for a free name after 1000 tries', async () => {
    const taken = [
      `cover-${sha8(stored)}.webp`,
      ...Array.from({ length: 1001 }, (_, i) => `cover-${sha8(stored)}-${i + 1}.webp`),
    ];
    await expect(run({ taken })).rejects.toThrow(/no free filename/);
  });

  test('leaves a temp file, a signed browser upload, a skipped role and a save with no file alone', async () => {
    expect((await run({ file: { name: 'Cover.PNG', data: Buffer.alloc(0) } })).filename).toBe('Cover.webp');
    expect((await run({ file: { name: 'Cover.PNG', data: stored, clientUploadContext: {} } })).filename).toBe(
      'Cover.webp'
    );
    expect((await run({ role: 'importer' })).filename).toBe('Cover.webp');
    expect((await run({ file: undefined })).filename).toBe('Cover.webp');
    expect((await run({ data: { title: 'no file' } })).filename).toBeUndefined();
  });

  test('renames every role when no role is skipped, and ignores other operations', async () => {
    expect((await run({ role: 'importer' }, [])).filename).toBe(`cover-${sha8(stored)}.webp`);
    expect((await run({ operation: 'read' })).filename).toBe('Cover.webp');
  });
});
