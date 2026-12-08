// The containment plugin for a site's Vite build: Next.js and Payload live only in the CMS app. It holds the rule on
// what the bundler resolved and loaded, in every environment (client, ssr, nitro), in dev and in build: it takes the real
// path of each module and fails when it is a file of next, payload or @payloadcms/*, a file under the CMS app, or any
// file of @pebbletech/cms (its main entry loads Payload; a site needs `@pebbletech/cms-site`). The real path sees
// through relative paths, aliases, symlinks and hoisting alike.
//
// It imports nothing, not even Vite's types, so the package stays peer-free; the types below are the part of Vite's
// plugin API it uses.
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

interface PluginContext {
  error(message: string): never;
  resolve(source: string, importer?: string, options?: Record<string, unknown>): Promise<{ id: string } | null>;
  getModuleIds(): IterableIterator<string>;
}

/** The structure of a Vite (or Rollup) plugin, the part this one uses. Assignable to Vite's `Plugin`. */
export interface ContainmentPlugin {
  name: string;
  enforce: 'pre';
  resolveId(
    this: PluginContext,
    source: string,
    importer: string | undefined,
    options: Record<string, unknown>
  ): Promise<{ id: string } | null>;
  load(this: PluginContext, id: string): null;
  buildEnd(this: PluginContext, error?: Error): void;
}

export interface SiteContainmentOptions {
  /**
   * The workspace root of the site: the folder that holds `pnpm-workspace.yaml` and the CMS app. Required and never
   * guessed: from `apps/marketing/vite.config.ts`, `fileURLToPath(new URL('../..', import.meta.url))`.
   */
  root: string;
  /** The CMS app, relative to `root`. Default `apps/cms`. */
  cmsDir?: string;
}

const RESTRICTED = /\/node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?(next|payload|@payloadcms)\//;
const CMS_PACKAGE = /\/node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?@pebbletech\/cms\//;
// An id the bundler left as an external import keeps its bare name.
const RESTRICTED_BARE = /^(next|payload|@payloadcms\/[^/]+|@pebbletech\/cms)(\/|$)/;
const WHY =
  'Next.js and Payload live only in the CMS app; the site may use @pebbletech/cms-site and nothing of @pebbletech/cms.';

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Fails the build when anything the bundler resolves or loads is Next.js, Payload, @pebbletech/cms or the CMS app. */
export function siteContainment(options: SiteContainmentOptions): ContainmentPlugin {
  if (!options?.root) throw new Error('siteContainment: `root` (the workspace root) is required');
  const cms = resolve(join(options.root, options.cmsDir ?? 'apps/cms'));
  // A wrong root would leave the CMS app unguarded without a word.
  if (!existsSync(cms))
    throw new Error(`siteContainment: the CMS app ${cms} does not exist; \`root\` is the workspace root`);
  // A real path too, or a repo under a symlinked directory (macOS /var -> /private/var) would never match it.
  const cmsDir = `${realPath(cms).replace(/\\/g, '/')}/`;

  function forbidden(id: string): string | undefined {
    const path = id.replace(/^\0/, '').split('?')[0]!;
    if (!isAbsolute(path)) return RESTRICTED_BARE.test(path) ? path : undefined;
    // Windows spells a real path with backslashes and a drive letter; the patterns and the CMS folder use slashes.
    const real = realPath(path).replace(/\\/g, '/');
    if (RESTRICTED.test(real) || real.startsWith(cmsDir) || CMS_PACKAGE.test(real)) return real;
  }

  return {
    name: 'site:containment',
    enforce: 'pre',
    async resolveId(source, importer, resolveOptions) {
      const resolved = await this.resolve(source, importer, { ...resolveOptions, skipSelf: true });
      const hit = resolved && forbidden(resolved.id);
      if (hit) this.error(`containment: ${importer ?? 'an entry'} resolves '${source}' to ${hit}. ${WHY}`);
      return resolved;
    },
    load(id) {
      const hit = forbidden(id);
      if (hit) this.error(`containment: the build loads ${hit}. ${WHY}`);
      return null;
    },
    buildEnd(error) {
      if (error) return;
      for (const id of this.getModuleIds()) {
        const hit = forbidden(id);
        if (hit) this.error(`containment: the module graph holds ${hit}. ${WHY}`);
      }
    },
  };
}
