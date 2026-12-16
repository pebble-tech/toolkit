import { storedPageHeaders } from '@pebbletech/cms-site/stored-pages';
import { HeadContent, Outlet, Scripts, createRootRoute } from '@tanstack/react-router';

export const Route = createRootRoute({
  headers: ({ matches }) => storedPageHeaders(matches, ['collection:posts']),
  notFoundComponent: () => <p>Not here</p>,
  component: () => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <Outlet />
        <Scripts />
      </body>
    </html>
  ),
});
