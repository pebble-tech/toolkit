import { createFileRoute, notFound } from '@tanstack/react-router';

import { fetchDraft } from '../content';

export const Route = createFileRoute('/preview')({
  validateSearch: (search: Record<string, unknown>) => search,
  loaderDeps: ({ search }) => ({ link: `/preview?${new URLSearchParams(search as Record<string, string>)}` }),
  loader: async ({ deps }) => {
    const draft = await fetchDraft({ data: deps.link });
    if (!draft) throw notFound();
    return draft;
  },
  headers: () => ({ 'Cache-Control': 'private, no-store' }),
  component: PreviewPage,
});

function PreviewPage() {
  return <main>Draft: {Route.useLoaderData().title}</main>;
}
