#!/usr/bin/env node
// A stand-in for neonctl, cf, gh and pass-cli at the process boundary (for site-cli.test.ts), with the output shapes
// the real CLIs print (checked on the Mac, cf 1.0.0-beta.32 and neonctl 9.10.0): cf prints JSON by default, refuses --json, and writes result_info to
// stderr for lists; neonctl's projects list is a bare array. It answers from a JSON state file (FAKE_STATE), updates it
// the way the real service would (not under cf --dry-run), and appends every call, with its stdin, to FAKE_LOG.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const cli = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const stdin = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
// The run's state, call log and knobs sit beside the bin directory this fake is linked into: the site command gives its
// children an allow-listed environment, so nothing here can come from an environment variable.
const home = path.join(path.dirname(process.argv[1]), '..');
const stateFile = path.join(home, 'state.json');
const knobs = (() => {
  try {
    return JSON.parse(readFileSync(path.join(home, 'knobs.json'), 'utf8'));
  } catch {
    return {};
  }
})();
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
// envNames: the names of the variables this process inherited (the site command must pass on only an allow list).
appendFileSync(
  path.join(home, 'calls.jsonl'),
  `${JSON.stringify({ cli, args, stdin, envNames: Object.keys(process.env), cfAccount: process.env.CLOUDFLARE_ACCOUNT_ID })}\n`
);
const opt = (name) => args[args.indexOf(name) + 1];
const out = (value) => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
const listed = (value) => {
  out(value);
  // The line cf prints on stderr for every list call (captured on the Mac): the prefix, then compact JSON.
  // FAKE_CF_RESULT_INFO is the JSON to print instead (more pages); FAKE_CF_NO_RESULT_INFO prints none; ..._GARBLED garbage.
  if (knobs.FAKE_CF_NO_RESULT_INFO === '1') return;
  const n = value.length;
  const info =
    knobs.FAKE_CF_RESULT_INFO ?? JSON.stringify({ page: 1, per_page: 20, count: n, total_count: n, total_pages: 1 });
  process.stderr.write(`result_info: ${knobs.FAKE_CF_RESULT_INFO_GARBLED === '1' ? '{nope' : info}\n`);
};
const dry = args.includes('--dry-run') || args.includes('--validate-only');
const save = () => dry || writeFileSync(stateFile, JSON.stringify(state));
const words = args.filter((a) => !a.startsWith('-'));
const is = (...w) => w.every((x, i) => words[i] === x);

if (cli === 'neonctl') {
  if (is('projects', 'list')) out(state.neon.projects);
  else if (is('projects', 'create')) {
    state.neon.projects.push({ id: 'proj-1', name: opt('--name') });
    state.neon.branches = [{ id: 'br-main', name: 'main', default: true }];
    save();
    out({ project: { id: 'proj-1', name: opt('--name') } });
  } else if (is('branches', 'list')) out(state.neon.branches);
  else if (is('branches', 'rename')) {
    state.neon.branches.find((b) => b.id === words[2]).name = words[3];
    save();
  } else if (is('branches', 'create')) {
    state.neon.branches.push({ id: `br-${opt('--name')}`, name: opt('--name'), default: false });
    save();
    out({});
  } else if (is('connection-string'))
    out(`postgresql://neondb_owner:SECRET-PG-${words[1]}@ep-x.aws.neon.tech/neondb\n`);
  else process.exit(2);
} else if (cli === 'cf') {
  if (args.includes('--json')) {
    process.stderr.write('unknown flag --json\n');
    process.exit(1);
  }
  if (is('zones', 'list'))
    listed([
      {
        id: 'zone-1',
        name: opt('--name'),
        account: { id: knobs.FAKE_CF_ZONE_ACCOUNT ?? 'acct-pinned' },
      },
    ]);
  else if (is('accounts', 'list'))
    listed((knobs.FAKE_CF_ACCOUNT ?? 'acct-pinned').split(',').map((id) => ({ id, name: 'Account' })));
  else if (is('accounts', 'tokens', 'create'))
    out(dry ? { dryRun: true } : { id: `tokid-${opt('--name')}`, value: `SECRET-R2-${opt('--name')}` });
  else if (is('r2', 'buckets', 'get')) process.exit(state.buckets.includes(words[3]) ? 0 : 1);
  else if (is('r2', 'buckets', 'create')) {
    if (!opt('--name') || !args[3]?.startsWith('-')) process.exit(3);
    state.buckets.push(opt('--name'));
    save();
    out({ name: opt('--name') });
  } else if (is('r2', 'buckets', 'cors', 'update'))
    process.exit(args.includes('-f') && opt('--rules')?.startsWith('@') ? 0 : 3);
  else if (is('r2', 'buckets', 'domains', 'custom', 'list')) {
    // cf 1.0.0-beta.32 takes the bucket only as --bucket-name (checked on the Mac); the positional form is refused.
    if (!args.includes('--bucket-name')) {
      process.stderr.write('Missing required argument: bucket-name\n');
      process.exit(1);
    }
    if (knobs.FAKE_CF_DOMAINS_FAIL === '1') {
      process.stderr.write('Authentication error [10000]\n');
      process.exit(1);
    }
    if (!state.buckets.includes(opt('--bucket-name'))) {
      process.stderr.write('The specified bucket does not exist. [10006]\n');
      process.exit(1);
    }
    out({ domains: state.domains[opt('--bucket-name')] ?? [] });
  } else if (is('r2', 'buckets', 'domains', 'custom', 'create')) {
    const domains = (state.domains[words[5]] ??= []);
    // cf refuses a domain a bucket already has: 409 [10052].
    if (domains.some((d) => d.domain === opt('--domain'))) {
      process.stderr.write('[10052] Domain already in use\n');
      process.exit(1);
    }
    domains.push({
      domain: opt('--domain'),
      status: { ownership: 'active', ssl: 'active' },
      zoneId: opt('--zone-id'),
      enabled: true,
    });
    save();
    out({});
  } else if (is('dns', 'records', 'list')) listed(state.dns.filter((r) => r.name === opt('--name')));
  else if (is('dns', 'records', 'create')) {
    const body = JSON.parse(opt('--body'));
    state.dns.push({ name: body.name, type: body.type, content: body.content });
    save();
    out({ id: 'rec-1', ...body });
  } else if (is('rulesets', 'entrypoint', 'get')) {
    // The zone's entrypoint ruleset for a phase, as the API returns it (state.ruleset; null: none exists, a 404).
    if (words[3] !== 'http_request_cache_settings' || !state.ruleset) {
      process.stderr.write('Could not find entrypoint ruleset [10003]\n');
      process.exit(1);
    }
    out(state.ruleset);
  } else if (is('rulesets', 'entrypoint', 'update')) {
    // The whole-ruleset PUT would drop every other product's rule: bootstrap must never call it.
    process.stderr.write('fake cf: rulesets entrypoint update must never be called\n');
    process.exit(9);
  } else if (is('rulesets', 'rules', 'create')) {
    if (words[3] !== state.ruleset?.id) process.exit(1);
    const body = JSON.parse(opt('--body'));
    state.ruleset.rules.push({ id: `rule-${state.ruleset.rules.length + 1}`, version: '1', ...body });
    save();
    out(state.ruleset);
  } else if (is('rulesets', 'rules', 'update')) {
    // cf 1.0.0-beta.32: the rule id is positional, the ruleset is --ruleset-id (checked on the Mac).
    const rule = state.ruleset?.rules.find((r) => r.id === words[3]);
    if (opt('--ruleset-id') !== state.ruleset?.id || !rule) process.exit(1);
    Object.assign(rule, JSON.parse(opt('--body')));
    save();
    out(state.ruleset);
  } else if (is('rulesets', 'phases') || is('rulesets', 'rules', 'edit')) {
    // Not cf commands (an earlier version of bootstrap called them): refused, as the real cf does.
    process.stderr.write(`unknown command: cf ${words.join(' ')}\n`);
    process.exit(1);
  } else process.exit(2);
} else if (cli === 'pass-cli') {
  // Proton Pass CLI 2.7.0. `folder list --output json` prints a bare array of
  // {id, share_id, parent_folder_id (null at the root), content: {name}}, checked on the Mac. Item shapes are still
  // assumed. Every call names the vault the run was given (PASS_VAULT_NAME).
  if (opt('--vault-name') !== (knobs.FAKE_PASS_VAULT ?? 'Test Vault')) process.exit(4);
  if (args.includes('--password')) process.exit(5);
  if (is('folder', 'list')) out(state.pass.folders);
  else if (is('folder', 'create')) {
    // Bootstrap never makes folders: the operator makes the client's folder and pastes its id into site.json.
    process.stderr.write('fake pass-cli: folder create must never be called\n');
    process.exit(9);
  } else if (is('item', 'list')) {
    // item list has no --folder-id flag; it lists the vault.
    if (args.includes('--folder-id')) process.exit(2);
    // pass-cli 2.7.0 prints {folders, items} (captured on the Mac). FAKE_PASS_ITEMS_SHAPE=bad: the list under another key;
    // =array: a bare array, as an earlier guess had it. Items hold passwords.
    const shape = knobs.FAKE_PASS_ITEMS_SHAPE;
    out(
      shape === 'bad'
        ? { folders: [], results: state.pass.items }
        : shape === 'array'
          ? state.pass.items
          : { folders: [], items: state.pass.items }
    );
  } else if (is('item', 'create', 'login')) {
    if (opt('--from-template') !== '-') process.exit(3);
    const item = JSON.parse(stdin);
    if (knobs.FAKE_PASS_FAIL === '1') {
      // A refusal that also prints on stdout, where a real CLI's output can hold a secret: an error must not repeat it.
      process.stdout.write('SECRET-STDOUT-OF-A-FAILED-PASS-CALL\n');
      process.exit(6);
    }
    state.pass.items.push({
      id: `item-${state.pass.items.length + 1}`,
      folder_id: opt('--folder-id'),
      item_type: 'login',
      ...item,
    });
    save();
    out({ id: 'item-new' });
  } else process.exit(2);
} else if (cli === 'gh') {
  if (args[0] === 'api') {
    // Environments and their deployment branch policies; any other API call answers nothing.
    const route = (args.find((a) => a.startsWith('repos/')) ?? '').split('?')[0];
    // GitHub environment names are case-insensitive: the name as stored is the one a request resolves to.
    const rawEnv = /\/environments\/([^/]+)/.exec(route)?.[1];
    const env =
      rawEnv && (Object.keys(state.environments ?? {}).find((k) => k.toLowerCase() === rawEnv.toLowerCase()) ?? rawEnv);
    const method = args.includes('-X') ? opt('-X') : 'GET';
    if (route.endsWith('/environments') && method === 'GET') {
      const names = Object.keys(state.environments ?? {});
      const page =
        knobs.FAKE_GH_ENVS_SHAPE === 'bad'
          ? { total_count: names.length }
          : knobs.FAKE_GH_ENVS_SHAPE === 'noname'
            ? { total_count: names.length, environments: [{}] }
            : { total_count: names.length, environments: names.map((name) => ({ name })) };
      out(args.includes('--slurp') ? [page] : page);
      process.exit(0);
    }
    const policy = /\/deployment-branch-policies\/(\d+)$/.exec(route)?.[1];
    if (env && policy && method === 'DELETE') {
      state.environments[env] = state.environments[env].filter((p) => String(p.id) !== policy);
      save();
    } else if (env && route.endsWith('/deployment-branch-policies')) {
      state.environments ??= {};
      if (!(env in state.environments)) process.exit(1); // 404: no such environment
      if (method === 'GET') {
        // FAKE_GH_POLICIES_FAIL: the read fails, as a network or permission error would.
        if (knobs.FAKE_GH_POLICIES_FAIL === '1') {
          process.stderr.write('fake gh: HTTP 502\n');
          process.exit(1);
        }
        // Pages of two, as GitHub pages them (30 by default); --paginate --slurp prints every page in one array.
        const all = state.environments[env];
        const pages = [];
        for (let i = 0; i < all.length || i === 0; i += 2) pages.push({ branch_policies: all.slice(i, i + 2) });
        // FAKE_GH_POLICIES_SHAPE=bad: a page whose policies are an object, not a list (gh's output changed shape).
        if (knobs.FAKE_GH_POLICIES_SHAPE === 'bad') pages[0] = { branch_policies: { SECRET_VALUE: 'x' } };
        out(args.includes('--paginate') && args.includes('--slurp') ? pages : pages[0]);
      } else {
        const field = (name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
        state.policyIds = (state.policyIds ?? 0) + 1;
        state.environments[env].push({ id: state.policyIds, name: field('name'), type: field('type') });
        save();
      }
    } else if (env && method === 'PUT') {
      const body = JSON.parse(readFileSync(opt('--input'), 'utf8'));
      if (body.deployment_branch_policy?.custom_branch_policies !== true) process.exit(3);
      state.environments ??= {};
      state.environments[env] ??= [];
      save();
    }
    process.exit(0);
  }
  const env =
    opt('--env') &&
    (Object.keys(state.secrets ?? {}).find((k) => k.toLowerCase() === opt('--env').toLowerCase()) ?? opt('--env'));
  if (args[0] === 'secret' && args[1] === 'list')
    out(knobs.FAKE_GH_SECRETS_SHAPE === 'noname' ? [{}] : (state.secrets[env] ?? []).map((name) => ({ name })));
  else if (args[0] === 'secret' && args[1] === 'delete') {
    state.secrets[env] = (state.secrets[env] ?? []).filter((name) => name !== args[2]);
    save();
  } else if (args[0] === 'secret' && args[1] === 'set') {
    // FAKE_GH_FAIL_SET: refuse to store this secret, as gh does when GitHub is unreachable.
    if (knobs.FAKE_GH_FAIL_SET === args[2]) {
      process.stderr.write(`fake gh: could not set ${args[2]}\n`);
      process.exit(7);
    }
    (state.secrets[env] ??= []).push(args[2]);
    save();
  } else if (args[0] === 'variable' && args[1] === 'set') process.exit(0);
  else if (args[0] === 'variable' && args[1] === 'get') {
    // gh prints the value alone; an unknown variable is an error.
    const value = state.vars?.[args[2]];
    if (value === undefined) {
      process.stderr.write(`variable ${args[2]} was not found\n`);
      process.exit(1);
    }
    out(`${value}\n`);
  } else process.exit(2);
}
