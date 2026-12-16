import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { markIsrFunctions, withStoredPages } from './nitro.js';
import {
  defineStoredPages,
  directsNoindex,
  saysNoindex,
  isIndexable,
  isIndexableDeployment,
  storedPageHeaders,
} from './stored-pages.js';

const origin = 'https://client.example';
const define = (pages: string[], at = origin) => defineStoredPages({ origin: at, pages });

describe('defineStoredPages', () => {
  test('tells a stored page from any other path, and names its functions as Nitro does', () => {
    const stored = define(['/', '/about-us', '/posts/:slug', '/zh', '/sitemap.xml']);
    const has = ['/', '/about-us', '/posts/a', '/zh', '/sitemap.xml'];
    const not = ['/about-us/', '/posts', '/posts/', '/posts/a/b', '/zh/', '/sitemapxxml', '/preview', ''];
    expect([has.filter(stored.has), not.filter(stored.has)]).toEqual([has, []]);
    expect(stored.functions).toEqual([
      '/index-isr',
      '/about-us-isr',
      '/posts/[slug]-isr',
      '/zh-isr',
      '/sitemap.xml-isr',
    ]);
  });

  test("takes a site's addresses that end in a slash, and only with it", () => {
    const stored = define(['/legal/terms/', '/gallery/:album/']);
    expect(['/legal/terms/', '/gallery/a/', '/legal/terms', '/gallery/a', '/gallery/'].filter(stored.has)).toEqual([
      '/legal/terms/',
      '/gallery/a/',
    ]);
    expect(stored.functions).toEqual(['/legal/terms/-isr', '/gallery/[album]/-isr']);
  });

  test.each([
    ['/preview', 'could store /preview'],
    ['/preview/:slug', 'could store /preview'],
    ['/:slug', 'could store /preview'],
    ['/:locale/about', 'could store /preview'],
    ['/api/anything', 'could store /preview'],
    ['/_serverFn/:id', 'could store /preview'],
    ['/robots.txt', 'could store /preview'],
    ['/ingest/:a/:b', 'could store /preview'],
    ['/posts/**', 'is not a page path'],
    ['/about-us//', 'is not a page path'],
    ['', 'is not a page path'],
    ['about-us', 'is not a page path'],
    ['/a?b=c', 'is not a page path'],
    ['/../preview', 'is not a page path'],
  ])('refuses to store %s', (page, why) => {
    expect(() => define(['/', page])).toThrow(why);
  });

  test.each([
    'client.example',
    'http://client.example',
    'https://client.example/',
    'https://client.example/en',
    'https://client.pebbletech.my',
    'https://site-client-stg.pebbletech.my',
    'https://client.vercel.app',
    'https://client.vercel.app.',
  ])('refuses %s as the address that is indexed', (address) => {
    expect(() => define(['/'], address)).toThrow('defineStoredPages:');
  });
});

describe('who may be indexed', () => {
  const stored = define(['/']);
  const pebble = define(['/'], 'https://www.pebbletech.my');

  test.each<[string | undefined, boolean]>([
    ['https://client.example', true],
    ['https://client.pebbletech.my', false],
    ['https://x.vercel.app', false],
    ['https://x.vercel.app./', false],
    ['nonsense', false],
    ['', false],
    [undefined, false],
  ])('a deployment whose MARKETING_URL is %s: %s', (marketingUrl, indexable) => {
    expect(isIndexableDeployment(stored, marketingUrl)).toBe(indexable);
  });

  test('the host of a request can only deny', () => {
    const ask = (host: string, marketingUrl: string) => isIndexable(stored, `https://${host}/`, marketingUrl);
    expect([ask('client.example', origin), ask('client.pebbletech.my', origin)]).toEqual([true, false]);
    expect(ask('client.example', 'https://client.pebbletech.my')).toBe(false);
  });

  test("Pebble's own site is indexed on its own address, and not on staging's", () => {
    const own = 'https://www.pebbletech.my';
    const staging = 'https://site-pebbletech-stg.pebbletech.my';
    expect([
      isIndexable(pebble, own, own),
      isIndexable(pebble, staging, own),
      isIndexableDeployment(pebble, staging),
    ]).toEqual([true, false, false]);
  });
});

describe('saysNoindex', () => {
  test.each([
    ['<meta name="robots" content="noindex, nofollow">', true],
    ["<meta content='NOINDEX' name = 'googlebot' />", true],
    ['<meta name=robots content=none>', true],
    ['<meta name="robots" content="index, max-image-preview:none">', false],
    ['<meta name="robots" content="all">', false],
    ['<meta name="description" content="name=robots, noindex">', false],
    ['<p>noindex</p>', false],
  ])('%s: %s', (html, says) => {
    expect(saysNoindex(`<html><head><meta charset="utf-8">${html}</head></html>`)).toBe(says);
  });

  test.each([
    ['noindex, nofollow', true],
    ['googlebot: noindex', true],
    ['max-image-preview:none', false],
    ['', false],
  ])('the header %j: %s', (header, says) => {
    expect(directsNoindex(header)).toBe(says);
  });
});

describe('storedPageHeaders', () => {
  const ok = (loaderData?: unknown) => ({ status: 'success', loaderData });
  const NEVER = { 'Cache-Control': 'private, no-store' };

  test('tags a complete page, and a 404 the CMS answered for', () => {
    expect(storedPageHeaders([ok(), ok({ degraded: false }), ok([1])], ['site', 'a'])).toEqual({
      'Vercel-Cache-Tag': 'site,a',
    });
    expect(storedPageHeaders([ok({ degraded: false }), { status: 'notFound' }], ['site'])).toEqual({
      ...NEVER,
      'Vercel-Cache-Tag': 'site,page:not-found',
    });
    // The root route renders the 404: it keeps its status, and the page's route never finished.
    const root = { status: 'success', error: { isNotFound: true, routeId: '__root__' } };
    expect(storedPageHeaders([root, { status: 'pending' }], ['site'])).toEqual({
      ...NEVER,
      'Vercel-Cache-Tag': 'site,page:not-found',
    });
    expect(storedPageHeaders([ok()], ['site'])).toEqual({ 'Vercel-Cache-Tag': 'site' });
  });

  test.each<[string, Parameters<typeof storedPageHeaders>]>([
    ['a route that is missing something', [[ok({ degraded: true }), ok({ degraded: false })], ['site']]],
    ['a 404 under a route that is missing something', [[ok({ degraded: true }), { status: 'notFound' }], ['site']]],
    ['loaders that do not say whether anything is missing', [[ok(), ok({ title: 'x' })], ['site']]],
    ['a route that failed', [[ok({ degraded: false }), { status: 'error' }], ['site']]],
    ['a route that did not finish', [[ok({ degraded: false }), { status: 'pending' }], ['site']]],
    ['no route at all', [[], ['site']]],
    ['no tag a purge could use', [[ok({ degraded: false })], ['', 'a,b', 'x'.repeat(257), 'doc:posts:中文', 'a\nb']]],
  ])('does not tag a page with %s', (_what, args) => {
    expect(storedPageHeaders(...args)).toEqual(NEVER);
  });
});

describe('withStoredPages', () => {
  const stored = define(['/', '/about-us']);

  test("keeps the site's own config, after the noindex of other hosts", () => {
    const own = { src: '/old', status: 308 };
    const module = () => {};
    const config = withStoredPages(stored, {
      preset: 'vercel',
      routeRules: { '/x': { headers: { a: 'b' } } },
      vercel: { regions: ['sin1'], config: { runtime: 'nodejs24.x', routes: [own] } },
      modules: [module],
    });
    expect(config).toMatchObject({
      preset: 'vercel',
      vercel: { regions: ['sin1'], config: { runtime: 'nodejs24.x' } },
    });
    expect(Object.keys(config.routeRules)).toEqual(['/x', '/', '/about-us']);
    expect(config.vercel.config.routes.slice(1)).toEqual([own]);
    expect(config.modules[0]).toBe(module);
  });

  test.each([
    [{ '/secret/**': { isr: true } }, 'sets isr'],
    [{ '/**': { swr: 60 } }, 'sets swr'],
    [{ '/a': { cache: { maxAge: 1 } } }, 'sets cache'],
    [{ '/a': { static: true } }, 'sets static'],
    [{ '/about-us': { headers: {} } }, 'has a route rule of its own'],
  ])('refuses a config with the route rule %j', (routeRules, why) => {
    expect(() => withStoredPages(stored, { routeRules })).toThrow(why);
  });

  test('fails the build when Nitro wrote other ISR functions than the pages, or no link to mark', () => {
    const functions = mkdtempSync(join(tmpdir(), 'isr-functions-'));
    writeFileSync(join(functions, 'index-isr.prerender-config.json'), '{}');
    expect(() => markIsrFunctions(stored, functions)).toThrow('Nitro wrote the ISR functions /index-isr, not');
    writeFileSync(join(functions, 'about-us-isr.prerender-config.json'), '{}');
    mkdirSync(join(functions, 'index-isr.func'));
    expect(() => markIsrFunctions(stored, functions)).toThrow('is not the link');
  });
});
