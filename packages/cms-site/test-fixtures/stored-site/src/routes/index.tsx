import { storedPageHeaders } from '@pebbletech/cms-site/stored-pages';
import { createFileRoute } from '@tanstack/react-router';

import { fetchHome } from '../content';
import { storedPages } from '../stored-pages';

export const Route = createFileRoute('/')({
  loader: () => fetchHome(),
  head: () => ({ links: [{ rel: 'canonical', href: `${storedPages.origin}/` }] }),
  headers: ({ matches }) => storedPageHeaders(matches, ['site']),
  component: HomePage,
});

function HomePage() {
  return <main>Home. {Route.useLoaderData().footer}</main>;
}
