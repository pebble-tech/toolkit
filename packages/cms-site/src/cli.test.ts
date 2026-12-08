import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { type Io, runCli } from './cli.js';
import { copyFixture, editJson, remove } from './fixture.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(remove));

async function run(cwd: string, ...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const io: Io = { cwd, stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) };
  const status = await runCli(argv, io, undefined);
  return { status, stdout, stderr };
}

describe('containment', () => {
  it('runs in the current directory, the way a site runs it', async () => {
    const root = copyFixture('cli-');
    roots.push(root);
    expect(await run(root, 'containment')).toEqual({
      status: 0,
      stdout: 'containment: ok (pnpm-lock.yaml closure, 4 manifests)\n',
      stderr: '',
    });
  });

  it('takes the root as an argument, and never looks at this package', async () => {
    const root = copyFixture('cli-');
    roots.push(root);
    editJson(root, 'apps/marketing/package.json', (p) => (p.dependencies['@pebbletech/cms'] = '0.5.2'));
    const result = await run(tmpdir(), 'containment', root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('apps/marketing/package.json: dependencies.@pebbletech/cms (restricted package)');
  });

  it('refuses a root that does not exist, and an unknown option', async () => {
    await expect(run(tmpdir(), 'containment', '/nonexistent-site-root')).rejects.toThrow('does not exist');
    await expect(run(tmpdir(), 'containment', '--frobnicate')).rejects.toThrow('unknown option');
  });
});

describe('usage', () => {
  it('prints the commands for help, and fails an unknown command', async () => {
    expect(await run(tmpdir(), '--help')).toMatchObject({ status: 0, stderr: expect.stringContaining('tests-guard') });
    expect(await run(tmpdir(), 'nope')).toMatchObject({ status: 2 });
  });

  it('wants a dialect for migrations, never guessing one', async () => {
    await expect(run(tmpdir(), 'migrations', 'abc')).rejects.toThrow('--dialect payload-up|drizzle-sql is required');
    await expect(run(tmpdir(), 'migrations', '--dialect', 'sql', 'abc')).rejects.toThrow('--dialect');
    await expect(run(tmpdir(), 'migrations', '--dialect', 'drizzle-sql', 'abc')).rejects.toThrow('--dir is required');
  });
});

// The shell guards run against a real git history, in a repository the case builds.
function repo(): { dir: string; write(file: string, text: string): void; commit(message: string): string } {
  const dir = mkdtempSync(join(tmpdir(), 'guard-repo-'));
  roots.push(dir);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', 'main');
  return {
    dir,
    write(file, text) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    },
    commit(message) {
      git('add', '-A');
      git('commit', '-q', '-m', message);
      return git('rev-parse', 'HEAD');
    },
  };
}

describe('tests-guard', () => {
  const test = (n: number) => `${'expect(1).toBe(1);\n'.repeat(n)}`;

  it('passes a change that keeps its assertions, and fails one that drops them', async () => {
    const r = repo();
    r.write('src/a.test.ts', test(3));
    const base = r.commit('base');
    r.write('src/a.test.ts', test(4));
    r.commit('more');
    expect(await run(r.dir, 'tests-guard', base)).toMatchObject({ status: 0, stdout: 'tests-guard: ok\n' });
    r.write('src/a.test.ts', test(2));
    r.commit('fewer');
    const result = await run(r.dir, 'tests-guard', base);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('src/a.test.ts has fewer assertions (3 -> 2)');
  });

  it('fails when the base is not in the clone, as a shallow clone would leave it', async () => {
    const r = repo();
    r.write('src/a.test.ts', test(1));
    r.commit('base');
    const result = await run(r.dir, 'tests-guard', '0'.repeat(40));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('is not available in this clone');
  });

  it('fails a test renamed to a name the runner does not collect, and a deleted one', async () => {
    const r = repo();
    r.write('src/a.test.ts', test(2));
    r.write('src/b.test.ts', test(2));
    const base = r.commit('base');
    renameSync(join(r.dir, 'src/a.test.ts'), join(r.dir, 'src/a.check.ts'));
    r.commit('rename');
    const renamed = await run(r.dir, 'tests-guard', base);
    expect(renamed.status).toBe(1);
    rmSync(join(r.dir, 'src/b.test.ts'));
    r.commit('delete');
    expect((await run(r.dir, 'tests-guard', base)).stdout).toContain(
      'test files deleted without the tests-reduced label'
    );
  });

  it('is skipped by the tests-reduced label, and works from a subfolder', async () => {
    const r = repo();
    r.write('src/a.test.ts', test(3));
    const base = r.commit('base');
    r.write('src/a.test.ts', test(1));
    r.commit('fewer');
    expect((await run(r.dir, 'tests-guard', base, 'tests-reduced')).stdout).toContain('label tests-reduced present');
    expect((await run(join(r.dir, 'src'), 'tests-guard', base)).status).toBe(1);
  });
});

describe('migrations', () => {
  const DROP = 'ALTER TABLE "cms"."pages" DROP COLUMN "old";';
  const payloadUp = (sql: string) =>
    `export async function up({ db }) {\n  await db.execute(sql\`\n${sql}\n\`);\n}\nexport async function down({ db }) {\n  await db.execute(sql\`DROP TABLE "x";\`);\n}\n`;

  it('payload-up reads up() only: a drop there fails, a drop in down() does not', async () => {
    const r = repo();
    r.write('apps/cms/src/migrations/index.ts', '');
    const base = r.commit('base');
    r.write('apps/cms/src/migrations/20260101_a.ts', payloadUp('ALTER TABLE "cms"."pages" ADD COLUMN "n" text;'));
    r.commit('additive');
    expect(await run(r.dir, 'migrations', '--dialect', 'payload-up', base)).toMatchObject({
      status: 0,
      stdout: 'migrations-check: ok\n',
    });
    r.write('apps/cms/src/migrations/20260102_b.ts', payloadUp(DROP));
    r.commit('destructive');
    const result = await run(r.dir, 'migrations', '--dialect', 'payload-up', base);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('apps/cms/src/migrations/20260102_b.ts changes what running code may still use');
  });

  it('payload-up accepts a contract line in up(), and does not read .sql files', async () => {
    const r = repo();
    r.write('apps/cms/src/migrations/index.ts', '');
    const base = r.commit('base');
    r.write(
      'apps/cms/src/migrations/20260102_b.ts',
      payloadUp(`  -- contract: release 12 stopped reading it\n${DROP}`)
    );
    r.write('apps/cms/src/migrations/0001_c.sql', DROP);
    r.commit('contract');
    expect((await run(r.dir, 'migrations', '--dialect', 'payload-up', base)).status).toBe(0);
  });

  it('drizzle-sql reads the whole .sql file, and does not read the TypeScript of the other dialect', async () => {
    const r = repo();
    r.write('db/migrations/0000_init.sql', 'CREATE TABLE "a" ("id" serial);');
    const base = r.commit('base');
    r.write('db/migrations/0001_drop.sql', DROP);
    r.write('db/migrations/0002_ts.ts', payloadUp(DROP));
    r.commit('drop');
    const result = await run(r.dir, 'migrations', '--dialect', 'drizzle-sql', '--dir', 'db/migrations', base);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('db/migrations/0001_drop.sql changes what running code may still use');
    expect(result.stdout).not.toContain('0002_ts.ts');
    r.write('db/migrations/0001_drop.sql', `-- contract: release 3 stopped reading it\n${DROP}`);
    r.commit('contract');
    expect((await run(r.dir, 'migrations', '--dialect', 'drizzle-sql', '--dir', 'db/migrations', base)).status).toBe(0);
  });

  it('fails when the base is not in the clone', async () => {
    const r = repo();
    r.write('apps/cms/src/migrations/index.ts', '');
    r.commit('base');
    const result = await run(r.dir, 'migrations', '--dialect', 'payload-up', '0'.repeat(40));
    expect(result.status).not.toBe(0);
  });
});

describe('cms-migrations', () => {
  it('needs PG_ADMIN_URL', async () => {
    const r = repo();
    r.write('README.md', 'x');
    r.commit('base');
    const previous = process.env.PG_ADMIN_URL;
    delete process.env.PG_ADMIN_URL;
    try {
      const result = await run(r.dir, 'cms-migrations');
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('PG_ADMIN_URL');
    } finally {
      if (previous !== undefined) process.env.PG_ADMIN_URL = previous;
    }
  });

  // Runs the whole script with stand-ins for psql, pnpm (so Payload) and openssl, on a PATH that holds the tools the
  // script needs and no `timeout`, as a stock macOS has none.
  async function withStubs<T>(body: (bin: string) => Promise<T>): Promise<T> {
    const bin = mkdtempSync(join(tmpdir(), 'guard-bin-'));
    roots.push(bin);
    for (const tool of [
      'bash',
      'git',
      'node',
      'mktemp',
      'find',
      'wc',
      'cp',
      'mkdir',
      'cat',
      'sed',
      'grep',
      'tar',
      'rm',
      'rmdir',
      'dirname',
      'tr',
    ]) {
      const found = execFileSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
      symlinkSync(found, join(bin, tool));
    }
    for (const stub of ['psql', 'pnpm']) writeFileSync(join(bin, stub), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'openssl'), '#!/bin/sh\necho abcdef\n', { mode: 0o755 });
    const saved = { PATH: process.env.PATH, PG_ADMIN_URL: process.env.PG_ADMIN_URL };
    process.env.PATH = bin + delimiter;
    process.env.PG_ADMIN_URL = 'postgresql://u:p@localhost:5432/postgres';
    try {
      return await body(bin);
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.PG_ADMIN_URL === undefined) delete process.env.PG_ADMIN_URL;
      else process.env.PG_ADMIN_URL = saved.PG_ADMIN_URL;
    }
  }

  it('passes for a CMS with no migrations folder yet, without GNU timeout, and leaves no scratch directory', async () => {
    const r = repo();
    r.write('apps/cms/package.json', '{}');
    r.commit('base');
    const result = await withStubs(() => run(r.dir, 'cms-migrations'));
    expect(result).toMatchObject({ status: 0, stdout: expect.stringContaining('cms-migrations: ok') });
    expect(existsSync(join(r.dir, 'apps/cms/.migration-check'))).toBe(false);
  });

  it('removes its scratch directory when the run fails', async () => {
    const r = repo();
    r.write('apps/cms/src/migrations/index.ts', '');
    r.commit('base');
    const result = await withStubs(() => run(r.dir, 'cms-migrations', '0'.repeat(40)));
    expect(result.status).toBe(1);
    expect(existsSync(join(r.dir, 'apps/cms/.migration-check'))).toBe(false);
  });

  // `apps/cms/` made the script look up `apps/cms//src/migrations` in main, find nothing, and skip main's migrations.
  it.each(['apps/cms/', './apps/cms', 'apps/cms//'])(
    "applies main's migrations when the CMS app is named %s",
    async (cmsDir) => {
      const r = repo();
      r.write('apps/cms/src/migrations/index.ts', '');
      const base = r.commit('base');
      r.write('README.md', 'x');
      r.commit('next');
      const script = fileURLToPath(new URL('../scripts/cms-migrations.sh', import.meta.url));
      const result = await withStubs(async () =>
        spawnSync('bash', [script, base], {
          cwd: r.dir,
          encoding: 'utf8',
          env: { ...process.env, GUARD_CMS_DIR: cmsDir },
        })
      );
      expect(result.stdout).toContain("applying main's migrations");
      expect(result.status).toBe(0);
    }
  );
});
