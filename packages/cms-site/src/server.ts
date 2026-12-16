// The server side of stored pages, for a TanStack Start site on Vercel: which answers may be stored, the purge, and the
// data of a link click. Its two imports are the site's own copies (optional peers).
import { removeResponseHeader, setResponseHeader, setResponseStatus } from '@tanstack/react-start/server';
import { addCacheTag, dangerouslyDeleteByTag, invalidateByTag } from '@vercel/functions';
import { AsyncLocalStorage } from 'node:async_hooks';

import { verifyPurgeRequest } from './index.js';
import {
  ISR_FUNCTION_HEADER,
  NOINDEX,
  NOT_FOUND_TAG,
  directsNoindex,
  isFunctionPath,
  isIndexable,
  isIndexableDeployment,
  usableTag,
  type StoredPages,
} from './stored-pages.js';

// What the reads of one request said about its answer, for `answerRequest` to act on once the answer is there.
interface Said {
  pathname: string;
  /** `neverStore` was called: nothing undoes it. */
  never: boolean;
  /** The tags of a link click whose own function asked to be cached. */
  tags: string[];
}
const reading = new AsyncLocalStorage<Said>();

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
 * - The data of a link click is cached when its own function asked for it (`cacheServerFn`).
 * - An answer one of whose reads called `neverStore` is neither stored nor cached, whatever else was said.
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
  const said: Said = { pathname, never: false, tags: [] };
  if (lost) return settle(deny(notStored(), indexable));
  return reading.run(said, async () => {
    const response = await respond();
    // Start gives the router's own redirect its address after this, on the very object, and makes a link click's into data
    // for the browser. So a copy is judged, Start is told the outcome, and the object itself goes on.
    const routed = Boolean((response as { options?: unknown }).options);
    const click = pathname.startsWith(SERVER_FN) && request.headers.get('x-tsr-serverFn') === 'true';
    if (routed && click) said.never = true;
    const judged = routed ? new Response(null, response) : response;
    const answer = deny(await (listed ? finish(judged, said, indexable) : clear(judged, said)), indexable);
    if (!routed || answer.status === 503) return settle(answer);
    if (!click) setResponseStatus(answer.status);
    settleHeaders(answer);
    return response;
  });
}

const SERVER_FN = '/_serverFn/';

function deny(answer: Response, indexable: boolean): Response {
  if (indexable) return answer;
  const headers = new Headers(answer.headers);
  headers.set('x-robots-tag', NOINDEX);
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
}

const CDN_HEADERS = ['vercel-cdn-cache-control', 'cdn-cache-control', 'vercel-cache-tag'] as const;

// Start keeps what the reads set with setResponseStatus and setResponseHeader, and puts it on the answer again after the
// middleware: a 503 could become a stored 200. So Start is told the answer's own status and cache headers, last.
function settle(answer: Response): Response {
  setResponseStatus(answer.status);
  settleHeaders(answer, ['location', 'retry-after']);
  return answer;
}

function settleHeaders(answer: Response, more: readonly string[] = []): void {
  for (const name of [...CDN_HEADERS, 'cache-control', 'x-robots-tag', ...more]) {
    const value = answer.headers.get(name);
    if (value === null) removeResponseHeader(name as 'cache-control');
    else setResponseHeader(name as 'cache-control', value);
  }
}

// An answer that is not a stored page: what the CDN may keep of it, and for how long.
async function clear(response: Response, said: Said): Promise<Response> {
  const asked = said.tags.length > 0 && response.status === 200;
  const shared =
    asked ||
    CDN_HEADERS.some((name) => response.headers.has(name)) ||
    /\b(public|max-age|s-maxage)\b/i.test(response.headers.get('cache-control') ?? '');
  // All of an answer that a cache may keep, before it goes out: a read that is still running can say never.
  if (!said.never && shared) response = new Response(response.body && (await response.arrayBuffer()), response);
  // A link click is cached only when its own function asked: a CDN header from anywhere else is no such word.
  if (shared && !asked && said.pathname.startsWith(SERVER_FN)) said.never = true;
  if (!said.never && !asked) return response;
  const headers = new Headers(response.headers);
  if (said.never) {
    for (const name of CDN_HEADERS) headers.delete(name);
    headers.set('cache-control', 'private, no-store');
  } else {
    headers.set('cache-control', 'public, max-age=0, must-revalidate');
    headers.set('vercel-cdn-cache-control', 'public, s-maxage=86400, stale-while-revalidate=86400');
    headers.set('vercel-cache-tag', said.tags.join(','));
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// Vercel stores a 200, a redirect, a 404 and a 410, and keeps the copy it has on any other status; its docs do not say
// that a no-store header changes that. So the status decides:
//
// - A response that says it is complete, by carrying Vercel-Cache-Tag, is stored under those tags. The header is not
//   enough: in an ISR function only addCacheTag tags the stored copy.
// - Any other 200, 404 or 410 becomes a 503 with the same body: not stored, the old copy stays, and a visitor who is the
//   first to ask still gets a usable page. So does one whose body breaks off.
// - A page that says noindex in its HTML is stored as it is: that is the page's own word, such as an empty category's or
//   an editor's choice, and the only way a purge can replace a copy that still has the old text. The same word in
//   X-Robots-Tag is refused: that header is how a site tells hosts apart, and in here the host is never the visitor's.
// - Everything stored but a 200 gets the tag that each purge deletes.
// - A 5xx passes: it is not stored.
async function finish(response: Response, said: Said, indexable: boolean): Promise<Response> {
  const redirect = [301, 302, 307, 308].includes(response.status);
  if (!redirect && ![200, 404, 410].includes(response.status)) return said.never ? clear(response, said) : response;
  // A redirect that is not to be kept, such as one for a moment's trouble: Vercel would store it, but not a 303.
  if (redirect && (said.never || /no-store/i.test(response.headers.get('cache-control') ?? ''))) {
    const headers = new Headers(response.headers);
    for (const name of [...CDN_HEADERS, 'content-length']) headers.delete(name);
    headers.set('cache-control', 'private, no-store');
    return new Response(null, { status: 303, headers });
  }
  const tags = (response.headers.get('vercel-cache-tag') ?? '').split(',').flatMap((tag) => tag.trim() || []);
  if (tags.length === 0 && !redirect) return notStored(response);
  if (response.status !== 200 && !tags.includes(NOT_FOUND_TAG)) tags.push(NOT_FOUND_TAG);
  const { status, statusText, headers } = response;
  let body: ArrayBuffer | null = null;
  try {
    // The whole page first: one that breaks off must not be stored, and a read that is still running can say never.
    if (response.body) body = await response.arrayBuffer();
    if (said.never) return notStored(new Response(body, { headers }));
    if (indexable && directsNoindex(headers.get('x-robots-tag') ?? ''))
      throw new Error('it has X-Robots-Tag: noindex. A page says that in its HTML; the host is judged before the site');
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
  for (const name of [...CDN_HEADERS, 'location', 'content-length']) headers.delete(name);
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
 * Says that this answer holds something no one else may get, or misses something: a draft, or a read that failed. It is
 * then neither stored nor cached. It wins over `cacheServerFn` and `storedPageHeaders`, called before or after it, and it
 * reaches the whole request, so a read inside another read marks the outer one's answer too.
 */
export function neverStore(): void {
  const said = reading.getStore();
  if (said) said.never = true;
}

/**
 * Keeps the data a browser asks for on a link click (`GET /_serverFn/...`) on Vercel's CDN: one copy per region, best
 * effort, purged by the pages' tags. Should a purge get lost, it is made again after a day, behind one more old answer. It
 * is not ISR, because the same path also serves drafts.
 *
 * Call it in each public read, last, once it has a complete answer, with the handler's own `serverFnMeta`. It counts only
 * for the function the browser asked for: a read that another one calls cannot cache the other's answer. So what does
 * not ask for itself (a draft, a missing document, a failed read) is never cached, whatever it reads on the way, and
 * neither is a page, whose own headers decide.
 */
export function cacheServerFn(serverFnMeta: { id: string }, tags: readonly string[]): void {
  const said = reading.getStore();
  if (said?.pathname === `${SERVER_FN}${serverFnMeta.id}`) said.tags = tags.filter(usableTag);
}
