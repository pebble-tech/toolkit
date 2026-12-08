// Test helpers: a throwaway copy of the fixture site workspace (test-fixtures/workspace), which every hostile case
// plants its one way in to. The fixture is a pnpm workspace of its own, not part of this repository's.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURE = fileURLToPath(new URL('../test-fixtures/workspace/', import.meta.url));

export function copyFixture(prefix = 'site-guard-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cpSync(FIXTURE, root, { recursive: true });
  return root;
}

export function plant(root: string, file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

export function editJson(root: string, file: string, edit: (json: Record<string, any>) => void): void {
  const json = JSON.parse(readFileSync(join(root, file), 'utf8'));
  edit(json);
  writeFileSync(join(root, file), JSON.stringify(json, null, 2));
}

export function remove(root: string): void {
  rmSync(root, { recursive: true, force: true });
}
