/** A Payload REST route handler, such as `REST_POST(config)` from `@payloadcms/next/routes`. */
export type RestHandler = (request: Request, context: { params: Promise<{ slug: string[] }> }) => Promise<Response>;

export interface RestClientOptions {
  /** The handlers the test needs: `REST_GET(config)`, `REST_POST(config)`, `REST_PATCH(config)`, `REST_DELETE(config)`. */
  handlers: { GET?: RestHandler; POST?: RestHandler; PATCH?: RestHandler; DELETE?: RestHandler };
  /** The origin the requests carry. Default `http://cms.test`. */
  origin?: string;
}

type Headers = Record<string, string>;

/**
 * The CMS's REST API the way a browser or the site calls it: Payload's own Next route handlers, given a `Request`. It
 * takes the handlers as arguments, so it imports neither Payload nor a site's `@payload-config`.
 */
export function createRestClient({ handlers, origin = 'http://cms.test' }: RestClientOptions) {
  const run = (method: keyof RestClientOptions['handlers'], path: string, init: RequestInit) => {
    const handler = handlers[method];
    if (!handler) throw new Error(`createRestClient was given no ${method} handler`);
    const slug = path
      .split('?')[0]!
      .replace(/^\/api\//, '')
      .split('/')
      // Next hands a route its params decoded, and Payload encodes each segment itself before routing.
      .map(decodeURIComponent);
    return handler(new Request(`${origin}${path}`, { method, ...init }), { params: Promise.resolve({ slug }) });
  };
  const json = (body: unknown, headers: Headers): RequestInit => ({
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const client = {
    get: (path: string, headers: Headers = {}) => run('GET', path, { headers }),
    post: (path: string, body: unknown, headers: Headers = {}) => run('POST', path, json(body, headers)),
    patch: (path: string, body: unknown, headers: Headers = {}) => run('PATCH', path, json(body, headers)),
    delete: (path: string, headers: Headers = {}) => run('DELETE', path, { headers }),
    /** A multipart create, such as an upload: `file` plus the other fields as `_payload`. */
    postForm: (path: string, form: FormData, headers: Headers = {}) => run('POST', path, { headers, body: form }),
    /** A person's session, the way the admin signs in. Returns the `authorization` header for later calls. */
    async signIn(email: string, password: string): Promise<Headers> {
      const res = await client.post('/api/users/login', { email, password });
      const { token } = (await res.json()) as { token?: string };
      if (!token) throw new Error(`sign-in failed for ${email}: ${res.status}`);
      return { authorization: `JWT ${token}` };
    },
  };
  return client;
}
