import { verifyPreview } from '@pebbletech/cms-site';
import { cacheServerFn, neverStore } from '@pebbletech/cms-site/server';
import { redirect } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { setResponseHeader, setResponseStatus } from '@tanstack/react-start/server';

import { readFooter, readPosts } from './cms.server';

// The home page goes on without its footer: what it could not read is missing, and it says so.
export const fetchHome = createServerFn({ method: 'GET' }).handler(async ({ serverFnMeta }) => {
  let footer: string | null = null;
  try {
    footer = readFooter();
    cacheServerFn(serverFnMeta, ['site', 'doc:posts:中文']);
  } catch {
    // Shown without it.
  }
  return { footer, degraded: footer === null };
});

export const fetchPost = createServerFn({ method: 'GET' })
  .validator((slug: string) => slug)
  .handler(async ({ data }) => {
    const post = readPosts().find((p) => p.slug === data && p.published);
    // A read that finds out it may not be kept, though the page below says it is complete.
    if (post?.secret) neverStore();
    // Start puts this status on the answer again, after the middleware.
    if (post?.forced) setResponseStatus(200);
    return post ? { title: post.title, noindex: post.noindex === true, degraded: false } : null;
  });

// Two reads that read the home page too, before and after their own part, and do not ask to be cached: a draft, and one that
// goes on without something.
export const fetchDraft = createServerFn({ method: 'GET' })
  .validator((link: string) => link)
  .handler(async ({ data }) => {
    await fetchHome();
    const verdict = verifyPreview(data, { secret: process.env.PREVIEW_SECRET });
    const post = verdict.ok ? readPosts().find((p) => `/posts/${p.slug}` === verdict.path) : undefined;
    return post ? { title: post.title } : null;
  });
export const fetchIncomplete = createServerFn({ method: 'GET' }).handler(async () => {
  const incomplete = { name: 'incomplete', degraded: true };
  await fetchHome();
  return incomplete;
});

// Two that ask to be cached, with a read inside that says never: before they ask, and after.
const readSecretly = createServerFn({ method: 'GET' }).handler(async () => {
  neverStore();
  return 'secret';
});
export const fetchNeverFirst = createServerFn({ method: 'GET' }).handler(async ({ serverFnMeta }) => {
  const name = `never first ${await readSecretly()}`;
  cacheServerFn(serverFnMeta, ['site']);
  return { name };
});
export const fetchNeverLast = createServerFn({ method: 'GET' }).handler(async ({ serverFnMeta }) => {
  cacheServerFn(serverFnMeta, ['site']);
  return { name: `never last ${await readSecretly()}` };
});
// One whose answer is on its way when a read of it says never.
export const fetchNeverLate = createServerFn({ method: 'GET' }).handler(async ({ serverFnMeta }) => {
  cacheServerFn(serverFnMeta, ['site']);
  return { name: 'never late', rest: new Promise((resolve) => setTimeout(resolve, 20)).then(() => readSecretly()) };
});
// One that sets the CDN headers itself instead of asking.
export const fetchByHand = createServerFn({ method: 'GET' }).handler(async () => {
  setResponseHeader('Vercel-CDN-Cache-Control', 'public, s-maxage=60');
  setResponseHeader('Cache-Control', 'public, max-age=60');
  return { name: 'by hand' };
});
// Two that send the browser elsewhere, and set a CDN header of their own.
export const fetchMoved = createServerFn({ method: 'GET' }).handler(async () => {
  setResponseHeader('CDN-Cache-Control', 'max-age=60');
  throw redirect({ to: '/', statusCode: 301 });
});
export const fetchMovedAway = createServerFn({ method: 'GET' }).handler(async () => {
  setResponseHeader('CDN-Cache-Control', 'max-age=60');
  throw redirect({ href: 'https://elsewhere.example/', statusCode: 301 });
});
// One that asks, and reads another that asks with other tags: its own count.
export const fetchOuter = createServerFn({ method: 'GET' }).handler(async ({ serverFnMeta }) => {
  cacheServerFn(serverFnMeta, ['outer']);
  return { name: 'outer', footer: (await fetchHome()).footer };
});
