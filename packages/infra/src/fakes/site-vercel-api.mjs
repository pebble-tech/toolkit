#!/usr/bin/env node
// A stand-in for Vercel's REST API at the network boundary, with the response shapes the real one gives:
// GET /v9/projects/<idOrName>/domains -> {domains: [{name, verified, verification: [{type, domain, value, reason}]}],
// pagination}, and POST /v9/projects/<idOrName>/domains/<domain>/verify -> the domain when its TXT record is in DNS,
// else 400 {error: {code, message}}. Projects come from FAKE_VERCEL_STATE; whether a TXT record is in DNS is read from the
// fake cf's state (FAKE_STATE). Each request is appended to FAKE_VERCEL_LOG with whether it carried the expected token,
// never the token itself. Prints the port it listens on.
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const vercel = read(process.env.FAKE_VERCEL_STATE);
  const auth = req.headers.authorization === `Bearer ${process.env.FAKE_VERCEL_TOKEN}`;
  appendFileSync(
    process.env.FAKE_VERCEL_LOG,
    `${JSON.stringify({ method: req.method, path: url.pathname, teamId: url.searchParams.get('teamId'), auth })}\n`
  );
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (!auth) return send(403, { error: { code: 'forbidden', message: 'Not authorized' } });
  if (vercel.fail)
    return send(500, { error: { code: 'internal_server_error', message: 'An unexpected error occurred' } });
  const list = /^\/v9\/projects\/([^/]+)\/domains$/.exec(url.pathname);
  const verify = /^\/v9\/projects\/([^/]+)\/domains\/([^/]+)\/verify$/.exec(url.pathname);
  if (req.method === 'GET' && list) {
    const domains = vercel.projects[list[1]];
    if (!domains) return send(404, { error: { code: 'not_found', message: 'Project not found' } });
    // Pages of two, as Vercel pages them (20 by default): `until` asks for the page pagination.next named.
    const start = Number(url.searchParams.get('until') ?? 0);
    const page = domains.slice(start, start + 2);
    const next = start + 2 < domains.length ? start + 2 : null;
    return send(200, { domains: page, pagination: { count: page.length, next, prev: start > 0 ? start - 2 : null } });
  }
  if (req.method === 'POST' && verify) {
    if (vercel.verifyFail === 429) {
      return send(429, { error: { code: 'rate_limited', message: 'Rate limit exceeded' } });
    }
    if (vercel.verifyFail) {
      return send(500, { error: { code: 'internal_server_error', message: 'An unexpected error occurred' } });
    }
    const domain = (vercel.projects[verify[1]] ?? []).find((d) => d.name === verify[2]);
    if (!domain) return send(404, { error: { code: 'not_found', message: 'Domain not found' } });
    const dns = read(process.env.FAKE_STATE).dns;
    const txt = (domain.verification ?? []).filter((v) => v.type === 'TXT');
    // verifyNotYet: the record is in DNS but has not propagated to Vercel yet.
    if (
      !vercel.verifyNotYet &&
      txt.every((v) =>
        dns.some((r) => r.type === 'TXT' && r.name.toLowerCase() === v.domain.toLowerCase() && r.content === v.value)
      )
    ) {
      return send(200, { ...domain, verified: true, verification: [] });
    }
    return send(400, {
      error: {
        code: 'missing_txt_record',
        message: `Domain ${domain.name} is missing required TXT Record "${txt[0]?.value}"`,
      },
    });
  }
  return send(404, { error: { code: 'not_found', message: 'The requested path was not found' } });
});
server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\n`));
