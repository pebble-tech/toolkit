// Invariant: Next.js and Payload live only in the CMS app (apps/cms by default). This holds what pnpm installs, in the
// consumer's workspace (`root`, never this package's folder):
//
// - pnpm-lock.yaml, the record of what `pnpm install --frozen-lockfile` installs (so catalogs, overrides,
//   packageExtensions, aliases and a pnpmfile all show up in it): for every workspace importer but the CMS app, the
//   closure of its dependencies, through `link:`s into other importers and every snapshot's dependencies, optional
//   ones and resolved peers. It refuses next, payload, @payloadcms/* or @pebbletech/cms anywhere in that closure, a link
//   into the CMS app or outside the workspace, and a package from anything but the registry (file:, git, a tarball
//   URL). There is no exemption: the signing code a site needs is @pebbletech/cms-site, which has no peers.
// - every package.json outside the CMS app, nested ones too, which the lockfile does not see when they are not
//   workspace packages (infra/bootstrap, e2e): a dependency of any kind, a bundled one, an override, a pnpm
//   packageExtension or an `imports` target that names next, payload, @payloadcms/*, @pebbletech/cms or the CMS app
//   (@site/cms), directly or through an npm:/workspace: alias, and any link:, file:, git or tarball spec. Every
//   directory is walked but the root's node_modules, .git and test output: no folder name is skipped below the root.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { parseAllDocuments } from 'yaml';

export const DEFAULT_CMS_DIR = 'apps/cms';
const ROOT_SKIP = new Set(['node_modules', '.git', '.pnpm-store', 'coverage', 'test-results', 'playwright-report']);
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const CMS_PACKAGE = '@pebbletech/cms';
const LOCKFILE = 'pnpm-lock.yaml';

export interface ContainmentResult {
  /** One line per refusal, `<file>: <where> (<problem>)`. Empty when the workspace is clean. */
  failures: string[];
  manifests: number;
}

// A package name, or a subpath of one, that only the CMS app may use.
function restricted(name: string): boolean {
  const pkg = name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0]!;
  return (
    pkg === 'next' || pkg === 'payload' || pkg.startsWith('@payloadcms/') || pkg === CMS_PACKAGE || pkg === '@site/cms'
  );
}

// `next@16.4.6(react@19.3.1)` -> next: the peer suffix in parentheses is not part of the name.
const snapshotName = (key: string) => key.replace(/\(.*$/, '').replace(/^(@?[^@]+)@.*$/, '$1');

// `npm:payload@3`, `workspace:@site/cms@*`: the package an alias installs under another name.
function aliasTarget(spec: string): string | null {
  const match = /^(?:npm|workspace):((?:@[^/@]+\/)?[^@]+)(?:@.*)?$/.exec(spec.trim());
  return match && !/^[\^~*<>=\d.]/.test(match[1]!) ? match[1]! : null;
}

// Anything but a registry version, `catalog:` or `workspace:<range>` installs code a name check cannot see.
function nonRegistry(spec: string): boolean {
  const s = spec.trim();
  return (
    /^(link|file|portal|git|git\+[a-z]+|github|gitlab|bitbucket|gist|https?):/i.test(s) ||
    /^workspace:[./]/.test(s) ||
    /^(\.{1,2}\/|\/|~\/)/.test(s) ||
    s.startsWith('git@') ||
    /^[\w.-]+\/[\w.-]+(#.*)?$/.test(s)
  );
}

// { a: { b: 'x' } } -> { 'a.b': 'x' }: nested overrides and conditional `imports`.
function flatten(value: unknown, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  if (typeof value === 'string') out[prefix || '.'] = value;
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  }
  return out;
}

type Json = Record<string, any>;

/** `./apps/cms/`, `apps//cms` and `apps/cms` are the one folder, as the importer paths in the lockfile spell it. */
export function normalizeCmsDir(dir: string): string {
  return posix.normalize(dir.replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/+$/, '');
}

/** Checks a pnpm workspace rooted at `root`. Nothing is written. */
export function checkContainment(rootArg: string, options: { cmsDir?: string } = {}): ContainmentResult {
  const root = resolve(rootArg);
  // `./apps/cms/`, `apps//cms` and `apps/cms` are the one folder, as the importer paths in the lockfile spell it.
  const cmsDir = normalizeCmsDir(options.cmsDir ?? DEFAULT_CMS_DIR);
  const insideCms = (path: string) => path === cmsDir || path.startsWith(`${cmsDir}/`);
  const failures = new Set<string>();
  const fail = (file: string, where: string, problem: string) => failures.add(`${file}: ${where} (${problem})`);

  // --- pnpm-lock.yaml -----------------------------------------------------------------------------------------------

  function checkLockfile(lock: Json, file: string) {
    const importers: Json = lock.importers ?? {};
    const snapshots: Json = lock.snapshots ?? {};
    const packages: Json = lock.packages ?? {};
    const seen = new Set<string>();

    // A dependency edge: `version` is a snapshot suffix (`16.4.6(...)`), an alias (`next@16.4.6`) or `link:<dir>`.
    function follow(name: string, version: string, from: string, via: string) {
      if (version.startsWith('link:')) {
        const target = posix.normalize(posix.join(from, version.slice(5)));
        if (insideCms(target)) return fail(file, via, `links into ${cmsDir}`);
        if (!(target in importers)) return fail(file, via, `links to ${target}, outside the workspace`);
        return importer(target, `${via} > ${target}`);
      }
      const key = /^(@[^@/]+\/)?[^@/()]+@/.test(version) ? version : `${name}@${version}`;
      snapshot(key, `${via} > ${snapshotName(key)}`);
    }

    function snapshot(key: string, via: string) {
      if (seen.has(key)) return;
      seen.add(key);
      const name = snapshotName(key);
      if (restricted(name)) fail(file, via, `${name} is in the closure`);
      const pkg: Json = packages[key.replace(/\(.*$/, '')] ?? {};
      const resolution: Json = pkg.resolution ?? {};
      const directory = resolution.type === 'directory' && posix.normalize(resolution.directory);
      if (directory && directory in importers && !insideCms(directory)) importer(directory, via);
      else if (Object.keys(resolution).some((k) => k !== 'integrity')) fail(file, via, 'not from the registry');
      for (const field of ['dependencies', 'optionalDependencies']) {
        for (const [dep, version] of Object.entries<unknown>(snapshots[key]?.[field] ?? {})) {
          follow(dep, String(version), '', via);
        }
      }
    }

    function importer(path: string, via: string) {
      if (seen.has(`importer:${path}`)) return;
      seen.add(`importer:${path}`);
      for (const [field, deps] of Object.entries<unknown>(importers[path] ?? {})) {
        if (!deps || typeof deps !== 'object') continue;
        for (const [name, entry] of Object.entries<unknown>(deps as Record<string, unknown>)) {
          if (entry && typeof entry === 'object' && 'version' in entry) {
            follow(name, String(entry.version), path, `${via} > ${field}.${name}`);
          }
        }
      }
    }

    for (const path of Object.keys(importers)) if (!insideCms(path)) importer(path, path);
  }

  // --- package.json files -------------------------------------------------------------------------------------------

  // A path that lands in the CMS app or in a restricted package's files, or a restricted package name.
  function forbiddenTarget(target: string, fromDir: string): boolean {
    const t = target.replace(/\\/g, '/');
    if (/(^|\/)node_modules\//.test(t) && restricted(t.split('node_modules/').at(-1)!)) return true;
    if (/^(\.{0,2}\/|\/)/.test(t)) {
      const abs = resolve(fromDir, t);
      const cms = join(root, cmsDir);
      return abs === cms || abs.startsWith(cms + sep);
    }
    return restricted(t);
  }

  function specProblem(name: string | null, spec: unknown, fromDir: string): string | null {
    if (name && restricted(name)) return 'restricted package';
    if (typeof spec !== 'string') return null;
    const target = aliasTarget(spec);
    if (target && restricted(target)) return `alias of ${target}`;
    if (nonRegistry(spec)) {
      return forbiddenTarget(spec.replace(/^[a-z+]+:/i, ''), fromDir) ? 'path into the CMS' : 'non-registry spec';
    }
    return null;
  }

  // Every package.json but the CMS app's. Below the root no directory is skipped by its name: a workspace package may be
  // called build, dist or test-results. Symlinked directories (pnpm's node_modules links) are not followed.
  function walk(dir: string, found: string[]): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = relative(root, path).split(sep).join('/');
      if (entry.isDirectory()) {
        if (!(dir === root && ROOT_SKIP.has(entry.name)) && rel !== cmsDir) walk(path, found);
      } else if (entry.name === 'package.json') {
        found.push(rel);
      }
    }
    return found;
  }

  function checkManifest(file: string) {
    const dir = dirname(join(root, file));
    const pkg: Json = JSON.parse(readFileSync(join(root, file), 'utf8'));
    for (const field of DEPENDENCY_FIELDS) {
      for (const [name, spec] of Object.entries<unknown>(pkg[field] ?? {})) {
        const problem = specProblem(name, spec, dir);
        if (problem) fail(file, `${field}.${name}`, problem);
      }
    }
    for (const field of ['bundleDependencies', 'bundledDependencies']) {
      for (const name of Array.isArray(pkg[field]) ? (pkg[field] as string[]) : []) {
        if (restricted(name)) fail(file, `${field}: ${name}`, 'restricted package');
      }
    }
    // An override swaps what a name resolves to, so its value is what matters.
    const overrides = { overrides: pkg.overrides, resolutions: pkg.resolutions, 'pnpm.overrides': pkg.pnpm?.overrides };
    for (const [field, value] of Object.entries(overrides)) {
      for (const [key, spec] of Object.entries(flatten(value))) {
        const problem = specProblem(null, spec, dir);
        if (problem) fail(file, `${field}.${key}`, problem);
      }
    }
    for (const [selector, extension] of Object.entries<Json>(pkg.pnpm?.packageExtensions ?? {})) {
      for (const depField of DEPENDENCY_FIELDS) {
        for (const [name, spec] of Object.entries<unknown>(extension?.[depField] ?? {})) {
          const problem = specProblem(name, spec, dir);
          if (problem) fail(file, `pnpm.packageExtensions.${selector}.${depField}.${name}`, problem);
        }
      }
    }
    for (const [key, target] of Object.entries(flatten(pkg.imports))) {
      if (forbiddenTarget(target, dir)) fail(file, `imports.${key}`, target);
    }
  }

  if (!existsSync(join(root, LOCKFILE))) fail(LOCKFILE, 'missing', 'the closure check reads it');
  else {
    for (const doc of parseAllDocuments(readFileSync(join(root, LOCKFILE), 'utf8'))) {
      if (doc.errors.length > 0) fail(LOCKFILE, 'parse', doc.errors[0]!.message);
      else checkLockfile(doc.toJS() ?? {}, LOCKFILE);
    }
  }
  const manifests = walk(root, []);
  for (const file of manifests) checkManifest(file);

  return { failures: [...failures], manifests: manifests.length };
}
