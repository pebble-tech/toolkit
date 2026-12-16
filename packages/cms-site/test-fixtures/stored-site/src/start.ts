import { answerRequest, neverStore } from '@pebbletech/cms-site/server';
import { redirect } from '@tanstack/react-router';
import { createMiddleware, createStart } from '@tanstack/react-start';

import { storedPages } from './stored-pages';

const site = createMiddleware({ type: 'request' }).server(({ request, next }) =>
  answerRequest(storedPages, request, async () => {
    const { pathname } = new URL(request.url);
    // Answers of the site's own, not the router's: a 404 with a tag, a redirect, and a page that breaks off.
    const own = { headers: { 'vercel-cache-tag': 'own' } };
    if (pathname === '/posts/gone') return new Response('Gone', { ...own, status: 404 });
    if (pathname === '/posts/broken')
      return new Response(new ReadableStream({ pull: (stream) => stream.error(new Error('broke off')) }), own);
    if (pathname === '/posts/late') {
      const late = async (stream: ReadableStreamDefaultController) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        neverStore();
        stream.enqueue(new TextEncoder().encode('late'));
        stream.close();
      };
      return new Response(new ReadableStream({ start: late }), own);
    }
    if (pathname === '/posts/lazy' || pathname === '/lazy') {
      const pull = (stream: ReadableStreamDefaultController) => {
        neverStore();
        stream.enqueue(new TextEncoder().encode('lazy'));
        stream.close();
      };
      // With the site's own CDN header, on a page of the list and on a path that is not.
      const headers = { ...own.headers, 'vercel-cdn-cache-control': 'public, s-maxage=60' };
      return new Response(new ReadableStream({ pull }, { highWaterMark: 0 }), { headers });
    }
    if (pathname === '/posts/busy')
      return new Response(null, { status: 302, headers: { location: '/', 'cache-control': 'no-store' } });
    if (pathname === '/posts/private') {
      neverStore();
      return new Response(null, {
        status: 302,
        headers: { location: '/', 'cache-control': 'public, max-age=600', 'cdn-cache-control': 'max-age=600' },
      });
    }
    if (pathname === '/posts/moved') return new Response(null, { status: 308, headers: { location: '/posts/first' } });
    // The router's own redirect, which has no address yet: on a page of the list, and on one that is not.
    if (pathname === '/posts/renamed') return redirect({ to: '/posts/$slug', params: { slug: 'first' } });
    if (pathname === '/posts/renamed-secretly') {
      neverStore();
      return redirect({ to: '/posts/$slug', params: { slug: 'first' } });
    }
    const { response } = await next();
    if (pathname === '/posts/hidden') response.headers.set('x-robots-tag', 'noindex');
    return response;
  })
);

export const startInstance = createStart(() => ({ requestMiddleware: [site] }));
