import { storedPageHeaders } from '@pebbletech/cms-site/stored-pages';
import { createFileRoute, notFound } from '@tanstack/react-router';

import { fetchPost } from '../../content';

export const Route = createFileRoute('/posts/$slug')({
  loader: async ({ params }) => {
    const post = await fetchPost({ data: params.slug });
    if (!post) throw notFound();
    return post;
  },
  // The page's own word, from the CMS.
  head: ({ loaderData }) => ({ meta: loaderData?.noindex ? [{ name: 'robots', content: 'noindex' }] : [] }),
  headers: ({ matches, params }) => storedPageHeaders(matches, ['collection:posts', `doc:posts:${params.slug}`]),
  component: PostPage,
});

function PostPage() {
  return <main>{Route.useLoaderData().title}</main>;
}
