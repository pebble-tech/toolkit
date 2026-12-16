import { defineStoredPages } from '@pebbletech/cms-site/stored-pages';

export const storedPages = defineStoredPages({
  origin: 'https://www.client.example',
  pages: ['/', '/posts/:slug', '/sitemap.xml'],
});
