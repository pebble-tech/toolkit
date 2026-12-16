import { createFileRoute } from '@tanstack/react-router';

import { storedPages } from '../stored-pages';

export const Route = createFileRoute('/sitemap.xml')({
  server: {
    handlers: {
      GET: () =>
        new Response(`<urlset><url><loc>${storedPages.origin}/</loc></url></urlset>`, {
          headers: { 'Content-Type': 'application/xml', 'Vercel-Cache-Tag': 'site' },
        }),
    },
  },
});
