import { createFileRoute, redirect } from '@tanstack/react-router';

export const Route = createFileRoute('/old')({
  server: {
    handlers: {
      GET: () => {
        throw redirect({ to: '/posts/$slug', params: { slug: 'first' } });
      },
    },
  },
});
