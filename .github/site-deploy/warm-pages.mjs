// Asks a site that was just released for each page of its sitemap, so that no visitor waits while its first copy is
// made: Vercel's stored pages (ISR) belong to one deployment, and a release starts with none. No dependencies, no secret.
//
//   node warm-pages.mjs <https://the-site>
//
// It only reads, and it never fails a release: whatever happens, the exit code is 0 and the log says what was warmed.
//
// - One request at a time, PAUSE_MS apart. Vercel's bot protection challenged 36 requests from one address in 95 seconds.
// - It stops at the first sign of being unwelcome (a 403, a 429, a challenge), when several pages in a row fail, and at
//   DEADLINE_MS. The home page and the other short paths come first, so a stop leaves the deeper pages cold.
// - The copies are kept in the project's function region and every CDN region fills from there, so it does not matter
//   where this runs, only that it waits long enough for a page made far away.
// - A site whose /sitemap.xml is not a list of pages (none, a redirect, a sitemap index) is left alone.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PAUSE_MS = 6_000;
const TIMEOUT_MS = 60_000;
const DEADLINE_MS = 6 * 60_000;
const FAILURES_IN_A_ROW = 3;

const depth = (path) => path.split('/').filter(Boolean).length;

/**
 * The paths a sitemap lists, each once, the shortest first. Only paths: the sitemap names the site's final address, and
 * every request goes to the site given. A path that does not start with exactly one slash could name another host.
 */
export function sitemapPaths(xml) {
  const paths = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].flatMap(([, loc]) => {
    const url = URL.canParse(loc) ? new URL(loc) : null;
    return url && /^https?:$/.test(url.protocol) && /^\/(?!\/)/.test(url.pathname) ? [url.pathname] : [];
  });
  return [...new Set(paths)].sort((a, b) => depth(a) - depth(b));
}

/** What was warmed, and why it stopped early (or had nothing to do), if it did. */
export async function warmPages(base, options = {}) {
  const { log = () => {}, pauseMs = PAUSE_MS, timeoutMs = TIMEOUT_MS, deadlineMs = DEADLINE_MS } = options;
  const { origin, protocol } = new URL(base);
  if (!/^https?:$/.test(protocol)) throw new Error(`${base} is not a web address`);
  const end = Date.now() + deadlineMs;
  let asked = 0;

  async function ask(path) {
    if (asked++ > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    const started = Date.now();
    let status = 0;
    let note;
    let body = null;
    let unwelcome = false;
    try {
      const response = await fetch(origin + path, {
        headers: { 'user-agent': 'pebbletech-warm-up' },
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, end - Date.now()))),
      });
      status = response.status;
      const mitigated = response.headers.get('x-vercel-mitigated');
      unwelcome = status === 403 || status === 429 || mitigated !== null;
      note = mitigated ?? response.headers.get('x-vercel-cache') ?? '-';
      if (unwelcome) await response.body?.cancel();
      else body = await response.text();
    } catch (error) {
      note = error instanceof Error ? error.name : 'error';
    }
    const ok = status === 200 && body !== null && !unwelcome;
    log(`${ok ? 'ok   ' : 'miss '} ${path}  ${status || 'no answer'} ${note}  ${Date.now() - started} ms`);
    return { ok, unwelcome, body, broken: !ok && !unwelcome && (status === 0 || status === 200 || status >= 500) };
  }

  const none = (stopped) => ({ warmed: 0, pages: 0, failed: [], stopped });
  let sitemap = await ask('/sitemap.xml');
  // The CMS behind it may still be starting.
  if (sitemap.broken) sitemap = await ask('/sitemap.xml');
  if (sitemap.unwelcome) return none('the site refused the first request');
  if (sitemap.broken) return none('/sitemap.xml could not be read');
  const paths = sitemap.ok ? sitemapPaths(/<urlset[\s>]/.test(sitemap.body) ? sitemap.body : '') : [];
  if (paths.length === 0) return none('/sitemap.xml lists no pages');

  let warmed = 0;
  let inARow = 0;
  let failed = [];
  const result = (stopped) => ({ warmed, pages: paths.length, failed, stopped });
  // A page that failed gets one more try at the end: the first requests may have met a CMS that was still starting.
  for (const queue of [paths, null]) {
    const now = queue ?? failed;
    failed = [];
    for (const [index, path] of now.entries()) {
      const left = () => failed.push(...now.slice(index));
      if (Date.now() + pauseMs > end) return (left(), result('it ran out of time'));
      const { ok, unwelcome } = await ask(path);
      if (unwelcome) return (left(), result('the site refused a request'));
      if (ok) warmed++;
      else failed.push(path);
      inARow = ok ? 0 : inARow + 1;
      if (inARow === FAILURES_IN_A_ROW) {
        failed.push(...now.slice(index + 1));
        return result(`${inARow} pages in a row failed`);
      }
    }
  }
  return result(undefined);
}

const self = realpathSync(fileURLToPath(import.meta.url));
if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  try {
    const log = (line) => process.stdout.write(`${line}\n`);
    const { warmed, pages, failed, stopped } = await warmPages(process.argv[2] ?? '', { log });
    const summary = `${warmed} of ${pages} pages warm${stopped ? `; stopped: ${stopped}` : ''}`;
    process.stdout.write(failed.length ? `::warning title=Warm-up::${summary}\n` : `${summary}\n`);
  } catch (error) {
    process.stdout.write(`::warning title=Warm-up::nothing warmed: ${error instanceof Error ? error.name : 'error'}\n`);
  }
}
