// Preloaded with `node --import`: replaces fetch with a recorder (no network), so a test can see where a request would go.
// FETCH_LOG is the file the URLs are appended to.
import { appendFileSync } from 'node:fs';

globalThis.fetch = async (url) => {
  appendFileSync(process.env.FETCH_LOG, `${String(url)}\n`);
  return new Response(JSON.stringify({ error: { code: 'recorded' } }), { status: 500 });
};
