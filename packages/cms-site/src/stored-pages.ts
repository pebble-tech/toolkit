// The pages Vercel keeps one durable copy of (Incremental Static Regeneration), as a site declares them. The Nitro
// config, the server and the browser bundle all load this module, so it imports nothing.

/** Set on every request inside an ISR function, by the entry `withStoredPages` gives it. A visitor who sends it gets a 503. */
export const ISR_FUNCTION_HEADER = 'x-isr-function';

/**
 * On everything stored that is not a page: the 404s, and a redirect without tags of its own. Each purge deletes these
 * instead of marking them stale, so the first visitor after a publish gets the new page, not the old 404 once more.
 */
export const NOT_FOUND_TAG = 'page:not-found';

export const NOINDEX = 'noindex, nofollow';

export interface StoredPagesOptions {
  /**
   * The site's one real address, such as `https://www.example.com`: the host search engines may index. Every other host
   * (staging, previews, Pebble's own names, a host nobody thought of) is told `noindex`.
   */
  origin: string;
  /**
   * Every page that is stored, such as `/`, `/about-us`, `/posts/:slug` and `/sitemap.xml`; each language's pages by name.
   * A site whose addresses end in a slash lists them that way: `/about-us/`. A path not listed is never stored.
   */
  pages: readonly string[];
}

export interface StoredPages {
  readonly origin: string;
  /** `origin`'s host name. */
  readonly host: string;
  readonly pages: readonly string[];
  /** Whether this path is one of the stored pages. */
  has(pathname: string): boolean;
  /** The functions behind the pages as Nitro names them, such as `/index-isr` and `/posts/[slug]-isr`. */
  readonly functions: readonly string[];
}

// With the root's dot too: `x.vercel.app.` is the same host.
const PEBBLE_HOST = /(^|\.)(pebbletech\.my|vercel\.app)\.?$/i;
// Pebble's own site is the one whose real address is a Pebble name.
const PEBBLE_SITE = /^(www\.)?pebbletech\.my$/;
// Where answers differ by request, drafts among them: no listed page may take one in. So the first part of a path is
// always a name, and never one of these, nor one that starts with an underscore (/_serverFn, /_vercel).
const NEVER_STORED = ['preview', 'api', 'ingest', 'robots.txt'];
const PAGE = /^(?=\/)(\/(:[A-Za-z]\w*|[A-Za-z0-9_][A-Za-z0-9._-]*))*\/?$/;

/** A site's stored pages. Throws on an address or a page that could not be stored safely, so the build fails on it. */
export function defineStoredPages(options: StoredPagesOptions): StoredPages {
  const fail = (why: string): never => {
    throw new Error(`defineStoredPages: ${why}`);
  };
  const url = URL.canParse(options.origin) ? new URL(options.origin) : fail(`${options.origin} is not a web address`);
  const { origin, hostname: host } = url;
  if (url.protocol !== 'https:' || options.origin !== origin)
    fail(`origin must be exactly https://<host>, not ${options.origin}`);
  if (host.endsWith('.')) fail(`${host} ends in a dot`);
  if (PEBBLE_HOST.test(host) && !PEBBLE_SITE.test(host))
    fail(`${host} is never indexed: origin is the site's own address`);

  const pages = [...options.pages];
  if (pages.length === 0) fail('name at least one page');
  const patterns = pages.map((page) => {
    if (!PAGE.test(page)) fail(`${page} is not a page path such as /about-us or /posts/:slug`);
    const first = page.split('/')[1]!;
    if (/^[:_]/.test(first) || NEVER_STORED.includes(first))
      fail(`${page} could store /preview, /api or another answer that is different for each request: name the page`);
    return new RegExp(`^${page.replaceAll('.', '\\.').replace(/:\w+/g, '[^/]+')}$`);
  });
  if (new Set(pages).size < pages.length) fail('a page is listed twice');
  const has = (pathname: string) => patterns.some((pattern) => pattern.test(pathname));
  // Nitro's own naming (normalizeRouteDest), for the paths PAGE allows.
  const functions = pages.map((page) => {
    const name = page === '/' ? '/index' : page.replace(/:(\w+)/g, '[$1]').replace(/[^\w.[\]/]/g, '-');
    return `${name}-isr`;
  });
  return Object.freeze({ origin, host, pages: Object.freeze(pages), has, functions: Object.freeze(functions) });
}

/** A function's own name as a path. The app sees one only when Nitro could not tell which page was asked for. */
export function isFunctionPath(stored: StoredPages, pathname: string): boolean {
  return stored.functions.includes(pathname.replace(/%5B/gi, '[').replace(/%5D/gi, ']'));
}

/**
 * Whether the deployment may be indexed at all: `MARKETING_URL` is the site's real address, or at least no Pebble one.
 * Unset or unusable (a preview, a bad deploy) is no. It does not depend on the request, so a stored page may say it.
 */
export function isIndexableDeployment(stored: StoredPages, marketingUrl: string | undefined): boolean {
  const url = marketingUrl && URL.canParse(marketingUrl) ? new URL(marketingUrl) : null;
  if (!url || !/^https?:$/.test(url.protocol)) return false;
  return url.hostname === stored.host || !PEBBLE_HOST.test(url.hostname);
}

/** The same for one request, for an answer that is not stored (robots.txt): its host can only deny. */
export function isIndexable(stored: StoredPages, requestUrl: string, marketingUrl: string | undefined): boolean {
  const { hostname } = new URL(requestUrl);
  return isIndexableDeployment(stored, marketingUrl) && (hostname === stored.host || !PEBBLE_HOST.test(hostname));
}

const NEVER = { 'Cache-Control': 'private, no-store' };
// What a header and a cache tag can both hold. A tag left out, such as one with a Chinese slug, leaves the others.
/** @internal */
export const usableTag = (tag: string) => /^[ -+\--~]{1,256}$/.test(tag);

/** Whether the directives of an `X-Robots-Tag` or a robots meta tag say noindex. `max-image-preview:none` does not. */
export function directsNoindex(directives: string): boolean {
  return directives.split(',').some((directive) => /^((?!max-)[\w-]+:\s*)?(noindex|none)$/i.test(directive.trim()));
}

/** Whether a page of HTML tells search engines not to index it. */
export function saysNoindex(html: string): boolean {
  const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
  return (html.match(/<meta\b(?:"[^"]*"|'[^']*'|[^"'>])*>/gi) ?? []).some((tag) => {
    const value = content.exec(tag);
    const named = /\bname\s*=\s*["']?(robots|googlebot)["'\s/>]/i.test(tag.replace(content, ' '));
    return named && directsNoindex(value?.[1] ?? value?.[2] ?? value?.[3] ?? '');
  });
}

/**
 * The headers of a stored page: `headers: ({ matches }) => storedPageHeaders(matches, tags)`. Give them to the root route
 * with the tags of everything each page shows, and to a page's own route with its own tags added: the last route that
 * renders wins, and on a 404 that may be the root. `Vercel-Cache-Tag` is what says the page is complete and may be
 * stored; a stored page without it is answered 503. So it is set only when:
 *
 * - every route succeeded, or the page was not found (a 404 the CMS answered for);
 * - the loaders say nothing is missing. A loader that goes on without something it could not read returns `degraded:
 *   true`; one that has everything returns `degraded: false`. When routes loaded data and none says either, the page is
 *   not stored: nobody has thought about it;
 * - there is a tag, so a publish can refresh it.
 */
export function storedPageHeaders(
  matches: readonly { status: string; loaderData?: unknown; error?: unknown }[],
  tags: readonly string[]
): Record<string, string> {
  // What renders ends at the first route that did not succeed; the ones after it never loaded. The root route keeps the
  // status `success` when it renders the 404, and the error says so.
  const end = matches.find((match) => match.status !== 'success' || isNotFound(match.error));
  const found = end === undefined;
  const missing = !found && (end.status === 'notFound' || isNotFound(end.error));
  const data = matches.map((match) => match.loaderData).filter((loaded) => loaded !== undefined);
  const said = data.map((loaded) => (loaded as { degraded?: unknown } | null)?.degraded);
  const complete = !said.includes(true) && (data.length === 0 || said.includes(false));
  const kept = tags.filter(usableTag);
  if (matches.length === 0 || !complete || kept.length === 0 || !(found || missing)) return { ...NEVER };
  if (missing) return { ...NEVER, 'Vercel-Cache-Tag': [...kept, NOT_FOUND_TAG].join(',') };
  return { 'Vercel-Cache-Tag': kept.join(',') };
}

const isNotFound = (error: unknown) => (error as { isNotFound?: unknown } | null | undefined)?.isNotFound === true;
