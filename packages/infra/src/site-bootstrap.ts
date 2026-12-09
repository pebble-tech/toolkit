// `pebble-infra site bootstrap` and `pebble-infra site domains`: the admin half of a client site's setup, run by hand
// on a machine where `neonctl`, `cf` (Cloudflare's CLI, 1.0.0-beta.32+) and `gh` are already signed in (and `pass-cli`,
// for the first admin's login). Nothing here holds a token: each CLI uses its own login. Every step checks, then
// creates, so a second run changes nothing. Secret values go from one CLI's stdout straight into `gh secret set`'s
// stdin and are never printed; the log shows only the commands.
//
//   pebble-infra site bootstrap [--dry-run] [--config <site.json>]
//   VERCEL_TOKEN=… pebble-infra site domains [--dry-run] [--config <site.json>]   (after a deploy; see `domains` below)
//
// Without --config, site.json is infra/bootstrap/site.json in the working directory or the nearest parent that has one.
//
// --dry-run runs the reads, passes --dry-run to cf's mutating commands, and prints (without running) the neonctl, gh
// and pass-cli commands that would change something. No secret is minted or written in a dry run. It still makes real
// reads and, for the cache rule, a real `--validate-only` call to Cloudflare.
//
// Before it writes anything it works out which stages still need a first admin login (no FIRST_ADMIN_PASSWORD in
// GitHub). Only then does it need the Proton Pass vault and folder, from the environment: PASS_VAULT_NAME and
// PASS_FOLDER_ID (never committed). It checks the folder is in that vault, and stops if not or if either is missing.
// It never makes or walks Proton Pass folders: the operator makes the site's folder once by hand.
//
// Per stage (staging, production) it makes: the Neon branch of the project, the R2 bucket with CORS and its media
// domain, the site's and the CMS's CNAMEs to Vercel, a bucket-scoped R2 key, the GitHub environment and its secrets
// and variables, and the first admin's credentials. It also makes the marketing
// site's two deploy environments (preview-marketing, staging-marketing). Every environment takes deployments from main
// only (production also from release tags). It makes DNS records only for the site's and CMS's stage hostnames and the
// production site hostnames in the apex's zone, and stops on a record of those names it did not make. Never the apex or
// `www`. It also adds one rule to the zone's shared cache-settings ruleset so the product's media hosts do not cache a
// 404/403/410 (`mediaCacheRule`): only that rule, found by its `ref`, is created or updated, never the ruleset.
// No client repo gets a Cloudflare token.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { assertCustomHostname, assertProduct, STAGE_ZONES } from './names.js';
import {
  assertOnePage,
  branchPolicies,
  ghEnvironmentNames,
  ghSecretNames,
  isLogin,
  passFolderIds,
  passItems,
} from './site-shapes.js';

export interface SiteConfig {
  product: string;
  apex: string;
  repo: string;
  neonOrgId: string;
  // The Cloudflare account every cf call must act on; bootstrap refuses to write when cf resolves another.
  cloudflareAccountId: string;
  neonRegion: string;
  firstAdminEmail: string;
  // Cloudflare's permission group for R2 object read and write on a bucket ("Workers R2 Storage Bucket Item Write").
  r2WritePermissionGroupId: string;
  // The production site's hostnames (the Pulumi program reads them too); only those in the apex's zone get a record, and
  // not one marked `dns: false`, whose records were made by hand.
  productionSiteDomains: { hostname: string; zoneName: string; dns?: false; redirectTo?: string }[];
}

/**
 * Every hostname lower-cased, once, where it comes in: the apex, each production site domain's hostname, zone and
 * redirect (here), and each name `cf` or Vercel returns (`lower` below). Hostnames are compared only after this, with
 * `===`, so no comparison has to remember to lower-case for itself, and a mixed-case name cannot slip past a guard that
 * a lower-case one meets (`dns: false`, the apex and www).
 */
export function normalizeHosts(config: SiteConfig): SiteConfig {
  if (!Array.isArray(config.productionSiteDomains)) return config;
  return {
    ...config,
    apex: lower(config.apex),
    productionSiteDomains: config.productionSiteDomains.map((d) => ({
      ...d,
      hostname: lower(d.hostname),
      zoneName: lower(d.zoneName),
      ...(typeof d.redirectTo === 'string' ? { redirectTo: lower(d.redirectTo) } : {}),
    })),
  };
}

const lower = (name: string): string => name.toLowerCase();

/**
 * Vercel's TXT challenge value, `vc-domain-verify=<hostname>,<token>`: the hostname part is a name (compared lower-cased),
 * the token after the first comma is a value (compared exactly, and written to DNS exactly as Vercel returned it).
 */
function sameChallenge(a: string, b: string): boolean {
  const split = (value: string): [string, string] => {
    const at = value.indexOf(',');
    return at === -1 ? [lower(value), ''] : [lower(value.slice(0, at)), value.slice(at + 1)];
  };
  const [aHost, aToken] = split(a);
  const [bHost, bToken] = split(b);
  return aHost === bHost && aToken === bToken;
}

export interface Stage {
  github: 'staging' | 'production';
  branch: 'staging' | 'production';
  suffix: '-stg' | '';
}

export const STAGES: Stage[] = [
  { github: 'staging', branch: 'staging', suffix: '-stg' },
  { github: 'production', branch: 'production', suffix: '' },
];

const VERCEL_CNAME = 'cname.vercel-dns.com';
// The marketing site's deploy environments (the toolkit's site-deploy): each holds that app's VERCEL_TOKEN only.
export const MARKETING_ENVIRONMENTS = ['preview-marketing', 'staging-marketing'] as const;
// Release tags are dated, YYYYMMDD-NNN (20261127-001), as base-app's; production also deploys from them. GitHub reads
// the rule as a Ruby `File.fnmatch` glob, which has no repeat count: one `[0-9]` per digit.
export const RELEASE_TAGS = '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9]';
const MAX_OUTPUT = 256 * 1024 * 1024;
const DRY_PROJECT = '<new neon project>';
// Where the first admin's logins go, given when bootstrap runs (PASS_VAULT_NAME, PASS_FOLDER_ID): never committed.
export interface PassInputs {
  vault?: string;
  folderId?: string;
}

export function hostnames(config: SiteConfig, stage: Stage) {
  const host = (kind: string) => `${kind}-${config.product}${stage.suffix}.${config.apex}`;
  return { cms: host('cms'), media: host('media'), site: host('site') };
}

// The records bootstrap makes in the apex's zone for a stage: the CMS's, and the site's (staging's stage
// hostname; production's names from site.json in this zone, except those marked `dns: false`).
export function siteRecords(config: SiteConfig, stage: Stage): string[] {
  const { cms, site } = hostnames(config, stage);
  if (stage.github === 'staging') return [cms, site];
  const ours = config.productionSiteDomains.filter((d) => d.zoneName === config.apex && d.dns !== false);
  return [cms, ...ours.map((d) => d.hostname)];
}

// The toolkit's rule (stage.ts assertOwnsHostname): `<kind>-<product>[-stg].<apex>`, never the apex or www itself.
export function assertBootstrapHostname(host: string, config: SiteConfig, stage: Stage): void {
  const apex = config.apex.toLowerCase();
  const h = host.toLowerCase();
  if (h === apex || h === `www.${apex}`) throw new Error(`bootstrap never creates DNS for ${host} (apex or www)`);
  const label = h.endsWith(`.${apex}`) ? h.slice(0, -apex.length - 1) : '';
  const own = new RegExp(`^[a-z0-9]+(?:-[a-z0-9]+)*-${config.product}${stage.suffix}$`);
  if (!own.test(label)) throw new Error(`${host} is not in ${config.product}'s namespace on ${config.apex}`);
}

const CACHE_PHASE = 'http_request_cache_settings';

// The cache rule for a product's media hosts (both stages in one expression, named exactly: no wildcard).
export function mediaCacheRuleBody(config: SiteConfig) {
  const hosts = STAGES.map((stage) => `"${hostnames(config, stage).media}"`).join(' ');
  return {
    ref: `media-cache-${config.product}`,
    description: `Media hosts of ${config.product}: do not cache 404/403/410`,
    expression: `(http.host in {${hosts}})`,
    action: 'set_cache_settings',
    enabled: true,
    action_parameters: {
      cache: true,
      // value -1 is no-store (0 is no-cache); a 200 has no entry, so its behaviour is the zone's.
      edge_ttl: {
        mode: 'respect_origin',
        status_code_ttl: [403, 404, 410].map((status_code) => ({ status_code, value: -1 })),
      },
      browser_ttl: { mode: 'respect_origin' },
    },
  };
}

// The fields this program sets; the API adds id, version, last_updated and more, which do not count as a difference.
function sameRule(existing: Record<string, unknown>, wanted: ReturnType<typeof mediaCacheRuleBody>): boolean {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v as object)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, x]) => [k, norm(x)])
          )
        : v;
  const pick = (r: Record<string, unknown>) =>
    norm({
      ref: r.ref,
      description: r.description,
      // Exactly: Cloudflare compares the expression's string literals case-sensitively. The wanted one is built from
      // normalised hosts, so a rule with another case is a different rule and is updated.
      expression: r.expression,
      action: r.action,
      enabled: r.enabled ?? true,
      action_parameters: r.action_parameters,
    });
  return JSON.stringify(pick(existing)) === JSON.stringify(pick(wanted));
}

export function bucketName(config: SiteConfig, stage: Stage): string {
  return `${config.product}-media${stage.suffix}`;
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

interface RunOptions {
  input?: string;
  allowFail?: boolean;
  // Changes something: in a dry run cf gets --dry-run, and neonctl and gh are printed, not run.
  mutates?: boolean;
  // The flag cf gets in a dry run instead of --dry-run. Ruleset writes use --validate-only: cf sends the rule to
  // Cloudflare, which checks it (including whether the zone's plan allows it) and saves nothing; --dry-run sends nothing.
  dryFlag?: '--validate-only';
}

export interface Runner {
  dryRun: boolean;
  run(cmd: string, args: string[], opts?: RunOptions): RunResult;
}

// The environment a child CLI gets is built from an ALLOW LIST, never by removing names from the caller's: the caller's
// environment can hold any secret (VERCEL_TOKEN, PEBBLE_INFRA_VALUES, a deploy key), and a deny list finds the next name
// one review round late. Each CLI reads its own login from a file under HOME or XDG_*; nothing else is passed except a
// token variable that CLI itself documents, and only to that CLI.
const BASE_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
] as const;
// Per CLI, beyond the base: the variables its own documentation reads for its login or host.
const TOOL_ENV: Record<string, readonly string[]> = {
  neonctl: ['NEON_API_KEY'],
  gh: ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR'],
  cf: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL'],
  'pass-cli': [],
};

/** The environment `cmd` is started with: the base names, its own, and for cf the pinned account. */
export function childEnv(cmd: string, env: NodeJS.ProcessEnv, cloudflareAccountId: string): NodeJS.ProcessEnv {
  const names = [...BASE_ENV, ...(TOOL_ENV[cmd] ?? [])];
  const picked: NodeJS.ProcessEnv = {};
  for (const name of names) if (env[name] !== undefined) picked[name] = env[name];
  if (cmd === 'cf') picked.CLOUDFLARE_ACCOUNT_ID = cloudflareAccountId;
  return picked;
}

// gh talks to github.com only, whatever default host its own config names (GH_HOST is not passed on): `--repo` gets the
// host, and `gh api` gets `--hostname`.
function githubOnly(argv: string[]): string[] {
  const out = argv.map((arg, i) =>
    argv[i - 1] === '--repo' && !arg.includes('github.com/') ? `github.com/${arg}` : arg
  );
  return out[0] === 'api' ? ['api', '--hostname', 'github.com', ...out.slice(1)] : out;
}

// Every cf child gets CLOUDFLARE_ACCOUNT_ID set to the pinned account: cf takes it first, so no command can pick another
// account the login reaches (or prompt for one).
export function processRunner(
  dryRun: boolean,
  log: (line: string) => void,
  cloudflareAccountId: string,
  env: NodeJS.ProcessEnv
): Runner {
  return {
    dryRun,
    run(cmd, args, opts = {}) {
      const passDry = dryRun && opts.mutates && cmd === 'cf';
      const argv = passDry ? [...args, opts.dryFlag ?? '--dry-run'] : args;
      const skip = dryRun && opts.mutates && !passDry;
      log(
        `${skip ? '(dry run, not run) ' : ''}$ ${cmd} ${argv.join(' ')}${opts.input === undefined ? '' : ' < (value)'}`
      );
      if (skip) return { status: 0, stdout: '', stderr: '' };
      // cf prints result_info on stderr for list commands; only stdout is parsed, and neither is shown on success.
      const res = spawnSync(cmd, cmd === 'gh' ? githubOnly(argv) : argv, {
        input: opts.input,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv(cmd, env, cloudflareAccountId),
        // A vault's item list can pass spawnSync's 1 MiB default, which would fail the call as if the CLI had.
        maxBuffer: MAX_OUTPUT,
      });
      if (res.status !== 0 && !opts.allowFail) {
        // stderr may echo arguments, never stdin; stdout is not shown, since it can hold a secret.
        throw new Error(
          `${cmd} ${args.slice(0, 3).join(' ')} failed (exit ${res.status}): ${(res.stderr ?? '').slice(0, 500)}`
        );
      }
      return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
    },
  };
}

function mintPassword(): string {
  return randomBytes(24).toString('base64url');
}

function titleCase(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

type ZoneRow = { id: string; name: string; account?: { id?: string } };
// The apex's zone, which must belong to the pinned account.
function zoneIn(zones: ZoneRow[], apex: string, pinned: string): string {
  const zone = zones.find((z) => lower(z.name) === apex);
  if (!zone) throw new Error(`no Cloudflare zone ${apex} in this account`);
  if (zone.account?.id !== pinned)
    throw new Error(`the Cloudflare zone ${apex} belongs to another Cloudflare account than ${pinned}`);
  return zone.id;
}

function json<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${what}: expected JSON on stdout`);
  }
}

// A `cf` list: a bare JSON array on stdout, and result_info on stderr, which says whether stdout holds every page.
function cfList<T>(sh: Runner, what: string, args: string[]): T[] {
  const res = sh.run('cf', args);
  const rows = json<unknown>(res.stdout, what);
  if (!Array.isArray(rows)) throw new Error(`${what}: expected a JSON array`);
  assertOnePage(what, res.stderr);
  return rows as T[];
}

class Bootstrap {
  private readonly config: SiteConfig;
  private readonly sh: Runner;
  private readonly log: (line: string) => void;
  private readonly scratch: string;

  private readonly passInputs: PassInputs;

  constructor(config: SiteConfig, sh: Runner, log: (line: string) => void, passInputs: PassInputs) {
    this.config = config;
    this.sh = sh;
    this.log = log;
    this.passInputs = passInputs;
    this.scratch = mkdtempSync(path.join(tmpdir(), 'site-bootstrap-'));
  }

  private org() {
    return ['--org-id', this.config.neonOrgId];
  }

  private gh(args: string[], input?: string) {
    return this.sh.run('gh', [...args, '--repo', this.config.repo], { input, mutates: true });
  }

  // The repository's environments, every page. Read before anything is written, so a stage's secrets are listed only
  // where its environment exists, and any failed read stops the run.
  private environmentsOnGithub = new Set<string>();

  private environmentNames(): Set<string> {
    const pages = json<unknown>(
      this.sh.run('gh', ['api', '--paginate', '--slurp', `repos/${this.config.repo}/environments?per_page=100`]).stdout,
      'gh environments'
    );
    // Any other shape stops the run: read as no environments, it would look like a first run and mint again.
    // Environment names are case-insensitive on GitHub: kept lower-cased, and looked up lower-cased.
    this.environmentsOnGithub = new Set(ghEnvironmentNames(pages).map(lower));
    return this.environmentsOnGithub;
  }

  // A failed listing stops the run: read as empty, it would overwrite existing credentials.
  private ghSecretNames(env: string): Set<string> {
    const out = this.sh.run('gh', ['secret', 'list', '--env', env, '--repo', this.config.repo, '--json', 'name']);
    const listed = json<unknown>(out.stdout, 'gh secret list');
    return new Set(ghSecretNames(listed));
  }

  private setSecret(env: string, name: string, value: string) {
    this.gh(['secret', 'set', name, '--env', env], value);
  }

  private setVariable(env: string, name: string, value: string) {
    this.gh(['variable', 'set', name, '--env', env, '--body', value]);
  }

  // The environment, taking deployments only from main (and, for production, release tags): a job a pull request's
  // own workflow starts runs on the PR's ref, so it never enters the environment or sees its secrets.
  // `exists`: the environment is already on GitHub (read before any write). Only a dry run of one that is not has no policy
  // list to read (its creation was only printed); for one that exists, a failed read stops the run, dry or real.
  environment(name: string, tags: boolean) {
    const repo = `repos/${this.config.repo}/environments/${name}`;
    const body = this.file(`env-${name}.json`, {
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    });
    this.sh.run('gh', ['api', '-X', 'PUT', repo, '--input', body], { mutates: true });
    // Every page: a broader policy on a later page would otherwise be left in place.
    const listed = this.sh.run(
      'gh',
      ['api', '--paginate', '--slurp', `${repo}/deployment-branch-policies?per_page=100`],
      { allowFail: this.sh.dryRun && !this.environmentsOnGithub.has(lower(name)) }
    );
    const pages = listed.status === 0 ? json<unknown>(listed.stdout, 'gh deployment-branch-policies') : [];
    const policies = branchPolicies(pages);
    const wanted = [{ name: 'main', type: 'branch' }, ...(tags ? [{ name: RELEASE_TAGS, type: 'tag' }] : [])];
    for (const policy of wanted) {
      if (policies.some((p) => p.name === policy.name && (p.type ?? 'branch') === policy.type)) continue;
      this.sh.run(
        'gh',
        [
          'api',
          '-X',
          'POST',
          `${repo}/deployment-branch-policies`,
          '-f',
          `name=${policy.name}`,
          '-f',
          `type=${policy.type}`,
        ],
        { mutates: true }
      );
    }
    // Any other policy (a `*`, another branch) would let that ref in too: main-only means removing it.
    for (const policy of policies) {
      if (wanted.some((w) => w.name === policy.name && w.type === (policy.type ?? 'branch'))) continue;
      this.sh.run('gh', ['api', '-X', 'DELETE', `${repo}/deployment-branch-policies/${policy.id}`], { mutates: true });
    }
  }

  private file(name: string, value: unknown): string {
    const file = path.join(this.scratch, name);
    writeFileSync(file, JSON.stringify(value));
    return file;
  }

  // The org holds other projects: only the one named exactly `<product>` is ever read or changed.
  neonProject(): string {
    const { neonRegion, product } = this.config;
    const listed = json<{ id: string; name: string }[]>(
      this.sh.run('neonctl', ['projects', 'list', ...this.org(), '--output', 'json']).stdout,
      'neonctl projects list'
    );
    if (!Array.isArray(listed)) throw new Error('neonctl projects list: expected an array');
    const matches = listed.filter((p) => p.name === product);
    if (matches.length > 1) throw new Error(`more than one Neon project named ${product} in the org; fix by hand`);
    if (matches[0]) return matches[0].id;
    const out = this.sh.run(
      'neonctl',
      ['projects', 'create', '--name', product, ...this.org(), '--region-id', neonRegion, '--output', 'json'],
      { mutates: true }
    );
    if (this.sh.dryRun) return DRY_PROJECT;
    const created = json<{ project?: { id?: string }; id?: string }>(out.stdout, 'neonctl projects create');
    const id = created.project?.id ?? created.id;
    if (!id) throw new Error('neonctl projects create printed no project id; check the project in the Neon console');
    return id;
  }

  neonBranches(projectId: string) {
    if (projectId === DRY_PROJECT) {
      this.log('(dry run) a new project: its default branch becomes production, then staging is created from it');
      return;
    }
    const project = ['--project-id', projectId, ...this.org()];
    const list = () =>
      json<{ id: string; name: string; default: boolean }[]>(
        this.sh.run('neonctl', ['branches', 'list', ...project, '--output', 'json']).stdout,
        'neonctl branches list'
      );
    let branches = list();
    if (!branches.some((b) => b.name === 'production')) {
      const primary = branches.find((b) => b.default);
      if (!primary) throw new Error('Neon project has no default branch');
      // Renaming it would make the branch staging's stored admin URL points at become production.
      if (primary.name === 'staging') {
        throw new Error(
          "the Neon project's default branch is called staging: bootstrap will not rename it to production, since a " +
            'staging login already stored for it would then reach production. Nothing was renamed; fix the branches by hand'
        );
      }
      this.sh.run('neonctl', ['branches', 'rename', primary.id, 'production', ...project], { mutates: true });
      // The rename may have taken the name the next check looks for (a default branch called staging).
      if (!this.sh.dryRun) branches = list();
    }
    if (!branches.some((b) => b.name === 'staging')) {
      this.sh.run(
        'neonctl',
        ['branches', 'create', '--name', 'staging', '--parent', 'production', ...project, '--output', 'json'],
        { mutates: true }
      );
    }
  }

  // The project owner's login on the branch's direct host: the `adminUrl` of @pebbletech/infra's Database
  // (flavor 'neon'), which makes the cms schema, the owner and runtime roles and their URLs.
  neonAdminUrl(projectId: string, stage: Stage, existing: Set<string>) {
    if (existing.has('PG_ADMIN_URL')) return;
    if (this.sh.dryRun) {
      this.log(`(dry run) would read the ${stage.branch} owner URL with neonctl connection-string into PG_ADMIN_URL`);
      return;
    }
    const url = this.sh
      .run('neonctl', [
        'connection-string',
        stage.branch,
        '--project-id',
        projectId,
        ...this.org(),
        '--role-name',
        'neondb_owner',
        '--database-name',
        'neondb',
      ])
      .stdout.trim();
    if (!url.startsWith('postgres')) throw new Error('neonctl connection-string printed no URL');
    this.setSecret(stage.github, 'PG_ADMIN_URL', url);
  }

  zoneId(): string {
    const zones = cfList<ZoneRow>(this.sh, 'cf zones list', ['zones', 'list', '--name', this.config.apex]);
    return zoneIn(zones, this.config.apex, this.config.cloudflareAccountId);
  }

  accountId(): string {
    const pinned = this.config.cloudflareAccountId;
    const accounts = cfList<{ id: string }>(this.sh, 'cf accounts list', ['accounts', 'list']);
    if (!accounts.some((a) => a.id === pinned))
      throw new Error(
        `cf is not signed in to the Cloudflare account ${pinned} that site.json pins; nothing was written`
      );
    return pinned;
  }

  bucket(stage: Stage, zoneId: string) {
    const name = bucketName(this.config, stage);
    const { cms, media } = hostnames(this.config, stage);
    assertBootstrapHostname(media, this.config, stage);
    const isNew = this.sh.run('cf', ['r2', 'buckets', 'get', name], { allowFail: true }).status !== 0;
    if (isNew) {
      this.sh.run('cf', ['r2', 'buckets', 'create', '--name', name, '--location-hint', 'apac'], { mutates: true });
    }
    // Browsers PUT straight to R2 from the CMS only (signed URLs); reads are public through the media domain.
    const rules = this.file(`cors-${name}.json`, [
      {
        allowed: {
          origins: [`https://${cms}`],
          methods: ['PUT'],
          headers: ['content-type', 'content-length', 'if-none-match'],
        },
        maxAgeSeconds: 3600,
      },
    ]);
    this.sh.run('cf', ['r2', 'buckets', 'cors', 'update', name, '--rules', `@${rules}`, '-f'], { mutates: true });
    // cf 1.0.0-beta.32 takes the bucket only as --bucket-name and prints {"domains": [{domain, status, zoneId,
    // enabled}]} (checked on the Mac). A failed read stops the run: read as empty, it would create the domain again.
    // A dry run for a new bucket does not read: the bucket's creation was only printed, so it has no domains.
    const readDomains = () => {
      const listed = json<{ domains?: unknown }>(
        this.sh.run('cf', ['r2', 'buckets', 'domains', 'custom', 'list', '--bucket-name', name]).stdout,
        'cf r2 buckets domains custom list'
      );
      if (!Array.isArray(listed?.domains)) {
        throw new Error('cf r2 buckets domains custom list: expected {"domains": [...]}');
      }
      return listed.domains as { domain?: string; enabled?: boolean }[];
    };
    const domains = isNew && this.sh.dryRun ? [] : readDomains();
    const listed = domains.find((d) => lower(d.domain ?? '') === media);
    // Enabling it would be a write cf's command for it is not checked for; the operator turns it on and runs again.
    if (listed?.enabled === false) {
      throw new Error(
        `the R2 custom domain ${media} on ${name} is disabled: bootstrap does not enable it. Enable it in the Cloudflare ` +
          'dashboard (R2, the bucket, Settings, Custom Domains) and run again'
      );
    }
    if (!listed) {
      this.sh.run(
        'cf',
        [
          'r2',
          'buckets',
          'domains',
          'custom',
          'create',
          name,
          '--domain',
          media,
          '--zone-id',
          zoneId,
          '--enabled',
          '--min-tls',
          '1.2',
        ],
        { mutates: true }
      );
    }
    return name;
  }

  // The site's and the CMS's CNAMEs to Vercel, made here with this machine's cf login: no client repo holds a
  // Cloudflare token, so Pulumi makes no DNS. Never overwrite or delete a record bootstrap did not make: say so and stop.
  siteDns(stage: Stage, zoneId: string) {
    for (const host of siteRecords(this.config, stage)) {
      const apex = this.config.apex;
      if (host === apex || host === `www.${apex}`) {
        throw new Error(`site.json names ${host}: no code here makes DNS for the apex or www`);
      }
      const records = cfList<{ name: string; type: string; content?: string }>(this.sh, 'cf dns records list', [
        'dns',
        'records',
        'list',
        '-z',
        zoneId,
        '--name',
        host,
      ]);
      const existing = records.find((r) => lower(r.name) === host);
      if (existing) {
        if (existing.type !== 'CNAME' || lower(existing.content ?? '') !== VERCEL_CNAME) {
          throw new Error(
            `${host} already has a ${existing.type} record that is not the CNAME to ${VERCEL_CNAME}; fix it by hand`
          );
        }
        continue;
      }
      const body = JSON.stringify({ type: 'CNAME', name: host, content: VERCEL_CNAME, proxied: false, ttl: 1 });
      this.sh.run('cf', ['dns', 'records', 'create', '-z', zoneId, '--body', body], { mutates: true });
    }
  }

  // The product's media hosts must not cache a 404, 403 or 410 (a missing key just after an upload would otherwise stick:
  // 3 minutes at the edge, and the zone's Browser Cache TTL adds max-age even to a 404). One rule, both stages' media hosts,
  // in the zone's cache-settings ruleset, which every product in the zone shares: so only this product's rule (found by its
  // `ref`) is ever created or updated, one call each, and the ruleset is never replaced. Equal rule: no call that writes.
  // The ruleset must already exist (Cloudflare makes it with the zone's first cache rule); if it does not, this stops
  // rather than guessing, because making it is a PUT of the whole ruleset.
  // The read, before anything is written: a zone with no cache-settings ruleset stops the run with nothing changed.
  cacheRuleset(zoneId: string): { id: string; rules: ({ id: string; ref?: string } & Record<string, unknown>)[] } {
    const res = this.sh.run('cf', ['rulesets', 'entrypoint', 'get', CACHE_PHASE, '-z', zoneId], { allowFail: true });
    if (res.status !== 0) {
      throw new Error(
        `cf rulesets entrypoint get ${CACHE_PHASE} failed: the zone's cache-settings ruleset must exist (make one cache rule ` +
          'in the dashboard first) and the read must work; nothing was written'
      );
    }
    const set = json<{ id?: string; rules?: unknown }>(res.stdout, 'cf rulesets entrypoint get');
    if (typeof set?.id !== 'string' || (set.rules !== undefined && !Array.isArray(set.rules))) {
      throw new Error('cf rulesets entrypoint get: expected a ruleset with an id and a rules list');
    }
    return { id: set.id, rules: (set.rules ?? []) as ({ id: string; ref?: string } & Record<string, unknown>)[] };
  }

  mediaCacheRule(
    zoneId: string,
    set: { id: string; rules: ({ id: string; ref?: string } & Record<string, unknown>)[] }
  ) {
    const rule = mediaCacheRuleBody(this.config);
    for (const stage of STAGES) assertBootstrapHostname(hostnames(this.config, stage).media, this.config, stage);
    this.log(`# media cache rule ${rule.ref}: ${JSON.stringify(rule)}`);
    const rules = set.rules;
    const existing = rules.find((r) => r.ref === rule.ref);
    if (!existing) {
      this.sh.run('cf', ['rulesets', 'rules', 'create', set.id, '-z', zoneId, '--body', JSON.stringify(rule)], {
        mutates: true,
        dryFlag: '--validate-only',
      });
    } else if (!sameRule(existing, rule)) {
      const update = [
        'rulesets',
        'rules',
        'update',
        existing.id,
        '--ruleset-id',
        set.id,
        '-z',
        zoneId,
        '--body',
        JSON.stringify(rule),
      ];
      this.sh.run('cf', update, { mutates: true, dryFlag: '--validate-only' });
    }
  }

  // An account API token limited to one bucket. R2's S3 credentials are derived from it: the access key id is the
  // token's id, the secret is the SHA-256 hex of the token's value (developers.cloudflare.com/r2/api/tokens/).
  r2Key(stage: Stage, bucket: string, accountId: string, existing: Set<string>) {
    const hasId = existing.has('R2_ACCESS_KEY_ID');
    const hasSecret = existing.has('R2_SECRET_ACCESS_KEY');
    if (hasId && hasSecret) return;
    const policies = this.file(`policy-${bucket}.json`, [
      {
        effect: 'allow',
        permission_groups: [{ id: this.config.r2WritePermissionGroupId }],
        resources: { [`com.cloudflare.edge.r2.bucket.${accountId}_default_${bucket}`]: '*' },
      },
    ]);
    const out = this.sh.run(
      'cf',
      ['accounts', 'tokens', 'create', '--name', `${bucket}-cms`, '--policies', `@${policies}`],
      { mutates: true }
    );
    if (this.sh.dryRun) return;
    const token = json<{ id?: string; value?: string }>(out.stdout, 'cf accounts tokens create');
    if (!token.id || !token.value) throw new Error('cf accounts tokens create printed no id or value');
    // One half left by an interrupted run is cleared first: the new id beside the old secret, were the second write to
    // fail, would look like a whole pair to the next run. With a half cleared, a failure leaves one name, which repairs.
    if (hasId) this.gh(['secret', 'delete', 'R2_ACCESS_KEY_ID', '--env', stage.github]);
    if (hasSecret) this.gh(['secret', 'delete', 'R2_SECRET_ACCESS_KEY', '--env', stage.github]);
    this.setSecret(stage.github, 'R2_ACCESS_KEY_ID', token.id);
    this.setSecret(stage.github, 'R2_SECRET_ACCESS_KEY', createHash('sha256').update(token.value).digest('hex'));
  }

  private pass(args: string[], opts: { input?: string; mutates?: boolean } = {}) {
    // A pass-cli write is printed, not run, in a dry run; reads run.
    return this.sh.run('pass-cli', [...args, '--vault-name', this.passInputs.vault!], {
      ...opts,
      mutates: opts.mutates ?? true,
    });
  }

  private passGiven(): boolean {
    return Boolean(this.passInputs.vault && this.passInputs.folderId);
  }

  // Before anything is written anywhere, for the stages that need a first admin login: both inputs given, pass-cli on
  // PATH, and the folder in that vault. pass-cli 2.7.0's `folder list --output json` prints a bare array of
  // {id, share_id, parent_folder_id, content: {name}} (checked on the Mac). Bootstrap never makes or walks folders.
  passCheck(toMint: Stage[]) {
    if (toMint.length > 0) {
      this.log(`# first admin login to mint for: ${toMint.map((s) => s.github).join(', ')}`);
    }
    if (toMint.length > 0 && !this.passGiven()) {
      const how =
        "PASS_VAULT_NAME is the Proton Pass vault and PASS_FOLDER_ID the id of the site's folder in it, which " +
        '`pass-cli folder list --output json --vault-name "<vault>"` lists';
      if (this.sh.dryRun) {
        this.log(`# PASS_VAULT_NAME and PASS_FOLDER_ID are not both set: the real run stops here. ${how}.`);
        return;
      }
      throw new Error(
        `a first admin login must be minted (${toMint.map((s) => s.github).join(', ')}), so bootstrap needs ` +
          `PASS_VAULT_NAME and PASS_FOLDER_ID. ${how}. Nothing was written.`
      );
    }
    if (!this.passGiven()) return;
    if (toMint.length > 0) this.log('# PASS_VAULT_NAME and PASS_FOLDER_ID are set');
    if (this.sh.run('sh', ['-c', 'command -v pass-cli'], { allowFail: true }).status !== 0) {
      throw new Error('pass-cli is not on PATH: the first admin password is stored in Proton Pass before GitHub');
    }
    const { vault, folderId } = this.passInputs;
    const folderIds = passFolderIds(
      json<unknown>(
        this.pass(['folder', 'list', '--output', 'json'], { mutates: false }).stdout,
        'pass-cli folder list'
      )
    );
    if (!folderIds.includes(folderId!)) {
      throw new Error(
        `Proton Pass has no folder with the id ${folderId} in the "${vault}" vault: make the site's folder there by ` +
          'hand and pass its id as PASS_FOLDER_ID. Nothing was written.'
      );
    }
  }

  // The first admin's password lives in two places: Proton Pass (PASS_VAULT_NAME, the folder PASS_FOLDER_ID), where a
  // person reads it to sign in, and the GitHub environment secret the release job seeds the admin from. Payload sends
  // no mail yet, so there is no password reset. Proton is written first, so a failure never leaves the password only
  // in GitHub. The password goes to pass-cli as a JSON template on stdin (--from-template -), never on argv.
  firstAdminPassword(stage: Stage, existing: Set<string>) {
    const inGithub = existing.has('FIRST_ADMIN_PASSWORD');
    // Nothing to mint and no inputs: Proton is not needed, and not called.
    if (!this.passGiven()) return;
    const title = `CMS ${titleCase(this.config.product)} ${titleCase(stage.github)} Admin`;
    const folderId = this.passInputs.folderId!;
    // pass-cli 2.7.0 prints {folders, items} (captured on the Mac) and has no folder filter here, so the vault's items are
    // listed and matched by title and folder. The output can hold passwords: site-shapes.ts reads two keys and never echoes a value.
    const listed = this.pass(['item', 'list', '--output', 'json'], { mutates: false });
    const sameTitle = passItems(json<unknown>(listed.stdout, 'pass-cli item list')).filter(
      (i) => i.title === title && isLogin(i)
    );
    // An item of that title whose folder cannot be read might be this stage's login: minting would make a second one.
    if (sameTitle.some((i) => i.folderId === undefined)) {
      throw new Error(
        `pass-cli item list: "${title}" is listed with no folder id, so bootstrap cannot tell whether it is in the ` +
          "site's folder. No login was minted for this stage: move or delete that item, or check the output shape."
      );
    }
    const inPass = sameTitle.some((i) => i.folderId === folderId);
    if (inPass && inGithub) return;
    if (inPass) {
      throw new Error(
        `Proton Pass has "${title}" but GitHub has no FIRST_ADMIN_PASSWORD for ${stage.github}. Bootstrap does not ` +
          'read passwords back: copy it by hand (gh secret set FIRST_ADMIN_PASSWORD --env ' +
          `${stage.github}, value on stdin), or delete the item to mint a new one before the first release.`
      );
    }
    if (inGithub) {
      // The admin may already exist with that password; minting a new one would split the two copies.
      this.log(
        `# note: FIRST_ADMIN_PASSWORD is set for ${stage.github} but Proton Pass has no "${title}"; nothing minted`
      );
      return;
    }
    if (this.sh.dryRun) {
      this.log(`(dry run) would create the login "${title}" in Proton Pass, then FIRST_ADMIN_PASSWORD`);
      return;
    }
    const password = mintPassword();
    const template = {
      title,
      username: '',
      email: this.config.firstAdminEmail,
      password,
      totp_uri: '',
      urls: [`https://${hostnames(this.config, stage).cms}/admin`],
      extra_fields: [],
    };
    this.pass(['item', 'create', 'login', '--folder-id', folderId, '--from-template', '-'], {
      input: JSON.stringify(template),
    });
    this.setSecret(stage.github, 'FIRST_ADMIN_PASSWORD', password);
  }

  run() {
    // Reads only, before any write: which stages still need a first admin login, then the Proton Pass check if any do.
    const accountId = this.accountId();
    const zoneId = this.zoneId();
    const environments = this.environmentNames();
    const existing = new Map(
      STAGES.map((stage) => [
        stage.github,
        environments.has(lower(stage.github)) ? this.ghSecretNames(stage.github) : new Set<string>(),
      ])
    );
    const cacheRuleset = this.cacheRuleset(zoneId);
    this.passCheck(STAGES.filter((stage) => !existing.get(stage.github)!.has('FIRST_ADMIN_PASSWORD')));
    const projectId = this.neonProject();
    this.neonBranches(projectId);
    for (const stage of STAGES) {
      this.log(`# ${stage.github}`);
      this.environment(stage.github, stage.github === 'production');
      const secrets = existing.get(stage.github)!;
      this.neonAdminUrl(projectId, stage, secrets);
      const bucket = this.bucket(stage, zoneId);
      this.siteDns(stage, zoneId);
      this.r2Key(stage, bucket, accountId, secrets);
      const { media } = hostnames(this.config, stage);
      this.setVariable(stage.github, 'R2_BUCKET', bucket);
      this.setVariable(stage.github, 'R2_ACCOUNT_ID', accountId);
      this.setVariable(stage.github, 'MEDIA_BASE_URL', `https://${media}`);
      this.setVariable(stage.github, 'NEON_PROJECT_ID', projectId);
      this.setVariable(stage.github, 'FIRST_ADMIN_EMAIL', this.config.firstAdminEmail);
      this.firstAdminPassword(stage, secrets);
    }
    this.mediaCacheRule(zoneId, cacheRuleset);
    for (const name of MARKETING_ENVIRONMENTS) {
      this.log(`# ${name}`);
      this.environment(name, false);
    }
    this.log('# done: the release job seeds the first admin from FIRST_ADMIN_EMAIL and FIRST_ADMIN_PASSWORD');
    this.log('# next: the Vercel tokens, the deploy roles and the ids, by hand (docs/deploy.md, "Bootstrap")');
  }
}

// Every production hostname goes through the check the deploy makes (Stage.assertCustomHostname), before any write: a
// name outside that contract (another product's stage hostname, a hyphenated label) never gets a record here.
// The zones stage hostnames live in: the toolkit's own, and this site's apex (the zone its `<kind>-<product>` names are in).
// One list, for every place a production hostname is checked.
export function stageZonesOf(config: SiteConfig): string[] {
  return [...new Set([...STAGE_ZONES, config.apex])];
}

export function assertProductionDomains(config: SiteConfig): void {
  if (!Array.isArray(config.productionSiteDomains)) throw new Error('site.json productionSiteDomains is not a list');
  const zones = stageZonesOf(config);
  for (const domain of config.productionSiteDomains) {
    assertCustomHostname(domain.hostname, domain.zoneName, zones);
  }
}

export function bootstrap(config: SiteConfig, sh: Runner, log: (line: string) => void, passInputs: PassInputs = {}) {
  // Refused rather than ignored, so a stamp that still carries it learns where the value went.
  if ('passFolderId' in config) {
    throw new Error('site.json passFolderId is no longer read: delete it, and pass PASS_FOLDER_ID when bootstrap runs');
  }
  // The same check Stage makes at deploy: a product id it would refuse is refused here, before any write.
  assertProduct(config.product);
  for (const stage of STAGES) {
    const names = hostnames(config, stage);
    assertBootstrapHostname(names.cms, config, stage);
    assertBootstrapHostname(names.media, config, stage);
  }
  if (!Array.isArray(config.productionSiteDomains)) throw new Error('site.json productionSiteDomains is not a list');
  const site = normalizeHosts(config);
  assertProductionDomains(site);
  new Bootstrap(site, sh, log, passInputs).run();
}

// --- `admin.ts domains`: Vercel's TXT challenges for the site's hostnames, after a deploy ------------------------------
//
// Run by hand on the Mac, never in CI. It reads each project's domains from the Vercel API with the team token from the
// environment (VERCEL_TOKEN: read once, sent only in the Authorization header, never printed or passed to a process),
// and for each hostname that is not verified:
// - in the apex's zone: creates Vercel's TXT challenge with the Mac's cf login, only at _vercel.<apex> and only with the
//   exact value Vercel returned (never the apex or www, never another name; an existing record with that value is
//   skipped; nothing is updated or deleted), then asks Vercel to verify and prints the result;
// - in a client's zone: prints the record for the client to add, and writes nothing.
// --dry-run prints the records it would create and writes and verifies nothing. Any failed read stops the run.

interface VercelDomain {
  name: string;
  verified: boolean;
  verification?: { type: string; domain: string; value: string; reason?: string }[];
}

export interface DomainsOptions {
  token: string;
  // The API's origin; only the tests point it elsewhere.
  apiUrl?: string;
}

export async function domains(config: SiteConfig, sh: Runner, log: (line: string) => void, options: DomainsOptions) {
  assertProduct(config.product);
  config = normalizeHosts(config);
  assertProductionDomains(config);
  const token = options.token;
  if (!token) {
    throw new Error('domains needs the Vercel team token in VERCEL_TOKEN (piped in for this run; it is never stored)');
  }
  const api = (options.apiUrl ?? 'https://api.vercel.com').replace(/\/+$/, '');
  // The token goes only to Vercel, or to a local stand-in in the tests: never to another host.
  if (api !== 'https://api.vercel.com' && !/^http:\/\/127\.0\.0\.1:\d+$/.test(api)) {
    throw new Error('the Vercel API origin may only be https://api.vercel.com (or a local test server)');
  }
  const apex = config.apex;
  const teamId = sh.run('gh', ['variable', 'get', 'VERCEL_TEAM_ID', '--repo', config.repo]).stdout.trim();
  if (!/^team_[A-Za-z0-9]+$/.test(teamId)) throw new Error('gh variable get VERCEL_TEAM_ID: expected team_…');

  // The token goes only into this header; a failure names the call and status, never the request.
  const vercel = async (method: 'GET' | 'POST', route: string) => {
    const res = await fetch(`${api}${route}${route.includes('?') ? '&' : '?'}teamId=${teamId}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    });
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new Error(`Vercel ${method} ${route}: answered ${res.status} with no JSON`);
    }
    return { status: res.status, body: body as Record<string, unknown> };
  };

  const zones = cfList<ZoneRow>(sh, 'cf zones list', ['zones', 'list', '--name', apex]);
  const zoneId = zoneIn(zones, apex, config.cloudflareAccountId);
  const txtName = `_vercel.${apex}`;
  const ours = (host: string) => host === apex || host.endsWith(`.${apex}`);
  // Hostnames whose records were made by hand: no code here makes their TXT challenge either.
  const handMade = new Set(config.productionSiteDomains.filter((d) => d.dns === false).map((d) => d.hostname));

  for (const app of ['marketing', 'cms'] as const) {
    const project = `${config.product}-${app}`;
    // Every page: Vercel pages a project's domains and gives the next page's `until` in pagination.next.
    const all: VercelDomain[] = [];
    for (let until: unknown = undefined; ;) {
      const listed = await vercel(
        'GET',
        `/v9/projects/${project}/domains${until === undefined ? '' : `?until=${until}`}`
      );
      if (listed.status !== 200 || !Array.isArray(listed.body.domains)) {
        throw new Error(
          `Vercel GET /v9/projects/${project}/domains: answered ${listed.status}, expected {domains: [...]}`
        );
      }
      all.push(...(listed.body.domains as VercelDomain[]));
      until = (listed.body.pagination as { next?: unknown } | undefined)?.next;
      if (until === null || until === undefined) break;
    }
    for (const domain of all) {
      const host = lower(domain.name);
      if (domain.verified) {
        log(`# ${project} ${host}: verified`);
        continue;
      }
      const challenges = (domain.verification ?? []).filter((v) => v.type === 'TXT');
      if (challenges.length === 0) {
        log(`# ${project} ${host}: not verified, and Vercel lists no TXT challenge for it; see its Domains page`);
        continue;
      }
      for (const { domain: name, value } of challenges) {
        if (!ours(host)) {
          // A client's zone: the client adds it, with the other records the prod stack's clientDnsRecords lists.
          log(`# ${project} ${host}: for the client to add in its zone: TXT ${name} ${value}`);
          continue;
        }
        if (host === apex || host === `www.${apex}`) {
          throw new Error(`${host}: no code here makes DNS for the apex or www; verify it by hand`);
        }
        if (handMade.has(host)) {
          throw new Error(`${host}: site.json marks it "dns": false; verify it by hand`);
        }
        if (lower(name) !== txtName) {
          throw new Error(`${host}: Vercel asks for a TXT record at ${name}; this only makes ${txtName}`);
        }
        if (!lower(value).startsWith(`vc-domain-verify=${host},`)) {
          throw new Error(`${host}: the TXT value Vercel returned is not vc-domain-verify=${host},…`);
        }
        const records = cfList<{ name: string; type: string; content?: string }>(sh, 'cf dns records list', [
          'dns',
          'records',
          'list',
          '-z',
          zoneId,
          '--name',
          txtName,
        ]);
        const unquote = (text = '') => text.replace(/^"|"$/g, '');
        if (records.some((rec) => rec.type === 'TXT' && sameChallenge(unquote(rec.content), value))) {
          log(`# ${project} ${host}: TXT ${txtName} is already there`);
        } else if (sh.dryRun) {
          log(`(dry run) would create TXT ${txtName} ${value} for ${host}`);
        } else {
          const body = JSON.stringify({ type: 'TXT', name: txtName, content: value, ttl: 1 });
          sh.run('cf', ['dns', 'records', 'create', '-z', zoneId, '--body', body], { mutates: true });
        }
      }
      if (!ours(host) || sh.dryRun) continue;
      const verify = await vercel('POST', `/v9/projects/${project}/domains/${domain.name}/verify`);
      const error = verify.body.error as { code?: string; message?: string } | undefined;
      // Only a 400 with an error about the domain (or a 200 not yet verified) means DNS has not caught up; any other
      // answer (auth, rate limit, server) stops the run.
      if (verify.status !== 200 && !(verify.status === 400 && error)) {
        throw new Error(
          `Vercel POST /v9/projects/${project}/domains/${host}/verify: answered ${verify.status}` +
            (error?.code ? ` (${error.code})` : '')
        );
      }
      if (verify.status === 200 && verify.body.verified === true) log(`# ${project} ${host}: verified`);
      else if (error) log(`# ${project} ${host}: not yet (${error.code ?? verify.status}: ${error.message ?? ''})`);
      else log(`# ${project} ${host}: not yet (answered ${verify.status})`);
    }
  }
}

const SITE_JSON = path.join('infra', 'bootstrap', 'site.json');

export const SITE_USAGE = `usage: pebble-infra site <bootstrap|domains> [--dry-run] [--config <site.json>]
  bootstrap  make the site's Neon branches, R2 buckets, DNS, GitHub environments and first admin logins
  domains    after a deploy: Vercel's TXT challenges for the site's hostnames (VERCEL_TOKEN in the environment)
  --config   the site.json to read; default: infra/bootstrap/site.json in the working directory or the nearest parent
`;

/** `infra/bootstrap/site.json` under `cwd` or the nearest parent that has one; undefined when none does. */
export function findSiteConfig(cwd: string): string | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const file = path.join(dir, SITE_JSON);
    if (existsSync(file)) return file;
    if (path.dirname(dir) === dir) return undefined;
  }
}

/**
 * Only the tests' own driver (src/fakes/site-driver.mjs, not shipped) sets these: the CLI itself reads no environment
 * variable for either, so `VERCEL_TOKEN` can go only to api.vercel.com.
 */
export interface SiteTestOptions {
  vercelApiUrl?: string;
  lockDir?: string;
}

export interface SiteIo {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/**
 * One real bootstrap run per repository on this machine. A run that mints an R2 token and then stores its two halves in
 * two calls must not overlap another that found the same secrets missing: each would store half of a different token.
 * The lock is an exclusive-create file in a fixed per-user directory (the home directory in the account database, not
 * `TMPDIR` or `HOME`, which differ between shells), named from the repository with a hash, so two shells reach the same
 * file. A run that crashed leaves it, and the error says to delete it once no other run is going. It does not cover a
 * second machine.
 */
export function lockPath(repo: string, dir: string): string {
  const slug = repo.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const hash = createHash('sha256').update(repo.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(dir, `site-bootstrap-${slug}-${hash}.lock`);
}

const defaultLockDir = () => path.join(userInfo().homedir, '.pebble-infra', 'locks');

function acquireLock(file: string, repo: string): () => void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(
      `another bootstrap run for ${repo} holds ${file}: two runs that find the R2 key missing would store halves of ` +
        'different keys. Wait for it; if none is running (an earlier run crashed), delete that file. Nothing was run'
    );
  }
  closeSync(fd);
  // Never throws: this runs in a `finally`, where a failure here must not hide the run's own error.
  return () => {
    try {
      unlinkSync(file);
    } catch (error) {
      process.stderr.write(`could not remove the lock file ${file} (${(error as Error).message}); delete it by hand\n`);
    }
  };
}

/** `pebble-infra site ...`: resolves to the process exit code (2 for a usage error). */
export async function siteMain(argv: string[], io: SiteIo, test: SiteTestOptions = {}): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: { 'dry-run': { type: 'boolean' }, config: { type: 'string' } },
      allowPositionals: true,
      strict: true,
    });
    const [command, ...extra] = parsed.positionals;
    if (command !== 'bootstrap' && command !== 'domains') {
      throw new Error(`unknown site command ${command ?? '(none)'}: bootstrap or domains`);
    }
    if (extra.length > 0) throw new Error(`site ${command} takes no argument: ${extra.join(' ')}`);
  } catch (error) {
    io.stderr(`${(error as Error).message}\n${SITE_USAGE}`);
    return 2;
  }
  const command = parsed.positionals[0] as 'bootstrap' | 'domains';
  const dryRun = parsed.values['dry-run'] === true;
  try {
    const file =
      parsed.values.config === undefined ? findSiteConfig(io.cwd) : path.resolve(io.cwd, parsed.values.config);
    if (file === undefined) {
      throw new Error(
        `no ${SITE_JSON} in ${io.cwd} or a parent directory: run from the site's repository, or pass --config`
      );
    }
    if (!existsSync(file)) throw new Error(`${file}: no such file`);
    const config = json<SiteConfig>(readFileSync(file, 'utf8'), file);
    const log = (line: string) => io.stdout(`${line}\n`);
    const inherited = io.env.CLOUDFLARE_ACCOUNT_ID;
    if (inherited && inherited !== config.cloudflareAccountId)
      throw new Error(
        `CLOUDFLARE_ACCOUNT_ID is set to ${inherited} but site.json pins ${config.cloudflareAccountId}; unset it. Nothing was run`
      );
    // Read once, here. No child inherits it (or anything else not on the allow list above).
    const token = io.env.VERCEL_TOKEN ?? '';
    if (command === 'domains') {
      const sh = processRunner(dryRun, log, config.cloudflareAccountId, io.env);
      await domains(config, sh, log, { token, apiUrl: test.vercelApiUrl });
      return 0;
    }
    const sh = processRunner(dryRun, log, config.cloudflareAccountId, io.env);
    // A dry run mints and stores nothing, so it needs no lock.
    const release = dryRun
      ? () => {}
      : acquireLock(lockPath(config.repo, test.lockDir ?? defaultLockDir()), config.repo);
    try {
      bootstrap(config, sh, log, {
        vault: io.env.PASS_VAULT_NAME?.trim() || undefined,
        folderId: io.env.PASS_FOLDER_ID?.trim() || undefined,
      });
    } finally {
      release();
    }
    return 0;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : `site ${command} failed`}\n`);
    return 1;
  }
}
