import { defineStoredPages } from '@pebbletech/cms-site/stored-pages';

export const storedPages = defineStoredPages({
  origin: 'https://www.client.example',
  // `/notes/:slug/` has no route: it is here for the addresses made to reach a draft through one that ends in a slash.
  pages: ['/', '/posts/:slug', '/notes/:slug/', '/sitemap.xml'],
});
