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

/** The key paths read from an item, in the order tried. The shape of 2.7.0's output is not captured yet (WEB-87). */
export const PASS_ITEM_TITLE = ['title', 'content.title', 'name'] as const;
export const PASS_ITEM_FOLDER = ['folder_id', 'folderId', 'folder.id'] as const;

export interface PassItem {
  title: string;
  /** Undefined for an item the output puts in no folder (the vault's root). */
  folderId: string | undefined;
}

/** `pass-cli item list --output json`: a bare array, or `{ "items": [...] }`; each item's title and folder are read. */
export function passItems(value: unknown): PassItem[] {
  const what = 'pass-cli item list';
  const list = Array.isArray(value) ? value : isObject(value) ? value.items : undefined;
  if (!Array.isArray(list)) throw new Error(`${what}: expected a JSON array or {"items": [...]}, found ${kind(value)}`);
  return list.map((item: unknown, index) => {
    const title = isObject(item) ? firstString(item, PASS_ITEM_TITLE) : undefined;
    if (!isObject(item) || title === undefined) {
      throw new Error(`${what}: item ${index} has no title at any of ${PASS_ITEM_TITLE.join(', ')}`);
    }
    return { title, folderId: firstString(item, PASS_ITEM_FOLDER) };
  });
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
 * The `result_info` a `cf` list command prints on stderr (the Cloudflare API's paging: `page`, `per_page`, `count`,
 * `total_count`, `total_pages`). A list that has more pages than the one on stdout stops the run: `cf`'s paging flags
 * are not checked, and a record or account past the first page would read as missing. Stderr that holds no such object
 * (or no counts) is not a refusal; the message carries the numbers only.
 */
export function assertOnePage(what: string, stderr: string): void {
  const text = /\{[\s\S]*\}/.exec(stderr)?.[0];
  if (text === undefined) return;
  let info: unknown;
  try {
    info = JSON.parse(text);
  } catch {
    return;
  }
  if (!isObject(info)) return;
  const { count, total_count: total, total_pages: pages } = info;
  const more =
    (typeof pages === 'number' && pages > 1) ||
    (typeof total === 'number' && typeof count === 'number' && total > count);
  if (more) {
    throw new Error(
      `${what}: the list has more than one page (count ${String(count)}, total ${String(total)}, pages ${String(pages)}); ` +
        'bootstrap reads one page and stops rather than treat the rest as missing. Nothing was written'
    );
  }
}
