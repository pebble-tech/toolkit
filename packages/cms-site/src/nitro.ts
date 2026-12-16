// The Nitro side of stored pages: which routes are ISR, what each of their functions starts with, and the noindex of
// every host but the site's own. Loaded by nitro.config.ts; it imports nothing of Nitro, so the package needs no peer for
// it, and the types below are the part of Nitro's config it uses.
import {
  constants,
  cpSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { ISR_FUNCTION_HEADER, NOINDEX, type StoredPages } from './stored-pages.js';

interface NitroConfigPart {
  routeRules?: Record<string, object>;
  vercel?: { config?: { routes?: unknown[] } };
  modules?: unknown[];
}
interface NitroPart {
  options: { preset?: string; dev?: boolean; output: { dir: string } };
  hooks: { hook(name: string, run: () => void): unknown };
}

// `expiration`: a purge by tag is what refreshes a page; the day is the longest a purge that got lost can matter. A
// visitor does not wait for it: the old copy is served while the new one is made.
// `allowQuery: []`: one copy whatever the query string, and the function does not see the query.
// `exposeErrBody`: an incomplete page answers 503 (server.ts), and the visitor still gets its body.
const rule = () => ({ isr: { expiration: 86_400, allowQuery: [] as string[], exposeErrBody: true } });

// The ways a Nitro route rule stores a response, under its old names too.
const STORING = ['isr', 'swr', 'cache', 'static'];

/**
 * A site's Nitro config with its stored pages in it. Adds the ISR route rules, the marked ISR function and, before any
 * other route, the `noindex` of every host but the site's own. The config may not store anything itself: a route rule
 * with `isr`, `swr`, `cache` or `static` throws.
 */
export function withStoredPages<Config extends object>(stored: StoredPages, config: Config): Config {
  const given = config as NitroConfigPart;
  for (const [path, rules] of Object.entries(given.routeRules ?? {})) {
    const storing = STORING.find((name) => ((rules as Record<string, unknown>)[name] ?? false) !== false);
    if (storing) throw new Error(`withStoredPages: the route rule of ${path} sets ${storing}: list the page instead`);
    if (stored.pages.includes(path))
      throw new Error(`withStoredPages: ${path} is a stored page and has a route rule of its own`);
  }
  return {
    ...config,
    routeRules: { ...given.routeRules, ...Object.fromEntries(stored.pages.map((page) => [page, rule()])) },
    vercel: {
      ...given.vercel,
      config: {
        ...given.vercel?.config,
        routes: [
          // Decided per request and outside the functions, because a stored page is the same for every host. An
          // allowlist: a host nobody thought of is noindex.
          {
            src: '/(.*)',
            missing: [{ type: 'host', value: stored.host }],
            headers: { 'x-robots-tag': NOINDEX },
            continue: true,
          },
          ...(given.vercel?.config?.routes ?? []),
        ],
      },
    },
    modules: [
      ...(given.modules ?? []),
      // A module, not `hooks`: its hook runs after the preset's own, which writes the functions.
      (nitro: NitroPart) => {
        nitro.hooks.hook('compiled', () => {
          if (nitro.options.preset === 'vercel') markIsrFunctions(stored, join(nitro.options.output.dir, 'functions'));
        });
      },
    ],
  };
}

const PRERENDER = '.prerender-config.json';

/**
 * Nitro writes the function of each ISR page as a symlink to the one server function. Here the first becomes a copy that
 * starts in a small file marking its requests, and the others link to that one, so the app knows its answer will be
 * stored whatever path it ends up with: the request itself does not tell, since Nitro has rewritten it by then. One
 * copy for all of them, because a linked function shares its whole directory, the entry included.
 */
export function markIsrFunctions(stored: StoredPages, functions: string): void {
  const found = readdirSync(functions, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith(PRERENDER))
    .map((file) => `/${file.slice(0, -PRERENDER.length).replaceAll('\\', '/')}`);
  const wanted = [...stored.functions].sort();
  // Anything else would be stored without being listed, or is listed and would not be stored.
  if (JSON.stringify(found.sort()) !== JSON.stringify(wanted))
    throw new Error(`withStoredPages: Nitro wrote the ISR functions ${found.join(', ')}, not ${wanted.join(', ')}`);
  const paths = stored.functions.map((name) => join(functions, `${name}.func`));
  for (const path of paths)
    if (!existsSync(path) || !lstatSync(path).isSymbolicLink())
      throw new Error(`withStoredPages: ${path} is not the link to the server function Nitro writes`);

  const [marked, ...others] = paths as [string, ...string[]];
  const server = realpathSync(marked);
  rmSync(marked);
  cpSync(server, marked, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  const settings = join(marked, '.vc-config.json');
  const config = JSON.parse(readFileSync(settings, 'utf8')) as { handler: string };
  writeFileSync(join(marked, 'isr.mjs'), entry(config.handler));
  writeFileSync(settings, JSON.stringify({ ...config, handler: 'isr.mjs' }, null, 2));
  for (const path of others) {
    rmSync(path);
    symlinkSync(relative(dirname(path), marked), path, 'dir');
  }
}

const entry = (handler: string) => `import app from ${JSON.stringify(`./${handler}`)};
export default {
  fetch(request, context) {
    const headers = new Headers(request.headers);
    headers.set(${JSON.stringify(ISR_FUNCTION_HEADER)}, '1');
    return app.fetch(new Request(request, { headers }), context);
  },
};
`;
