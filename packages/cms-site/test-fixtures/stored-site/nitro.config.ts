import { withStoredPages } from '@pebbletech/cms-site/nitro';
import { defineNitroConfig } from 'nitro/config';

import { storedPages } from './src/stored-pages';

export default defineNitroConfig(
  withStoredPages(storedPages, { preset: 'vercel', vercel: { config: { runtime: 'nodejs24.x' } } })
);
