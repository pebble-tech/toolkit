import { answerPurge } from '@pebbletech/cms-site/server';
import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/api/revalidate')({
  server: { handlers: { POST: ({ request }) => answerPurge(request) } },
});
