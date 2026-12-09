// The output of `pass-cli` and `gh`, read for `pebble-infra site bootstrap`. Each reader takes the parsed JSON, reads only
// the keys the bootstrap needs and throws when the shape is not the one it expects. A shape read as "nothing there" would
// mint a second login and password, or leave a broader deployment policy in place, so a change in a CLI's output stops the
// run. The output of `pass-cli item list` can hold the secrets themselves: an error names a key path or an index and the
// JSON type found, and never a value.

const kind = (value: unknown): string =>
  value === null || value === undefined
    ? String(value)
    : Array.isArray(value)
      ? 'an array'
      : `${typeof value === 'object' ? 'an' : 'a'} ${typeof value}`;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The string at a dotted path (`content.title`), or undefined when any step is missing or it is not a non-empty string. */
function stringAt(record: Record<string, unknown>, path: string): string | undefined {
  const value = path.split('.').reduce<unknown>((at, key) => (isObject(at) ? at[key] : undefined), record);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function firstString(record: Record<string, unknown>, paths: readonly string[]): string | undefined {
  for (const path of paths) {
    const value = stringAt(record, path);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** `pass-cli folder list --output json` (2.7.0): a bare array of `{ id, ... }`; only `id` is read. */
export function passFolderIds(value: unknown): string[] {
  const what = 'pass-cli folder list';
  if (!Array.isArray(value)) throw new Error(`${what}: expected a JSON array, found ${kind(value)}`);
  return value.map((folder: unknown, index) => {
    const id = isObject(folder) ? stringAt(folder, 'id') : undefined;
    if (id === undefined) throw new Error(`${what}: entry ${index} has no string "id"`);
    return id;
  });
}

export interface PassItem {
  title: string;
  /** `item_type` as the output gives it; undefined when it has none. */
  itemType: string | undefined;
  /** Undefined for an item the output puts in no folder (the vault's root). */
  folderId: string | undefined;
}

/**
 * `pass-cli item list --output json` (2.7.0, captured on the Mac): an object `{ folders: [...], items: [...] }`. Each
 * item has `id`, `share_id`, `vault_id`, `folder_id`, `title`, `item_type`, `state`, `flags`, `create_time` and
 * `modify_time`; only `title` and `folder_id` are read. A top-level array, or no `items` array, is refused.
 */
export function passItems(value: unknown): PassItem[] {
  const what = 'pass-cli item list';
  const list = isObject(value) ? value.items : undefined;
  if (!Array.isArray(list)) {
    throw new Error(`${what}: expected a JSON object with an "items" array, found ${kind(value)}`);
  }
  return list.map((item: unknown, index) => {
    const title = isObject(item) ? stringAt(item, 'title') : undefined;
    if (!isObject(item) || title === undefined) throw new Error(`${what}: item ${index} has no string "title"`);
    return { title, itemType: stringAt(item, 'item_type'), folderId: stringAt(item, 'folder_id') };
  });
}

// Item types that are not logins (notes, aliases, cards ...). The capture's `item_type` values are redacted, so a login's own
// is not confirmed: an item is a login unless its type is one of these, which errs toward "found" (stop) not "mint again".
const NOT_LOGIN = new Set(['note', 'alias', 'creditcard', 'identity', 'sshkey', 'wifi', 'custom']);

/** True unless the item is a note, alias, card or another type that is not a login. */
export function isLogin(item: PassItem): boolean {
  return item.itemType === undefined || !NOT_LOGIN.has(item.itemType.toLowerCase().replace(/[\s_-]/g, ''));
}

export interface BranchPolicy {
  id: number;
  name: string;
  type: string | undefined;
}

/** `gh api --paginate --slurp .../deployment-branch-policies`: an array of pages, each `{ branch_policies: [...] }`. */
export function branchPolicies(pages: unknown): BranchPolicy[] {
  const what = 'gh deployment-branch-policies';
  if (!Array.isArray(pages)) throw new Error(`${what}: expected the pages as a JSON array, found ${kind(pages)}`);
  return pages.flatMap((page: unknown, pageIndex) => {
    const list = isObject(page) ? page.branch_policies : undefined;
    if (!Array.isArray(list)) {
      throw new Error(`${what}: page ${pageIndex} has no "branch_policies" array, found ${kind(list)}`);
    }
    return list.map((policy: unknown, index) => {
      const where = `page ${pageIndex}, policy ${index}`;
      if (!isObject(policy)) throw new Error(`${what}: ${where} is ${kind(policy)}, not an object`);
      const { id, name, type } = policy;
      if (typeof id !== 'number' || !Number.isInteger(id)) throw new Error(`${what}: ${where} has no integer "id"`);
      if (typeof name !== 'string') throw new Error(`${what}: ${where} has no string "name"`);
      if (type !== undefined && typeof type !== 'string')
        throw new Error(`${what}: ${where} has a "type" that is not a string`);
      return { id, name, type };
    });
  });
}

/**
 * The line `cf` (1.0.0-beta.32) prints on stderr for every list call, captured on the Mac: `result_info: ` and then
 * compact JSON with `page`, `per_page`, `count`, `total_count` and `total_pages` (key order varies), exit 0. A list with
 * `total_pages` above 1 stops the run: the page on stdout is not the whole list, and a record or account past it would
 * read as missing. No such line, or one that is not that JSON, stops the run too: it cannot be told whether the list is
 * complete.
 */
export function assertOnePage(what: string, stderr: string): void {
  const line = stderr.split(/\r?\n/).find((l) => l.startsWith('result_info: '));
  let info: unknown;
  try {
    info = line === undefined ? undefined : JSON.parse(line.slice('result_info: '.length));
  } catch {
    info = undefined;
  }
  const pages = isObject(info) ? info.total_pages : undefined;
  if (typeof pages !== 'number') {
    throw new Error(
      `${what}: cf printed no \`result_info: {...}\` line with a numeric total_pages on stderr, so bootstrap cannot tell ` +
        'whether the list is complete'
    );
  }
  if (pages > 1) {
    throw new Error(
      `${what}: the list has ${pages} pages and bootstrap reads one; it stops rather than treat the rest as missing`
    );
  }
}

/** `gh api --paginate --slurp .../environments`: an array of pages, each `{ environments: [{ name, ... }] }`. */
export function ghEnvironmentNames(pages: unknown): string[] {
  const what = 'gh environments';
  if (!Array.isArray(pages)) throw new Error(`${what}: expected the pages as a JSON array, found ${kind(pages)}`);
  return pages.flatMap((page: unknown, pageIndex) => {
    const list = isObject(page) ? page.environments : undefined;
    if (!Array.isArray(list)) throw new Error(`${what}: expected each page to hold an environments list`);
    return list.map((env: unknown, index) => {
      const name = isObject(env) ? stringAt(env, 'name') : undefined;
      if (name === undefined) throw new Error(`${what}: page ${pageIndex}, environment ${index} has no string "name"`);
      return name;
    });
  });
}

/** `gh secret list --json name`: an array of `{ name }`; `[]` is a list of no secrets. */
export function ghSecretNames(list: unknown): string[] {
  const what = 'gh secret list';
  if (!Array.isArray(list)) throw new Error(`${what}: expected a JSON array, found ${kind(list)}`);
  return list.map((entry: unknown, index) => {
    const name = isObject(entry) ? stringAt(entry, 'name') : undefined;
    if (name === undefined) throw new Error(`${what}: entry ${index} has no string "name"`);
    return name;
  });
}
