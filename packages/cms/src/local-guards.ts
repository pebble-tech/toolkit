// Guards for a test run that creates and drops databases or signs in and uploads: it runs only against a Postgres
// server and a CMS on this machine, never staging or production.
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLocalHost(hostname: string): boolean {
  return LOCAL_HOSTS.has(hostname);
}

/** Throws unless the URL points at this machine. `label` names it in the message; the value is never echoed. */
export function requireLocalUrl(label: string, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} is not a URL`);
  }
  // The URL goes on to clients with their own parsers (curl, a script, an HTTP library), which may not read the host
  // where `new URL` does: it turns `\` into `/`, drops tabs and newlines, decodes `%6c` in a host, and takes the host
  // after the last `@`. Take only a URL whose written host is the one `new URL` found, with no `@`, `\` or whitespace.
  const written = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i.exec(value)?.[1];
  if (
    written === undefined ||
    /[@\\\s\p{Cc}]/u.test(value) ||
    written.replace(/:\d*$/, '').toLowerCase() !== url.hostname
  ) {
    throw new Error(`${label} must be a plain URL on this machine: no user, password, @, backslash or space in it`);
  }
  if (!isLocalHost(url.hostname)) {
    throw new Error(`${label} must be on this machine (127.0.0.1 or localhost), not ${url.hostname}`);
  }
  return url;
}

// What libpq lets a connection string say besides the host, and which of it is harmless here. Anything else is refused:
// `host`, `hostaddr`, `service` and `options` can point the connection somewhere other than the URL's own host.
const HARMLESS_PARAMETERS = new Set(['sslmode', 'connect_timeout', 'application_name', 'port']);
const LOCAL_SOCKET_FOLDERS = ['/var/run/postgresql', '/tmp'];

// The message never carries the URL: it may hold a password, in the user part or as a `password=` parameter.
const refuse = (_adminUrl: string, why: string): never => {
  throw new Error(
    `The database URL must name a Postgres server on this machine (${why}): a test run creates and drops databases.`
  );
};

function isLocalSocketFolder(folder: string): boolean {
  // libpq splits a host on commas, so a folder name carrying one is a list that can end at a remote server.
  if (folder.includes(',') || folder.split('/').includes('..')) return false;
  return LOCAL_SOCKET_FOLDERS.some((root) => folder === root || folder.startsWith(`${root}/`));
}

/** Whether a decoded host (a name, an address, or a socket folder) is this machine. Empty is the local socket. */
function isLocalPostgresHost(host: string): boolean {
  if (host === '') return true;
  if (host.startsWith('/')) return isLocalSocketFolder(host);
  return isLocalHost(host);
}

/**
 * Throws unless the connection string reaches a Postgres server on this machine. It reads the string itself, strictly,
 * because libpq lets `host`, `hostaddr` or `service` in the query, a list of hosts, or an environment variable take the
 * place of the URL's host: only a `postgresql://` URL with exactly one host, that host a local socket folder
 * (`/var/run/postgresql` or `/tmp`) or localhost, 127.0.0.1 or ::1, and only harmless parameters, is taken.
 */
export function requireLocalDatabaseServer(
  adminUrl: string,
  env: Record<string, string | undefined> = process.env
): void {
  // libpq reads a literal `#` as part of the URL, not as a fragment, so `#x?host=remote` would still set a host. Refuse
  // it outright: a database name or password with a `#` is written `%23`.
  if (adminUrl.includes('#')) return refuse(adminUrl, 'a literal # in it');
  const match = /^postgres(?:ql)?:\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#.*)?$/.exec(adminUrl);
  if (!match) return refuse(adminUrl, 'not a postgresql:// URL');
  const authority = match[1] ?? '';
  const path = match[2] ?? '';
  const query = match[3] ?? '';
  // libpq ends the user part at the first `@` before any `/`, and does not stop at `?`: it reads
  // `localhost?port=1@remote/db` as the user `localhost?port=1` at the host `remote`, where this parser would see the
  // host localhost. So an `@` is taken only once and only before the path and the query, where the two agree; a real
  // `@` in a user, password, name or value is written `%40`.
  if (path.includes('@') || query.includes('@') || authority.indexOf('@') !== authority.lastIndexOf('@')) {
    return refuse(adminUrl, 'a literal @ outside the user and password');
  }
  const hostList = authority.slice(authority.indexOf('@') + 1);
  if (hostList.includes(',')) return refuse(adminUrl, 'more than one host');
  // `host`, `host:port`, `[::1]` or `[::1]:5432`; a percent-encoded host is a socket folder.
  const hostMatch = /^(?:\[([^\]]*)\]|([^:]*))(?::\d*)?$/.exec(hostList);
  if (!hostMatch) return refuse(adminUrl, 'a host it cannot read');
  let host: string;
  try {
    host = decodeURIComponent(hostMatch[1] ?? hostMatch[2] ?? '');
  } catch {
    return refuse(adminUrl, 'a host it cannot read');
  }
  if (!isLocalPostgresHost(host)) return refuse(adminUrl, `host ${host}`);
  // libpq decodes each key before it reads it, so `%68ost` is `host`: count keys only once decoded.
  const keys: string[] = [];
  for (const pair of query === '' ? [] : query.split('&')) {
    const [rawKey = '', rawValue = ''] = pair.split('=');
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey);
      value = decodeURIComponent(rawValue);
    } catch {
      return refuse(adminUrl, 'a parameter it cannot read');
    }
    keys.push(key);
    // A socket folder given as `host=` is fine when the URL has no host of its own, and only then.
    if (key === 'host' && hostList === '' && value.startsWith('/') && isLocalSocketFolder(value)) continue;
    if (!HARMLESS_PARAMETERS.has(key)) return refuse(adminUrl, `parameter ${key}`);
  }
  const hostParameters = keys.filter((key) => key === 'host').length;
  if (hostParameters > 1) return refuse(adminUrl, 'more than one host parameter');
  // Variables libpq reads whatever the URL says: an address or a service file can point it elsewhere. PGHOST fills in
  // only a URL that names no host.
  for (const name of ['PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE'] as const) {
    const value = env[name];
    if (value && !(name === 'PGHOSTADDR' && isLocalHost(value))) return refuse(adminUrl, `${name} is set`);
  }
  if (hostList === '' && hostParameters === 0 && env.PGHOST && !isLocalPostgresHost(env.PGHOST)) {
    return refuse(adminUrl, 'PGHOST is set');
  }
}
