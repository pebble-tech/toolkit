import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';

/**
 * The warm-up of site-deploy-production.yml (.github/site-deploy/warm-pages.mjs) against a local server standing in for
 * the released site.
 */
const SCRIPT = join(import.meta.dirname, '../../../.github/site-deploy/warm-pages.mjs');
type Warmed = { warmed: number; pages: number; failed: string[]; stopped?: string };
const { warmPages } = (await import(pathToFileURL(SCRIPT).href)) as {
  warmPages: (base: string, options?: Record<string, unknown>) => Promise<Warmed>;
};

type Site = (path: string, time: number) => { status: number; headers?: Record<string, string>; body?: string };
const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** A site that answers as `answer` says; `asked` holds each request's path, time and method. */
async function site(answer: Site) {
  const asked: { path: string; at: number; method: string; host: string }[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = request.url!;
    asked.push({ path, at: Date.now(), method: request.method!, host: request.headers.host! });
    const { status, headers, body } = answer(path, asked.filter((a) => a.path === path).length);
    response.writeHead(status, headers).end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  closers.push(() => server.close());
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

const sitemap = (...paths: string[]) =>
  `<?xml version="1.0"?><urlset xmlns="x">${paths.map((p) => `<url><loc>https://final.example${p}</loc></url>`).join('')}</urlset>`;
const list =
  (...paths: string[]): Site =>
  (path) => ({ status: 200, body: path === '/sitemap.xml' ? sitemap(...paths) : '' });
const quick = { pauseMs: 1 };

describe('warm-pages', () => {
  test('asks the released site, not the address in the sitemap, for each page once, the home page first', async () => {
    const { base, asked } = await site(
      list('/our-picks/armani', '/about-us', '/', '/about-us', '/zh/our-picks/armani')
    );
    expect(await warmPages(base, quick)).toEqual({ warmed: 4, pages: 4, failed: [], stopped: undefined });
    expect(asked.map((a) => a.path)).toEqual([
      '/sitemap.xml',
      '/',
      '/about-us',
      '/our-picks/armani',
      '/zh/our-picks/armani',
    ]);
    expect(new Set(asked.map((a) => `${a.method} ${a.host}`))).toEqual(new Set([`GET ${new URL(base).host}`]));
  });

  test('waits between two requests', async () => {
    const { base, asked } = await site(list('/', '/a'));
    await warmPages(base, { pauseMs: 60 });
    expect(asked.slice(1).every((a, i) => a.at - asked[i]!.at >= 55)).toBe(true);
  });

  test.each<[string, ReturnType<Site>]>([
    ['no sitemap', { status: 404 }],
    ["a redirect to a sitemap index, as bfa-web's", { status: 307, headers: { location: '/sitemap-index.xml' } }],
    [
      'a sitemap index',
      {
        status: 200,
        body: '<sitemapindex><sitemap><loc>https://x.example/sitemap-0.xml</loc></sitemap></sitemapindex>',
      },
    ],
    ['a page of HTML for every path', { status: 200, body: '<html><loc>https://x.example/a</loc></html>' }],
  ])('makes one request and stops on %s', async (_what, answer) => {
    const { base, asked } = await site(() => answer);
    expect(await warmPages(base, quick)).toMatchObject({ warmed: 0, stopped: '/sitemap.xml lists no pages' });
    expect(asked.map((a) => a.path)).toEqual(['/sitemap.xml']);
  });

  test('leaves out an entry that is not a page address', async () => {
    const xml =
      '<urlset><loc>nonsense</loc><loc>https://x.example//evil.example/</loc><loc>https://x.example/a</loc></urlset>';
    const { base, asked } = await site((path) => ({ status: 200, body: path === '/sitemap.xml' ? xml : '' }));
    expect(await warmPages(base, quick)).toMatchObject({ warmed: 1, pages: 1 });
    expect(asked.map((a) => a.path)).toEqual(['/sitemap.xml', '/a']);
  });

  test.each<[string, ReturnType<Site>]>([
    ['a challenge', { status: 403, headers: { 'x-vercel-mitigated': 'challenge' } }],
    ['a challenge with another status', { status: 200, headers: { 'x-vercel-mitigated': 'challenge' } }],
    ['a rate limit', { status: 429 }],
  ])('stops at %s and asks nothing more', async (_what, refusal) => {
    const { base, asked } = await site((path, time) => (path === '/b' ? refusal : list('/', '/b', '/c')(path, time)));
    expect(await warmPages(base, quick)).toEqual({
      warmed: 1,
      pages: 3,
      failed: ['/b', '/c'],
      stopped: 'the site refused a request',
    });
    expect(asked.map((a) => a.path)).toEqual(['/sitemap.xml', '/', '/b']);
  });

  test('asks nothing more when the sitemap itself is refused, whatever its status', async () => {
    const { base, asked } = await site((path, time) =>
      time === 1 && path === '/sitemap.xml'
        ? { status: 503, headers: { 'x-vercel-mitigated': 'challenge' } }
        : list('/')(path, time)
    );
    expect(await warmPages(base, quick)).toMatchObject({ warmed: 0, stopped: 'the site refused the first request' });
    expect(asked).toHaveLength(1);
  });

  test('says so when the sitemap cannot be read', async () => {
    const { base, asked } = await site(() => ({ status: 503 }));
    expect(await warmPages(base, quick)).toMatchObject({ warmed: 0, stopped: '/sitemap.xml could not be read' });
    expect(asked).toHaveLength(2);
  });

  test('asks once more for a sitemap and a page that failed while the CMS was starting', async () => {
    const { base, asked } = await site((path, time) =>
      time === 1 && (path === '/sitemap.xml' || path === '/a') ? { status: 503 } : list('/', '/a', '/b')(path, time)
    );
    expect(await warmPages(base, quick)).toMatchObject({ warmed: 3, failed: [] });
    expect(asked.map((a) => a.path)).toEqual(['/sitemap.xml', '/sitemap.xml', '/', '/a', '/b', '/a']);
  });

  test('stops when three pages in a row fail', async () => {
    const pages = ['/', '/a', '/b', '/c', '/d'];
    const { base, asked } = await site((path, time) =>
      path === '/sitemap.xml' ? list(...pages)(path, time) : { status: 500 }
    );
    expect(await warmPages(base, quick)).toMatchObject({
      warmed: 0,
      failed: pages,
      stopped: '3 pages in a row failed',
    });
    expect(asked).toHaveLength(4);
  });

  test('stops at its deadline', async () => {
    const { base, asked } = await site(list('/', '/a', '/b'));
    expect(await warmPages(base, { pauseMs: 100, deadlineMs: 150 })).toMatchObject({ stopped: 'it ran out of time' });
    expect(asked.length).toBeLessThan(4);
  });
});

describe('the command, as the workflow runs it', () => {
  const command = async (...args: string[]) => {
    const child = spawn(process.execPath, [SCRIPT, ...args]);
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    const [code] = (await once(child, 'close')) as [number];
    return { code, stdout };
  };

  test('exits 0 on a site with no sitemap', async () => {
    const { base } = await site(() => ({ status: 404 }));
    const { code, stdout } = await command(base);
    expect([code, stdout]).toEqual([
      0,
      expect.stringContaining('0 of 0 pages warm; stopped: /sitemap.xml lists no pages'),
    ]);
  });

  test.each([
    ['no address', []],
    ['an address that is not the web', ['file:///etc/passwd']],
  ])('exits 0 with a warning on %s', async (_what, args) => {
    const { code, stdout } = await command(...args);
    expect([code, stdout]).toEqual([0, expect.stringContaining('::warning title=Warm-up::nothing warmed')]);
  });
});
