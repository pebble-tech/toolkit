import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';

import type { Entry, EntriesModule } from './config.js';
import { checkWorkflows, type WorkflowChecks } from './testing.js';
import { expandCall } from './workflows.js';

/**
 * The toolkit's shared site workflows (.github/workflows/site-ci.yml, site-deploy-staging.yml,
 * site-deploy-production.yml, site-preview-production.yml) called from their copyable stubs
 * (.github/site-deploy/stubs), checked two ways:
 *
 * - `checkWorkflows` on the stubs, as a site's own test calls it, with the sites' entries module and secret tables.
 * - Compat goldens: `site-workflows.golden.json` is what each site's own copy did (triggers, permissions,
 *   environments, needs, concurrency, every step, and the secrets each job receives), rendered from the copies in
 *   fixtures/site-workflows (base-site, bfa-web and pebbletech-web main at 13e726d, 35d7248 and f5b5900, read through
 *   the GitHub contents API). The stub filled in for each site, plus the shared workflow, must render the same, except
 *   for the differences `expected` names.
 */
const ROOT = join(import.meta.dirname, '../../..');
const SHARED = join(ROOT, '.github/workflows');
const STUBS = join(ROOT, '.github/site-deploy/stubs');
const FIXTURES = join(import.meta.dirname, 'fixtures/site-workflows');
const GOLDEN = JSON.parse(readFileSync(join(import.meta.dirname, 'site-workflows.golden.json'), 'utf8')) as Record<
  string,
  Rendered
>;
/** The toolkit commit the sites' copies pin (@pebbletech/infra@0.12.0): the filled-in stubs pin it too. */
const PIN = '09a18608e88b37fda38038151fda0bcb41254881';

const FILES = ['ci.yml', 'deploy-staging.yml', 'deploy-production.yml', 'preview-production.yml'] as const;
type File = (typeof FILES)[number];
/** bfa-web's CMS browser test runs in headless Chromium: its own ci.yml installed it right before verify. */
const CHROMIUM = 'pnpm exec playwright install --with-deps chromium';
const SITES = {
  'base-site': { product: 'basesite', stamp: false, verifySetup: '' },
  'bfa-web': { product: 'bfa', stamp: false, verifySetup: CHROMIUM },
  'pebbletech-web': { product: 'pebbletech', stamp: true, verifySetup: '' },
} as const;
type Site = keyof typeof SITES;

// The sites' entries module (infra/src/entries.ts, the same in all three) and their environments' secret tables
// (infra/src/workflows.test.ts).
const ALL = ['shared', 'staging', 'prod'] as const;
const RUNTIME = ['staging', 'prod'] as const;
const ENTRIES: Entry[] = [
  { key: 'aws:region', env: 'AWS_REGION', secret: false, required: true, stacks: ALL },
  { key: 'vercelTeamId', env: 'VERCEL_TEAM_ID', secret: false, required: true, stacks: ALL },
  { key: 'vercelApiToken', env: 'VERCEL_API_TOKEN', secret: true, required: true, stacks: ['shared'] },
  { key: 'vercelApiToken', env: 'VERCEL_API_TOKEN', secret: true, required: false, stacks: RUNTIME },
  { key: 'vercelTokenMarketing', env: 'VERCEL_TOKEN_MARKETING', secret: true, required: false, stacks: RUNTIME },
  { key: 'vercelTokenCms', env: 'VERCEL_TOKEN_CMS', secret: true, required: false, stacks: RUNTIME },
  { key: 'pgAdminUrl', env: 'PG_ADMIN_URL', secret: true, required: true, stacks: RUNTIME },
  { key: 'r2Bucket', env: 'R2_BUCKET', secret: false, required: true, stacks: RUNTIME },
  { key: 'r2AccountId', env: 'R2_ACCOUNT_ID', secret: false, required: true, stacks: RUNTIME },
  { key: 'mediaBaseUrl', env: 'MEDIA_BASE_URL', secret: false, required: true, stacks: RUNTIME },
  { key: 'r2AccessKeyId', env: 'R2_ACCESS_KEY_ID', secret: true, required: true, stacks: RUNTIME },
  { key: 'r2SecretAccessKey', env: 'R2_SECRET_ACCESS_KEY', secret: true, required: true, stacks: RUNTIME },
  {
    key: 'bypassMarketing',
    env: 'VERCEL_PROTECTION_BYPASS_MARKETING',
    secret: true,
    required: true,
    stacks: ['staging'],
  },
  { key: 'bypassCms', env: 'VERCEL_PROTECTION_BYPASS_CMS', secret: true, required: true, stacks: ['staging'] },
  {
    key: 'bypassMarketing',
    env: 'VERCEL_PROTECTION_BYPASS_MARKETING',
    secret: true,
    required: false,
    stacks: ['prod'],
  },
  { key: 'bypassCms', env: 'VERCEL_PROTECTION_BYPASS_CMS', secret: true, required: false, stacks: ['prod'] },
  { key: 'slackWebhookUrl', env: 'SLACK_POSTCARD_WEBHOOK_URL', secret: true, required: false, stacks: ['prod'] },
  {
    key: 'slackWebhookUrl',
    env: 'SLACK_POSTCARD_WEBHOOK_URL_STAGING',
    secret: true,
    required: false,
    stacks: ['staging'],
  },
];
const TABLE = [
  'AWS_DEPLOY_ROLE_ARN',
  'PG_ADMIN_URL',
  'VERCEL_API_TOKEN',
  'VERCEL_TOKEN_MARKETING',
  'VERCEL_TOKEN_CMS',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'FIRST_ADMIN_PASSWORD',
];
const SECRETS = { staging: TABLE, production: TABLE };
/** Every secret an environment may hold that the entries read: the table and the optional Slack webhooks. */
const ENVIRONMENT = [...TABLE, 'SLACK_POSTCARD_WEBHOOK_URL', 'SLACK_POSTCARD_WEBHOOK_URL_STAGING'];

/** The stub for `file`, filled in for `site` as its caller would be: the pin, the product, the stamp key. */
function stub(file: File, site: Site, edit = (text: string) => text): string {
  const { product, stamp, verifySetup } = SITES[site];
  let text = readFileSync(join(STUBS, file), 'utf8').replaceAll('0'.repeat(40), PIN);
  text = text.replace(/^( +product: )basesite$/m, `$1${product}`);
  if (stamp) text = text.replace(/^( +stamp-create-api-key: )false$/m, '$1true');
  if (verifySetup) text = text.replace(/^( +verify-setup: )''$/m, `$1'${verifySetup}'`);
  return edit(text);
}

/** A directory holding a site's callers, and one holding the shared workflows with `edit` applied to one of them. */
function tree(site: Site, edits: { stub?: [File, (t: string) => string]; shared?: [string, (t: string) => string] }) {
  const callers = mkdtempSync(join(tmpdir(), 'site-callers-'));
  for (const file of FILES) {
    writeFileSync(join(callers, file), stub(file, site, edits.stub?.[0] === file ? edits.stub[1] : undefined));
  }
  const shared = mkdtempSync(join(tmpdir(), 'site-shared-'));
  cpSync(SHARED, shared, { recursive: true });
  if (edits.shared) {
    const [name, edit] = edits.shared;
    const path = join(shared, name);
    const before = readFileSync(path, 'utf8');
    const after = edit(before);
    if (after === before) throw new Error(`the edit leaves ${name} unchanged`);
    writeFileSync(path, after);
  }
  return { callers, shared };
}

const checks = (callers: string, shared: string, secrets: WorkflowChecks['secrets'] = SECRETS): WorkflowChecks => ({
  workflows: FILES.map((file) => join(callers, file)),
  product: 'basesite',
  region: 'ap-southeast-1',
  entries: { entries: ENTRIES } satisfies EntriesModule,
  secrets,
  roleSecret: 'AWS_DEPLOY_ROLE_ARN',
  database: { output: 'database_owner_url', stacks: ['staging', 'prod'] },
  toolkitWorkflows: shared,
});
const rules = (found: { rule: string; job: string }[]) => found.map(({ rule, job }) => [rule, job]);

describe('checkWorkflows on the stubs and the shared workflows', () => {
  test('a site calling every shared workflow passes', () => {
    const { callers, shared } = tree('base-site', {});
    expect(checkWorkflows(checks(callers, shared))).toEqual([]);
  });

  test('the called jobs are checked under <file>#<caller job>/<called job>', () => {
    const { callers, shared } = tree('base-site', {
      shared: [
        'site-deploy-staging.yml',
        (t) =>
          t.replace(
            "        if: steps.before.outputs.database_owner_url != ''\n",
            "        if: github.event_name == 'push'\n"
          ),
      ],
    });
    expect(rules(checkWorkflows(checks(callers, shared)))).toEqual([['migrate', 'deploy-staging.yml#deploy/deploy']]);
  });

  test.each<[string, Parameters<typeof tree>[1], string[]]>([
    [
      'the staging deploy in another environment',
      {
        shared: [
          'site-deploy-staging.yml',
          (t) => t.replace('    environment: staging\n', '    environment: preview\n'),
        ],
      },
      ['state', 'deploy-staging.yml#deploy/deploy'],
    ],
    [
      'the release cancelling a running up',
      {
        shared: [
          'site-deploy-production.yml',
          (t) =>
            t.replace(
              'group: pulumi-prod\n      cancel-in-progress: false',
              'group: pulumi-prod\n      cancel-in-progress: true'
            ),
        ],
      },
      ['lock', 'deploy-production.yml#release/deploy'],
    ],
    [
      'the production preview on another product',
      { stub: ['preview-production.yml', (t) => t.replace('product: basesite', 'product: other')] },
      ['state', 'preview-production.yml#preview/preview'],
    ],
    [
      "a secret the entries need, passed only under another key (toJSON(secrets) holds the called workflow's keys)",
      {
        stub: [
          'deploy-production.yml',
          (t) =>
            t
              .replace(/^ +PG_ADMIN_URL: .*\n/m, '')
              .replace(
                'VERCEL_API_TOKEN: ${{ secrets.VERCEL_API_TOKEN }}',
                'VERCEL_API_TOKEN: ${{ secrets.PG_ADMIN_URL }}'
              ),
        ],
      },
      ['secrets', 'deploy-production.yml#release/deploy'],
    ],
    [
      'a secret the entries need, not passed',
      { stub: ['deploy-production.yml', (t) => t.replace(/^ +PG_ADMIN_URL: .*\n/m, '')] },
      ['secrets', 'deploy-production.yml#release/deploy'],
    ],
  ])('%s fails', (_, edits, expected) => {
    const { callers, shared } = tree('base-site', edits);
    expect(rules(checkWorkflows(checks(callers, shared)))).toContainEqual(expected);
  });

  test.each<[string, File, (t: string) => string, string]>([
    [
      'a branch as the pin',
      'deploy-staging.yml',
      (t) => t.replace(`site-deploy-staging.yml@${PIN}`, 'site-deploy-staging.yml@main'),
      'at main, not a full commit sha',
    ],
    [
      'secrets: inherit',
      'deploy-production.yml',
      (t) => t.replace(/    secrets:\n(?: {6}.*\n)+/, '    secrets: inherit\n'),
      'passes secrets: inherit',
    ],
    [
      'a secret under another name or expression',
      'deploy-staging.yml',
      (t) => t.replace('PG_ADMIN_URL: ${{ secrets.PG_ADMIN_URL }}', "PG_ADMIN_URL: ${{ secrets.PG_ADMIN_URL || 'x' }}"),
      'passes PG_ADMIN_URL as',
    ],
    [
      'a secret the workflow does not declare',
      'preview-production.yml',
      (t) =>
        t.replace('    secrets:\n', '    secrets:\n      FIRST_ADMIN_PASSWORD: ${{ secrets.FIRST_ADMIN_PASSWORD }}\n'),
      'passes the secret FIRST_ADMIN_PASSWORD, which site-preview-production.yml does not declare',
    ],
    [
      'an input the workflow does not declare',
      'ci.yml',
      (t) => t.replace("      verify-setup: ''\n", "      verify-setup: ''\n      runs-on: x\n"),
      'passes the input runs-on',
    ],
    [
      'no product',
      'deploy-staging.yml',
      (t) => t.replace(/^ +product: .*\n/m, ''),
      "leaves out site-deploy-staging.yml's required input product",
    ],
    [
      'a quoted boolean',
      'deploy-staging.yml',
      (t) => t.replace('stamp-create-api-key: false', "stamp-create-api-key: 'false'"),
      'passes the boolean input stamp-create-api-key as "false", not true or false',
    ],
    [
      'a matrix on the caller job',
      'preview-production.yml',
      (t) =>
        t
          .replace('    uses: ', '    strategy:\n      matrix:\n        product: [basesite]\n    uses: ')
          .replace('product: basesite', 'product: ${{ matrix.product }}'),
      'under a strategy; write one caller job per call',
    ],
    [
      'a group on the caller job',
      'deploy-staging.yml',
      (t) => t.replace('    uses: ', '    concurrency:\n      group: x\n      cancel-in-progress: true\n    uses: '),
      'sets concurrency on the caller job',
    ],
    [
      'a toolkit-ref other than the pin',
      'deploy-production.yml',
      (t) => t.replace(`toolkit-ref: '${PIN}'`, `toolkit-ref: '${'1'.repeat(40)}'`),
      `not its uses: sha ${PIN}`,
    ],
  ])('a call with %s fails the call rule', (_, file, edit, message) => {
    const { callers, shared } = tree('base-site', { stub: [file, edit] });
    const found = checkWorkflows(checks(callers, shared));
    expect(found.filter((v) => v.rule === 'call').map((v) => v.message)).toContainEqual(
      expect.stringContaining(message)
    );
  });

  test("a production call that sets build-env, as the stub's example does, passes", () => {
    const uncomment = (t: string) => t.replace("# build-env: '", "build-env: '");
    const { callers, shared } = tree('base-site', { stub: ['deploy-production.yml', uncomment] });
    expect(checkWorkflows(checks(callers, shared))).toEqual([]);
  });

  test('a shared workflow this package does not hold fails the call rule', () => {
    const { callers } = tree('base-site', {});
    const empty = mkdtempSync(join(tmpdir(), 'site-shared-'));
    const found = checkWorkflows(checks(callers, empty)).filter((v) => v.rule === 'call');
    expect(found.map((v) => v.job).sort()).toEqual([
      'ci.yml#ci',
      'deploy-production.yml#release',
      'deploy-staging.yml#deploy',
      'preview-production.yml#preview',
    ]);
  });
});

// ---- Compat goldens ----

interface RenderedJob {
  if: string[];
  'runs-on': unknown;
  'timeout-minutes': unknown;
  environment: unknown;
  concurrency: unknown;
  permissions: unknown;
  needs: string[];
  outputs: unknown;
  services: unknown;
  env: Record<string, unknown>;
  steps: unknown[];
  /** Every secret a step reads: by name, and through `toJSON(secrets)` the entries the job's stacks read. */
  secrets: string[];
}
interface Rendered {
  name: unknown;
  on: unknown;
  concurrency: unknown;
  'secrets-inherit': boolean;
  jobs: Record<string, RenderedJob>;
}

const LEVEL = { none: 0, read: 1, write: 2 } as const;
type Level = keyof typeof LEVEL;
/** A called job's token: its own permissions, capped by what the caller job grants (GitHub refuses more). */
function cap(own: Record<string, Level> | undefined, grant: Record<string, Level> | undefined) {
  if (!own) return grant ?? null;
  if (!grant) return own;
  return Object.fromEntries(
    Object.entries(own).map(([scope, level]) => [
      scope,
      LEVEL[level] <= LEVEL[grant[scope] ?? 'none']
        ? level
        : `${level} (refused: the caller grants ${grant[scope] ?? 'none'})`,
    ])
  );
}

/**
 * The environment secrets `toJSON(secrets)` hands `pebble-infra` that the entries read for the stacks a job runs it on
 * (the bypasses come from step env, never the environment).
 */
function valueSecrets(job: object): string[] {
  const stacks = [...JSON.stringify(job).matchAll(/pebble-infra (?:up|preview|configure) (\w+)/g)].map(([, s]) => s);
  return ENTRIES.filter((e) => ENVIRONMENT.includes(e.env) && e.stacks.some((s) => stacks.includes(s))).map(
    (e) => e.env
  );
}

function renderJob(
  job: Record<string, any>,
  top: Record<string, any>,
  options: { ifs: unknown[]; permissions: unknown; strip?: string; passed?: ReadonlyMap<string, string> }
): RenderedJob {
  const explicit = [...JSON.stringify(job).matchAll(/\bsecrets\.([A-Za-z_]\w*)/g)].map(([, name]) => name!);
  const values = JSON.stringify(job).includes('toJSON(secrets)')
    ? valueSecrets(job).filter((name) => !options.passed || ENVIRONMENT.includes(options.passed.get(name) ?? ''))
    : [];
  return {
    if: options.ifs.filter((x): x is string => typeof x === 'string'),
    'runs-on': job['runs-on'] ?? null,
    'timeout-minutes': job['timeout-minutes'] ?? null,
    environment: job.environment ?? null,
    concurrency: job.concurrency ?? null,
    permissions: options.permissions ?? null,
    needs: (job.needs === undefined ? [] : [job.needs].flat()).map((n: string) =>
      options.strip && n.startsWith(options.strip) ? n.slice(options.strip.length) : n
    ),
    outputs: job.outputs ?? null,
    services: job.services ?? null,
    env: { ...top.env, ...job.env },
    steps: job.steps ?? [],
    secrets: [...new Set([...explicit, ...values])].filter((n) => n !== 'GITHUB_TOKEN').sort(),
  };
}

/** What one of a site's own workflow files runs. */
function renderOld(path: string): Rendered {
  const raw = parse(readFileSync(path, 'utf8')) as Record<string, any>;
  const jobs: Record<string, RenderedJob> = {};
  for (const [key, job] of Object.entries(raw.jobs as Record<string, any>)) {
    jobs[key] = renderJob(job, raw, { ifs: [job.if], permissions: job.permissions ?? raw.permissions });
  }
  return { name: raw.name, on: raw.on, concurrency: raw.concurrency ?? null, 'secrets-inherit': false, jobs };
}

// The one input-driven shape of a seed env (`stamp-create-api-key`) and of a skipped step (`verify-setup`), with the
// input written in: what GitHub then runs. An env var set to '' is left out: the sites whose program has no stamp key
// (base-site, bfa-web) seed with a script that never reads STAMP_CREATE_API_KEY.
function settle(steps: Record<string, any>[]): Record<string, any>[] {
  return steps
    .filter((step) => !/^\$\{\{ '' != '' \}\}$|^'' != ''$/.test(step.if ?? ''))
    .map((step) => {
      if (!step.env) return step;
      const env: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(step.env as Record<string, unknown>)) {
        const choice = typeof value === 'string' ? /^\$\{\{ (true|false) && (.+) \|\| '' \}\}$/.exec(value) : null;
        if (!choice) env[name] = value;
        else if (choice[1] === 'true') env[name] = `\${{ ${choice[2]} }}`;
      }
      return { ...step, env };
    });
}

/** Steps the shared workflows add on purpose: each fails a run whose caller passes a toolkit-ref that is not a sha. */
const ADDED_STEPS = ['The toolkit ref is a full commit sha', 'Build-time env vars (build-env)'];
/** The job the shared production deploy adds on purpose, beside the smoke; its own test is below. */
const ADDED_JOBS = ['warm-up'];

/** What a caller file runs, with each call of a shared workflow written out as the called jobs. */
function renderCaller(path: string, shared: string): Rendered {
  const raw = parse(readFileSync(path, 'utf8')) as Record<string, any>;
  const jobs: Record<string, RenderedJob> = {};
  let inherit = false;
  for (const [key, job] of Object.entries(raw.jobs as Record<string, any>)) {
    const call = expandCall('caller.yml', key, job, raw.concurrency, shared, () => {});
    if (!call) throw new Error(`${key} calls no shared workflow`);
    inherit ||= job.secrets === 'inherit';
    const grant = job.permissions ?? raw.permissions;
    for (const [name, called] of Object.entries(call.raw.jobs as Record<string, any>)) {
      const own = name.slice(key.length + 1);
      if (ADDED_JOBS.includes(own)) continue;
      const steps = settle(called.steps ?? []).filter((s) => !ADDED_STEPS.includes(s.name));
      jobs[own] = renderJob({ ...called, steps }, call.raw, {
        ifs: [job.if, called.if],
        permissions: cap(called.permissions ?? call.raw.permissions, grant),
        strip: `${key}/`,
        passed: call.passed,
      });
    }
  }
  return { name: raw.name, on: raw.on, concurrency: raw.concurrency ?? null, 'secrets-inherit': inherit, jobs };
}

/** The sites' ci.yml used action tags; the shared site-ci.yml pins each by sha, like the rest of this repository. */
const PINNED: Record<string, string> = {
  'actions/checkout@v6': 'actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
  'pnpm/action-setup@v5': 'pnpm/action-setup@fc06bc1257f339d1d5d8b3a19a8cae5388b55320',
  'actions/setup-node@v6': 'actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38',
};

/**
 * The deploy workflows pin aws-actions/configure-aws-credentials by sha, and Renovate moves that pin. The golden keeps
 * the sha the sites had, so it takes the one pin the shared deploy workflows use now. Two different pins fail here.
 */
const CREDENTIALS = 'aws-actions/configure-aws-credentials@';
const CREDENTIALS_PIN = (() => {
  const pins = new Set(
    ['site-deploy-staging.yml', 'site-deploy-production.yml', 'site-preview-production.yml'].flatMap(
      (file) =>
        readFileSync(join(SHARED, file), 'utf8').match(/aws-actions\/configure-aws-credentials@[0-9a-f]{40}/g) ?? []
    )
  );
  if (pins.size !== 1) throw new Error(`the shared deploy workflows pin ${CREDENTIALS} ${pins.size} ways`);
  return [...pins][0]!;
})();

/**
 * The sites' CMS migration check was their own scripts/check-cms-migrations.sh; the shared site-ci.yml runs
 * @pebbletech/cms-site's pebble-site-guard instead (same base argument, same apps/cms), since adopting sites delete it.
 */
const SITE_SCRIPT = 'bash scripts/check-cms-migrations.sh';
const GUARD = 'pnpm exec pebble-site-guard cms-migrations';

const SITE_BUILD = 'pnpm --filter @site/marketing build';
/** The sweep both production builds run first (see the workflow): the job's cloud credentials and state never reach build code. */
const SWEEP = [
  'for name in $(compgen -e); do',
  '  case "$name" in',
  '    AWS_*|PULUMI_*|ACTIONS_ID_TOKEN_*|ACTIONS_RUNTIME_TOKEN|*KMS*|*STATE_BUCKET*) unset "$name" ;;',
  '  esac',
  'done',
].join('\n');
const SITE_BUILD_WITH_ENV = [
  ...SWEEP.split('\n'),
  'while IFS= read -r line; do',
  '  export "${line%%=*}=${line#*=}"',
  'done < "$RUNNER_TEMP/build-env"',
  SITE_BUILD,
  '',
].join('\n');

/**
 * The golden with the named differences written in. The AWS credentials action takes today's pin. CI's action tags
 * become their pinned shas. The site's
 * migration script becomes pebble-site-guard cms-migrations. bfa-web's own
 * "Install Chromium for the browser tests" step becomes the shared "Site setup before verify" step, at the same place
 * (after the install, before verify), running the same command from its caller's verify-setup: its browser test still
 * gets Chromium.
 */
function expected(site: Site, file: File): Rendered {
  const golden = structuredClone(GOLDEN[`${site}/${file}`]!);
  for (const job of Object.values(golden.jobs)) {
    for (const step of job.steps as Record<string, any>[]) {
      if (typeof step.uses === 'string' && step.uses.startsWith(CREDENTIALS)) step.uses = CREDENTIALS_PIN;
    }
  }
  if (file === 'deploy-production.yml') {
    // The site build step now exports build-env's vars (checked by the step before it) in its own shell, and both
    // production builds first unset the job's cloud credentials and state.
    for (const job of Object.values(golden.jobs)) {
      for (const step of job.steps as Record<string, any>[]) {
        if (step.run === SITE_BUILD) step.run = SITE_BUILD_WITH_ENV;
        else if (step.name?.startsWith('Build the CMS')) step.run = `${SWEEP}\n${step.run}`;
      }
    }
  }
  if (file !== 'ci.yml') return golden;
  for (const job of Object.values(golden.jobs)) {
    job.steps = (job.steps as Record<string, any>[]).map((step) => {
      if (step.uses && PINNED[step.uses]) return { ...step, uses: PINNED[step.uses] };
      if (typeof step.run === 'string' && step.run.includes(SITE_SCRIPT))
        return { ...step, run: step.run.replaceAll(SITE_SCRIPT, GUARD) };
      if (step.name !== 'Install Chromium for the browser tests') return step;
      return {
        name: 'Site setup before verify',
        if: `'${step.run}' != ''`,
        env: { VERIFY_SETUP: step.run },
        run: 'bash -e -c "$VERIFY_SETUP"',
      };
    });
  }
  return golden;
}

const CASES = (Object.keys(SITES) as Site[]).flatMap((site) => FILES.map((file) => [site, file] as const));

describe('the shared workflows run nothing from the site', () => {
  const SHARED_FILES = [
    'site-ci.yml',
    'site-deploy-staging.yml',
    'site-deploy-production.yml',
    'site-preview-production.yml',
  ];

  // A site that adopts @pebbletech/cms-site deletes its scripts/ copies; a shared workflow calling one breaks there.
  test.each(SHARED_FILES)('%s references no site-local scripts/ file', (file) => {
    const code = readFileSync(join(SHARED, file), 'utf8')
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    expect(code.match(/(?:^|[\s"'=(/.])scripts\/[\w.-]+/gm) ?? []).toEqual([]);
  });

  test('CI checks the CMS migrations with pebble-site-guard, with the base and on a first push without it', () => {
    const ci = parse(readFileSync(join(SHARED, 'site-ci.yml'), 'utf8')) as Record<string, any>;
    const step = (ci.jobs.verify.steps as Record<string, any>[]).find(
      (s) => s.name === "CMS migrations apply on top of main's and match the collections"
    )!;
    expect(step.run).toBe(
      [
        'if [ "$BASE_SHA" = 0000000000000000000000000000000000000000 ]; then',
        `  ${GUARD}`,
        'else',
        `  ${GUARD} "$BASE_SHA"`,
        'fi',
        '',
      ].join('\n')
    );
  });
});

describe('compat goldens: the stubs and the shared workflows run what each site ran', () => {
  test.each(CASES)("the golden is %s's own %s", (site, file) => {
    expect(renderOld(join(FIXTURES, site, file))).toEqual(GOLDEN[`${site}/${file}`]);
  });

  test.each(CASES)('%s: the stub for %s and the shared workflow render the golden', (site, file) => {
    const { callers } = tree(site, {});
    expect(renderCaller(join(callers, file), SHARED)).toEqual(expected(site, file));
  });

  // Each guarantee, broken once: in the shared workflow or in the stub. The render must then differ from the golden.
  test.each<[string, File, Parameters<typeof tree>[1]]>([
    [
      'production deploys without the gate',
      'deploy-production.yml',
      { shared: ['site-deploy-production.yml', (t) => t.replace('    needs: gate\n', '')] },
    ],
    [
      'the gate accepts a commit CI never passed on main',
      'deploy-production.yml',
      { shared: ['site-deploy-production.yml', (t) => t.replace('if [ "$green" = 0 ]; then', 'if false; then')] },
    ],
    [
      'staging runs in another environment',
      'deploy-staging.yml',
      {
        shared: [
          'site-deploy-staging.yml',
          (t) => t.replace('    environment: staging\n', '    environment: preview\n'),
        ],
      },
    ],
    [
      'the production preview runs from any branch',
      'preview-production.yml',
      { shared: ['site-preview-production.yml', (t) => t.replace(" && github.ref == 'refs/heads/main'", '')] },
    ],
    [
      'staging cancels a running up',
      'deploy-staging.yml',
      {
        shared: [
          'site-deploy-staging.yml',
          (t) =>
            t.replace(
              'group: pulumi-staging\n      cancel-in-progress: false',
              'group: pulumi-staging\n      cancel-in-progress: true'
            ),
        ],
      },
    ],
    [
      'the release run loses its run-wide group',
      'deploy-production.yml',
      { stub: ['deploy-production.yml', (t) => t.replace(/^concurrency:\n(?: {2}.*\n)+/m, '')] },
    ],
    [
      'the release runs on a push',
      'deploy-production.yml',
      { stub: ['deploy-production.yml', (t) => t.replace('  release:\n    types: [published]\n', '  push:\n')] },
    ],
    [
      'a job asks for write access',
      'deploy-staging.yml',
      {
        shared: [
          'site-deploy-staging.yml',
          (t) =>
            t.replace(
              '      contents: read\n      id-token: write\n',
              '      contents: write\n      id-token: write\n'
            ),
        ],
      },
    ],
    [
      'the caller passes secrets: inherit',
      'deploy-staging.yml',
      { stub: ['deploy-staging.yml', (t) => t.replace(/    secrets:\n(?: {6}.*\n)+/, '    secrets: inherit\n')] },
    ],
    [
      'the caller leaves out a secret the stack reads',
      'deploy-staging.yml',
      { stub: ['deploy-staging.yml', (t) => t.replace(/^ +VERCEL_TOKEN_CMS: .*\n/m, '')] },
    ],
    [
      'the stamp key is not routed to the seed',
      'deploy-staging.yml',
      { stub: ['deploy-staging.yml', (t) => t.replace('stamp-create-api-key: true', 'stamp-create-api-key: false')] },
    ],
    [
      'CI holds a secret',
      'ci.yml',
      {
        shared: [
          'site-ci.yml',
          (t) =>
            t.replace(
              '        run: pnpm verify\n',
              '        env:\n          TOKEN: ${{ secrets.TOKEN }}\n        run: pnpm verify\n'
            ),
        ],
      },
    ],
  ])('%s: the render differs from the golden', (_, file, edits) => {
    const { callers, shared } = tree('pebbletech-web', edits);
    expect(renderCaller(join(callers, file), shared)).not.toEqual(expected('pebbletech-web', file));
  });

  test("bfa-web's caller without its verify-setup no longer installs Chromium: the render differs", () => {
    const { callers } = tree('bfa-web', { stub: ['ci.yml', (t) => t.replace(`'${CHROMIUM}'`, "''")] });
    expect(renderCaller(join(callers, 'ci.yml'), SHARED)).not.toEqual(expected('bfa-web', 'ci.yml'));
  });

  test('verify-setup fails the job when any of its commands fails, not only the last', () => {
    const ci = parse(readFileSync(join(SHARED, 'site-ci.yml'), 'utf8')) as Record<string, any>;
    const step = (ci.jobs.verify.steps as Record<string, any>[]).find((s) => s.name === 'Site setup before verify')!;
    const run = (setup: string) =>
      spawnSync('bash', ['-e', '-c', step.run], { env: { PATH: process.env.PATH, VERIFY_SETUP: setup } }).status;
    expect([run('true; true'), run('false; true')]).toEqual([0, 1]);
  });

  test("bfa-web's Chromium runs from its thin caller, after the install and before verify", () => {
    const { callers } = tree('bfa-web', {});
    const steps = renderCaller(join(callers, 'ci.yml'), SHARED).jobs.verify!.steps as Record<string, any>[];
    const at = steps.findIndex((s) => s.name === 'Site setup before verify');
    expect(steps[at]).toMatchObject({
      env: { VERIFY_SETUP: 'pnpm exec playwright install --with-deps chromium' },
      run: 'bash -e -c "$VERIFY_SETUP"',
    });
    expect(steps[at + 1]!.name).toBe('Verify (lint, format, containment, typecheck, tests on Postgres)');
  });
});

describe("site-deploy-production's warm-up", () => {
  const jobs = (parse(readFileSync(join(SHARED, 'site-deploy-production.yml'), 'utf8')) as Record<string, any>).jobs;

  test('cannot fail a release: nothing waits for it, and its own failure does not count', () => {
    const waiting = Object.entries(jobs as Record<string, any>).filter(([, job]) =>
      [job.needs].flat().includes('warm-up')
    );
    expect([waiting, jobs['warm-up']['continue-on-error'], jobs['warm-up'].needs]).toEqual([[], true, 'deploy']);
  });

  test("reads no secret, has no environment, and is not on the smoke's runner", () => {
    const job = jobs['warm-up'];
    expect([JSON.stringify(job).includes('secrets.'), job.environment, job.permissions]).toEqual([
      false,
      undefined,
      { contents: 'read' },
    ]);
    expect(JSON.stringify(jobs.smoke)).not.toContain('warm-pages');
  });
});

describe("site-deploy-production's build-env, run as the workflow runs it", () => {
  const workflow = parse(readFileSync(join(SHARED, 'site-deploy-production.yml'), 'utf8')) as Record<string, any>;
  const steps = workflow.jobs.deploy.steps as Record<string, any>[];
  const applyStep = steps.find((s) => s.name?.startsWith('Build-time env'))!;
  const buildStep = steps.find((s) => s.name?.startsWith('Build the site'))!;

  /** Runs the validation step, then the site build step with a `pnpm` that prints the env it was started with. */
  const buildWith = (BUILD_ENV: string, extraEnv: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-build-env-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\necho "ARGS=$*"\nprintenv\n', { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, ...extraEnv };
    const apply = spawnSync('bash', ['-e', '-c', applyStep.run], { env: { ...env, BUILD_ENV }, encoding: 'utf8' });
    if (apply.status !== 0) return { applied: false, stderr: apply.stderr, out: '' };
    const build = spawnSync('bash', ['-e', '-c', buildStep.run], { env, encoding: 'utf8' });
    return { applied: true, stderr: apply.stderr, out: build.stdout, status: build.status };
  };

  test('takes build-env as a string input defaulting to an empty object', () => {
    expect(workflow.on.workflow_call.inputs['build-env']).toMatchObject({ type: 'string', default: '{}' });
  });

  test('the site build gets each variable, and an empty object adds none', () => {
    const set = buildWith('{"VITE_POSTHOG_KEY":"phc_abc","API_BASE":"https://x?a=b="}');
    const none = buildWith('{}');
    expect([set.out.split('\n').filter((l) => /^(ARGS|VITE_POSTHOG_KEY|API_BASE)=/.test(l)), none.status]).toEqual([
      ['ARGS=--filter @site/marketing build', 'VITE_POSTHOG_KEY=phc_abc', 'API_BASE=https://x?a=b='],
      0,
    ]);
    expect(none.out).not.toContain('VITE_POSTHOG_KEY');
  });

  test('an unset input (a caller that passes nothing the way an old caller does) builds as before', () => {
    expect(buildWith('').status).toBe(0);
  });

  test.each([
    ['true', 'build-env is not a JSON object'],
    ['[]', 'build-env is not a JSON object'],
    ['null', 'build-env is not a JSON object'],
    ['{"NODE_OPTIONS":"--max-old-space-size=4096"}', 'build-env cannot set NODE_OPTIONS'],
    ['postgres://user:pw@host/db', 'build-env is not valid JSON'],
    ['{"lower":"x"}', 'build-env lower is not a NAME with a one-line string value'],
    ['{"A":1}', 'build-env A is not a NAME with a one-line string value'],
    ['{"A":"x\\ny"}', 'build-env A is not a NAME with a one-line string value'],
    ['{"PATH":"/tmp"}', 'build-env PATH is a name the deploy or GitHub sets'],
    ['{"DATABASE_URL":"x"}', 'build-env DATABASE_URL is a name the deploy or GitHub sets'],
    ['{"R2_SECRET_ACCESS_KEY":"x"}', 'build-env R2_SECRET_ACCESS_KEY is a name the deploy or GitHub sets'],
    ['{"AWS_ACCESS_KEY_ID":"x"}', 'build-env AWS_ACCESS_KEY_ID is a name the deploy or GitHub sets'],
    ['{"PULUMI_BACKEND_URL":"x"}', 'build-env PULUMI_BACKEND_URL is a name the deploy or GitHub sets'],
    ['{"STAGE":"staging"}', 'build-env STAGE is a name the deploy or GitHub sets'],
    ['{"GITHUB_ENV":"/tmp/x"}', 'build-env GITHUB_ENV is a name the deploy or GitHub sets'],
    ['{"TOOLKIT":"/tmp"}', 'build-env TOOLKIT is a name the deploy or GitHub sets'],
  ])('refuses %s', (value, message) => {
    const result = buildWith(value);
    // Nothing of the value itself in the message: the parser's own would quote it.
    expect([result.applied, result.stderr.includes(message), result.stderr.includes(value.slice(0, 10))]).toEqual([
      false,
      true,
      false,
    ]);
  });

  test('refuses a name already set in the job', () => {
    expect(buildWith('{"SOME_JOB_VAR":"x"}', { SOME_JOB_VAR: 'y' }).stderr).toContain('SOME_JOB_VAR is a name');
  });

  test('only the validation and the site build step read it; no step writes it to GITHUB_ENV', () => {
    const readers = steps.filter((s) => /build-env|BUILD_ENV/.test(JSON.stringify(s))).map((s) => s.name as string);
    expect(readers).toEqual([applyStep.name, buildStep.name]);
    expect(steps.filter((s) => /^\s*[^#\n]*>>\s*"?\$GITHUB_ENV/m.test(s.run ?? '')).map((s) => s.name)).toEqual([]);
    expect(JSON.stringify(workflow.jobs.gate)).not.toContain('build-env');
    expect(JSON.stringify(workflow.jobs.smoke)).not.toContain('build-env');
  });
});

describe('site-deploy-production and site-build refuse every name the build step cannot export', () => {
  const prod = parse(readFileSync(join(SHARED, 'site-deploy-production.yml'), 'utf8')) as Record<string, any>;
  const build = parse(readFileSync(join(SHARED, 'site-build.yml'), 'utf8')) as Record<string, any>;
  const prodApply = prod.jobs.deploy.steps.find((s: any) => s.name?.startsWith('Build-time env'))!;
  const prodBuild = prod.jobs.deploy.steps.find((s: any) => s.name?.startsWith('Build the site'))!;
  const siteApply = build.jobs.build.steps.find((s: any) => s.name?.startsWith('Build-time env'))!;

  /** Runs a validation step as the workflow does; true when it passes. */
  const passes = (step: any, BUILD_ENV: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'shell-names-'));
    const GITHUB_ENV = join(dir, 'github-env');
    writeFileSync(GITHUB_ENV, '');
    const result = spawnSync('bash', ['-e', '-c', step.run], {
      env: { PATH: process.env.PATH, BUILD_ENV, RUNNER_TEMP: dir, GITHUB_ENV },
      encoding: 'utf8',
    });
    return result.status === 0;
  };

  // The names bash refuses to export are found by asking bash: every name a fresh bash defines.
  // Names the sandbox or CI hands every process are not bash's own: leave them out.
  const bashNames = spawnSync('env', ['-i', `PATH=${process.env.PATH}`, 'bash', '-c', 'compgen -v'], {
    encoding: 'utf8',
  })
    .stdout.split('\n')
    .filter((name) => /^[A-Z_][A-Z0-9_]*$/.test(name) && !(name in process.env));
  const THE_FIVE = ['SHELLOPTS', 'BASHOPTS', 'UID', 'EUID', 'PPID'];

  test.each([...THE_FIVE, 'BASH_VERSINFO', 'GROUPS', 'FUNCNAME', 'RANDOM', 'BASH_ENV', 'PWD', 'OLDPWD', '_'])(
    'both validations refuse %s',
    (name) => {
      const value = JSON.stringify({ [name]: 'x' });
      expect([passes(prodApply, value), passes(siteApply, value)]).toEqual([false, false]);
    }
  );

  test('a name bash itself defines either fails both validations or exports and reads back unchanged', () => {
    expect(bashNames).toEqual(expect.arrayContaining(THE_FIVE));
    const unsafe: string[] = [];
    for (const name of bashNames) {
      const json = JSON.stringify({ [name]: 'zz' });
      // The real export is the production build step's: the one validation whose names reach `export`.
      const accepted = passes(prodApply, json);
      // The real export, as the site build step does it, then a child process reads the variable back.
      const exported = spawnSync(
        'env',
        [
          '-i',
          `PATH=${process.env.PATH}`,
          'bash',
          '-e',
          '-c',
          `line=${name}=zz; export "\${line%%=*}=\${line#*=}"; bash -c 'printenv ${name}'`,
        ],
        { encoding: 'utf8' }
      );
      if (accepted && (exported.status !== 0 || exported.stdout !== 'zz\n')) unsafe.push(name);
    }
    expect(unsafe).toEqual([]);
  });

  test('the shell-name check is the same text in both workflows', () => {
    const line = (step: any) => /^\s*const shell = .*;$/m.exec(step.run)![0].trim();
    expect(line(prodApply)).toBe(line(siteApply));
  });

  test('the site build step exports an accepted name without failing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shell-export-'));
    writeFileSync(join(dir, 'build-env'), 'VITE_X=a=b\n');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\n:\n', { mode: 0o755 });
    const result = spawnSync('bash', ['-e', '-c', prodBuild.run], {
      env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
  });
});

describe("site-deploy-production's builds do not see the job's cloud credentials or state", () => {
  const workflow = parse(readFileSync(join(SHARED, 'site-deploy-production.yml'), 'utf8')) as Record<string, any>;
  const steps = workflow.jobs.deploy.steps as Record<string, any>[];
  const applyStep = steps.find((s) => s.name?.startsWith('Build-time env'))!;
  const siteStep = steps.find((s) => s.name?.startsWith('Build the site'))!;
  const cmsStep = steps.find((s) => s.name?.startsWith('Build the CMS'))!;

  const SWEPT = {
    AWS_ACCESS_KEY_ID: 'a',
    AWS_SECRET_ACCESS_KEY: 'b',
    AWS_SESSION_TOKEN: 'c',
    AWS_REGION: 'ap-southeast-1',
    AWS_NEW_LATER: 'd',
    PULUMI_BACKEND_URL: 's3://state/x',
    PULUMI_SECRETS_PROVIDER: 'awskms://alias/k',
    PULUMI_NEW_LATER: 'e',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'f',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://x',
    ACTIONS_RUNTIME_TOKEN: 'g',
    MY_KMS_ALIAS: 'h',
    PEBBLE_STATE_BUCKET: 'i',
  };

  /** Runs `step` as the workflow does, with a fake `tool` that prints its env, then returns that env. */
  const envSeenBy = (step: Record<string, any>, tool: string, extra: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'sweep-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const name of [tool, 'jq']) writeFileSync(join(bin, name), '#!/bin/sh\nprintenv\n', { mode: 0o755 });
    mkdirSync(join(dir, 'vercel/node_modules/.bin'), { recursive: true });
    writeFileSync(join(dir, 'vercel/node_modules/.bin/vercel'), '#!/bin/sh\nprintenv\n', { mode: 0o755 });
    writeFileSync(join(dir, 'build-env'), 'VITE_POSTHOG_KEY=phc_abc\n');
    const result = spawnSync('bash', ['-e', '-c', step.run], {
      cwd: dir,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: '/home/runner',
        RUNNER_TEMP: dir,
        TOOLKIT: dir,
        ...SWEPT,
        ...extra,
      },
      encoding: 'utf8',
    });
    return { status: result.status, names: result.stdout.split('\n').map((l) => l.split('=')[0]), out: result.stdout };
  };

  test('the site build gets the build-env vars, PATH and HOME, and none of the swept names', () => {
    const seen = envSeenBy(siteStep, 'pnpm', {});
    expect(seen.status).toBe(0);
    expect(seen.names).toEqual(expect.arrayContaining(['PATH', 'HOME', 'VITE_POSTHOG_KEY']));
    expect(seen.names.filter((n) => n in SWEPT)).toEqual([]);
  });

  test('the CMS build keeps the secrets it is given, and loses the credentials and state it is not', () => {
    const seen = envSeenBy(cmsStep, 'pnpm', {
      ORG_ID: 'o',
      PROJECT_ID: 'p',
      PAYLOAD_SECRET: 'sec',
      R2_SECRET_ACCESS_KEY: 'r2',
    });
    expect(seen.status).toBe(0);
    expect(seen.names).toEqual(expect.arrayContaining(['PATH', 'HOME', 'PAYLOAD_SECRET', 'R2_SECRET_ACCESS_KEY']));
    expect(seen.names.filter((n) => n in SWEPT)).toEqual([]);
  });

  test('the validation step is unaffected: it needs no credential and runs before the sweep', () => {
    expect(applyStep.run).not.toContain('compgen');
  });
});
