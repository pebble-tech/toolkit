import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';

import { buildPreviewUrl, signPurge } from './index.js';
import { defineStoredPages } from './stored-pages.js';
import {
  buildSite,
  checkDraftIsNeverStored,
  checkIncompleteIsNotStored,
  checkNoindexByHost,
  checkNotFoundClearsOnPublish,
  checkOnlyListedPagesAreStored,
  startOutput,
  type VercelStandIn,
} from './testing.js';

// A real TanStack Start site with stored pages (test-fixtures/stored-site), built for Vercel and run behind the stand-in
// for its cache, with the checks this package gives a site. The CMS is an object the built site reads.
const SITE = fileURLToPath(new URL('../test-fixtures/stored-site/', import.meta.url));
const SECRET = 'a-secret-for-tests-only';
const STAGING = 'site-x-stg.pebbletech.my';
const stored = defineStoredPages({
  origin: 'https://www.client.example',
  pages: ['/', '/posts/:slug', '/notes/:slug/', '/sitemap.xml'],
});

const cms = { down: false, footerDown: false, posts: [] as { slug: string; title: string; published: boolean }[] };
let built: { out: string; remove: () => void };
let site: VercelStandIn;

beforeAll(() => {
  (globalThis as Record<string, unknown>).fixtureCms = cms;
  Object.assign(process.env, { REVALIDATE_SECRET: SECRET, PREVIEW_SECRET: SECRET });
  built = buildSite(SITE);
  site = startOutput(built.out);
}, 120_000);

afterAll(() => {
  site?.stop();
  built?.remove();
  for (const key of ['MARKETING_URL', 'REVALIDATE_SECRET', 'PREVIEW_SECRET']) delete process.env[key];
});

beforeEach(() => {
  process.env.MARKETING_URL = stored.origin;
  site.clear();
  cms.down = false;
  cms.footerDown = false;
  cms.posts = [
    { slug: 'first', title: 'First post', published: true },
    { slug: 'secret', title: 'Secret draft', published: false },
  ];
});

const robots = (reply: { headers: Headers }) => reply.headers.get('x-robots-tag');
const purge = async (...tags: string[]) => {
  const reply = await site.ask(stored.host, '/api/revalidate', {
    method: 'POST',
    ...signPurge({ secret: SECRET, tags }),
  });
  if (reply.status !== 200) throw new Error(`the purge answered ${reply.status}`);
};

describe('a site with stored pages', () => {
  test('only the listed pages are ISR', () => {
    expect(() => checkOnlyListedPagesAreStored(site, stored, ['/posts', '/posts/a/b'])).not.toThrow();
  });

  test('has one copy of its server function for all of them, and links to it', () => {
    expect(site.output.symlinks.sort()).toEqual([
      'notes/[slug]/-isr.func',
      'posts/[slug]-isr.func',
      'sitemap.xml-isr.func',
    ]);
  });

  test('a stored page is indexable on the real host and noindex on every other, whichever asked first', async () => {
    await expect(checkNoindexByHost(site, stored, ['/', '/posts/first', '/sitemap.xml'])).resolves.toBeUndefined();
  });

  test.each([undefined, `https://${STAGING}`])(
    'nothing is indexable on a deployment whose MARKETING_URL is %s, whatever host asks',
    async (marketingUrl) => {
      if (marketingUrl) process.env.MARKETING_URL = marketingUrl;
      else delete process.env.MARKETING_URL;
      for (const host of [stored.host, STAGING, 'x.vercel.app']) {
        for (const path of ['/', '/posts/none', '/posts/moved'])
          expect([path, robots(await site.ask(host, path))]).toEqual([path, 'noindex, nofollow']);
        expect((await site.ask(host, '/robots.txt')).body).toBe('Disallow: /');
      }
    }
  );

  test('an answer that is not stored is indexable on the real host only', async () => {
    expect([
      robots(await site.ask(stored.host, '/robots.txt')),
      robots(await site.ask(STAGING, '/robots.txt')),
    ]).toEqual([null, 'noindex, nofollow']);
    expect((await site.ask(STAGING, '/robots.txt')).body).toBe('Disallow: /');
  });

  test.each([
    ['says noindex in a header', 'hidden'],
    ['says noindex in its HTML', 'quiet'],
    ['breaks off', 'broken'],
  ])('a listed page that %s is not stored', async (_what, slug) => {
    cms.posts.push({ slug, title: 'Not for the list', published: true });
    for (let i = 0; i < 2; i++)
      expect(await site.ask(stored.host, `/posts/${slug}`)).toMatchObject({ status: 503, cache: 'MISS' });
  });

  test.each([
    ['/', 'a part that could not be read', () => (cms.footerDown = true)],
    ['/posts/first', 'a page that could not be read', () => (cms.down = true)],
  ])('%s is not stored with %s', async (path, _what, breakCms) => {
    const repairCms = () => Object.assign(cms, { down: false, footerDown: false });
    await expect(
      checkIncompleteIsNotStored(site, stored, path, {
        breakCms,
        repairCms,
        purge: () => purge('site', 'collection:posts'),
      })
    ).resolves.toBeUndefined();
  });

  test('the first visitor still gets an incomplete page', async () => {
    cms.footerDown = true;
    const reply = await site.ask(stored.host, '/');
    expect([reply.status, reply.headers.get('retry-after'), reply.body]).toEqual([
      503,
      '30',
      expect.stringContaining('Home.'),
    ]);
  });

  test('a draft is never stored', async () => {
    const url = new URL(buildPreviewUrl({ siteUrl: stored.origin, path: '/posts/secret', secret: SECRET }));
    const draft = { link: `${url.pathname}${url.search}`, text: 'Secret draft' };
    await expect(checkDraftIsNeverStored(site, stored, draft)).resolves.toBeUndefined();
  });

  test('a stored 404 clears on publish', async () => {
    const publish = () => {
      cms.posts[1]!.published = true;
      return purge('collection:posts', 'doc:posts:secret');
    };
    await expect(checkNotFoundClearsOnPublish(site, stored, '/posts/secret', publish)).resolves.toBeUndefined();
  });

  test('a purge refreshes a page: the old copy once, then the new one', async () => {
    await site.ask(stored.host, '/posts/first');
    cms.posts[0]!.title = 'New title';
    await purge('doc:posts:first');
    const [stale, fresh] = [await site.ask(stored.host, '/posts/first'), await site.ask(stored.host, '/posts/first')];
    expect([stale.cache, stale.body.includes('First post'), fresh.cache, fresh.body.includes('New title')]).toEqual([
      'STALE',
      true,
      'HIT',
      true,
    ]);
  });

  test.each([
    ['redirect', '/posts/moved', 308],
    ["404 of the site's own", '/posts/gone', 404],
  ])('a stored %s goes with the next purge', async (_what, path, status) => {
    expect(await site.ask(stored.host, path)).toMatchObject({ status, cache: 'MISS' });
    expect(await site.ask(stored.host, path)).toMatchObject({ status, cache: 'HIT' });
    await purge('collection:posts');
    expect(await site.ask(stored.host, path)).toMatchObject({ status, cache: 'MISS' });
  });

  test("a link click's data is kept on the CDN once it is complete, and a page's own headers stay the page's", async () => {
    const server = join(built.out, 'functions/__server.func');
    const code = readdirSync(server, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.mjs'))
      .map((file) => readFileSync(join(server, file), 'utf8'))
      .join('\n');
    const ids = new Set([...code.matchAll(/"([0-9a-f]{64})"/g)].map(([, id]) => id!));
    // The three reads of the site: the home page's is cached, a post's does not ask to be, and neither does a draft's.
    const click = async () => {
      const kept: (string | null)[] = [];
      for (const id of ids) {
        const reply = await site.ask(stored.host, `/_serverFn/${id}`, {
          headers: { 'x-tsr-serverFn': 'true', 'sec-fetch-site': 'same-origin' },
        });
        kept.push(reply.headers.get('vercel-cdn-cache-control'), reply.headers.get('vercel-cache-tag'));
      }
      return kept.filter((value) => value !== null);
    };
    expect([ids.size, await click()]).toEqual([3, ['public, s-maxage=86400, stale-while-revalidate=86400', 'site']]);
    cms.footerDown = true;
    expect(await click()).toEqual([]);
    cms.footerDown = false;
    expect((await site.ask(stored.host, '/')).headers.get('vercel-cdn-cache-control')).toBeNull();
  });

  test('a redirect that asks not to be kept is not stored', async () => {
    for (let i = 0; i < 2; i++) {
      const reply = await site.ask(stored.host, '/posts/busy');
      expect([reply.status, reply.cache, reply.headers.get('location')]).toEqual([303, 'MISS', '/']);
    }
  });

  test.each<[string, number, () => RequestInit]>([
    [
      'unsigned',
      401,
      () => ({ body: JSON.stringify({ tags: ['collection:posts'], ts: Math.floor(Date.now() / 1000) }) }),
    ],
    ['signed with another secret', 401, () => signPurge({ secret: 'another', tags: ['collection:posts'] })],
    [
      'replayed ten minutes later',
      401,
      () => signPurge({ secret: SECRET, tags: ['collection:posts'], now: new Date(Date.now() - 600_000) }),
    ],
    [
      'altered',
      401,
      () => {
        const signed = signPurge({ secret: SECRET, tags: ['collection:pages'] });
        return { ...signed, body: signed.body.replace('pages', 'posts') };
      },
    ],
    [
      'sent to a site without its secret',
      500,
      () => {
        delete process.env.REVALIDATE_SECRET;
        return signPurge({ secret: SECRET, tags: ['collection:posts'] });
      },
    ],
  ])('a purge that is %s is answered %i and changes nothing', async (_what, status, init) => {
    await site.ask(stored.host, '/posts/first');
    const refused = await site.ask(stored.host, '/api/revalidate', { method: 'POST', ...init() });
    process.env.REVALIDATE_SECRET = SECRET;
    expect([refused.status, (await site.ask(stored.host, '/posts/first')).cache]).toEqual([status, 'HIT']);
  });
});
