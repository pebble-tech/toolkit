import { expect, test } from 'vitest';

import { createLevelSplitDestination } from './logger.js';

function setup() {
  const out: string[] = [];
  const err: string[] = [];
  const destination = createLevelSplitDestination(
    { write: (line) => out.push(line) },
    { write: (line) => err.push(line) }
  );
  return { out, err, destination };
}

// pino writes one JSON line per call, `level` numeric and the newline included.
const line = (level: number, msg: string) => `${JSON.stringify({ level, time: 1, msg })}\n`;

test('error and fatal lines go to stderr only', () => {
  const { out, err, destination } = setup();
  destination.write(line(50, 'boom'));
  destination.write(line(60, 'dead'));
  expect(err).toEqual([line(50, 'boom'), line(60, 'dead')]);
  expect(out).toEqual([]);
});

test('info, warn and debug lines go to stdout only', () => {
  const { out, err, destination } = setup();
  for (const level of [20, 30, 40]) destination.write(line(level, 'hello'));
  expect(out).toHaveLength(3);
  expect(err).toEqual([]);
});

test('a line that is not JSON, or has no numeric level, goes to stdout unchanged', () => {
  const { out, err, destination } = setup();
  destination.write('plain text\n');
  destination.write('{"level":"error"}\n');
  destination.write('null\n');
  expect(out).toEqual(['plain text\n', '{"level":"error"}\n', 'null\n']);
  expect(err).toEqual([]);
});
