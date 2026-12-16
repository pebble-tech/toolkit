import { isIndexable } from '@pebbletech/cms-site/stored-pages';
import { createFileRoute } from '@tanstack/react-router';

import { storedPages } from '../stored-pages';

export const Route = createFileRoute('/robots.txt')({
  server: {
    handlers: {
      GET: ({ request }) =>
        new Response(isIndexable(storedPages, request.url, process.env.MARKETING_URL) ? 'Allow: /' : 'Disallow: /'),
    },
  },
});
