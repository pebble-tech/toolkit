/** The paths through which Payload lets anyone create the first admin on a fresh database. */
export const FIRST_USER_PATHS = ['/admin/create-first-user', '/api/users/first-register'];

/**
 * The path the router may resolve a request to, in one spelling: percent-decoded (until it stops changing),
 * lower-cased, `;params` dropped from each segment, empty and `.` segments removed and `..` applied, and no trailing
 * slash. `/admin/%63reate-first-user`, `/ADMIN//create-first-user/` and `/admin/create-first-user;x` all become
 * `/admin/create-first-user`.
 */
export function normalisePath(pathname: string): string {
  let path = pathname;
  // Byte by byte, so one malformed escape (`%zz`) cannot stop the rest decoding; the paths compared are ASCII.
  for (let i = 0; i < 5; i++) {
    const decoded = path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (decoded === path) break;
    path = decoded;
  }
  const segments: string[] = [];
  for (const raw of path.toLowerCase().replaceAll('\\', '/').split('/')) {
    const segment = raw.split(';')[0]!.trim();
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/**
 * For a site's `apps/cms/src/proxy.ts`: a 404 for a request to the first-admin door, `undefined` for anything else.
 * `firstAdminGuard` already refuses the create; this closes the door at the edge too. Takes any request with a
 * `nextUrl.pathname` (Next's `NextRequest`) and imports nothing from Next, so the main entry stays free of it.
 *
 * ```ts
 * export const proxy = (request: NextRequest) => closeFirstAdminDoor(request) ?? NextResponse.next();
 * export const config = { matcher: '/(.*)' }; // Next reads this statically: it cannot be re-exported
 * ```
 */
export function closeFirstAdminDoor(request: { nextUrl: { pathname: string } }): Response | undefined {
  return FIRST_USER_PATHS.includes(normalisePath(request.nextUrl.pathname))
    ? new Response('Not found', { status: 404 })
    : undefined;
}
