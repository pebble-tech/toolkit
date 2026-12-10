import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  assertBootstrapHostname,
  assertProductionDomains,
  bootstrap,
  lockPath,
  mediaCacheRuleBody,
  RELEASE_TAGS,
  STAGES,
  type SiteConfig,
} from './site-bootstrap.js';

// `pebble-infra site ...` as a consumer runs it: the compiled bin, from the site's directory, with neonctl, cf, gh and
// pass-cli replaced by fakes (src/fakes, which the tarball does not hold) first on PATH. The package is compiled once
// into a scratch directory inside the package, so node finds its dependencies, and so the build that package.test.ts
// does into dist/ (rm -rf, then tsc) can never pull the bin out from under a run.
const PACKAGE = path.resolve(import.meta.dirname, '..');
const FAKES = path.join(import.meta.dirname, 'fakes');
const cache = path.join(PACKAGE, 'node_modules', '.cache');
// A run makes some seventy calls, each a fake CLI that is a node process: seconds, not milliseconds. Every test has its
// own scratch directory and state, so the groups run side by side.
vi.setConfig({ testTimeout: 90_000 });

let built = '';
let bin = '';
beforeAll(() => {
  mkdirSync(cache, { recursive: true });
  built = mkdtempSync(path.join(cache, 'site-cli-test-'));
  execFileSync(
    path.join(PACKAGE, 'node_modules', '.bin', 'tsc'),
    ['--project', 'tsconfig.build.json', '--outDir', built],
    { cwd: PACKAGE, stdio: 'pipe' }
  );
  bin = path.join(built, 'bin.js');
}, 120_000);
afterAll(() => rmSync(built, { recursive: true, force: true }));

// base-app's production tag rule (its docs/deployment.md): YYYYMMDD-NNN, one `[0-9]` per digit, since GitHub reads
// the rule as a Ruby `File.fnmatch` glob, which has no repeat count.
const RELEASE_TAG_GLOB = '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9]';

// The fixture's account, which the fake cf signs in to by default. Each site asserts its own account in its own test.
const PINNED_ACCOUNT = 'acct-pinned';
const OTHER_ACCOUNT = 'acct-other';

const CONFIG = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures', 'site.json'), 'utf8')) as SiteConfig;

// The Neon org already holds other projects; bootstrap must never touch them.
const OTHER_PROJECTS = [
  { id: 'other-1', name: 'taishin-crm-prd' },
  { id: 'other-2', name: 'base-app-monorepo-prd' },
];

type PassState = { folders: Record<string, unknown>[]; items: Record<string, unknown>[] };
// A folder as pass-cli 2.7.0's `folder list --output json` prints it (checked on the Mac).
const folder = (id: string, name: string, parent: string | null = null) => ({
  id,
  share_id: 'share-1',
  parent_folder_id: parent,
  content: { name },
});
// The vault's tree: a root folder, and the site's folder (PASS_FOLDER_ID below) under it.
const TREE = [folder('fold-ip', 'Products'), folder('fold-pw', 'Site', 'fold-ip')];

function harness(
  opts: {
    passCli?: boolean;
    pass?: PassState;
    env?: Record<string, string>;
    config?: Partial<SiteConfig>;
    dns?: { name: string; type: string; content: string }[];
    environments?: Record<string, { id: number; name: string; type: string }[]>;
    // The zone's cache-settings entrypoint ruleset: its rules, or null for none (default: exists, empty).
    rules?: Record<string, unknown>[] | null;
    // The Neon project's branches before the run (default: none, so the run makes the project).
    neon?: { projects: { id: string; name: string }[]; branches: { id: string; name: string; default: boolean }[] };
  } = {}
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bootstrap-test-'));
  const fakeBin = path.join(dir, 'bin');
  mkdirSync(fakeBin);
  for (const cli of ['neonctl', 'cf', 'gh', ...(opts.passCli === false ? [] : ['pass-cli'])])
    symlinkSync(path.join(FAKES, 'site-cli.mjs'), path.join(fakeBin, cli));
  // PATH is this directory alone, so no neonctl, cf, gh or pass-cli installed on this machine can be found: the node the
  // fakes' shebang asks for, and the shell the bootstrap probes pass-cli with, are linked in.
  symlinkSync(process.execPath, path.join(fakeBin, 'node'));
  symlinkSync('/bin/sh', path.join(fakeBin, 'sh'));
  const lockDir = path.join(dir, 'locks');
  mkdirSync(lockDir);
  const state = path.join(dir, 'state.json');
  const log = path.join(dir, 'calls.jsonl');
  const config = path.join(dir, 'site.json');
  writeFileSync(
    state,
    JSON.stringify({
      neon: opts.neon ?? { projects: OTHER_PROJECTS, branches: [] },
      buckets: [],
      domains: {},
      dns: opts.dns ?? [],
      ruleset:
        opts.rules === null ? null : { id: 'rs-1', phase: 'http_request_cache_settings', rules: opts.rules ?? [] },
      ...(opts.environments ? { environments: opts.environments } : {}),
      secrets: {},
      vars: { VERCEL_TEAM_ID: 'team_test' },
      pass: opts.pass ?? { folders: TREE, items: [] },
    })
  );
  writeFileSync(log, '');
  writeFileSync(config, JSON.stringify({ ...CONFIG, ...opts.config }));
  // `entry` is how node is started: the tests' driver (which gives siteMain the two test-only inputs) or the bin itself.
  const spawnSite = (
    entry: string[],
    command: 'bootstrap' | 'domains',
    env: Record<string, string>,
    ...extra: string[]
  ) => {
    // The fakes' knobs (FAKE_*) go in a file beside them: the command gives its children an allow-listed environment.
    const all = { ...opts.env, ...env };
    writeFileSync(
      path.join(dir, 'knobs.json'),
      JSON.stringify(Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith('FAKE_'))))
    );
    // The driver gets the Vercel origin as a test input; the bin gets VERCEL_API_URL as a user's shell would have it.
    const viaDriver = entry.some((part) => part.endsWith('site-driver.mjs'));
    const { VERCEL_API_URL: apiUrl, ...withoutApi } = all;
    const rest = viaDriver ? withoutApi : all;
    return spawnSync(process.execPath, [...entry, command, '--config', config, ...extra], {
      encoding: 'utf8',
      cwd: dir,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'CLOUDFLARE_ACCOUNT_ID')),
        // Only the fakes, node and the system shell: a real neonctl, cf, gh or pass-cli on this machine is never reached.
        PATH: fakeBin,
        // Scratch files go here. The lock directory is separate and fixed per test, whatever TMPDIR says.
        TMPDIR: dir,
        TEST_LOCK_DIR: lockDir,
        ...(!viaDriver || apiUrl === undefined ? {} : { TEST_VERCEL_API_URL: apiUrl }),
        // The run-time Proton Pass inputs; a test that needs them absent sets them to ''.
        PASS_VAULT_NAME: 'Test Vault',
        PASS_FOLDER_ID: 'fold-pw',
        ...Object.fromEntries(Object.entries(rest).filter(([k]) => !k.startsWith('FAKE_'))),
      },
    });
  };
  const runCommand = (command: 'bootstrap' | 'domains', env: Record<string, string>, ...extra: string[]) =>
    spawnSite([path.join(FAKES, 'site-driver.mjs'), built], command, env, ...extra);
  // The compiled bin itself, with any node arguments (a preload) before it.
  const runBin = (
    command: 'bootstrap' | 'domains',
    env: Record<string, string>,
    nodeArgs: string[] = [],
    ...extra: string[]
  ) => spawnSite([...nodeArgs, bin, 'site'], command, env, ...extra);
  const run = (...extra: string[]) => runCommand('bootstrap', {}, ...extra);
  const runWith = (env: Record<string, string>, ...extra: string[]) => runCommand('bootstrap', env, ...extra);
  const calls = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(
        (l) => JSON.parse(l) as { cli: string; args: string[]; stdin: string; cfAccount?: string; envNames: string[] }
      );
  const stateNow = () => readFileSync(state, 'utf8');
  return { run, runWith, runCommand, runBin, calls, log, stateNow, dir, state, config, lockDir };
}

// A call that changes something: Neon, GitHub (a set, or an API call with -X), Cloudflare, or a Proton Pass item.
const isWrite = (c: { cli: string; args: string[] }) =>
  (c.cli === 'neonctl' && ['create', 'rename'].includes(c.args[1] ?? '')) ||
  (c.cli === 'gh' && (c.args[1] === 'set' || c.args.includes('-X'))) ||
  (c.cli === 'cf' && /create|update/.test(c.args.join(' '))) ||
  (c.cli === 'pass-cli' && c.args[1] === 'create');

describe.concurrent('site bootstrap steps', () => {
  it('creates everything on a fresh account, piping secrets into gh without printing them', () => {
    const h = harness();
    const res = h.run();
    expect(res.status).toBe(0);
    const calls = h.calls();
    const line = (c: { cli: string; args: string[] }) => `${c.cli} ${c.args.join(' ')}`;
    const all = calls.map(line);
    expect(all).toContain(
      'neonctl projects create --name pebbletech --org-id org-test --region-id aws-ap-southeast-1 --output json'
    );
    expect(all.some((l) => l.startsWith('neonctl branches rename br-main production'))).toBe(true);
    expect(all.some((l) => l.startsWith('neonctl branches create --name staging'))).toBe(true);
    // Every neonctl call names the org.
    expect(calls.filter((c) => c.cli === 'neonctl').every((c) => c.args.includes('org-test'))).toBe(true);
    expect(all).toContain('cf r2 buckets create --name pebbletech-media-stg --location-hint apac');
    expect(all).toContain('cf r2 buckets create --name pebbletech-media --location-hint apac');
    // No other project in the org is named in any call.
    expect(all.some((l) => l.includes('other-1') || l.includes('other-2'))).toBe(false);
    // DNS: the site's and the CMS's CNAMEs to Vercel, staging and production, and never the apex or www.
    const dns = calls.filter((c) => c.cli === 'cf' && c.args[0] === 'dns' && c.args[2] === 'create');
    expect(
      dns.map((c) => JSON.parse(c.args[c.args.indexOf('--body') + 1] ?? '{}') as { name: string; content: string })
    ).toEqual(
      [
        'cms-pebbletech-stg.pebbletech.my',
        'site-pebbletech-stg.pebbletech.my',
        'cms-pebbletech.pebbletech.my',
        'new.pebbletech.my',
      ].map((name) => ({ type: 'CNAME', name, content: 'cname.vercel-dns.com', proxied: false, ttl: 1 }))
    );
    expect(
      calls
        .filter((c) => c.cli === 'cf' && c.args[0] === 'dns' && c.args[2] === 'list')
        .map((c) => c.args[c.args.indexOf('--name') + 1])
    ).toEqual([
      'cms-pebbletech-stg.pebbletech.my',
      'site-pebbletech-stg.pebbletech.my',
      'cms-pebbletech.pebbletech.my',
      'new.pebbletech.my',
    ]);
    // Four environments, each taking deployments from main only, production also from release tags.
    const environments = JSON.parse(h.stateNow()).environments as Record<string, { name: string; type: string }[]>;
    const policies = Object.fromEntries(
      Object.entries(environments).map(([env, list]) => [env, list.map(({ name, type }) => ({ name, type }))])
    );
    expect(policies).toEqual({
      staging: [{ name: 'main', type: 'branch' }],
      production: [
        { name: 'main', type: 'branch' },
        { name: RELEASE_TAG_GLOB, type: 'tag' },
      ],
      'preview-marketing': [{ name: 'main', type: 'branch' }],
      'staging-marketing': [{ name: 'main', type: 'branch' }],
    });
    // No Cloudflare token is minted for the repo: the only token is each bucket's R2 key.
    const tokens = calls.filter((c) => c.cli === 'cf' && c.args.slice(0, 3).join(' ') === 'accounts tokens create');
    expect(tokens.map((c) => c.args[c.args.indexOf('--name') + 1])).toEqual([
      'pebbletech-media-stg-cms',
      'pebbletech-media-cms',
    ]);
    // Secret values reach gh on stdin, and never the output.
    const secrets = calls.filter((c) => c.cli === 'gh' && c.args[1] === 'set' && c.args[0] === 'secret');
    expect(secrets.map((c) => `${c.args[4]}:${c.args[2]}`).sort()).toEqual(
      [
        'production:FIRST_ADMIN_PASSWORD',
        'production:PG_ADMIN_URL',
        'production:R2_ACCESS_KEY_ID',
        'production:R2_SECRET_ACCESS_KEY',
        'staging:FIRST_ADMIN_PASSWORD',
        'staging:PG_ADMIN_URL',
        'staging:R2_ACCESS_KEY_ID',
        'staging:R2_SECRET_ACCESS_KEY',
      ].sort()
    );
    expect(secrets.every((c) => c.stdin.length > 0 && !c.args.some((a) => a.includes('SECRET-')))).toBe(true);
    // R2's S3 secret is the SHA-256 hex of the bucket token's value.
    const r2Secret = secrets.find((c) => c.args[2] === 'R2_SECRET_ACCESS_KEY' && c.args[4] === 'staging');
    expect(r2Secret?.stdin).toBe(createHash('sha256').update('SECRET-R2-pebbletech-media-stg-cms').digest('hex'));
    const printed = res.stdout + res.stderr;
    expect(printed).not.toMatch(/SECRET-PG|SECRET-R2/);
    for (const c of secrets) expect(printed).not.toContain(c.stdin.trim());
  });

  it('changes nothing on a second run', () => {
    const h = harness();
    expect(h.run().status).toBe(0);
    const first = h.calls().length;
    expect(h.run().status).toBe(0);
    const second = h.calls().slice(first);
    const creates = second.filter(
      (c) =>
        c.args.includes('create') ||
        c.args.includes('rename') ||
        (c.args.includes('add') && c.cli === 'cf') ||
        (c.cli === 'gh' && c.args[0] === 'secret' && c.args[1] === 'set')
    );
    expect(creates).toEqual([]);
  });
});

describe.concurrent('the environments', () => {
  it('removes a broader deployment policy an environment already had, keeping only main', () => {
    // Three policies: the broad one sits on the fake's second page.
    const h = harness({
      environments: {
        staging: [
          { id: 900, name: 'main', type: 'branch' },
          { id: 901, name: 'release/*', type: 'branch' },
          { id: 902, name: '*', type: 'branch' },
        ],
      },
    });
    expect(h.run().status).toBe(0);
    const staging = (JSON.parse(h.stateNow()).environments as Record<string, { name: string }[]>).staging;
    expect(staging!.map((p) => p.name)).toEqual(['main']);
  });
});

describe.concurrent('the release tags', () => {
  it('takes only a dated tag, as GitHub matches the glob', () => {
    // Enough of File.fnmatch for this glob: a bracket is one character of its set, `*` any run, the rest literal.
    const glob = new RegExp(
      `^${RELEASE_TAGS.replace(/\[[^\]]+\]|\*|[^[*]/g, (t) => (t === '*' ? '.*' : t.startsWith('[') ? t : `\\${t}`))}$`
    );
    expect(
      ['20261127-001', 'v1', '2026-1-1', '20261127-0012', '20261127', '1'].filter((tag) => glob.test(tag))
    ).toEqual(['20261127-001']);
  });

  it('replaces the old any-digit tag policy with the dated one', () => {
    const h = harness({
      environments: {
        production: [
          { id: 910, name: 'main', type: 'branch' },
          { id: 911, name: '[0-9]*', type: 'tag' },
        ],
      },
    });
    expect(h.run().status).toBe(0);
    const production = (JSON.parse(h.stateNow()).environments as Record<string, { name: string; type: string }[]>)
      .production;
    expect(production!.map(({ name, type }) => ({ name, type }))).toEqual([
      { name: 'main', type: 'branch' },
      { name: RELEASE_TAG_GLOB, type: 'tag' },
    ]);
    // The dated policy is made before the old one goes, so production always takes some release tag meanwhile.
    const calls = h.calls().map((c) => c.args.join(' '));
    const created = calls.findIndex((a) => a.includes('-X POST') && a.includes(`name=${RELEASE_TAG_GLOB}`));
    const deleted = calls.findIndex((a) => a.includes('-X DELETE') && a.endsWith('/deployment-branch-policies/911'));
    expect([created >= 0, deleted >= 0, created < deleted]).toEqual([true, true, true]);
  });
});

describe.concurrent('the environment list', () => {
  it('stops, writing nothing, when a page has no environments list', () => {
    const h = harness();
    expect(h.run().status).toBe(0);
    const first = h.calls().length;
    // A rerun whose listing comes back in another shape must not read as a first run (which would mint again).
    const res = h.runWith({ FAKE_GH_ENVS_SHAPE: 'bad' });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('gh environments: expected each page to hold an environments list');
    expect(h.calls().slice(first).filter(isWrite)).toEqual([]);
  });
});

describe.concurrent('the media domains', () => {
  const domainCreates = (calls: { cli: string; args: string[] }[]) =>
    calls.filter((c) => c.cli === 'cf' && c.args.slice(0, 5).join(' ') === 'r2 buckets domains custom create');

  it('reuses a media domain its bucket already has, and creates none on a rerun', () => {
    const h = harness();
    expect(h.run().status).toBe(0);
    expect(domainCreates(h.calls())).toHaveLength(2);
    const first = h.calls().length;
    const again = h.run();
    expect(again.stderr).not.toContain('Domain already in use');
    expect(again.status).toBe(0);
    expect(domainCreates(h.calls().slice(first))).toEqual([]);
  });

  it('reuses a media domain whose name the bucket lists in another case', () => {
    const h = harness();
    expect(h.run().status).toBe(0);
    const state = JSON.parse(h.stateNow()) as { domains: Record<string, { domain: string }[]> };
    for (const list of Object.values(state.domains))
      for (const entry of list) entry.domain = entry.domain.toUpperCase();
    writeFileSync(h.state, JSON.stringify(state));
    const first = h.calls().length;
    expect(h.run().status).toBe(0);
    expect(domainCreates(h.calls().slice(first))).toEqual([]);
  });

  it('stops when the domain list cannot be read, and creates no domain', () => {
    const h = harness({ env: { FAKE_CF_DOMAINS_FAIL: '1' } });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('Authentication error');
    expect(domainCreates(h.calls())).toEqual([]);
  });
});

describe.concurrent('the site and CMS records', () => {
  it('stops when a site or CMS hostname holds a record that is not its CNAME to Vercel', () => {
    const h = harness({ dns: [{ name: 'site-pebbletech-stg.pebbletech.my', type: 'A', content: '192.0.2.1' }] });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('site-pebbletech-stg.pebbletech.my already has a A record');
    // The record it did not make is left as it is: nothing is created over it, nothing deleted.
    const writes = h.calls().filter((c) => c.cli === 'cf' && c.args[0] === 'dns' && c.args[2] !== 'list');
    expect(writes.filter((c) => c.args.join(' ').includes('site-pebbletech-stg') || c.args[2] === 'delete')).toEqual(
      []
    );
  });

  it('makes only the records that are missing, keeping the CNAMEs an earlier run made', () => {
    const cname = (name: string) => ({ name, type: 'CNAME', content: 'cname.vercel-dns.com' });
    const h = harness({ dns: [cname('cms-pebbletech-stg.pebbletech.my'), cname('new.pebbletech.my')] });
    expect(h.run().status).toBe(0);
    const made = h
      .calls()
      .filter((c) => c.cli === 'cf' && c.args[2] === 'create' && c.args[0] === 'dns')
      .map((c) => (JSON.parse(c.args[c.args.indexOf('--body') + 1]!) as { name: string }).name);
    expect(made).toEqual(['site-pebbletech-stg.pebbletech.my', 'cms-pebbletech.pebbletech.my']);
  });

  it.each([['pebbletech.my'], ['www.pebbletech.my']])('refuses %s as a production site hostname', (hostname) => {
    const h = harness({ config: { productionSiteDomains: [{ hostname, zoneName: 'pebbletech.my' }] } });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(`site.json names ${hostname}: no code here makes DNS for the apex or www`);
  });

  it('makes no record and reads none for a production hostname marked dns: false (its records are hand-made)', () => {
    const h = harness({
      config: {
        productionSiteDomains: [
          { hostname: 'www.pebbletech.my', zoneName: 'pebbletech.my', dns: false },
          { hostname: 'pebbletech.my', zoneName: 'pebbletech.my', dns: false, redirectTo: 'www.pebbletech.my' },
          { hostname: 'new.pebbletech.my', zoneName: 'pebbletech.my', redirectTo: 'www.pebbletech.my' },
        ],
      },
    });
    expect(h.run().status).toBe(0);
    const dns = h.calls().filter((c) => c.cli === 'cf' && c.args[0] === 'dns');
    const name = (c: { args: string[] }) =>
      c.args[2] === 'create'
        ? (JSON.parse(c.args[c.args.indexOf('--body') + 1]!) as { name: string }).name
        : c.args[c.args.indexOf('--name') + 1];
    expect(dns.map(name).filter((n) => n === 'pebbletech.my' || n === 'www.pebbletech.my')).toEqual([]);
    expect(dns.filter((c) => c.args[2] === 'create').map(name)).toEqual([
      'cms-pebbletech-stg.pebbletech.my',
      'site-pebbletech-stg.pebbletech.my',
      'cms-pebbletech.pebbletech.my',
      'new.pebbletech.my',
    ]);
  });
});

describe.concurrent('bootstrap --dry-run', () => {
  it('runs the reads, passes --dry-run to cf, runs no neonctl or gh change and writes no secret', () => {
    const h = harness();
    const before = h.stateNow();
    const res = h.run('--dry-run');
    expect(res.status).toBe(0);
    expect(h.stateNow()).toBe(before);
    const calls = h.calls();
    const changes = calls.filter(
      (c) =>
        (c.cli === 'neonctl' && ['create', 'rename'].includes(c.args[1] ?? '')) ||
        // Reads (gh api with no -X) run; every other gh call but a secret listing is a change.
        (c.cli === 'gh' && c.args[0] !== 'secret' && !(c.args[0] === 'api' && !c.args.includes('-X'))) ||
        (c.cli === 'gh' && c.args[1] === 'set')
    );
    expect(changes).toEqual([]);
    const cfChanges = calls.filter((c) => c.cli === 'cf' && /create|update/.test(c.args.join(' ')));
    expect(cfChanges.length).toBeGreaterThan(0);
    // Ruleset writes get --validate-only instead (cf sends the rule to Cloudflare to check it, and saves nothing).
    expect(cfChanges.every((c) => c.args.includes('--dry-run') || c.args.includes('--validate-only'))).toBe(true);
    expect(res.stdout).toContain('(dry run, not run) $ neonctl projects create --name pebbletech');
    expect(res.stdout + res.stderr).not.toMatch(/SECRET-/);
  });
});

describe.concurrent('the media hosts cache rule', () => {
  const RULE = mediaCacheRuleBody(CONFIG);
  const rulesetCalls = (h: ReturnType<typeof harness>) =>
    h.calls().filter((c) => c.cli === 'cf' && c.args[0] === 'rulesets');
  const writes = (h: ReturnType<typeof harness>) =>
    rulesetCalls(h).filter((c) => c.args[1] === 'rules' || (c.args[1] === 'entrypoint' && c.args[2] === 'update'));
  const rulesNow = (h: ReturnType<typeof harness>) =>
    (JSON.parse(h.stateNow()) as { ruleset: { rules: Record<string, unknown>[] } }).ruleset.rules;
  // Another product's rule, as the API returns it (with its own id, version and ref).
  const OTHER = {
    id: 'rule-other',
    version: '3',
    ref: 'media-cache-bfa',
    description: 'Media hosts of bfa',
    expression: '(http.host in {"media-bfa.pebbletech.my"})',
    action: 'set_cache_settings',
    enabled: true,
    action_parameters: { cache: true },
  };

  it('names both media hosts exactly, no wildcard, and no override for a 200', () => {
    expect(RULE.expression).toBe(
      '(http.host in {"media-pebbletech-stg.pebbletech.my" "media-pebbletech.pebbletech.my"})'
    );
    expect(RULE.ref).toBe('media-cache-pebbletech');
    expect(RULE.action_parameters.edge_ttl.status_code_ttl).toEqual([
      { status_code: 403, value: -1 },
      { status_code: 404, value: -1 },
      { status_code: 410, value: -1 },
    ]);
    expect(RULE.action_parameters.edge_ttl.mode).toBe('respect_origin');
    expect(RULE.action_parameters.browser_ttl).toEqual({ mode: 'respect_origin' });
  });

  // Video seeks with `Range: bytes=...` requests, which R2 and Cloudflare answer with 206 natively. The only thing this
  // repo puts in front of the media host is this rule, so it must stay out of the way: it sets no cache key, bypass or
  // other parameter beyond cache on, origin-respecting TTLs and the three error statuses, and it never names a 2xx.
  it('leaves range requests alone: it only turns caching on, respects the origin TTLs and skips three errors', () => {
    expect(Object.keys(RULE.action_parameters).sort()).toEqual(['browser_ttl', 'cache', 'edge_ttl']);
    expect(RULE.action_parameters.cache).toBe(true);
    expect(Object.keys(RULE.action_parameters.edge_ttl).sort()).toEqual(['mode', 'status_code_ttl']);
    expect(RULE.action_parameters.edge_ttl.status_code_ttl.every((entry) => entry.status_code >= 400)).toBe(true);
    expect(RULE.action).toBe('set_cache_settings');
  });

  it('adds the rule to an empty ruleset with one single-rule create, never replacing the ruleset', () => {
    const h = harness();
    expect(h.run().status).toBe(0);
    const w = writes(h);
    expect(w.map((c) => c.args.slice(0, 4))).toEqual([['rulesets', 'rules', 'create', 'rs-1']]);
    expect(JSON.parse(w[0]!.args[w[0]!.args.indexOf('--body') + 1]!)).toEqual(RULE);
    expect(rulesNow(h)).toHaveLength(1);
    expect(rulesNow(h)[0]).toMatchObject({ ref: 'media-cache-pebbletech' });
  });

  it("leaves another product's rule byte-identical and adds only this product's", () => {
    const h = harness({ rules: [OTHER] });
    expect(h.run().status).toBe(0);
    expect(JSON.stringify(rulesNow(h)[0])).toBe(JSON.stringify(OTHER));
    expect(rulesNow(h)).toHaveLength(2);
    expect(writes(h).map((c) => c.args[2])).toEqual(['create']);
  });

  it('makes no call that writes when the ruleset already holds this exact rule', () => {
    const h = harness({ rules: [{ id: 'rule-mine', version: '9', last_updated: 'x', ...RULE }] });
    const before = JSON.stringify(rulesNow(h));
    expect(h.run().status).toBe(0);
    expect(writes(h)).toEqual([]);
    expect(JSON.stringify(rulesNow(h))).toBe(before);
  });

  it("updates only this product's rule, by id, when it differs", () => {
    const stale = {
      id: 'rule-mine',
      version: '2',
      ...RULE,
      expression: '(http.host in {"media-pebbletech.pebbletech.my"})',
    };
    const h = harness({ rules: [OTHER, stale] });
    expect(h.run().status).toBe(0);
    const w = writes(h);
    expect(w.map((c) => c.args.slice(0, 6))).toEqual([
      ['rulesets', 'rules', 'update', 'rule-mine', '--ruleset-id', 'rs-1'],
    ]);
    expect(JSON.stringify(rulesNow(h)[0])).toBe(JSON.stringify(OTHER));
    expect(rulesNow(h)[1]).toMatchObject({ id: 'rule-mine', expression: RULE.expression });
    expect(rulesNow(h)).toHaveLength(2);
  });

  it('treats a disabled copy of the rule as different and re-enables it', () => {
    const h = harness({ rules: [{ id: 'rule-mine', ...RULE, enabled: false }] });
    expect(h.run().status).toBe(0);
    expect(writes(h).map((c) => c.args[2])).toEqual(['update']);
    expect(rulesNow(h)[0]).toMatchObject({ enabled: true });
  });

  it('stops without writing when the entrypoint ruleset cannot be read or does not exist', () => {
    const h = harness({ rules: null });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('cache-settings ruleset must exist');
    expect(writes(h)).toEqual([]);
    // "nothing was written" is true: the ruleset is read with the other reads, before Neon, R2, DNS or a secret.
    expect(h.calls().filter(isWrite)).toEqual([]);
  });

  it('in a dry run prints the exact rule, asks Cloudflare to validate it (--validate-only) and changes nothing', () => {
    const h = harness({ rules: [OTHER] });
    const before = h.stateNow();
    const res = h.run('--dry-run');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(JSON.stringify(RULE));
    expect(h.stateNow()).toBe(before);
    const w = writes(h);
    expect(w).toHaveLength(1);
    // --validate-only replaces --dry-run here: --dry-run sends nothing, so Cloudflare would never check the plan.
    expect(w[0]!.args).toContain('--validate-only');
    expect(w[0]!.args).not.toContain('--dry-run');
  });

  it('validates a changed rule in a dry run with --validate-only, and a real run passes neither flag', () => {
    const stale = { id: 'rule-mine', ...RULE, description: 'old' };
    const dry = harness({ rules: [stale] });
    expect(dry.run('--dry-run').status).toBe(0);
    expect(
      writes(dry).map((c) => [c.args[2], c.args.includes('--validate-only'), c.args.includes('--dry-run')])
    ).toEqual([['update', true, false]]);
    const real = harness({ rules: [stale] });
    expect(real.run().status).toBe(0);
    for (const c of writes(real)) {
      expect(c.args).not.toContain('--validate-only');
      expect(c.args).not.toContain('--dry-run');
    }
  });

  it('uses the real cf command names: entrypoint get to read, rules update with --ruleset-id', () => {
    const h = harness({ rules: [{ id: 'rule-mine', ...RULE, description: 'old' }] });
    expect(h.run().status).toBe(0);
    const calls = rulesetCalls(h).map((c) => c.args.slice(0, 3).join(' '));
    expect(calls).toEqual(['rulesets entrypoint get', 'rulesets rules update']);
    expect(rulesetCalls(h)[0]!.args.slice(3)).toEqual(['http_request_cache_settings', '-z', 'zone-1']);
    expect(rulesetCalls(h)[1]!.args.slice(3, 8)).toEqual(['rule-mine', '--ruleset-id', 'rs-1', '-z', 'zone-1']);
  });

  it('the fake cf refuses the old names (phases get, rules edit) and the whole-ruleset PUT, so a regression fails', () => {
    const h = harness();
    const cf = path.join(h.dir, 'bin', 'cf');
    // Each refusal is the fake's own, by exit code and message, so a fake that cannot even start does not count as one.
    for (const [argv, status, message] of [
      [
        ['rulesets', 'phases', 'get', 'http_request_cache_settings', '-z', 'zone-1'],
        1,
        'unknown command: cf rulesets phases get',
      ],
      [
        ['rulesets', 'rules', 'edit', 'rs-1', 'rule-1', '-z', 'zone-1', '--body', '{}'],
        1,
        'unknown command: cf rulesets rules edit',
      ],
      [['rulesets', 'entrypoint', 'update', 'http_request_cache_settings', '-z', 'zone-1'], 9, 'must never be called'],
    ] as const) {
      const res = spawnSync(process.execPath, [cf, ...argv], { encoding: 'utf8' });
      expect([argv.join(' '), res.status, res.stderr.includes(message)]).toEqual([argv.join(' '), status, true]);
    }
  });
});

describe.concurrent('the first admin password in Proton Pass', () => {
  type Call = { cli: string; args: string[]; stdin: string; envNames: string[] };
  const secretSets = (calls: Call[], name: string) =>
    calls.filter((c) => c.cli === 'gh' && c.args[0] === 'secret' && c.args[1] === 'set' && c.args[2] === name);
  const passOf = (h: ReturnType<typeof harness>) => (JSON.parse(h.stateNow()) as { pass: PassState }).pass;
  const creates = (calls: Call[]) =>
    calls.filter((c) => c.cli === 'pass-cli' && c.args[0] === 'item' && c.args[1] === 'create');

  it('creates one login per stage in the configured folder, then the GitHub secret, with the password only on stdin', () => {
    const h = harness();
    const res = h.run();
    expect(res.status).toBe(0);
    const pass = passOf(h);
    expect(pass.folders).toEqual(TREE);
    expect(pass.items.map((i) => [i.title, i.folder_id, i.email, (i.urls as string[])[0]])).toEqual([
      [
        'CMS Pebbletech Staging Admin',
        'fold-pw',
        'admin@pebbletech.my',
        'https://cms-pebbletech-stg.pebbletech.my/admin',
      ],
      [
        'CMS Pebbletech Production Admin',
        'fold-pw',
        'admin@pebbletech.my',
        'https://cms-pebbletech.pebbletech.my/admin',
      ],
    ]);
    const calls = h.calls();
    const sets = secretSets(calls, 'FIRST_ADMIN_PASSWORD');
    expect(sets.map((c) => c.stdin)).toEqual(pass.items.map((i) => i.password));
    // Proton first: each stage's item is created before its GitHub secret.
    const index = (c: Call) => calls.indexOf(c);
    const [stagingCreate, productionCreate] = creates(calls) as [Call, Call];
    expect(index(stagingCreate)).toBeLessThan(index(sets[0] as Call));
    expect(index(productionCreate)).toBeLessThan(index(sets[1] as Call));
    const printed = res.stdout + res.stderr;
    for (const { password } of pass.items as { password: string }[]) {
      expect(calls.some((c) => c.args.some((a) => a.includes(password)))).toBe(false);
      expect(printed).not.toContain(password);
    }
  });

  it('with both inputs, checks the folder in the given vault before any write, and never makes a folder', () => {
    const h = harness();
    expect(h.run().status).toBe(0);
    const calls = h.calls();
    const check = calls.findIndex((c) => c.cli === 'pass-cli');
    expect(calls[check]).toMatchObject({
      cli: 'pass-cli',
      args: ['folder', 'list', '--output', 'json', '--vault-name', 'Test Vault'],
    });
    expect(calls.slice(0, check).filter(isWrite)).toEqual([]);
    expect(calls.filter((c) => c.cli === 'pass-cli' && c.args[0] === 'folder' && c.args[1] !== 'list')).toEqual([]);
    // The item is created in that folder, its template on stdin.
    const create = calls.find((c) => c.cli === 'pass-cli' && c.args[0] === 'item')!;
    expect(calls.filter((c) => c.cli === 'pass-cli' && c.args[1] === 'create').map((c) => c.args)).toEqual(
      Array(2).fill([
        'item',
        'create',
        'login',
        '--folder-id',
        'fold-pw',
        '--from-template',
        '-',
        '--vault-name',
        'Test Vault',
      ])
    );
    expect(create).toBeDefined();
  });

  it('refuses a folder id the vault does not have before any write: no secret, Neon, R2, DNS or item', () => {
    const h = harness({ env: { PASS_FOLDER_ID: 'fold-gone' } });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('Proton Pass has no folder with the id fold-gone in the "Test Vault" vault');
    expect(h.calls().filter(isWrite)).toEqual([]);
  });

  it.each([
    ['neither input', { PASS_VAULT_NAME: '', PASS_FOLDER_ID: '' }],
    ['no folder id', { PASS_FOLDER_ID: '' }],
    ['no vault name', { PASS_VAULT_NAME: '' }],
  ])('with a login to mint and %s, stops before any write, naming both inputs', (_, env) => {
    const h = harness({ env });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('PASS_VAULT_NAME and PASS_FOLDER_ID');
    expect(res.stderr).toContain('pass-cli folder list --output json --vault-name');
    expect(h.calls().filter(isWrite)).toEqual([]);
    expect(h.calls().filter((c) => c.cli === 'pass-cli')).toEqual([]);
  });

  it('with nothing to mint, runs without the inputs and calls no pass-cli', () => {
    // The first run mints both logins; a later run on the same repo has both secrets, so it needs no inputs.
    const h = harness();
    expect(h.run().status).toBe(0);
    const first = h.calls().length;
    const without = h.runWith({ PASS_VAULT_NAME: '', PASS_FOLDER_ID: '' });
    expect(without.stderr).toBe('');
    expect(without.status).toBe(0);
    expect(
      h
        .calls()
        .slice(first)
        .filter((c) => c.cli === 'pass-cli')
    ).toEqual([]);
  });

  it('in a dry run, says which stages would mint and whether the inputs are given', () => {
    const missing = harness({ env: { PASS_VAULT_NAME: '', PASS_FOLDER_ID: '' } }).run('--dry-run');
    expect(missing.status).toBe(0);
    expect(missing.stdout).toContain('first admin login to mint for: staging, production');
    expect(missing.stdout).toContain('PASS_VAULT_NAME and PASS_FOLDER_ID are not both set: the real run stops here');
    const given = harness().run('--dry-run');
    expect(given.status).toBe(0);
    expect(given.stdout).toContain('first admin login to mint for: staging, production');
    expect(given.stdout).toContain('PASS_VAULT_NAME and PASS_FOLDER_ID are set');
  });

  it('refuses a site.json that still names passFolderId, saying where it went', () => {
    const h = harness({ config: { passFolderId: 'fold-pw' } as Partial<SiteConfig> });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('site.json passFolderId is no longer read');
    expect(h.calls()).toEqual([]);
  });

  it('creates no login on a second run', () => {
    const h = harness();
    expect(h.run().status).toBe(0);
    const first = h.calls().length;
    expect(h.run().status).toBe(0);
    expect(creates(h.calls().slice(first))).toEqual([]);
    expect(passOf(h).items).toHaveLength(2);
  });

  it('writes no GitHub secret when Proton Pass refuses the item', () => {
    const h = harness({ env: { FAKE_PASS_FAIL: '1' } });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(secretSets(h.calls(), 'FIRST_ADMIN_PASSWORD')).toEqual([]);
    // A failed child call reports the exit code and stderr, never its stdout or the stdin it was given: the minted password
    // went to pass-cli on stdin, and the fake prints a secret on stdout as it refuses.
    const minted = h.calls().find((c) => c.cli === 'pass-cli' && c.args[1] === 'create')!;
    const { password } = JSON.parse(minted.stdin) as { password: string };
    expect(res.stderr).toContain('pass-cli item create login failed (exit 6)');
    for (const printed of [res.stdout, res.stderr]) {
      expect(printed).not.toContain(password);
      expect(printed).not.toContain('SECRET-STDOUT-OF-A-FAILED-PASS-CALL');
    }
  });

  it('skips a stage whose item and secret exist, and mints nothing on a rerun', () => {
    const h = harness();
    expect(h.run().status).toBe(0);
    const first = h.calls().length;
    expect(h.run().status).toBe(0);
    const again = h.calls().slice(first);
    expect(creates(again)).toEqual([]);
    expect(again.filter((c) => c.cli === 'pass-cli' && c.args[1] === 'create')).toEqual([]);
    expect(secretSets(again, 'FIRST_ADMIN_PASSWORD')).toEqual([]);
  });

  it('stops, minting nothing, when Proton has the item but GitHub has no secret', () => {
    const h = harness({
      pass: {
        folders: TREE,
        items: [{ id: 'item-1', folder_id: 'fold-pw', title: 'CMS Pebbletech Staging Admin' }],
      },
    });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('does not read passwords back');
    expect(creates(h.calls())).toEqual([]);
    expect(secretSets(h.calls(), 'FIRST_ADMIN_PASSWORD')).toEqual([]);
  });

  it('in a dry run runs only pass-cli reads and writes no password', () => {
    const h = harness();
    const before = h.stateNow();
    const res = h.run('--dry-run');
    expect(res.status).toBe(0);
    expect(h.stateNow()).toBe(before);
    expect(
      h
        .calls()
        .filter((c) => c.cli === 'pass-cli')
        .map((c) => c.args.slice(0, 2).join(' '))
    ).toEqual(['folder list', 'item list', 'item list']);
    expect(res.stdout).toContain('would create the login "CMS Pebbletech Staging Admin"');
  });

  it('without pass-cli, stops before writing anything', () => {
    const h = harness({ passCli: false });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('pass-cli is not on PATH');
    expect(h.calls().filter(isWrite)).toEqual([]);
  });
});

describe.concurrent('the Cloudflare account pin', () => {
  it('runs with a login that sees both accounts, and every cf call is pinned to the account site.json names', () => {
    const h = harness({ env: { FAKE_CF_ACCOUNT: `${OTHER_ACCOUNT},${PINNED_ACCOUNT}` } });
    expect(h.run().status).toBe(0);
    const cf = h.calls().filter((c) => c.cli === 'cf');
    expect(cf.some((c) => c.args[0] === 'r2')).toBe(true);
    expect(cf.some((c) => c.args[0] === 'accounts' && c.args[1] === 'tokens')).toBe(true);
    expect(cf.filter((c) => c.cfAccount !== PINNED_ACCOUNT)).toEqual([]);
  });

  it('refuses an inherited CLOUDFLARE_ACCOUNT_ID that is not the pinned one, writing nothing', () => {
    const h = harness({
      env: { FAKE_CF_ACCOUNT: `${OTHER_ACCOUNT},${PINNED_ACCOUNT}`, CLOUDFLARE_ACCOUNT_ID: OTHER_ACCOUNT },
    });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('CLOUDFLARE_ACCOUNT_ID');
    expect(h.calls()).toEqual([]);
  });

  it('refuses a zone that belongs to another account', () => {
    const h = harness({ env: { FAKE_CF_ZONE_ACCOUNT: OTHER_ACCOUNT } });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('belongs to another Cloudflare account');
    expect(h.calls().filter((c) => c.args.includes('create'))).toEqual([]);
  });

  it('refuses to run when cf resolves another account than the pinned one, before any write', () => {
    const h = harness({ env: { FAKE_CF_ACCOUNT: OTHER_ACCOUNT } });
    const res = h.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(`not signed in to the Cloudflare account ${PINNED_ACCOUNT}`);
    const writes = h
      .calls()
      .filter((c) => c.cli !== 'cf' || !['list', 'get'].includes(c.args.filter((a) => !a.startsWith('-')).at(-1)!));
    expect(writes.map((c) => `${c.cli} ${c.args.slice(0, 2).join(' ')}`)).toEqual([]);
  });

  it('refuses a leftover passFolderId before running anything', () => {
    const leftover = { ...CONFIG, passFolderId: 'fold-pw' } as SiteConfig;
    const calls: string[] = [];
    const sh = { dryRun: false, run: (cmd: string) => (calls.push(cmd), { status: 0, stdout: '[]', stderr: '' }) };
    expect(() => bootstrap(leftover, sh, () => {})).toThrow(/passFolderId is no longer read/);
    expect(calls).toEqual([]);
  });
});

describe.concurrent('the shape of gh and pass-cli output', () => {
  it('stops, changing no deployment policy, when branch_policies is not a list', () => {
    const bad = harness({ environments: { staging: [{ id: 900, name: '*', type: 'branch' }] } });
    const stopped = bad.runWith({ FAKE_GH_POLICIES_SHAPE: 'bad' });
    expect(stopped.status).toBe(1);
    expect(stopped.stderr).toContain('gh deployment-branch-policies: page 0 has no "branch_policies" array');
    expect(stopped.stderr).not.toContain('SECRET_VALUE');
    // The broader policy was neither kept by guessing nor deleted: no policy call at all.
    expect(bad.calls().filter((c) => c.cli === 'gh' && c.args.some((a) => a === 'POST' || a === 'DELETE'))).toEqual([]);
  });

  it('stops before minting a login when pass-cli lists the items in another shape', () => {
    const h = harness();
    const res = h.runWith({ FAKE_PASS_ITEMS_SHAPE: 'bad' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('pass-cli item list: expected a JSON object with an "items" array, found an object');
    expect(h.calls().filter((c) => c.cli === 'pass-cli' && c.args[1] === 'create')).toEqual([]);
    expect(h.calls().filter((c) => c.args[0] === 'secret' && c.args[2] === 'FIRST_ADMIN_PASSWORD')).toEqual([]);
  });

  it('stops before minting a login when pass-cli lists a bare array, as an earlier guess had it', () => {
    const h = harness();
    const res = h.runWith({ FAKE_PASS_ITEMS_SHAPE: 'array' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('expected a JSON object with an "items" array, found an array');
    expect(h.calls().filter((c) => c.cli === 'pass-cli' && c.args[1] === 'create')).toEqual([]);
  });

  it.each([
    ['prints no result_info line', { FAKE_CF_NO_RESULT_INFO: '1' }],
    ['prints a result_info line that is not JSON', { FAKE_CF_RESULT_INFO_GARBLED: '1' }],
  ])('stops, writing nothing, when cf %s on a list call', (_, env) => {
    const h = harness();
    const res = h.runWith(env);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('cf accounts list: cf printed no `result_info: {...}` line');
    expect(h.calls().filter(isWrite)).toEqual([]);
  });

  it('stops, minting nothing, when a login of the stage title is listed with no folder it can read', () => {
    const h = harness({ pass: { folders: TREE, items: [{ id: 'item-1', title: 'CMS Pebbletech Staging Admin' }] } });
    const res = h.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('"CMS Pebbletech Staging Admin" is listed with no folder id');
    expect(h.calls().filter((c) => isWrite(c) && c.cli === 'pass-cli')).toEqual([]);
  });

  it('never prints a password pass-cli lists, even when it stops on the list', () => {
    const items = [{ id: 'item-1', folder_id: 'fold-pw', password: 'SECRET-LISTED-PASSWORD' }];
    const h = harness({ pass: { folders: TREE, items } });
    const res = h.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('pass-cli item list: item 0 has no string "title"');
    expect(res.stdout + res.stderr).not.toContain('SECRET-LISTED-PASSWORD');
  });
});

describe.concurrent('finding site.json', () => {
  // A site checkout: <repo>/infra/bootstrap/site.json, and the working directory somewhere inside it.
  function checkout(product = CONFIG.product) {
    const repo = mkdtempSync(path.join(tmpdir(), 'bootstrap-repo-'));
    mkdirSync(path.join(repo, 'infra', 'bootstrap'), { recursive: true });
    mkdirSync(path.join(repo, 'apps', 'cms'), { recursive: true });
    writeFileSync(path.join(repo, 'infra', 'bootstrap', 'site.json'), JSON.stringify({ ...CONFIG, product }));
    return repo;
  }
  // Runs the bin with the fakes on PATH, from `cwd`, and no --config unless given.
  function runIn(cwd: string, ...args: string[]) {
    const h = harness();
    const res = spawnSync(process.execPath, [bin, 'site', 'bootstrap', '--dry-run', ...args], {
      encoding: 'utf8',
      cwd,
      env: {
        PATH: path.join(h.dir, 'bin'),
        PASS_VAULT_NAME: 'Test Vault',
        PASS_FOLDER_ID: 'fold-pw',
      },
    });
    return { res, h };
  }

  it('reads infra/bootstrap/site.json from the working directory, or the nearest parent that has one', () => {
    const repo = checkout('fromrepo');
    for (const cwd of [repo, path.join(repo, 'infra'), path.join(repo, 'apps', 'cms')]) {
      const { res } = runIn(cwd);
      expect([cwd, res.status, res.stdout.includes('neonctl projects create --name fromrepo')]).toEqual([cwd, 0, true]);
    }
  });

  it('takes --config over the site.json it would find, resolved from the working directory', () => {
    const repo = checkout('fromrepo');
    writeFileSync(path.join(repo, 'apps', 'other.json'), JSON.stringify({ ...CONFIG, product: 'elsewhere' }));
    const { res } = runIn(path.join(repo, 'apps'), '--config', 'other.json');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('neonctl projects create --name elsewhere');
    expect(res.stdout).not.toContain('--name fromrepo');
  });

  it('stops, naming --config, when no site.json is found', () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'bootstrap-empty-'));
    const { res, h } = runIn(empty);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no infra/bootstrap/site.json in');
    expect(res.stderr).toContain('--config');
    expect(h.calls()).toEqual([]);
  });

  it('stops when --config names a file that is not there', () => {
    const { res, h } = runIn(mkdtempSync(path.join(tmpdir(), 'bootstrap-empty-')), '--config', 'nope.json');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('nope.json: no such file');
    expect(h.calls()).toEqual([]);
  });
});

describe.concurrent('pebble-infra site usage', () => {
  it.each([
    [['site'], 'unknown site command (none)'],
    [['site', 'deploy'], 'unknown site command deploy'],
    [['site', 'bootstrap', 'extra'], 'site bootstrap takes no argument: extra'],
    [['site', 'bootstrap', '--nope'], 'Unknown option'],
  ])('refuses %j with exit 2 and the usage', (argv, message) => {
    const res = spawnSync(process.execPath, [bin, ...argv], { encoding: 'utf8', cwd: tmpdir() });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain(message);
    expect(res.stderr).toContain('usage: pebble-infra site <bootstrap|domains>');
  });
});

describe.concurrent('a review round: output size, overlapping runs, paged lists', () => {
  it('reads a vault listing larger than 1 MiB, which spawnSync would otherwise cut off', () => {
    const big = { id: 'item-big', folder_id: 'fold-ip', title: 'Another login', note: 'x'.repeat(1_500_000) };
    const h = harness({ pass: { folders: TREE, items: [big] } });
    const res = h.run();
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(
      (JSON.parse(h.stateNow()) as { pass: PassState }).pass.items.filter((i) => i.password !== undefined)
    ).toHaveLength(2);
  });

  it('refuses to run while another bootstrap holds the lock for the repository, writing nothing', () => {
    const h = harness();
    writeFileSync(lockPath(CONFIG.repo, h.lockDir), '');
    const res = h.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`another bootstrap run for ${CONFIG.repo} holds`);
    expect(h.calls()).toEqual([]);
  });

  it('holds the same lock whatever TMPDIR a shell has', () => {
    const h = harness();
    writeFileSync(lockPath(CONFIG.repo, h.lockDir), '');
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'bootstrap-other-tmp-'));
    const res = h.runWith({ TMPDIR: elsewhere });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('another bootstrap run');
    expect(h.calls()).toEqual([]);
  });

  it('takes no lock for a dry run, and frees the lock after a run that succeeds or stops', () => {
    const h = harness();
    const lock = lockPath(CONFIG.repo, h.lockDir);
    writeFileSync(lock, '');
    expect(h.run('--dry-run').status).toBe(0);
    rmSync(lock);
    expect(h.run().status).toBe(0);
    expect(existsSync(lock)).toBe(false);
    // A run that stops partway (the fake cf signs in to another account) frees it too.
    expect(h.runWith({ FAKE_CF_ACCOUNT: OTHER_ACCOUNT }).status).toBe(1);
    expect(existsSync(lock)).toBe(false);
  });

  it('stops, writing nothing, when a cf list has more pages than the one it printed', () => {
    const paged = JSON.stringify({ page: 1, per_page: 1, count: 1, total_count: 2, total_pages: 2 });
    const h = harness();
    const res = h.runWith({ FAKE_CF_RESULT_INFO: paged });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('cf accounts list: the list has 2 pages and bootstrap reads one');
    expect(h.calls().filter(isWrite)).toEqual([]);
  });
});

describe.concurrent('the environment a child CLI gets', () => {
  // Names a deny list would not know yet: the allow list passes none of them.
  const SECRETS = {
    VERCEL_TOKEN: 'SECRET-EXPORTED-VERCEL-TOKEN',
    PEBBLE_INFRA_VALUES: '{"PG_ADMIN_URL":"SECRET-BUNDLED"}',
    CANARY_ANYTHING: 'SECRET-CANARY',
    AWS_SECRET_ACCESS_KEY: 'SECRET-AWS',
  };
  type Seen = { cli: string; envNames: string[] };

  it('holds none of an exported token, a values bundle or any other name, in a real run or a dry run', () => {
    const real = harness();
    expect(real.runWith(SECRETS).status).toBe(0);
    const dry = harness();
    expect(dry.runWith(SECRETS, '--dry-run').status).toBe(0);
    const calls = [...real.calls(), ...dry.calls()] as Seen[];
    expect(calls.length).toBeGreaterThan(50);
    for (const name of Object.keys(SECRETS)) {
      expect([name, calls.filter((c) => c.envNames.includes(name))]).toEqual([name, []]);
    }
    for (const value of Object.values(SECRETS)) expect(JSON.stringify(real.calls())).not.toContain(value);
  });

  it('gives gh its token variable and neonctl its key, each only to its own CLI', () => {
    const h = harness();
    expect(h.runWith({ GH_TOKEN: 'ghp-canary', NEON_API_KEY: 'neon-canary' }).status).toBe(0);
    const calls = h.calls() as Seen[];
    const withName = (name: string) => [...new Set(calls.filter((c) => c.envNames.includes(name)).map((c) => c.cli))];
    expect(withName('GH_TOKEN')).toEqual(['gh']);
    expect(withName('NEON_API_KEY')).toEqual(['neonctl']);
  });
});

describe.concurrent('a fourth review round: Neon branches and hostname case', () => {
  it('refuses to rename a default branch called staging to production, writing nothing', () => {
    const h = harness({
      neon: {
        projects: [...OTHER_PROJECTS, { id: 'proj-1', name: 'pebbletech' }],
        branches: [{ id: 'br-s', name: 'staging', default: true }],
      },
    });
    const res = h.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('default branch is called staging: bootstrap will not rename it to production');
    expect(h.calls().filter((c) => c.cli === 'neonctl' && ['rename', 'create'].includes(c.args[1] ?? ''))).toEqual([]);
    expect(h.calls().filter((c) => c.cli === 'gh' && c.args.includes('-X') && c.args.includes('PUT'))).toEqual([]);
  });

  it.each([['WWW.pebbletech.my'], ['Pebbletech.my']])(
    'refuses %s as a production site hostname, whatever its case',
    (hostname) => {
      const h = harness({ config: { productionSiteDomains: [{ hostname, zoneName: 'pebbletech.my' }] } });
      const res = h.run();
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(
        `site.json names ${hostname.toLowerCase()}: no code here makes DNS for the apex or www`
      );
      const made = h
        .calls()
        .filter((c) => c.cli === 'cf' && c.args[0] === 'dns' && c.args[2] === 'create')
        .map((c) => (JSON.parse(c.args[c.args.indexOf('--body') + 1]!) as { name: string }).name.toLowerCase());
      expect(made.filter((name) => name === 'pebbletech.my' || name === 'www.pebbletech.my')).toEqual([]);
    }
  );
});

describe.concurrent('a seventh review round: product id, disabled media domain, rule expression case', () => {
  it('refuses a hyphenated product id, which Stage would refuse at deploy, before any call', () => {
    const h = harness({ config: { product: 'my-shop' } });
    const res = h.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('product id "my-shop" must be one DNS label');
    expect(h.calls()).toEqual([]);
  });

  it('stops, creating no second domain, when the bucket lists its media domain disabled', () => {
    const h = harness();
    expect(h.run().status).toBe(0);
    const state = JSON.parse(h.stateNow()) as { domains: Record<string, { enabled: boolean }[]> };
    for (const list of Object.values(state.domains)) for (const entry of list) entry.enabled = false;
    writeFileSync(h.state, JSON.stringify(state));
    const first = h.calls().length;
    const res = h.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('is disabled: bootstrap does not enable it');
    expect(
      h
        .calls()
        .slice(first)
        .filter((c) => c.cli === 'cf' && c.args.slice(0, 5).join(' ') === 'r2 buckets domains custom create')
    ).toEqual([]);
  });

  it('updates a cache rule whose expression differs only in case, since Cloudflare compares literals exactly', () => {
    const RULE = mediaCacheRuleBody(CONFIG);
    const cased = {
      id: 'rule-mine',
      ...RULE,
      expression: RULE.expression.replace('media-pebbletech-stg', 'Media-Pebbletech-stg'),
    };
    const h = harness({ rules: [cased] });
    expect(h.run().status).toBe(0);
    const updates = h.calls().filter((c) => c.cli === 'cf' && c.args.slice(0, 3).join(' ') === 'rulesets rules update');
    expect(updates).toHaveLength(1);
    expect(JSON.parse(updates[0]!.args[updates[0]!.args.indexOf('--body') + 1]!)).toEqual(RULE);
  });
});

describe.concurrent('the review round on secrets, gh output, hostnames and the Vercel origin', () => {
  it("refuses a production hostname that is another product's stage name, before any call", () => {
    const h = harness({
      config: {
        productionSiteDomains: [
          { hostname: 'new.pebbletech.my', zoneName: 'pebbletech.my' },
          { hostname: 'cms-other.pebbletech.my', zoneName: 'pebbletech.my' },
        ],
      },
    });
    const res = h.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('hostname "cms-other.pebbletech.my" is shaped like a stage hostname');
    expect(h.calls()).toEqual([]);
  });

  it('stops, writing no secret, when gh lists an environment with no name', () => {
    const h = harness();
    const res = h.runWith({ FAKE_GH_ENVS_SHAPE: 'noname' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('gh environments: page 0, environment 0 has no string "name"');
    expect(h.calls().filter((c) => c.cli === 'gh' && c.args[0] === 'secret' && c.args[1] === 'set')).toEqual([]);
  });

  it('stops, writing no secret, when gh lists a secret with no name', () => {
    const h = harness();
    expect(h.run().status).toBe(0);
    const first = h.calls().length;
    const res = h.runWith({ FAKE_GH_SECRETS_SHAPE: 'noname' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('gh secret list: entry 0 has no string "name"');
    expect(
      h
        .calls()
        .slice(first)
        .filter((c) => c.cli === 'gh' && c.args[0] === 'secret' && c.args[1] === 'set')
    ).toEqual([]);
  });

  it('clears a stale R2 half before it stores the new pair, and a failed second write stays repairable', () => {
    // Staging has its environment and only the old secret: an earlier run died after storing half.
    const h = harness({ environments: { staging: [{ id: 1, name: 'main', type: 'branch' }] } });
    const state = JSON.parse(h.stateNow()) as { secrets: Record<string, string[]> };
    state.secrets.staging = ['PG_ADMIN_URL', 'R2_SECRET_ACCESS_KEY'];
    writeFileSync(h.state, JSON.stringify(state));
    const failing = h.runWith({ FAKE_GH_FAIL_SET: 'R2_SECRET_ACCESS_KEY' });
    expect(failing.status).toBe(1);
    const calls = h.calls().filter((c) => c.cli === 'gh' && c.args[0] === 'secret' && c.args.includes('staging'));
    const order = calls.map((c) => `${c.args[1]} ${c.args[2]}`);
    expect(order.indexOf('delete R2_SECRET_ACCESS_KEY')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('delete R2_SECRET_ACCESS_KEY')).toBeLessThan(order.indexOf('set R2_ACCESS_KEY_ID'));
    // The failed run left one half only, so the next run sees the pair as incomplete and makes it whole.
    const left = (JSON.parse(h.stateNow()) as { secrets: Record<string, string[]> }).secrets.staging!;
    expect(left.filter((name) => name.startsWith('R2_'))).toEqual(['R2_ACCESS_KEY_ID']);
    expect(h.run().status).toBe(0);
    const whole = (JSON.parse(h.stateNow()) as { secrets: Record<string, string[]> }).secrets.staging!;
    expect(whole.filter((name) => name.startsWith('R2_')).sort()).toEqual(['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']);
  });

  it('does not take a note of the login title for the login, and still mints', () => {
    const note = { id: 'n1', folder_id: 'fold-pw', title: 'CMS Pebbletech Staging Admin', item_type: 'note' };
    const h = harness({ pass: { folders: TREE, items: [note] } });
    const res = h.run();
    expect(res.status).toBe(0);
    expect(
      h.calls().filter((c) => c.cli === 'pass-cli' && c.args[0] === 'item' && c.args[1] === 'create')
    ).toHaveLength(2);
  });

  it('keeps a GH_HOST in the environment from redirecting any gh call, and names github.com itself', () => {
    const h = harness();
    expect(h.runWith({ GH_HOST: 'ghe.evil.example' }).status).toBe(0);
    const gh = h.calls().filter((c) => c.cli === 'gh');
    expect(gh.length).toBeGreaterThan(10);
    expect(gh.filter((c) => c.envNames.includes('GH_HOST'))).toEqual([]);
    const repoOf = (c: { args: string[] }) => c.args[c.args.indexOf('--repo') + 1];
    expect(
      gh.filter((c) => c.args.includes('--repo')).filter((c) => repoOf(c) !== `github.com/${CONFIG.repo}`)
    ).toEqual([]);
    expect(
      gh.filter((c) => c.args[0] === 'api').filter((c) => c.args.slice(1, 3).join(' ') !== '--hostname github.com')
    ).toEqual([]);
  });

  it('sends VERCEL_TOKEN to api.vercel.com only, whatever VERCEL_API_URL says', () => {
    const h = harness();
    const fetchLog = path.join(h.dir, 'fetch.log');
    writeFileSync(fetchLog, '');
    const res = h.runBin(
      'domains',
      { VERCEL_TOKEN: 'SECRET-TOKEN', VERCEL_API_URL: 'http://127.0.0.1:9', FETCH_LOG: fetchLog },
      ['--import', path.join(FAKES, 'fetch-recorder.mjs')]
    );
    expect(res.status).toBe(1);
    const urls = readFileSync(fetchLog, 'utf8').split('\n').filter(Boolean);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((url) => !url.startsWith('https://api.vercel.com/'))).toEqual([]);
    expect(res.stdout + res.stderr).not.toContain('SECRET-TOKEN');
  });
});

describe.concurrent("a dry run reads what exists, and the site's own apex is a stage zone", () => {
  it('stops a dry run, as a real run, when the policy list of an existing environment cannot be read', () => {
    const existing = { staging: [{ id: 900, name: '*', type: 'branch' }] };
    for (const args of [['--dry-run'], []]) {
      const h = harness({ environments: existing });
      const res = h.runWith({ FAKE_GH_POLICIES_FAIL: '1' }, ...args);
      expect([args, res.status]).toEqual([args, 1]);
      expect(res.stderr).toContain('gh api --paginate --slurp failed (exit 1): fake gh: HTTP 502');
    }
  });

  it('still dry-runs an environment that does not exist yet, whose policy list cannot exist', () => {
    const h = harness();
    const res = h.runWith({ FAKE_GH_POLICIES_FAIL: '1' }, '--dry-run');
    expect(res.status).toBe(0);
  });

  it('applies the same zone list wherever production hostnames are checked (bootstrap and domains call it)', () => {
    const inside = {
      ...CONFIG,
      apex: 'example.net',
      productionSiteDomains: [{ hostname: 'new.sub.example.net', zoneName: 'sub.example.net' }],
    };
    expect(() => assertProductionDomains(inside)).toThrow(/inside the stage zone example\.net/);
    const apexItself = { ...inside, productionSiteDomains: [{ hostname: 'new.example.net', zoneName: 'example.net' }] };
    expect(() => assertProductionDomains(apexItself)).not.toThrow();
  });

  it("refuses a production zone inside this site's own apex, in bootstrap", () => {
    const h = harness({
      config: {
        apex: 'example.net',
        productionSiteDomains: [{ hostname: 'new.sub.example.net', zoneName: 'sub.example.net' }],
      },
    });
    const res = h.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('zone "sub.example.net" is a name inside the stage zone example.net');
    expect(h.calls()).toEqual([]);
  });
});

describe.concurrent('GitHub environment names are case-insensitive', () => {
  it('finds an environment that GitHub lists in another case, keeps its secrets and asks for no password', () => {
    const all = ['PG_ADMIN_URL', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'FIRST_ADMIN_PASSWORD'];
    const h = harness({
      environments: {
        Staging: [{ id: 1, name: 'main', type: 'branch' }],
        Production: [
          { id: 2, name: 'main', type: 'branch' },
          { id: 3, name: RELEASE_TAG_GLOB, type: 'tag' },
        ],
      },
    });
    const state = JSON.parse(h.stateNow()) as { secrets: Record<string, string[]> };
    state.secrets = { Staging: [...all], Production: [...all] };
    writeFileSync(h.state, JSON.stringify(state));
    // Both logins exist, so no Proton Pass inputs are needed; read as absent, they would be, and a login would be minted.
    const res = h.runWith({ PASS_VAULT_NAME: '', PASS_FOLDER_ID: '' });
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(h.calls().filter((c) => c.cli === 'gh' && c.args[0] === 'secret' && c.args[1] === 'set')).toEqual([]);
    expect(h.calls().filter((c) => c.cli === 'pass-cli')).toEqual([]);
  });
});

describe.concurrent('assertBootstrapHostname', () => {
  const [staging, production] = STAGES as [(typeof STAGES)[0], (typeof STAGES)[0]];

  it('refuses the apex, www and names outside the product namespace', () => {
    expect(() => assertBootstrapHostname('pebbletech.my', CONFIG, production)).toThrow(/apex or www/);
    expect(() => assertBootstrapHostname('www.pebbletech.my', CONFIG, production)).toThrow(/apex or www/);
    expect(() => assertBootstrapHostname('new.pebbletech.my', CONFIG, production)).toThrow(/namespace/);
    expect(() => assertBootstrapHostname('cms-other-stg.pebbletech.my', CONFIG, staging)).toThrow(/namespace/);
    expect(() => assertBootstrapHostname('cms-pebbletech-stg.pebbletech.my', CONFIG, staging)).not.toThrow();
  });
});

describe.concurrent('site domains: Vercel TXT challenges after a deploy', () => {
  const TOKEN = 'SECRET-VERCEL-TOKEN-do-not-print';
  const challenge = (host: string) => ({
    type: 'TXT',
    domain: '_vercel.pebbletech.my',
    value: `vc-domain-verify=${host},a1b2c3d4e5f6`,
    reason: 'pending_domain_verification',
  });
  const pending = (host: string, verification: object[] = [challenge(host)]) => ({
    name: host,
    verified: false,
    verification,
  });
  const STAGING = {
    'pebbletech-marketing': [pending('site-pebbletech-stg.pebbletech.my')],
    'pebbletech-cms': [
      pending('cms-pebbletech-stg.pebbletech.my'),
      { name: 'cms-pebbletech.pebbletech.my', verified: true, verification: [] },
    ],
  };
  // Each fake API is a process this test started: it is signalled through its own handle, and only that one.
  const apis: ChildProcess[] = [];
  afterAll(() => apis.forEach((api) => api.kill()));

  // One fake Vercel API per test, reading this test's state and the fake cf's DNS.
  async function domains(
    projects: Record<string, unknown[]>,
    opts: {
      dns?: { name: string; type: string; content: string }[];
      fail?: boolean;
      verifyNotYet?: boolean;
      verifyFail?: boolean | 429;
      config?: Partial<SiteConfig>;
    } = {}
  ) {
    const h = harness({ dns: opts.dns, config: opts.config });
    const vercelState = path.join(h.dir, 'vercel.json');
    const vercelLog = path.join(h.dir, 'vercel.jsonl');
    writeFileSync(
      vercelState,
      JSON.stringify({
        projects,
        fail: opts.fail ?? false,
        verifyNotYet: opts.verifyNotYet ?? false,
        verifyFail: opts.verifyFail ?? false,
      })
    );
    writeFileSync(vercelLog, '');
    const api = spawn(process.execPath, [path.join(FAKES, 'site-vercel-api.mjs')], {
      env: {
        PATH: process.env.PATH,
        FAKE_VERCEL_TOKEN: TOKEN,
        FAKE_VERCEL_STATE: vercelState,
        FAKE_STATE: h.state,
        FAKE_VERCEL_LOG: vercelLog,
      },
    });
    apis.push(api);
    const port = await new Promise<string>((resolve) =>
      api.stdout!.once('data', (d: Buffer) => resolve(d.toString().trim()))
    );
    const run = (...extra: string[]) =>
      h.runCommand('domains', { VERCEL_TOKEN: TOKEN, VERCEL_API_URL: `http://127.0.0.1:${port}` }, ...extra);
    const requests = () =>
      readFileSync(vercelLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { method: string; path: string; teamId: string; auth: boolean });
    const txt = () =>
      (JSON.parse(h.stateNow()) as { dns: { name: string; type: string; content: string }[] }).dns.filter(
        (rec) => rec.type === 'TXT'
      );
    return { h, run, requests, txt };
  }

  it('creates the TXT challenge at _vercel.<apex> with the exact value, then verifies, and never shows the token', async () => {
    const d = await domains(STAGING);
    const res = d.run();
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(d.txt()).toEqual([
      {
        name: '_vercel.pebbletech.my',
        type: 'TXT',
        content: 'vc-domain-verify=site-pebbletech-stg.pebbletech.my,a1b2c3d4e5f6',
      },
      {
        name: '_vercel.pebbletech.my',
        type: 'TXT',
        content: 'vc-domain-verify=cms-pebbletech-stg.pebbletech.my,a1b2c3d4e5f6',
      },
    ]);
    expect(res.stdout).toContain('# pebbletech-marketing site-pebbletech-stg.pebbletech.my: verified');
    expect(res.stdout).toContain('# pebbletech-cms cms-pebbletech-stg.pebbletech.my: verified');
    expect(res.stdout).toContain('# pebbletech-cms cms-pebbletech.pebbletech.my: verified');
    // Every API call carried the token and the team; the token reached no argv, no stdin and no output.
    expect(d.requests().every((r) => r.auth && r.teamId === 'team_test')).toBe(true);
    expect(d.requests().map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /v9/projects/pebbletech-marketing/domains',
      'POST /v9/projects/pebbletech-marketing/domains/site-pebbletech-stg.pebbletech.my/verify',
      'GET /v9/projects/pebbletech-cms/domains',
      'POST /v9/projects/pebbletech-cms/domains/cms-pebbletech-stg.pebbletech.my/verify',
    ]);
    const calls = d.h.calls() as { cli: string; args: string[]; stdin: string; envNames: string[] }[];
    expect(calls.some((c) => c.args.some((a) => a.includes(TOKEN)) || c.stdin.includes(TOKEN))).toBe(false);
    // Nor does any gh or cf the run starts inherit it.
    expect(calls.filter((c) => c.envNames.includes('VERCEL_TOKEN'))).toEqual([]);
    expect(res.stdout + res.stderr).not.toContain(TOKEN);
  });

  it("reads every page of a project's domains, so a pending hostname on a later page is handled too", async () => {
    const hosts = ['site-pebbletech-stg.pebbletech.my', 'new.pebbletech.my', 'a.pebbletech.my'];
    const d = await domains({ 'pebbletech-marketing': hosts.map((h) => pending(h)), 'pebbletech-cms': [] });
    const res = d.run();
    expect(res.status).toBe(0);
    expect(d.txt().map((r) => r.content)).toEqual(hosts.map((h) => `vc-domain-verify=${h},a1b2c3d4e5f6`));
    expect(
      d.requests().filter((r) => r.method === 'GET' && r.path.endsWith('/pebbletech-marketing/domains'))
    ).toHaveLength(2);
  });

  it('in a dry run prints the records it would create, and writes and verifies nothing', async () => {
    const d = await domains(STAGING);
    const res = d.run('--dry-run');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(
      '(dry run) would create TXT _vercel.pebbletech.my vc-domain-verify=site-pebbletech-stg.pebbletech.my,a1b2c3d4e5f6'
    );
    expect(d.txt()).toEqual([]);
    expect(d.h.calls().filter((c) => c.cli === 'cf' && c.args[2] === 'create')).toEqual([]);
    expect(d.requests().filter((r) => r.method !== 'GET')).toEqual([]);
  });

  it('skips a TXT record that is already there with that value, creating, updating and deleting nothing', async () => {
    // Cloudflare keeps a TXT record's content in quotes.
    const existing = {
      name: '_vercel.pebbletech.my',
      type: 'TXT',
      content: '"vc-domain-verify=site-pebbletech-stg.pebbletech.my,a1b2c3d4e5f6"',
    };
    const d = await domains(
      { 'pebbletech-marketing': [pending('site-pebbletech-stg.pebbletech.my')], 'pebbletech-cms': [] },
      { dns: [existing] }
    );
    const res = d.run();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('TXT _vercel.pebbletech.my is already there');
    expect(d.h.calls().filter((c) => c.cli === 'cf' && c.args[0] === 'dns' && c.args[2] !== 'list')).toEqual([]);
  });

  it('prints a client-zone hostname with the record to add, and writes or verifies nothing for it', async () => {
    const client = {
      type: 'TXT',
      domain: '_vercel.client.com',
      value: 'vc-domain-verify=client.com,a1b2c3',
      reason: 'pending_domain_verification',
    };
    const d = await domains({ 'pebbletech-marketing': [pending('client.com', [client])], 'pebbletech-cms': [] });
    const res = d.run();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(
      'client.com: for the client to add in its zone: TXT _vercel.client.com vc-domain-verify=client.com,a1b2c3'
    );
    expect(d.h.calls().filter((c) => c.cli === 'cf' && c.args[0] === 'dns')).toEqual([]);
    expect(d.requests().filter((r) => r.method === 'POST')).toEqual([]);
  });

  it('prints "not yet" while Vercel cannot verify, instead of failing', async () => {
    const d = await domains(STAGING, { verifyNotYet: true });
    const res = d.run();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(
      '# pebbletech-cms cms-pebbletech-stg.pebbletech.my: not yet (missing_txt_record: Domain cms-pebbletech-stg.pebbletech.my is missing required TXT Record'
    );
  });

  it.each([
    [true, '500 (internal_server_error)'],
    [429, '429 (rate_limited)'],
  ] as const)(
    'stops when Vercel fails the verify call itself (%s), rather than reading it as "not yet"',
    async (verifyFail, answer) => {
      const d = await domains(STAGING, { verifyFail });
      const res = d.run();
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain(
        `Vercel POST /v9/projects/pebbletech-marketing/domains/site-pebbletech-stg.pebbletech.my/verify: answered ${answer}`
      );
    }
  );

  it.each([
    ['the apex', pending('pebbletech.my'), /no code here makes DNS for the apex or www/],
    ['www', pending('www.pebbletech.my'), /no code here makes DNS for the apex or www/],
    [
      'another record name',
      pending('cms-pebbletech-stg.pebbletech.my', [
        { ...challenge('cms-pebbletech-stg.pebbletech.my'), domain: '_acme.pebbletech.my' },
      ]),
      /asks for a TXT record at _acme\.pebbletech\.my; this only makes _vercel\.pebbletech\.my/,
    ],
    [
      'a value for another hostname',
      pending('cms-pebbletech-stg.pebbletech.my', [challenge('site-pebbletech-stg.pebbletech.my')]),
      /is not vc-domain-verify=cms-pebbletech-stg\.pebbletech\.my,/,
    ],
  ])('refuses %s, writing nothing', async (_, domain, message) => {
    const d = await domains({ 'pebbletech-marketing': [], 'pebbletech-cms': [domain] });
    const res = d.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(message);
    expect(d.txt()).toEqual([]);
  });

  it('refuses a hostname site.json marks "dns": false, whose records are made by hand, writing nothing', async () => {
    const d = await domains(
      { 'pebbletech-marketing': [pending('shop.pebbletech.my')], 'pebbletech-cms': [] },
      {
        config: {
          productionSiteDomains: [
            { hostname: 'new.pebbletech.my', zoneName: 'pebbletech.my' },
            { hostname: 'shop.pebbletech.my', zoneName: 'pebbletech.my', dns: false },
          ],
        },
      }
    );
    const res = d.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('shop.pebbletech.my: site.json marks it "dns": false; verify it by hand');
    expect(d.txt()).toEqual([]);
    expect(d.requests().filter((r) => r.method === 'POST')).toEqual([]);
  });

  it.each([
    ['a pending domain in mixed case', 'Shop.Pebbletech.my', 'shop.pebbletech.my'],
    ['a dns: false entry in mixed case', 'shop.pebbletech.my', 'SHOP.pebbletech.my'],
  ])('refuses %s against its "dns": false entry, writing nothing', async (_, pendingHost, configured) => {
    const d = await domains(
      {
        'pebbletech-marketing': [
          {
            name: pendingHost,
            verified: false,
            verification: [challenge('shop.pebbletech.my')],
          },
        ],
        'pebbletech-cms': [],
      },
      {
        config: {
          productionSiteDomains: [
            { hostname: 'new.pebbletech.my', zoneName: 'pebbletech.my' },
            { hostname: configured, zoneName: 'pebbletech.my', dns: false },
          ],
        },
      }
    );
    const res = d.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('site.json marks it "dns": false; verify it by hand');
    expect(d.txt()).toEqual([]);
    expect(d.requests().filter((r) => r.method === 'POST')).toEqual([]);
  });

  it("creates a mixed-case domain's TXT challenge with the token as Vercel returned it, and verifies it by that name", async () => {
    const value = 'vc-domain-verify=Shop.Pebbletech.my,AbC123xYz';
    const d = await domains({
      'pebbletech-marketing': [
        {
          name: 'Shop.Pebbletech.my',
          verified: false,
          verification: [
            { type: 'TXT', domain: '_Vercel.Pebbletech.my', value, reason: 'pending_domain_verification' },
          ],
        },
      ],
      'pebbletech-cms': [],
    });
    const res = d.run();
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(d.txt()).toEqual([{ name: '_vercel.pebbletech.my', type: 'TXT', content: value }]);
    expect(d.requests().map((r) => `${r.method} ${r.path}`)).toContain(
      'POST /v9/projects/pebbletech-marketing/domains/Shop.Pebbletech.my/verify'
    );
    expect(res.stdout).toContain('shop.pebbletech.my: verified');
  });

  it('finds an existing TXT record whose hostname part differs in case, and creates no second one', async () => {
    const existing = {
      name: '_vercel.pebbletech.my',
      type: 'TXT',
      content: '"vc-domain-verify=shop.pebbletech.my,AbC123xYz"',
    };
    const d = await domains(
      {
        'pebbletech-marketing': [
          {
            name: 'shop.pebbletech.my',
            verified: false,
            verification: [
              { type: 'TXT', domain: '_vercel.pebbletech.my', value: 'vc-domain-verify=Shop.Pebbletech.my,AbC123xYz' },
            ],
          },
        ],
        'pebbletech-cms': [],
      },
      { dns: [existing] }
    );
    const res = d.run();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('is already there');
    expect(d.h.calls().filter((c) => c.cli === 'cf' && c.args[0] === 'dns' && c.args[2] === 'create')).toEqual([]);
  });

  it('stops when a read fails, writing nothing and showing no token', async () => {
    const d = await domains(STAGING, { fail: true });
    const res = d.run();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('Vercel GET /v9/projects/pebbletech-marketing/domains: answered 500');
    expect(d.txt()).toEqual([]);
    expect(res.stdout + res.stderr).not.toContain(TOKEN);
  });

  it('refuses to run without the token, or to send it anywhere but Vercel', async () => {
    const d = await domains(STAGING);
    expect(d.h.runCommand('domains', { VERCEL_TOKEN: '' }).stderr).toContain(
      'domains needs the Vercel team token in VERCEL_TOKEN'
    );
    const elsewhere = d.h.runCommand('domains', { VERCEL_TOKEN: TOKEN, VERCEL_API_URL: 'https://example.com' });
    expect(elsewhere.status).not.toBe(0);
    expect(elsewhere.stderr).toContain('the Vercel API origin may only be https://api.vercel.com');
    expect(d.requests()).toEqual([]);
  });
});
