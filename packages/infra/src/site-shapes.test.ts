import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { assertOnePage, branchPolicies, passFolderIds, passItems } from './site-shapes.js';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8'));

// A value in a wrong place must never be quoted back: pass-cli's item list holds passwords.
const SECRET = 'SECRET-must-never-be-printed';
const message = (read: () => unknown): string => {
  try {
    read();
  } catch (error) {
    return (error as Error).message;
  }
  return '';
};

describe('pass-cli item list (the committed synthetic fixture of 2.7.0 output)', () => {
  it('reads each item title and folder from the fixture', () => {
    expect(passItems(fixture('pass-cli-2.7.0-item-list.json'))).toEqual([
      { title: 'CMS Pebbletech Staging Admin', folderId: 'fold-pw' },
      { title: 'Another login', folderId: 'fold-ip' },
    ]);
  });

  it('reads a bare array too, and an item that sits in no folder', () => {
    expect(passItems([{ title: 'Loose' }])).toEqual([{ title: 'Loose', folderId: undefined }]);
  });

  it.each([
    ['an object without items', { not_items: [] }, /expected a JSON array or \{"items": \[\.\.\.\]\}, found an object/],
    ['a string', 'items', /found a string/],
    ['null', null, /found null/],
    ['items that is not an array', { items: { 0: { title: 'x' } } }, /expected a JSON array/],
    ['an item that is a string', [`${SECRET}`], /item 0 has no title/],
    ['an item without a title', [{ title: 'ok' }, { content: { password: SECRET } }], /item 1 has no title/],
    ['a title that is not a string', [{ title: 42, password: SECRET }], /item 0 has no title/],
  ])('throws on %s, and never echoes a value', (_, shape, expected) => {
    const text = message(() => passItems(shape));
    expect(text).toMatch(expected);
    expect(text).not.toContain(SECRET);
  });
});

describe('pass-cli folder list', () => {
  it('reads the ids of a bare array', () => {
    expect(passFolderIds([{ id: 'a', share_id: 's', content: { name: 'Products' } }, { id: 'b' }])).toEqual(['a', 'b']);
  });

  it.each([
    ['an object', { folders: [] }, /expected a JSON array, found an object/],
    ['an entry without an id', [{ id: 'a' }, { name: SECRET }], /entry 1 has no string "id"/],
    ['a numeric id', [{ id: 7 }], /entry 0 has no string "id"/],
  ])('throws on %s, and never echoes a value', (_, shape, expected) => {
    const text = message(() => passFolderIds(shape));
    expect(text).toMatch(expected);
    expect(text).not.toContain(SECRET);
  });
});

describe('gh deployment branch policies', () => {
  const page = (branch_policies: unknown) => ({ total_count: 1, branch_policies });

  it('reads every page', () => {
    expect(
      branchPolicies([
        page([{ id: 1, name: 'main', type: 'branch', node_id: 'x' }]),
        page([
          { id: 2, name: '[0-9]*', type: 'tag' },
          { id: 3, name: 'older' },
        ]),
      ])
    ).toEqual([
      { id: 1, name: 'main', type: 'branch' },
      { id: 2, name: '[0-9]*', type: 'tag' },
      { id: 3, name: 'older', type: undefined },
    ]);
  });

  it.each([
    [
      'branch_policies that is an object',
      [page({ main: SECRET })],
      /page 0 has no "branch_policies" array, found an object/,
    ],
    ['branch_policies that is a string', [page(SECRET)], /found a string/],
    ['a page without branch_policies', [{ total_count: 0 }], /page 0 has no "branch_policies" array, found undefined/],
    ['pages that are not an array', { branch_policies: [] }, /expected the pages as a JSON array/],
    ['a policy that is a string', [page([SECRET])], /page 0, policy 0 is a string, not an object/],
    ['a policy without an id', [page([{ name: 'main' }])], /policy 0 has no integer "id"/],
    ['a policy id that is a string', [page([{ id: '9', name: 'main' }])], /policy 0 has no integer "id"/],
    ['a policy without a name', [page([{ id: 1, type: SECRET }])], /policy 0 has no string "name"/],
    ['a type that is not a string', [page([{ id: 1, name: 'main', type: 5 }])], /"type" that is not a string/],
  ])('throws on %s, and never echoes a value', (_, shape, expected) => {
    const text = message(() => branchPolicies(shape));
    expect(text).toMatch(expected);
    expect(text).not.toContain(SECRET);
  });
});

describe('cf list paging (result_info on stderr)', () => {
  it.each([
    ['one page', 'result_info: {"page":1,"per_page":20,"count":3,"total_count":3,"total_pages":1}\n'],
    ['a count only', '{"count":2}'],
    ['no result_info', ''],
    ['stderr that is not JSON', 'warning: {not json}\n'],
    ['a stray brace on another line, and one page', 'warning: {oops\nresult_info: {"count":1,"total_count":1}\n}\n'],
  ])('accepts %s', (_, stderr) => {
    expect(message(() => assertOnePage('cf x list', stderr))).toBe('');
  });

  it.each([
    ['more pages', '{"page":1,"count":20,"total_count":45,"total_pages":3}'],
    ['a total beyond the count', 'result_info: {"count":1,"total_count":2}'],
    ['a stray brace on another line', 'note: {oops\nresult_info: {"count":1,"total_count":2,"total_pages":2}\nend }\n'],
    ['result_info nested in an object', '{"result_info":{"count":1,"total_pages":3}}'],
  ])('refuses %s, naming only the numbers', (_, stderr) => {
    const text = message(() => assertOnePage('cf x list', stderr));
    expect(text).toContain('cf x list: the list has more than one page');
  });
});
