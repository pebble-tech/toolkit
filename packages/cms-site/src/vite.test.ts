import { appendFileSync, mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Plugin, build, parseAst } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { copyFixture, plant, remove } from './fixture.js';
import { checkOutput } from './output.js';
import { siteContainment } from './vite.js';

// One `vite build` of the fixture's apps/marketing per case, in this process, with the plugin under test. Each case
// plants one way Next.js, Payload or @pebbletech/cms could reach the site and expects the plugin to fail the build, or
// the output check to refuse what the build wrote. Each plugin case is built a second time without the plugin and must
// then build: the planted line, not something else, is what the plugin refuses.
let root: string;
let out: string;
const SERVER = 'apps/marketing/src/entry.ts';

beforeEach(() => {
  root = copyFixture('containment-build-');
  out = mkdtempSync(join(tmpdir(), 'containment-out-'));
  // Stand-ins for the real packages, as the CMS app's install and the site's would hold them.
  const fake = (dir: string, name: string, main = 'index.js', source = 'export const planted = 1;\n') => {
    plant(root, `${dir}/${name}/package.json`, JSON.stringify({ name, type: 'module', main }));
    plant(root, `${dir}/${name}/${main}`, source);
  };
  fake('apps/cms/node_modules', 'next', 'server.js');
  fake('apps/cms/node_modules', 'payload');
  fake('node_modules', '@pebbletech/cms');
  fake('node_modules', '@pebbletech/cms-site');
  plant(root, 'apps/cms/src/env.ts', 'export const env = 1;\n');
});
afterEach(() => {
  remove(root);
  remove(out);
});

type Plant = () => void;
const append =
  (file: string, text: string): Plant =>
  () =>
    appendFileSync(join(root, file), `\n${text}\n`);
const write =
  (file: string, text: string): Plant =>
  () =>
    plant(root, file, text);
const all =
  (...plants: Plant[]): Plant =>
  () =>
    plants.forEach((p) => p());

async function bundle(withPlugin: boolean, alias: Record<string, string> = {}) {
  const plugins: Plugin[] = withPlugin ? [siteContainment({ root }) as Plugin] : [];
  try {
    await build({
      root: join(root, 'apps/marketing'),
      configFile: false,
      logLevel: 'silent',
      plugins,
      resolve: { alias },
      ssr: { noExternal: true },
      build: { outDir: out, emptyOutDir: true, ssr: join(root, SERVER) },
    });
    return { ok: true as const, message: '' };
  } catch (error) {
    return { ok: false as const, message: error instanceof Error ? error.message : String(error) };
  }
}

describe('the clean site', () => {
  it('builds, and its output passes the output check', async () => {
    expect(await bundle(true)).toEqual({ ok: true, message: '' });
    expect(checkOutput(out, parseAst)).toEqual([]);
  });

  // Only require-like calls count a bare name: a curried call with the argument 'next' is not a load.
  it('may call a function with the string next', async () => {
    append(SERVER, "globalThis.planted = ((a: number) => (b: string) => [a, b])(1)('next');")();
    expect(await bundle(true)).toMatchObject({ ok: true });
    expect(checkOutput(out, parseAst)).toEqual([]);
  });

  it('may use @pebbletech/cms-site', async () => {
    append(SERVER, "export { planted as fromSite } from '@pebbletech/cms-site';")();
    expect(await bundle(true)).toMatchObject({ ok: true });
  });
});

const link =
  (from: string, to: string): Plant =>
  () =>
    symlinkSync(to, join(root, from));

// The plugin refuses each of these, and the build passes without it.
const resolved: [string, Plant][] = [
  [
    'import("next/server") with next linked into the site node_modules',
    all(
      () => mkdirSync(join(root, 'apps/marketing/node_modules'), { recursive: true }),
      link('apps/marketing/node_modules/next', '../../cms/node_modules/next'),
      append(SERVER, "export const planted = await import('next/server.js');")
    ),
  ],
  [
    'a relative path into apps/cms/node_modules',
    append(SERVER, "export const planted = await import('../../cms/node_modules/next/server.js');"),
  ],
  [
    'src/planted/payload-types.ts importing Payload by a path into apps/cms',
    all(
      write(
        'apps/marketing/src/planted/payload-types.ts',
        "export * as payload from '../../../cms/node_modules/payload/index.js';\n"
      ),
      append(SERVER, "import * as planted from './planted/payload-types';\nglobalThis.planted = planted;")
    ),
  ],
  [
    'the main entry of @pebbletech/cms',
    append(SERVER, "import { planted } from '@pebbletech/cms';\nglobalThis.planted = planted;"),
  ],
  ['a file of apps/cms', append(SERVER, "export const planted = await import('../../cms/src/env.ts');")],
  [
    'a hoisted .pnpm/node_modules path',
    all(
      write('node_modules/.pnpm/node_modules/next/package.json', '{"name":"next","type":"module","main":"server.js"}'),
      write('node_modules/.pnpm/node_modules/next/server.js', 'export const planted = 1;\n'),
      append(SERVER, "export const planted = await import('../../../node_modules/.pnpm/node_modules/next/server.js');")
    ),
  ],
  [
    'a require() in a .cjs file the build follows',
    all(
      write(
        'apps/marketing/src/planted/x.cjs',
        "module.exports = require('../../../cms/node_modules/next/server.js');\n"
      ),
      append(SERVER, "import planted from './planted/x.cjs';\nglobalThis.planted = planted;")
    ),
  ],
];

describe('the containment plugin fails the build on', () => {
  it.each(resolved)('%s', async (_, plantIt) => {
    plantIt();
    const refused = await bundle(true);
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain('containment: ');
    // Negative control: the same plant builds once the plugin is removed.
    expect(await bundle(false)).toMatchObject({ ok: true });
  });

  it('a vite resolve.alias to Next.js', async () => {
    append(SERVER, "export const planted = await import('#planted');")();
    const alias = { '#planted': join(root, 'apps/cms/node_modules/next/server.js') };
    expect((await bundle(true, alias)).message).toContain('containment: ');
    expect(await bundle(false, alias)).toMatchObject({ ok: true });
  });

  it('a root that is not the workspace root: the CMS app is not under it', () => {
    expect(() => siteContainment({ root: join(root, 'apps/marketing') })).toThrow('apps/cms');
  });

  it('a call with no root', () => {
    expect(() => siteContainment({} as never)).toThrow('`root`');
  });
});

// Loads the bundler never resolves: the plugin cannot see them; the output check refuses the name or path left in the
// output. (A computed specifier, `import(name)`, is refused by neither.)
const runtime: [string, Plant, string][] = [
  [
    'globalThis.process.getBuiltinModule("module").createRequire(...)(a path into apps/cms/node_modules)',
    append(
      SERVER,
      "globalThis.planted = globalThis.process.getBuiltinModule('module').createRequire(import.meta.url)('../../cms/node_modules/next/server.js');"
    ),
    'next/server.js',
  ],
  [
    'createRequire from node:module',
    append(
      SERVER,
      "import { createRequire } from 'node:module';\nglobalThis.planted = createRequire(import.meta.url)('payload');"
    ),
    "'payload'",
  ],
];

describe('the output check refuses', () => {
  it.each(runtime)('%s', async (_, plantIt, named) => {
    plantIt();
    expect(await bundle(true)).toMatchObject({ ok: true });
    const found = checkOutput(out, parseAst);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(named);
  });

  it('a node_modules/next in the deployed function', async () => {
    expect(await bundle(true)).toMatchObject({ ok: true });
    plant(out, 'functions/__server.func/node_modules/next/package.json', '{"name":"next"}');
    expect(checkOutput(out, parseAst)).toEqual([expect.stringMatching(/node_modules\/next: ships next$/)]);
  });

  it('an output folder that is not there', () => {
    expect(checkOutput(join(out, 'missing'), parseAst)).toEqual([expect.stringMatching(/does not exist/)]);
  });
});
