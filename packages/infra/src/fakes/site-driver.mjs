// The tests' way to run `pebble-infra site ...` with the two test-only inputs the CLI itself does not read: the Vercel API
// origin and the lock directory. It calls the compiled `siteMain` (the code bin.js calls) from a scratch build.
//   node site-driver.mjs <built dir> <site args...>   env: TEST_VERCEL_API_URL, TEST_LOCK_DIR
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [built, ...args] = process.argv.slice(2);
const { siteMain } = await import(pathToFileURL(path.join(built, 'site-bootstrap.js')).href);
process.exitCode = await siteMain(
  args,
  {
    env: process.env,
    cwd: process.cwd(),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
  { vercelApiUrl: process.env.TEST_VERCEL_API_URL, lockDir: process.env.TEST_LOCK_DIR }
);
