// The server side of stored pages, for a TanStack Start site on Vercel: which answers may be stored, the purge, and the
// data of a link click. Its two imports are the site's own copies (optional peers).
import { getRequestUrl, setResponseHeader } from '@tanstack/react-start/server';
import { addCacheTag, dangerouslyDeleteByTag, invalidateByTag } from '@vercel/functions';

import { verifyPurgeRequest } from './index.js';
import {
  ISR_FUNCTION_HEADER,
  NOINDEX,
  NOT_FOUND_TAG,
  directsNoindex,
  isFunctionPath,
  isIndexable,
  isIndexableDeployment,
  saysNoindex,
  usableTag,
  type StoredPages,
} from './stored-pages.js';

/**
 * Answers one request of the site, from its first request middleware:
 *
 *     createMiddleware({ type: 'request' }).server(({ request, next }) =>
 *       answerRequest(storedPages, request, async () => (await next()).response));
 *
 * `respond` is the site's own part, its redirects included. Around it:
 *
 * - Inside an ISR function every answer is stored under the address that was asked. Nitro works the page out from that
 *   address and can end up elsewhere: at the function's own name when it finds no page (nitrojs/nitro#4446) or, for a
 *   crafted address, at /preview, whose draft would be stored. Anything but a listed page gets a 503, unrendered.
 * - A stored page's answer is stored only when it says it is complete (`storedPageHeaders`).
 * - `X-Robots-Tag` by the deployment for a stored page, by the host as well for any other answer. `withStoredPages` adds it
 *   by host in front of both.
 */
export async function answerRequest(
  stored: StoredPages,
  request: Request,
  respond: () => Promise<Response>
): Promise<Response> {
  const { MARKETING_URL } = process.env;
  const { pathname } = new URL(request.url);
  const listed = stored.has(pathname);
  const indexable = listed
    ? isIndexableDeployment(stored, MARKETING_URL)
    : isIndexable(stored, request.url, MARKETING_URL);
  const lost = (request.headers.has(ISR_FUNCTION_HEADER) && !listed) || isFunctionPath(stored, pathname);
  const answer = lost ? notStored() : listed ? await finish(await respond(), indexable) : await respond();
  if (indexable) return answer;
  const headers = new Headers(answer.headers);
  headers.set('x-robots-tag', NOINDEX);
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
}

// Vercel stores a 200, a redirect, a 404 and a 410, and keeps the copy it has on any other status; its docs do not say
// that a no-store header changes that. So the status decides:
//
// - A response that says it is complete, by carrying Vercel-Cache-Tag, is stored under those tags. The header is not
//   enough: in an ISR function only addCacheTag tags the stored copy.
// - Any other 200, 404 or 410 becomes a 503 with the same body: not stored, the old copy stays, and a visitor who is the
//   first to ask still gets a usable page. So does one that says noindex, in a header or in its HTML, on a site that is
//   indexed, and one whose body breaks off.
// - Everything stored but a 200 gets the tag that each purge deletes.
// - A 5xx passes: it is not stored.
async function finish(response: Response, indexable: boolean): Promise<Response> {
  const redirect = [301, 302, 307, 308].includes(response.status);
  if (!redirect && ![200, 404, 410].includes(response.status)) return response;
  // A redirect that asks not to be kept, such as one for a moment's trouble: Vercel would store it, but not a 303.
  if (redirect && /no-store/i.test(response.headers.get('cache-control') ?? ''))
    return new Response(null, { status: 303, headers: response.headers });
  const tags = (response.headers.get('vercel-cache-tag') ?? '').split(',').flatMap((tag) => tag.trim() || []);
  if (tags.length === 0 && !redirect) return notStored(response);
  if (response.status !== 200 && !tags.includes(NOT_FOUND_TAG)) tags.push(NOT_FOUND_TAG);
  const { status, statusText, headers } = response;
  let body: ArrayBuffer | null = null;
  try {
    // The whole page before it is judged: it is made once for all its visitors, so nobody waits for it twice.
    if (response.body) body = await response.arrayBuffer();
    const html = body && /\bhtml\b/i.test(headers.get('content-type') ?? '') ? new TextDecoder().decode(body) : '';
    if (indexable && (directsNoindex(headers.get('x-robots-tag') ?? '') || saysNoindex(html)))
      throw new Error('it says noindex: take it off the list of stored pages');
    // Stored without its tags, a page could not be purged.
    await addCacheTag(tags);
    return new Response(body, { status, statusText, headers });
  } catch (error) {
    process.stderr.write(`A page of the list was not stored: ${String(error)}\n`);
    return notStored(new Response(body, { headers }));
  }
}

function notStored(response?: Response): Response {
  const headers = new Headers(response?.headers);
  headers.delete('vercel-cache-tag');
  headers.delete('location');
  headers.delete('content-length');
  headers.set('cache-control', 'private, no-store');
  headers.set('retry-after', '30');
  return new Response(response?.body ?? null, { status: 503, headers });
}

/**
 * `POST /api/revalidate`, the CMS's signed purge. The pages under its tags are marked stale: the next visitor gets the old
 * copy at once while the new one is made. Stored 404s are deleted: the page just published must not be a 404 once more.
 * A bad signature, an altered body or an old timestamp is refused before any tag is touched; the reason is not told.
 */
export async function answerPurge(request: Request): Promise<Response> {
  const secret = process.env.REVALIDATE_SECRET;
  if (!secret) return new Response('Revalidate secret not configured', { status: 500 });
  const verdict = await verifyPurgeRequest(request, { secret });
  if (!verdict.ok) return new Response('Refused', { status: verdict.status });
  await Promise.all([invalidateByTag(verdict.tags), dangerouslyDeleteByTag(NOT_FOUND_TAG)]);
  return Response.json({ revalidated: true, tags: verdict.tags });
}

/**
 * Keeps the data a browser asks for on a link click (`GET /_serverFn/...`) on Vercel's CDN: one copy per region, best
 * effort, purged by the pages' tags. Should a purge get lost, it is made again after a day, behind one more old answer. It is not ISR, because the same path also
 * serves drafts. Call it in each public read, last, once it has a complete answer: what does not call it (a draft, a
 * missing document, a failed read) is never cached. While a page renders on the server the same functions run inside the
 * page's own request, whose headers are the page's: nothing is set.
 */
export function cacheServerFn(tags: readonly string[]): void {
  const kept = tags.filter(usableTag);
  if (kept.length === 0 || !getRequestUrl().pathname.startsWith('/_serverFn/')) return;
  setResponseHeader('Cache-Control', 'public, max-age=0, must-revalidate');
  setResponseHeader('Vercel-CDN-Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=86400');
  setResponseHeader('Vercel-Cache-Tag', kept.join(','));
}
