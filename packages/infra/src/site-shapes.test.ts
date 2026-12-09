import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  assertOnePage,
  branchPolicies,
  ghEnvironmentNames,
  ghSecretNames,
  isLogin,
  passFolderIds,
  passItems,
} from './site-shapes.js';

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

// The committed file is pass-cli 2.7.0's real output with every value redacted (titles and folder names are REDACTED), so a
// test that needs a title or a folder builds it by changing a clone of the parsed fixture, never the file.
const captured = () =>
  fixture('pass-cli-2.7.0-item-list.json') as { folders: Record<string, unknown>[]; items: Record<string, unknown>[] };

describe('pass-cli item list (the captured fixture of 2.7.0 output)', () => {
  it('reads each item title and folder from the captured fixture', () => {
    expect(passItems(captured())).toEqual([
      { title: 'REDACTED', itemType: 'REDACTED', folderId: 'REDACTED' },
      { title: 'REDACTED', itemType: 'REDACTED', folderId: 'REDACTED' },
    ]);
  });

  it('reads the title and folder of a clone with them set, and an item in no folder', () => {
    const list = captured();
    list.items[0]!.title = 'CMS Pebbletech Staging Admin';
    list.items[0]!.folder_id = 'fold-pw';
    list.items[1]!.folder_id = null;
    expect(passItems(list)).toEqual([
      { title: 'CMS Pebbletech Staging Admin', itemType: 'REDACTED', folderId: 'fold-pw' },
      { title: 'REDACTED', itemType: 'REDACTED', folderId: undefined },
    ]);
  });

  it.each([
    [
      'a top-level array (the earlier guess)',
      [{ title: 'Loose' }],
      /expected a JSON object with an "items" array, found an array/,
    ],
    ['an object without items', { folders: [] }, /expected a JSON object with an "items" array, found an object/],
    ['a string', 'items', /found a string/],
    ['null', null, /found null/],
    [
      'items that is not an array',
      { folders: [], items: { 0: { title: 'x' } } },
      /expected a JSON object with an "items" array/,
    ],
    ['an item that is a string', { items: [SECRET] }, /item 0 has no string "title"/],
    [
      'an item without a title',
      { items: [{ title: 'ok' }, { content: { password: SECRET } }] },
      /item 1 has no string "title"/,
    ],
    ['a title that is not a string', { items: [{ title: 42, password: SECRET }] }, /item 0 has no string "title"/],
    [
      'a title under content (an earlier guess)',
      { items: [{ content: { title: 'x', password: SECRET } }] },
      /item 0 has no string "title"/,
    ],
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

describe('cf list paging (result_info on stderr, as captured on the Mac)', () => {
  it.each([
    ['one page', 'result_info: {"page":1,"per_page":100,"count":91,"total_count":91,"total_pages":1}\n'],
    ['another key order', 'result_info: {"page":1,"per_page":20,"total_pages":1,"count":1,"total_count":1}\n'],
    ['a warning line before it', 'warning: {oops\nresult_info: {"page":1,"total_pages":1}\n'],
  ])('accepts %s', (_, stderr) => {
    expect(message(() => assertOnePage('cf x list', stderr))).toBe('');
  });

  it('says only that the list is incomplete, never that nothing was written (earlier writes remain)', () => {
    const text = message(() => assertOnePage('cf x list', 'result_info: {"total_pages":3}\n'));
    expect(text).not.toMatch(/nothing was written/i);
  });

  it('refuses a list of 46 pages, naming only the number', () => {
    const stderr = 'result_info: {"page":1,"per_page":2,"count":2,"total_count":91,"total_pages":46}\n';
    expect(message(() => assertOnePage('cf x list', stderr))).toBe(
      'cf x list: the list has 46 pages and bootstrap reads one; it stops rather than treat the rest as missing'
    );
  });

  it.each([
    ['no line', ''],
    ['no prefix', '{"page":1,"total_pages":1}\n'],
    ['JSON that does not parse', 'result_info: {nope\n'],
    ['no total_pages', 'result_info: {"page":1,"count":2}\n'],
    ['a total_pages that is a string', 'result_info: {"total_pages":"1"}\n'],
  ])('stops on %s, since it cannot tell whether the list is complete', (_, stderr) => {
    expect(message(() => assertOnePage('cf x list', stderr))).toContain(
      'cf x list: cf printed no `result_info: {...}` line'
    );
  });
});

describe('gh environment and secret lists', () => {
  it('reads every name, and an empty secret list as no secrets', () => {
    expect(
      ghEnvironmentNames([{ environments: [{ name: 'staging' }] }, { environments: [{ name: 'production' }] }])
    ).toEqual(['staging', 'production']);
    expect(ghSecretNames([])).toEqual([]);
    expect(ghSecretNames([{ name: 'PG_ADMIN_URL' }])).toEqual(['PG_ADMIN_URL']);
  });

  it.each([
    [
      'an environment without a name',
      () => ghEnvironmentNames([{ environments: [{}] }]),
      /page 0, environment 0 has no string "name"/,
    ],
    [
      'an environment name that is empty',
      () => ghEnvironmentNames([{ environments: [{ name: '' }] }]),
      /has no string "name"/,
    ],
    [
      'a page without environments',
      () => ghEnvironmentNames([{ total_count: 0 }]),
      /each page to hold an environments list/,
    ],
    [
      'environment pages that are not an array',
      () => ghEnvironmentNames({ environments: [] }),
      /expected the pages as a JSON array/,
    ],
    ['a secret without a name', () => ghSecretNames([{ name: 'A' }, {}]), /entry 1 has no string "name"/],
    ['a secret that is a string', () => ghSecretNames([SECRET]), /entry 0 has no string "name"/],
    [
      'a secret list that is an object',
      () => ghSecretNames({ name: SECRET }),
      /expected a JSON array, found an object/,
    ],
  ])('throws on %s, and never echoes a value', (_, read, expected) => {
    const text = message(read);
    expect(text).toMatch(expected);
    expect(text).not.toContain(SECRET);
  });
});

describe('which pass-cli items count as the login', () => {
  const item = (itemType: string | undefined) => ({ title: 't', folderId: 'f', itemType });

  it.each([['login'], ['Login'], [undefined], ['something-new']])('counts item_type %s', (type) => {
    expect(isLogin(item(type))).toBe(true);
  });

  it.each([['note'], ['Note'], ['alias'], ['credit_card'], ['CreditCard'], ['identity']])(
    'does not count item_type %s',
    (type) => {
      expect(isLogin(item(type))).toBe(false);
    }
  );
});
