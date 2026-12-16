// `@pebbletech/cms-site/testing`: a site's built output behind a stand-in for Vercel's routing and ISR cache, and the
// checks every site with stored pages needs. Framework-free: a check throws an AssertionError, so a test awaits it.
//
// The stand-in follows Vercel's docs: the routes of config.json in order, a Prerender function's stored copy, purge by tag,
// and which statuses are stored. Where the docs are silent it does the worst: one copy for every host, a function that
// sees another host and none of the query string, and a captured path that is decoded on its way to the function. What it
// proves is that this build is safe under those rules, not that Vercel follows them: that needs a deployment.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ISR_FUNCTION_HEADER, NOINDEX, directsNoindex, type StoredPages } from './stored-pages.js';

export interface OutputRoute {
  src?: string;
  dest?: string;
  handle?: string;
  continue?: boolean;
  headers?: Record<string, string>;
  status?: number;
  missing?: { type: string; value: string }[];
}
export interface Prerender {
  expiration: number | false;
  allowQuery?: string[];
  exposeErrBody?: boolean;
}
export interface SiteOutput {
  functions: string;
  routes: OutputRoute[];
  /** The ISR functions by name, such as `/about-us-isr`, with their settings. */
  prerender: Record<string, Prerender>;
  /** The output's symlinks, relative to `functions`. */
  symlinks: string[];
  /** The function a path goes to, with the values its route captured. */
  route(pathname: string): { name: string; groups: Record<string, string> };
}
export interface Reply {
  status: number;
  headers: Headers;
  body: string;
  /** What `x-vercel-cache` would say; null for an answer of the plain server function. */
  cache: 'HIT' | 'STALE' | 'MISS' | null;
}
export interface VercelStandIn {
  output: SiteOutput;
  /** A request to the site on this host. `init` reaches the plain server function only: an ISR function sees none of it. */
  ask(host: string, path: string, init?: RequestInit): Promise<Reply>;
  /** Forgets every stored copy, as a release does. */
  clear(): void;
  stop(): void;
}

interface Handler {
  fetch(request: Request, context: object): Promise<Response>;
}
interface Copy {
  status: number;
  headers: [string, string][];
  body: string;
  tags: string[];
  stale: boolean;
}

const STORED = [200, 301, 302, 307, 308, 404, 410];
const CONTEXT = Symbol.for('@vercel/request-context');

/**
 * `vite build` of the site at `directory` (apps/marketing) into a directory of its own under node_modules: git ignores it,
 * and the server code in it still finds the app's packages.
 */
export function buildSite(directory: string, env: Record<string, string> = {}): { out: string; remove: () => void } {
  mkdirSync(join(directory, 'node_modules'), { recursive: true });
  const root = mkdtempSync(join(realpathSync(directory), 'node_modules/.isr-build-'));
  const out = join(root, 'output');
  const nitro = { buildDir: join(root, 'nitro'), output: { dir: out } };
  const code = `const { createBuilder } = await import('vite');
    await (await createBuilder({ logLevel: 'error', nitro: ${JSON.stringify(nitro)} })).buildApp();`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production', ...env },
  });
  const remove = () => rmSync(root, { recursive: true, force: true });
  if (run.status !== 0) {
    remove();
    throw new Error(`the build failed\n${run.stdout}${run.stderr}`);
  }
  return { out, remove };
}

/** What a build wrote for Vercel, read from its output directory. */
export function readOutput(out: string): SiteOutput {
  const functions = resolve(out, 'functions');
  const { routes } = JSON.parse(readFileSync(join(out, 'config.json'), 'utf8')) as { routes: OutputRoute[] };
  const entries = readdirSync(functions, { recursive: true, withFileTypes: true }).map((entry) => ({
    path: join(entry.parentPath, entry.name).slice(functions.length),
    link: entry.isSymbolicLink(),
  }));
  const suffix = '.prerender-config.json';
  const prerender = Object.fromEntries(
    entries
      .filter(({ path }) => path.endsWith(suffix))
      .map(({ path }) => [
        path.slice(0, -suffix.length),
        JSON.parse(readFileSync(join(functions, path), 'utf8')) as Prerender,
      ])
  );
  const route = (pathname: string) => {
    // A function can be asked for by its own name: nothing is captured then.
    const own = decodeURI(pathname);
    if (own in prerender) return { name: own, groups: {} };
    for (const { src, dest } of routes.slice(filesystem(routes) + 1)) {
      const match = src && dest ? new RegExp(`^(?:${src})$`).exec(pathname) : null;
      if (match) return { name: dest!.split('?')[0]!, groups: { ...match.groups } };
    }
    throw new Error(`no route for ${pathname}`);
  };
  return { functions, routes, prerender, symlinks: entries.filter((e) => e.link).map((e) => e.path.slice(1)), route };
}

const filesystem = (routes: OutputRoute[]) => routes.findIndex((route) => route.handle === 'filesystem');

/** Serves a build as Vercel would. One at a time: it is what `@vercel/functions` finds at run time in this process. */
export function startOutput(out: string): VercelStandIn {
  const output = readOutput(out);
  const { functions, routes, prerender, route } = output;
  const copies = new Map<string, Copy>();
  const handlers = new Map<string, Promise<{ default: Handler }>>();
  const tagging = new AsyncLocalStorage<string[]>();
  const mark = (purged: string | string[], change: (key: string, copy: Copy) => void) => {
    for (const [key, copy] of copies) if (copy.tags.some((tag) => [purged].flat().includes(tag))) change(key, copy);
    return Promise.resolve();
  };
  (globalThis as Record<symbol, unknown>)[CONTEXT] = {
    get: () => ({
      addCacheTag: async (added: string | string[]) => void tagging.getStore()?.push(...[added].flat()),
      purge: {
        invalidateByTag: (purged: string | string[]) => mark(purged, (_, copy) => (copy.stale = true)),
        dangerouslyDeleteByTag: (purged: string | string[]) => mark(purged, (key) => copies.delete(key)),
      },
    }),
  };

  const invoke = async (name: string, request: Request): Promise<Copy> => {
    const directory = join(functions, `${name}.func`);
    const { handler } = JSON.parse(readFileSync(join(directory, '.vc-config.json'), 'utf8')) as { handler: string };
    const url = pathToFileURL(join(directory, handler)).href;
    if (!handlers.has(name)) handlers.set(name, import(/* @vite-ignore */ url) as Promise<{ default: Handler }>);
    const app = (await handlers.get(name)!).default;
    const tags: string[] = [];
    return tagging.run(tags, async () => {
      const response = await app.fetch(request, { waitUntil: () => {} });
      const { status, headers } = response;
      return { status, headers: [...headers], body: await response.text(), tags, stale: false };
    });
  };

  async function ask(host: string, path: string, init?: RequestInit): Promise<Reply> {
    const url = new URL(path, `https://${host}`);
    const before = routes
      .slice(0, filesystem(routes))
      .filter((r) => new RegExp(`^(?:${r.src})$`).test(url.pathname))
      .filter((r) => !r.missing?.some((m) => m.type === 'host' && m.value === host));
    const added = before.filter((r) => r.continue);
    const reply = (copy: Copy, cache: Reply['cache']): Reply => {
      const headers = new Headers(copy.headers);
      for (const r of added) for (const [name, value] of Object.entries(r.headers ?? {})) headers.set(name, value);
      return { status: copy.status, headers, body: copy.body, cache };
    };

    // A redirect of the routes themselves, before any function.
    const redirect = before.find((r) => !r.continue && r.status);
    if (redirect)
      return reply(
        { status: redirect.status!, headers: Object.entries(redirect.headers ?? {}), body: '', tags: [], stale: false },
        null
      );

    const { name, groups } = route(url.pathname);
    const isr = prerender[name];
    if (!isr) return reply(await invoke(name, new Request(url, init)), null);

    const allowed = (isr.allowQuery ?? []).map((key) => `${key}=${groups[key] ?? url.searchParams.get(key)}`);
    const key = [name, ...allowed].join('&');
    const render = async () => {
      const target = new URL(encodeURI(name), 'https://internal-function.vercel.app');
      const captured = new URLSearchParams(Object.entries(groups).map(([k, v]) => [k, decodeURIComponent(v)]));
      const headers = new Headers();
      if (captured.size > 0) headers.set('x-now-route-matches', captured.toString());
      for (const query of isr.allowQuery ?? []) {
        const value = captured.get(query) ?? url.searchParams.get(query);
        if (value !== null) target.searchParams.set(query, value);
      }
      const fresh = await invoke(name, new Request(target, { headers }));
      if (STORED.includes(fresh.status)) copies.set(key, fresh);
      return fresh;
    };
    const copy = copies.get(key);
    if (copy?.stale) {
      // In the background on Vercel: what happens to it does not reach this visitor.
      await render().catch(() => {});
      return reply(copy, 'STALE');
    }
    if (copy) return reply(copy, 'HIT');
    const fresh = await render();
    return reply(STORED.includes(fresh.status) || isr.exposeErrBody ? fresh : { ...fresh, body: '' }, 'MISS');
  }
  return {
    output,
    ask,
    clear: () => copies.clear(),
    stop: () => delete (globalThis as Record<symbol, unknown>)[CONTEXT],
  };
}

/** Whether a page of HTML tells search engines not to index it. */
function saysNoindex(html: string): boolean {
  const content = /(?<![\w-])content\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
  return (html.match(/<meta\b(?:"[^"]*"|'[^']*'|[^"'>])*>/gi) ?? []).some((tag) => {
    const value = content.exec(tag);
    const named = /(?<![\w-])name\s*=\s*["']?(robots|googlebot)["'\s/>]/i.test(tag.replace(content, ' '));
    return named && directsNoindex(value?.[1] ?? value?.[2] ?? value?.[3] ?? '');
  });
}

const PEBBLE_HOSTS = ['site-x-stg.pebbletech.my', 'x-marketing-pr-1.vercel.app', 'other.example'];
const robots = (reply: Reply) => reply.headers.get('x-robots-tag');

/**
 * Only the listed pages are ISR, each with the settings that keep one copy for every query string; every ISR function
 * marks its requests; and the host's `noindex` comes before any other route. `plain` adds paths of the site that must go
 * to the plain server function.
 */
export function checkOnlyListedPagesAreStored(site: VercelStandIn, stored: StoredPages, plain: string[] = []): void {
  const { prerender, functions, route, routes } = site.output;
  assert.deepEqual(Object.keys(prerender).sort(), [...stored.functions].sort());
  for (const [name, settings] of Object.entries(prerender)) {
    assert.deepEqual([name, settings.allowQuery, settings.exposeErrBody], [name, ['__isr_route'], true]);
    const directory = join(functions, `${name}.func`);
    const { handler } = JSON.parse(readFileSync(join(directory, '.vc-config.json'), 'utf8')) as { handler: string };
    const start = readFileSync(join(directory, handler), 'utf8');
    assert.ok(start.includes(ISR_FUNCTION_HEADER), `${name} does not mark its requests`);
  }
  for (const page of stored.pages) {
    const path = page.replace(/:\w+/g, 'some-page');
    const { name, groups } = route(path);
    assert.ok(name in prerender && groups.__isr_route === path, `${path} does not go to an ISR function`);
  }
  const never = [
    '/preview',
    '/preview/',
    '/api/revalidate',
    '/_serverFn/x',
    '/ingest/e/',
    '/robots.txt',
    '/no/such/page/at-all',
  ];
  for (const path of [...never, ...plain])
    assert.ok(!(route(path).name in prerender), `${path} goes to an ISR function`);
  assert.deepEqual(routes[0], {
    src: '/(.*)',
    missing: [{ type: 'host', value: stored.host }],
    headers: { 'x-robots-tag': NOINDEX },
    continue: true,
  });
}

/**
 * Each path is stored after one request; that one copy is indexable on the site's own host and `noindex` on every other,
 * whichever asked first; and it neither names the host that asked nor says `noindex` itself. `MARKETING_URL` must be the
 * site's real address, as in production.
 */
export async function checkNoindexByHost(
  site: VercelStandIn,
  stored: StoredPages,
  paths: string[],
  otherHosts: string[] = PEBBLE_HOSTS
): Promise<void> {
  for (const path of paths) {
    for (const first of [stored.host, otherHosts[0]!]) {
      site.clear();
      const made = await site.ask(first, path);
      assert.deepEqual([path, made.status, made.cache], [path, 200, 'MISS']);
      const real = await site.ask(stored.host, path);
      assert.deepEqual([path, real.cache, real.body], [path, 'HIT', made.body]);
      assert.ok(!directsNoindex(robots(real) ?? ''), `${path} is noindex on ${stored.host}`);
      assert.ok(!saysNoindex(real.body), `${path} says noindex itself`);
      for (const host of otherHosts) {
        const other = await site.ask(host, path);
        assert.deepEqual([path, host, other.cache, robots(other)], [path, host, 'HIT', NOINDEX]);
      }
      for (const host of ['internal-function.vercel.app', ...otherHosts])
        assert.ok(!made.body.includes(`//${host}`), `${path} names ${host}, which is not where the site lives`);
    }
  }
}

/**
 * While the CMS cannot be read the page is not stored, the copy there is stays, and the page is stored again afterwards.
 * `breakCms` makes a read of this page fail; `repairCms` undoes it. A page that reads nothing fails this check.
 */
export async function checkIncompleteIsNotStored(
  site: VercelStandIn,
  stored: StoredPages,
  path: string,
  cms: { breakCms: () => unknown; repairCms: () => unknown; purge: () => Promise<unknown> }
): Promise<void> {
  site.clear();
  try {
    await cms.breakCms();
    for (let i = 0; i < 2; i++) {
      const broken = await site.ask(stored.host, path);
      assert.ok(broken.status >= 500, `${path} answered ${broken.status} without the CMS`);
      assert.equal(broken.cache, 'MISS', `${path} was stored without the CMS`);
    }
    await cms.repairCms();
    const good = await site.ask(stored.host, path);
    assert.deepEqual([good.status, good.cache], [200, 'MISS']);
    assert.equal((await site.ask(stored.host, path)).cache, 'HIT');
    await cms.breakCms();
    await cms.purge();
    for (let i = 0; i < 2; i++) {
      const kept = await site.ask(stored.host, path);
      assert.deepEqual([kept.status, kept.cache, kept.body], [200, 'STALE', good.body]);
    }
  } finally {
    await cms.repairCms();
  }
}

/**
 * A draft is shown at its signed link and never stored: not there, and not by an address made to reach it inside an ISR
 * function. `link` is the path and query of a valid signed link and `text` something only the draft says.
 */
export async function checkDraftIsNeverStored(
  site: VercelStandIn,
  stored: StoredPages,
  draft: { link: string; text: string }
): Promise<void> {
  for (let i = 0; i < 2; i++) {
    const shown = await site.ask(stored.host, draft.link);
    assert.deepEqual([shown.status, shown.cache], [200, null]);
    assert.ok(shown.body.includes(draft.text), 'the signed link does not show the draft');
    assert.match(shown.headers.get('cache-control') ?? '', /no-store/);
  }
  const crafted = [
    ...stored.functions.map((name) => `${encodeURI(name)}?__isr_route=${encodeURIComponent(draft.link)}`),
    ...stored.pages.flatMap((page) => {
      const parent = page.replace(/:\w+\/?$/, '');
      if (parent === page) return [];
      // A site whose addresses end in a slash: what comes after the link is a value of its own, so the link stays valid.
      const slash = page.endsWith('/') ? '/' : '';
      // "\\" is a path separator in a URL: once decoded, the page's own address becomes /preview.
      const climb = `${'..\\'.repeat(parent.split('/').length - 2)}${draft.link.slice(1)}${slash && '&x='}`;
      const name = encodeURI(stored.functions[stored.pages.indexOf(page)]!);
      return [
        `${parent}${encodeURIComponent(climb)}${slash}`,
        `${name}?__isr_route=${encodeURIComponent(`${parent}${climb}${slash}`)}`,
      ];
    }),
  ];
  for (const path of crafted) {
    for (let i = 0; i < 2; i++) {
      const reply = await site.ask(stored.host, path);
      assert.ok(!reply.body.includes(draft.text), `${path} shows the draft`);
      assert.deepEqual([path, reply.status, reply.cache], [path, 503, 'MISS']);
    }
  }
}

/** An address that was a stored 404 shows its page at once after `publish`, which publishes it and sends the CMS's purge. */
export async function checkNotFoundClearsOnPublish(
  site: VercelStandIn,
  stored: StoredPages,
  path: string,
  publish: () => unknown
): Promise<void> {
  assert.equal((await site.ask(stored.host, path)).status, 404);
  const again = await site.ask(stored.host, path);
  assert.deepEqual([again.status, again.cache], [404, 'HIT']);
  await publish();
  const page = await site.ask(stored.host, path);
  assert.deepEqual([page.status, page.cache], [200, 'MISS']);
}
