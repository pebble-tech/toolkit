import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';

import { FIXTURE } from './fixture.js';

const packageDir = join(import.meta.dirname, '..');

// Runs the same pnpm that runs this test (pnpm sets npm_execpath), so the listing is what `pnpm publish` would ship.
// `--ignore-scripts` keeps prepack from rebuilding: `rm -rf dist` while @pebbletech/cms's tests import this package's dist
// would break them. The dist it packs is the one `pnpm verify` built just before the tests.
function packedFiles(): string[] {
  const pnpm = process.env.npm_execpath ?? 'pnpm';
  const [command, args] = /\.[cm]?js$/.test(pnpm) ? [process.execPath, [pnpm]] : [pnpm, []];
  const destination = mkdtempSync(join(tmpdir(), 'pebbletech-cms-site-pack-'));
  const output = execFileSync(
    command,
    [...args, 'pack', '--ignore-scripts', '--json', '--pack-destination', destination],
    {
      cwd: packageDir,
      encoding: 'utf8',
    }
  );
  const report = JSON.parse(output.slice(output.indexOf('{\n'))) as { files: { path: string }[] };
  return report.files.map((file) => file.path).sort();
}

// prepack rebuilds dist/ with tsc first, which can pass vitest's 5 s default on a loaded machine.
test(
  'the packed tarball holds the compiled modules, the bin, the shell guards, README, LICENSE and package.json, and no tests or fixtures',
  { timeout: 60_000 },
  () => {
    const modules = readdirSync(join(packageDir, 'src'))
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && file !== 'fixture.ts')
      .flatMap((file) => [`dist/${file.replace(/\.ts$/, '.d.ts')}`, `dist/${file.replace(/\.ts$/, '.js')}`]);
    const scripts = readdirSync(join(packageDir, 'scripts')).map((file) => `scripts/${file}`);
    expect(packedFiles()).toEqual(
      ['LICENSE', 'README.md', 'bin/pebble-site-guard.js', 'package.json', ...scripts, ...modules].sort()
    );
  }
);

test('every peer dependency is optional, and the one dependency is yaml', () => {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as Record<string, unknown>;
  // Only /server loads them. A site has both; the CMS and a site without stored pages need neither.
  const peers = ['@tanstack/react-start', '@vercel/functions'];
  expect(Object.keys(manifest.peerDependencies as object)).toEqual(peers);
  expect(manifest.peerDependenciesMeta).toEqual(Object.fromEntries(peers.map((peer) => [peer, { optional: true }])));
  expect(Object.keys(manifest.dependencies as object)).toEqual(['yaml']);
});

// The built entries in a fresh Node, with a resolve hook that throws on any specifier but a Node built-in or a relative one.
test('every entry but /server imports nothing but Node built-ins', { timeout: 60_000 }, () => {
  for (const module of ['index.js', 'vite.js', 'stored-pages.js', 'nitro.js', 'testing.js']) {
    const script = `
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, next) {
          if (!/^(node:|\\.|\\/|file:)/.test(specifier)) throw new Error('refused import of ' + specifier);
          return next(specifier, context);
        },
      });
      const m = await import(${JSON.stringify(join(packageDir, 'dist', module))});
      console.log(Object.keys(m).length);
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(Number(output.trim())).toBeGreaterThan(0);
  }
});

// The browser bundle loads it.
test('stored-pages imports nothing at all', () => {
  expect(readFileSync(join(packageDir, 'dist/stored-pages.js'), 'utf8')).not.toMatch(/^\s*(import|export .* from)\b/m);
});

test('the bin runs the containment guard against the directory it is run in', { timeout: 60_000 }, () => {
  const bin = join(packageDir, 'bin/pebble-site-guard.js');
  const result = spawnSync(process.execPath, [bin, 'containment'], { cwd: FIXTURE, encoding: 'utf8' });
  expect({ status: result.status, stdout: result.stdout }).toEqual({
    status: 0,
    stdout: 'containment: ok (pnpm-lock.yaml closure, 4 manifests)\n',
  });
  const usage = spawnSync(process.execPath, [bin, 'migrations', 'abc'], { cwd: FIXTURE, encoding: 'utf8' });
  expect(usage.status).toBe(2);
  expect(usage.stderr).toContain('--dialect');
});
