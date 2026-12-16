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

type Post = { slug: string; title: string; published: boolean; noindex?: boolean; secret?: boolean; forced?: boolean };
const cms = { down: false, footerDown: false, posts: [] as Post[] };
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
    ['breaks off', 'broken'],
    ['says never while it is on its way', 'late'],
    ['says never once its body is asked for', 'lazy'],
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

  describe("a link click's data", () => {
    // The server functions of the built site by name, as its own manifest has them.
    const functions = () => {
      const server = join(built.out, 'functions/__server.func');
      const code = readdirSync(server, { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.mjs'))
        .map((file) => readFileSync(join(server, file), 'utf8'))
        .join('\n');
      const metas = code.matchAll(/id: "([0-9a-f]{64})",\s*name: "(\w+)"/g);
      return Object.fromEntries([...metas].map(([, id, name]) => [name!, id!]));
    };
    // As the browser asks; `data` in the framework's own serialisation.
    const click = async (name: string, data?: string) => {
      const payload = { t: { t: 10, i: 0, p: { k: ['data'], v: [{ t: 1, s: data }] }, o: 0 }, f: 127, m: [] };
      const query = data === undefined ? '' : `?payload=${encodeURIComponent(JSON.stringify(payload))}`;
      const reply = await site.ask(stored.host, `/_serverFn/${functions()[name]}${query}`, {
        headers: { 'x-tsr-serverFn': 'true', 'sec-fetch-site': 'same-origin' },
      });
      const header = (key: string) => reply.headers.get(key);
      const kept = [header('vercel-cdn-cache-control'), header('vercel-cache-tag'), header('cdn-cache-control')];
      return { status: reply.status, body: reply.body, control: header('cache-control'), kept };
    };
    const ON_CDN = 'public, s-maxage=86400, stale-while-revalidate=86400';
    const NOT_KEPT = [null, null, null];

    test('is kept on the CDN once it is complete, under the tags a header can hold', async () => {
      expect(await click('fetchHome')).toMatchObject({ status: 200, kept: [ON_CDN, 'site', null] });
      cms.footerDown = true;
      expect(await click('fetchHome')).toMatchObject({ status: 200, kept: NOT_KEPT });
    });

    test('is the count of the function that was asked, not of one it reads', async () => {
      expect(await click('fetchOuter')).toMatchObject({ status: 200, kept: [ON_CDN, 'outer', null] });
    });

    test('is never kept for a draft, though it reads a public part that asks to be', async () => {
      const url = new URL(buildPreviewUrl({ siteUrl: stored.origin, path: '/posts/secret', secret: SECRET }));
      const draft = await click('fetchDraft', `${url.pathname}${url.search}`);
      expect(draft).toMatchObject({ status: 200, kept: NOT_KEPT });
      expect(draft.body).toContain('Secret draft');
    });

    test('is never kept for an incomplete answer that reads a complete one', async () => {
      const incomplete = await click('fetchIncomplete');
      expect(incomplete).toMatchObject({ status: 200, kept: NOT_KEPT });
      expect(incomplete.body).toContain('incomplete');
    });

    test.each(['fetchNeverFirst', 'fetchNeverLast', 'fetchNeverLate'])(
      'is never kept once a read inside says never, whichever came first: %s',
      async (name) => {
        const reply = await click(name);
        expect(reply).toMatchObject({ status: 200, control: 'private, no-store', kept: NOT_KEPT });
        expect(reply.body).toContain('secret');
      }
    );

    test('is not kept for a function that sets the CDN headers itself', async () => {
      expect(await click('fetchByHand')).toMatchObject({ status: 200, control: 'private, no-store', kept: NOT_KEPT });
    });

    test.each([
      ['fetchMoved', '"to":"/"'],
      ['fetchMovedAway', '"href":"https://elsewhere.example/"'],
    ])('is the place to go when its function redirects, and is not kept: %s', async (name, place) => {
      for (const origin of [stored.origin, `https://${STAGING}`]) {
        process.env.MARKETING_URL = origin;
        const reply = await click(name);
        expect(reply).toMatchObject({ status: 200, control: 'private, no-store', kept: NOT_KEPT });
        expect(reply.body).toContain(place);
      }
    });

    test("leaves a page's own headers alone", async () => {
      expect((await site.ask(stored.host, '/')).headers.get('vercel-cdn-cache-control')).toBeNull();
    });
  });

  test('a page one of whose reads says never is not stored, whatever its headers say', async () => {
    cms.posts.push({ slug: 'members', title: 'For members', published: true, secret: true });
    for (let i = 0; i < 2; i++)
      expect(await site.ask(stored.host, '/posts/members')).toMatchObject({ status: 503, cache: 'MISS' });
  });

  test('a page that is not to be stored stays a 503 when a read of it sets another status', async () => {
    cms.posts.push({ slug: 'forced', title: 'Forced', published: true, secret: true, forced: true });
    for (let i = 0; i < 2; i++)
      expect(await site.ask(stored.host, '/posts/forced')).toMatchObject({ status: 503, cache: 'MISS' });
  });

  test.each(['/posts/lazy', '/lazy'])(
    'a read that says never clears the CDN headers the site set itself: %s',
    async (path) => {
      const { headers, body } = await site.ask(stored.host, path);
      const cdn = ['vercel-cdn-cache-control', 'cdn-cache-control', 'vercel-cache-tag'].map((name) =>
        headers.get(name)
      );
      expect([body, headers.get('cache-control'), cdn]).toEqual(['lazy', 'private, no-store', [null, null, null]]);
    }
  );

  test('a page edited to say noindex itself replaces its old copy, and the host stays indexable', async () => {
    await site.ask(stored.host, '/posts/first');
    Object.assign(cms.posts[0]!, { title: 'New title', noindex: true });
    await purge('doc:posts:first');
    expect((await site.ask(stored.host, '/posts/first')).cache).toBe('STALE');
    const page = await site.ask(stored.host, '/posts/first');
    expect([page.status, page.cache, robots(page)]).toEqual([200, 'HIT', null]);
    expect(page.body).toContain('New title');
    expect(page.body).toMatch(/<meta name="robots" content="noindex"/);
    expect(page.body).not.toContain('First post');
    // And back again.
    cms.posts[0]!.noindex = false;
    await purge('doc:posts:first');
    await site.ask(stored.host, '/posts/first');
    expect((await site.ask(stored.host, '/posts/first')).body).not.toContain('<meta name="robots"');
  });

  test.each([
    ['asks not to be kept', '/posts/busy'],
    ['comes from a read that says never', '/posts/private'],
  ])('a redirect that %s is not stored', async (_what, path) => {
    for (let i = 0; i < 2; i++) {
      const reply = await site.ask(stored.host, path);
      expect([reply.status, reply.cache, reply.headers.get('location')]).toEqual([303, 'MISS', '/']);
      expect([reply.headers.get('cache-control'), reply.headers.get('cdn-cache-control')]).toEqual([
        'private, no-store',
        null,
      ]);
    }
  });

  test.each([stored.host, STAGING])("the router's redirect keeps its address on %s", async (host) => {
    for (const [path, status] of [
      ['/old', 307],
      ['/posts/renamed', 307],
      ['/posts/renamed-secretly', 303],
    ] as const) {
      const reply = await site.ask(host, path);
      expect([path, reply.status, reply.headers.get('location')]).toEqual([path, status, '/posts/first']);
    }
  });

  test("the router's redirect on a listed page is stored with its address, and goes with the next purge", async () => {
    const ask = async () => {
      const reply = await site.ask(stored.host, '/posts/renamed', { headers: { 'x-tsr-serverFn': 'true' } });
      return [reply.status, reply.cache, reply.headers.get('location')];
    };
    expect([await ask(), await ask()]).toEqual([
      [307, 'MISS', '/posts/first'],
      [307, 'HIT', '/posts/first'],
    ]);
    await purge('collection:posts');
    expect(await ask()).toEqual([307, 'MISS', '/posts/first']);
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
