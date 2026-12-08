import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAllDocuments, stringify } from 'yaml';

import { checkContainment } from './containment.js';
import { copyFixture, editJson, plant, remove } from './fixture.js';

// Each case plants one way Next.js, Payload or @pebbletech/cms could reach a site, in a temporary copy of the fixture
// workspace, and expects the check to refuse it. The clean copy passes, so a refusal is the planted line's doing.
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(remove));
function copy(): string {
  const root = copyFixture('containment-');
  roots.push(root);
  return root;
}

const failures = (root: string) => checkContainment(root).failures;
const MARKETING = 'apps/marketing/package.json';

// Rewrites pnpm-lock.yaml from the planted manifests the way a developer would (`pnpm install --lockfile-only`), so the
// closure check reads what pnpm itself resolves. It fails the case if pnpm refuses the plant.
function relock(root: string) {
  const pnpm = process.env.npm_execpath ?? 'pnpm';
  const [command, args] = /\.[cm]?js$/.test(pnpm) ? [process.execPath, [pnpm]] : [pnpm, []];
  const result = spawnSync(command, [...args, 'install', '--lockfile-only', '--prefer-offline'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 90_000,
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
}

// Edits the lockfile's main document in place, for shapes pnpm writes but no plant here can make it write.
function editLock(root: string, edit: (lock: Record<string, any>) => void) {
  const docs = parseAllDocuments(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8')).map((d) => d.toJS());
  edit(docs.at(-1));
  writeFileSync(join(root, 'pnpm-lock.yaml'), docs.map((d) => `---\n${stringify(d)}`).join('\n'));
}

describe('the clean workspace', () => {
  it('passes, and counts the manifests it read', () => {
    expect(checkContainment(copy())).toEqual({ failures: [], manifests: 4 });
  });

  // @pebbletech/cms-site has no peers and imports node:crypto alone: the package a site uses, with no exemption.
  it('accepts a registry or catalog dependency on @pebbletech/cms-site anywhere outside the CMS app', () => {
    const root = copy();
    editJson(root, 'packages/ui/package.json', (p) => (p.dependencies['@pebbletech/cms-site'] = '0.1.0'));
    editJson(root, MARKETING, (p) => (p.dependencies['@pebbletech/cms-site'] = 'catalog:'));
    expect(failures(root)).toEqual([]);
  });

  it('accepts registry ranges, catalog: and workspace: specs outside the CMS app', () => {
    const root = copy();
    editJson(root, MARKETING, (p) => {
      p.dependencies = { ...p.dependencies, a: '~1.2.3', b: '^1.0.0', c: '>=1 <2', d: '1.x', e: 'latest' };
    });
    expect(failures(root)).toEqual([]);
  });

  it('ignores a comment in pnpm-workspace.yaml that mentions an alias', () => {
    const root = copy();
    const yaml = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
    writeFileSync(join(root, 'pnpm-workspace.yaml'), `# never add x: npm:next@16 here\n${yaml}`);
    expect(failures(root)).toEqual([]);
  });

  it('lets the CMS app depend on Next.js, Payload and @pebbletech/cms, under any folder of it', () => {
    const root = copy();
    plant(
      root,
      'apps/cms/tools/package.json',
      '{"name":"x","dependencies":{"next":"16.4.6","@pebbletech/cms":"0.5.2"}}'
    );
    expect(failures(root)).toEqual([]);
  });

  it.each(['./apps/cms', 'apps/cms/', 'apps//cms', './apps/cms/'])('names the CMS app as %s', (cmsDir) => {
    const root = copy();
    plant(root, 'apps/cms/package.json', '{"name":"@site/cms","dependencies":{"next":"16.4.6"}}');
    expect(checkContainment(root, { cmsDir }).failures).toEqual([]);
  });

  it('reads the CMS app from --cms-dir, not from a fixed folder', () => {
    const root = copy();
    plant(root, 'apps/cms/package.json', '{"name":"@site/cms","dependencies":{"next":"16.4.6"}}');
    expect(checkContainment(root, { cmsDir: 'apps/cms' }).failures).toEqual([]);
    expect(checkContainment(root, { cmsDir: 'apps/admin' }).failures).toEqual([
      'apps/cms/package.json: dependencies.next (restricted package)',
    ]);
  });
});

describe('the manifest check refuses', () => {
  const manifestCases: [string, (pkg: Record<string, any>) => void][] = [
    ['a dependency', (p) => (p.dependencies.next = '16.4.6')],
    ['a devDependency', (p) => ((p.devDependencies ??= {}).payload = '3.94.2')],
    ['a peerDependency', (p) => (p.peerDependencies = { '@payloadcms/next': '3.94.2' })],
    ['an optionalDependency', (p) => (p.optionalDependencies = { '@payloadcms/db-postgres': '3.94.2' })],
    // The site entry of @pebbletech/cms was exempt before @pebbletech/cms-site: it is refused like the rest now.
    ['a registry dependency on @pebbletech/cms', (p) => (p.dependencies['@pebbletech/cms'] = '0.5.2')],
    ['a catalog dependency on @pebbletech/cms', (p) => (p.dependencies['@pebbletech/cms'] = 'catalog:')],
    ['an alias of @pebbletech/cms', (p) => (p.dependencies.x = 'npm:@pebbletech/cms@0.1.0')],
    ['@pebbletech/cms as an alias of Payload', (p) => (p.dependencies['@pebbletech/cms'] = 'npm:payload@3.94.2')],
    ['@pebbletech/cms from a file:', (p) => (p.dependencies['@pebbletech/cms'] = 'file:../../vendor/cms.tgz')],
    ['@pebbletech/cms bundled', (p) => (p.bundleDependencies = ['@pebbletech/cms'])],
    [
      '@pebbletech/cms in pnpm.packageExtensions',
      (p) => (p.pnpm = { packageExtensions: { react: { dependencies: { '@pebbletech/cms': '0.1.0' } } } }),
    ],
    ['an imports target that is @pebbletech/cms', (p) => (p.imports = { '#cms': '@pebbletech/cms' })],
    ['an npm: alias', (p) => (p.dependencies.x = 'npm:next@16.4.6')],
    ['a scoped npm: alias', (p) => (p.dependencies.x = 'npm:@payloadcms/next@3.94.2')],
    ['an npm: alias with no version', (p) => (p.dependencies.x = 'npm:payload')],
    ['the CMS app as a workspace dependency', (p) => (p.dependencies['@site/cms'] = 'workspace:*')],
    ['a workspace: alias of the CMS app', (p) => (p.dependencies.x = 'workspace:@site/cms@*')],
    ['a github: spec', (p) => (p.dependencies.x = 'github:vercel/next.js')],
    ['a git+https spec', (p) => (p.dependencies.x = 'git+https://github.com/vercel/next.js.git')],
    ['an owner/repo shorthand', (p) => (p.dependencies.x = 'vercel/next.js')],
    ['a tarball URL', (p) => (p.dependencies.x = 'https://registry.npmjs.org/next/-/next-16.4.6.tgz')],
    ['a link: into the CMS', (p) => (p.dependencies.x = 'link:../cms/node_modules/next')],
    ['a file: into the CMS', (p) => (p.dependencies.x = 'file:../cms/node_modules/payload')],
    ['a file: anywhere', (p) => (p.dependencies.x = 'file:../../vendor/x.tgz')],
    ['bundleDependencies', (p) => (p.bundleDependencies = ['next'])],
    ['pnpm.overrides', (p) => (p.pnpm = { overrides: { react: 'npm:next@16.4.6' } })],
    ['overrides', (p) => (p.overrides = { react: 'npm:payload@3.94.2' })],
    ['pnpm.packageExtensions', (p) => (p.pnpm = { packageExtensions: { react: { dependencies: { next: '16' } } } })],
    ['an imports target into the CMS', (p) => (p.imports = { '#cms': '../cms/src/payload.config.ts' })],
    ['an imports target that is a restricted package', (p) => (p.imports = { '#next': 'next/server' })],
  ];
  it.each(manifestCases)('%s in apps/marketing/package.json', (_, edit) => {
    const root = copy();
    editJson(root, MARKETING, edit);
    expect(failures(root).filter((f) => f.startsWith(`${MARKETING}: `))).not.toEqual([]);
  });

  it.each(['package.json', 'packages/ui/package.json'])('a dependency in %s', (file) => {
    const root = copy();
    editJson(root, file, (p) => (p.devDependencies = { ...p.devDependencies, next: '16.4.6' }));
    expect(failures(root)).toContain(`${file}: devDependencies.next (restricted package)`);
  });

  it.each([
    'infra/package.json',
    'infra/bootstrap/package.json',
    'e2e/package.json',
    'packages/ui/sub/package.json',
    'scripts/package.json',
  ])('a dependency in a nested manifest, %s', (file) => {
    const root = copy();
    plant(root, file, '{"name":"planted","dependencies":{"next":"16.4.6"}}');
    expect(failures(root)).toContain(`${file}: dependencies.next (restricted package)`);
  });

  // No folder name is skipped below the root, so a workspace package called build, dist or test-results is read like
  // any other (and without a new lockfile, `pnpm install --frozen-lockfile` fails on it anyway).
  it.each(['packages/build', 'packages/dist', 'apps/test-results'])('a workspace package named %s', (dir) => {
    const root = copy();
    plant(root, `${dir}/package.json`, '{"name":"@site/planted","private":true,"dependencies":{"next":"16.4.6"}}');
    expect(failures(root)).toContain(`${dir}/package.json: dependencies.next (restricted package)`);
  });
});

// What pnpm itself installs: each plant is relocked with pnpm, and the lockfile check (not the manifest check) is what
// must refuse it.
const lockFailure = (problem: string) => expect.stringMatching(new RegExp(`^pnpm-lock\\.yaml: .*\\(${problem}\\)$`));
const IN_CLOSURE = '(next|payload|@payloadcms/[^ ]+|@pebbletech/cms) is in the closure';

describe('the pnpm-lock.yaml closure check refuses', () => {
  const workspace = (edit: (yaml: string) => string) => (root: string) => {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), edit(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')));
  };
  const marketingDependency = (name: string, spec: string) => (root: string) =>
    editJson(root, MARKETING, (p) => (p.dependencies[name] = spec));
  const both =
    (...plants: ((root: string) => void)[]) =>
    (root: string) =>
      plants.forEach((p) => p(root));

  const relocked: [string, (root: string) => void, string][] = [
    [
      'an override alias',
      workspace((y) => y.replace('overrides: {}', 'overrides:\n  ky: npm:next@16.4.6')),
      IN_CLOSURE,
    ],
    [
      'a catalog alias the site uses',
      both(
        workspace((y) => y.replace('  ky: 2.2.0', '  ky: 2.2.0\n  planted: npm:payload@3.94.2')),
        marketingDependency('planted', 'catalog:')
      ),
      IN_CLOSURE,
    ],
    [
      'a named catalog alias the site uses',
      both(
        workspace((y) => `${y}\ncatalogs:\n  planted:\n    planted: npm:@payloadcms/translations@3.94.2\n`),
        marketingDependency('planted', 'catalog:planted')
      ),
      IN_CLOSURE,
    ],
    [
      'packageExtensions in flow style',
      workspace((y) => `${y}\npackageExtensions: { ky: { dependencies: { next: '16.4.6' } } }\n`),
      IN_CLOSURE,
    ],
    [
      'a pnpmfile that adds Next.js to a dependency',
      (root) =>
        plant(
          root,
          '.pnpmfile.cjs',
          "module.exports = { hooks: { readPackage(p) { if (p.name === 'ky') p.dependencies = { ...p.dependencies, next: '16.4.6' }; return p; } } };\n"
        ),
      IN_CLOSURE,
    ],
    // @pebbletech/cms had an exemption for its peers: it has none now, so a site that installs it is refused.
    ['@pebbletech/cms from the registry', marketingDependency('@pebbletech/cms', '0.5.2'), IN_CLOSURE],
    ['@pebbletech/cms under another name', marketingDependency('x', 'npm:@pebbletech/cms@0.5.2'), IN_CLOSURE],
    ['an npm: alias', marketingDependency('x', 'npm:next@16.4.6'), IN_CLOSURE],
    [
      'a registry tarball URL of Next.js',
      marketingDependency('x', 'https://registry.npmjs.org/next/-/next-16.4.6.tgz'),
      IN_CLOSURE,
    ],
    ['a workspace: alias of the CMS app', marketingDependency('x', 'workspace:@site/cms@*'), 'links into apps/cms'],
    ['a link: into the CMS app', marketingDependency('x', 'link:../cms'), 'links into apps/cms'],
    [
      'a link: outside the workspace',
      both(
        (root) => plant(root, 'vendor/x/package.json', '{"name":"x"}'),
        marketingDependency('x', 'link:../../vendor/x')
      ),
      'links to vendor/x, outside the workspace',
    ],
    [
      'a file: directory',
      both(
        (root) => plant(root, 'vendor/x/package.json', '{"name":"x"}'),
        marketingDependency('x', 'file:../../vendor/x')
      ),
      'not from the registry',
    ],
    [
      'a workspace package named packages/build',
      (root) =>
        plant(
          root,
          'packages/build/package.json',
          '{"name":"@site/planted","private":true,"dependencies":{"next":"16.4.6"}}'
        ),
      IN_CLOSURE,
    ],
  ];
  it.each(relocked)(
    '%s',
    (_, edit, problem) => {
      const root = copy();
      edit(root);
      relock(root);
      expect(failures(root)).toContainEqual(lockFailure(problem));
    },
    120_000
  );

  // Shapes pnpm writes for packages this test cannot install offline (a peer on Next.js, a git dependency).
  const KY = 'ky@2.2.0';
  const edited: [string, (lock: Record<string, any>) => void, string][] = [
    [
      'a package with @pebbletech/cms as a resolved peer or dependency',
      (lock) => (lock.snapshots[KY] = { dependencies: { '@pebbletech/cms': '0.5.2' } }),
      IN_CLOSURE,
    ],
    [
      'a package with Next.js as a resolved peer',
      (lock) => {
        lock.packages[KY].peerDependencies = { next: '*' };
        lock.snapshots[KY] = { dependencies: { next: '16.4.6(react@19.3.1)' } };
      },
      IN_CLOSURE,
    ],
    [
      'an optional dependency on Payload',
      (lock) =>
        (lock.snapshots[KY] = { optionalDependencies: { payload: '3.94.2(graphql@16.10.0)(typescript@7.0.2)' } }),
      IN_CLOSURE,
    ],
    [
      'a git dependency',
      (lock) =>
        (lock.packages[KY].resolution = { type: 'git', repo: 'https://github.com/sindresorhus/ky', commit: 'a1' }),
      'not from the registry',
    ],
    [
      'a tarball from outside the registry',
      (lock) => (lock.packages[KY].resolution = { tarball: 'https://example.com/ky-2.2.0.tgz' }),
      'not from the registry',
    ],
  ];
  it.each(edited)('%s', (_, edit, problem) => {
    const root = copy();
    editLock(root, edit);
    expect(failures(root)).toContainEqual(lockFailure(problem));
  });

  it('nothing in the clean lockfile, once rewritten by pnpm', () => {
    const root = copy();
    relock(root);
    expect(failures(root)).toEqual([]);
  }, 120_000);

  it('a workspace with no pnpm-lock.yaml', () => {
    const root = copy();
    remove(join(root, 'pnpm-lock.yaml'));
    expect(failures(root)).toEqual(['pnpm-lock.yaml: missing (the closure check reads it)']);
  });
});
