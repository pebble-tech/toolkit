#!/usr/bin/env node
import { runCli } from '../dist/cli.js';

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    cwd: process.cwd(),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
} catch (error) {
  process.stderr.write(`pebble-site-guard: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
