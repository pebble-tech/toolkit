import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { CollectionBeforeOperationHook } from 'payload';
import { describe, expect, test } from 'vitest';

import { hashStaffUploadNames, hashedStaffName, readableBase } from './index.js';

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
