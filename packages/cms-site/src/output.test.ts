import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAst } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';

import { remove, plant } from './fixture.js';
import { checkOutput } from './output.js';

// Built output as a bundler may leave it: the guard reads the files, so each case writes one.
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(remove));
function output(code: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'output-'));
  dirs.push(dir);
  plant(dir, 'server.mjs', code);
  return checkOutput(dir, parseAst);
}

describe('the output check refuses a load of a restricted package through', () => {
  it.each([
    [
      'createRequire under another name',
      "import { createRequire as cr } from 'node:module';\ncr(import.meta.url)('payload');",
    ],
    [
      'a destructured createRequire under another name',
      "const { createRequire: cr } = process.getBuiltinModule('module');\ncr(import.meta.url)('next/server');",
    ],
    [
      'createRequire by its own name',
      "import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)('payload');",
    ],
    ['a namespace import', "import * as m from 'node:module';\nm.createRequire(import.meta.url)('@payloadcms/next');"],
  ])('%s', (_, code) => {
    expect(output(code)).toHaveLength(1);
  });

  it('but not a curried call that happens to pass next', () => {
    expect(
      output(
        "import { createRequire as cr } from 'node:module';\nconst f = (a) => (b) => [a, b];\nf(1)('next');\ncr(import.meta.url)('left-pad');"
      )
    ).toEqual([]);
  });
});
