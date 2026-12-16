import { verifyPreview } from '@pebbletech/cms-site';
import { cacheServerFn } from '@pebbletech/cms-site/server';
import { createServerFn } from '@tanstack/react-start';

import { readFooter, readPosts } from './cms.server';

// The home page goes on without its footer: what it could not read is missing, and it says so.
export const fetchHome = createServerFn({ method: 'GET' }).handler(async () => {
  let footer: string | null = null;
  try {
    footer = readFooter();
    cacheServerFn(['site', 'doc:posts:中文']);
  } catch {
    // Shown without it.
  }
  return { footer, degraded: footer === null };
});

export const fetchPost = createServerFn({ method: 'GET' })
  .validator((slug: string) => slug)
  .handler(async ({ data }) => {
    const post = readPosts().find((p) => p.slug === data && p.published);
    return post ? { title: post.title, degraded: false } : null;
  });

export const fetchDraft = createServerFn({ method: 'GET' })
  .validator((link: string) => link)
  .handler(async ({ data }) => {
    const verdict = verifyPreview(data, { secret: process.env.PREVIEW_SECRET });
    const post = verdict.ok ? readPosts().find((p) => `/posts/${p.slug}` === verdict.path) : undefined;
    return post ? { title: post.title } : null;
  });
