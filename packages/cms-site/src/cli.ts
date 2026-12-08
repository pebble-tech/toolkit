// `pebble-site-guard`: the repository guards every Pebble client site runs, against the CONSUMER's workspace (the
// current directory, or the root named by an argument), never this package's own folder.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULT_CMS_DIR, checkContainment, normalizeCmsDir } from './containment.js';
import { checkOutput, type ParseAst } from './output.js';

export const USAGE = `pebble-site-guard <command>, run in the site's repository (or give the root)

  containment [root] [--cms-dir apps/cms]
      pnpm-lock.yaml closure and every package.json outside the CMS app: no next, payload, @payloadcms/* or
      @pebbletech/cms, no path into the CMS app, nothing that is not from the registry.
  output [dir]
      A Vite build's output (default .vercel/output): no node_modules/{next,payload,@payloadcms}, no load of them.
      Needs vite installed where the command runs (it parses with Vite's parseAst).
  migrations --dialect payload-up|drizzle-sql [--dir <migrations folder>] <base-sha>
      Expand and contract: a migration a PR adds or changes must not drop or tighten what the running release uses.
      payload-up reads the up() of Payload's TypeScript migrations (default dir apps/cms/src/migrations);
      drizzle-sql reads drizzle-kit's .sql files (--dir required). The dialect is never guessed.
  cms-migrations [--cms-dir apps/cms] [base-sha]
      The CMS's collections and migrations agree, on a throwaway database (PG_ADMIN_URL, psql, pnpm, openssl).
  tests-guard <base-sha> [label...]
      No test file deleted and no drop in assertions, unless the label tests-reduced is given.
`;

export interface Io {
  cwd: string;
  stdout(text: string): void;
  stderr(text: string): void;
}

const SCRIPTS = new URL('../scripts/', import.meta.url);

function takeFlag(args: string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  if (at === -1) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
  args.splice(at, 2);
  return value;
}

function noMoreFlags(args: string[]): void {
  const flag = args.find((a) => a.startsWith('--'));
  if (flag) throw new Error(`unknown option ${flag}`);
}

function runScript(script: string, args: string[], env: Record<string, string>, io: Io): number {
  const result = spawnSync('bash', [fileURLToPath(new URL(script, SCRIPTS)), ...args], {
    cwd: io.cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  io.stdout(result.stdout);
  io.stderr(result.stderr);
  return result.status ?? 1;
}

/** Vite's `parseAst` from the consumer's own install, so this package needs no Vite of its own. */
async function consumerParseAst(cwd: string): Promise<ParseAst> {
  let path: string;
  try {
    path = createRequire(join(cwd, 'package.json')).resolve('vite');
  } catch {
    throw new Error('output: vite is not installed here; run this where the site installed it');
  }
  return ((await import(pathToFileURL(path).href)) as { parseAst: ParseAst }).parseAst;
}

/** Runs one command and returns its exit status. Usage errors throw. */
export async function runCli(argv: string[], io: Io, parseAst?: ParseAst): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case 'containment': {
      const cmsDir = takeFlag(args, '--cms-dir') ?? DEFAULT_CMS_DIR;
      noMoreFlags(args);
      const root = resolve(io.cwd, args[0] ?? '.');
      if (!existsSync(root)) throw new Error(`containment: ${root} does not exist`);
      const { failures, manifests } = checkContainment(root, { cmsDir });
      if (failures.length > 0) {
        io.stderr(
          `containment: Next.js, Payload and @pebbletech/cms belong to ${cmsDir} only. Refused:\n` +
            failures.map((f) => `  ${f}\n`).join('')
        );
        return 1;
      }
      io.stdout(`containment: ok (pnpm-lock.yaml closure, ${manifests} manifests)\n`);
      return 0;
    }
    case 'output': {
      noMoreFlags(args);
      const out = resolve(io.cwd, args[0] ?? '.vercel/output');
      const failures = checkOutput(out, parseAst ?? (await consumerParseAst(io.cwd)));
      if (failures.length > 0) {
        io.stderr(`check-output: Next.js and Payload live only in the CMS app. Refused:\n  ${failures.join('\n  ')}\n`);
        return 1;
      }
      io.stdout(`check-output: ok (${out})\n`);
      return 0;
    }
    case 'migrations': {
      const dialect = takeFlag(args, '--dialect');
      const dir = takeFlag(args, '--dir');
      noMoreFlags(args);
      if (dialect !== 'payload-up' && dialect !== 'drizzle-sql') {
        throw new Error('migrations: --dialect payload-up|drizzle-sql is required');
      }
      const folder = dir ?? (dialect === 'payload-up' ? `${DEFAULT_CMS_DIR}/src/migrations` : undefined);
      if (!folder) throw new Error('migrations: --dir is required for drizzle-sql');
      if (args.length !== 1) throw new Error('migrations: exactly one <base-sha>');
      return runScript('migrations.sh', args, { GUARD_DIALECT: dialect, GUARD_MIGRATIONS_DIR: folder }, io);
    }
    case 'cms-migrations': {
      const cmsDir = takeFlag(args, '--cms-dir') ?? DEFAULT_CMS_DIR;
      noMoreFlags(args);
      return runScript('cms-migrations.sh', args.slice(0, 1), { GUARD_CMS_DIR: normalizeCmsDir(cmsDir) }, io);
    }
    case 'tests-guard': {
      noMoreFlags(args);
      if (args.length === 0) throw new Error('tests-guard: <base-sha> is required');
      return runScript('tests-guard.sh', args, {}, io);
    }
    default:
      io.stderr(USAGE);
      return command === undefined || command === '--help' || command === 'help' ? 0 : 2;
  }
}
