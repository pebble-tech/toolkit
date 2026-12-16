import { answerRequest } from '@pebbletech/cms-site/server';
import { createMiddleware, createStart } from '@tanstack/react-start';

import { storedPages } from './stored-pages';

const site = createMiddleware({ type: 'request' }).server(({ request, next }) =>
  answerRequest(storedPages, request, async () => {
    const { pathname } = new URL(request.url);
    if (pathname === '/posts/moved') return new Response(null, { status: 308, headers: { location: '/posts/first' } });
    const { response } = await next();
    if (pathname === '/posts/hidden') response.headers.set('x-robots-tag', 'noindex');
    return response;
  })
);

export const startInstance = createStart(() => ({ requestMiddleware: [site] }));
