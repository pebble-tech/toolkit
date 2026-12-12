import { createServer, request } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export const FAKE_R2_DEFAULT_PORT = 45391;
export const FAKE_R2_DEFAULT_BUCKET = 'test-bucket';

export interface FakeR2Options {
  /** Default: `FAKE_R2_PORT`, else 45391. `0` picks a free port; read it back with `fakeR2Port`. */
  port?: number;
  /** The bucket the path-style URLs name, `/<bucket>/<key>`. Default `test-bucket`. */
  bucket?: string;
}

const defaultPort = () => Number(process.env.FAKE_R2_PORT ?? FAKE_R2_DEFAULT_PORT);

/**
 * A stand-in for R2 at its boundary, for tests that upload a file through the CMS. It keeps each PUT in memory by its
 * path-style key (`/<bucket>/<key>`), answers a GET or HEAD of a kept object with 200 and anything else with S3's
 * 404, and forgets an object on DELETE. Point the CMS at it with `R2_ENDPOINT=http://127.0.0.1:<port>` (accepted
 * under `NODE_ENV=test`).
 *
 * Under `/__control/` it also answers what a test in another process needs (a Vitest global setup starts it, the test
 * worker asks): the kept keys and a switch that makes deletes fail. `fakeR2Client` wraps those calls.
 */
export function startFakeR2(options: FakeR2Options = {}): Promise<Server> {
  const bucket = options.bucket ?? FAKE_R2_DEFAULT_BUCKET;
  const objects = new Map<string, { body: Buffer; type: string }>();
  // Deletes that fail while switched on: every one (''), or only keys containing the text, such as a thumbnail's `-600x`.
  let failDeletes: string | undefined;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake-r2');
      // The raw request path: `new URL` would resolve `.` and `..`, which S3 and R2 keep as literal key text.
      const path = decodeURIComponent((req.url ?? '/').split(/[?#]/)[0]!);
      if (path.startsWith('/__control/')) {
        if (path === '/__control/keys') {
          const asked = url.searchParams.get('bucket') ?? bucket;
          const prefix = `/${asked}/${url.searchParams.get('prefix') ?? ''}`;
          const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(asked.length + 2));
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(keys.sort()));
          return;
        }
        if (path === '/__control/fail-deletes') {
          failDeletes = url.searchParams.get('on') === '1' ? (url.searchParams.get('only') ?? '') : undefined;
        }
        res.writeHead(204).end();
        return;
      }
      if (req.method === 'PUT') {
        // S3's conditional write: `If-None-Match: *` refuses to replace a key that is already there.
        if (req.headers['if-none-match'] === '*' && objects.has(path)) {
          res.writeHead(412, { 'content-type': 'application/xml' });
          res.end('<Error><Code>PreconditionFailed</Code></Error>');
          return;
        }
        objects.set(path, {
          body: Buffer.concat(chunks),
          type: req.headers['content-type'] ?? 'application/octet-stream',
        });
        res.writeHead(200, { etag: '"fake-etag"' });
        res.end();
        return;
      }
      if (req.method === 'DELETE') {
        if (failDeletes !== undefined && path.split('/').slice(2).join('/').includes(failDeletes)) {
          res.writeHead(500, { 'content-type': 'application/xml' });
          res.end('<Error><Code>InternalError</Code></Error>');
          return;
        }
        objects.delete(path);
        res.writeHead(204);
        res.end();
        return;
      }
      const object = objects.get(path);
      if ((req.method === 'GET' || req.method === 'HEAD') && object) {
        const { body, type } = object;
        res.writeHead(200, { 'content-length': body.length, 'content-type': type, etag: '"fake-etag"' });
        res.end(req.method === 'GET' ? body : undefined);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/xml' });
      res.end('<Error><Code>NoSuchKey</Code></Error>');
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? defaultPort(), '127.0.0.1', () => resolve(server));
  });
}

/** The port a fake R2 started with `startFakeR2` listens on. */
export function fakeR2Port(server: Server): number {
  return (server.address() as AddressInfo).port;
}

export interface FakeR2Client {
  /** Whether the fake R2 holds `key` (such as `stamps/stamp.png`) right now. */
  has(key: string): Promise<boolean>;
  /** The bytes the fake R2 holds for `key`, or null. */
  get(key: string): Promise<Buffer | null>;
  /** Every key held under `prefix` (such as `photos/`), sorted. */
  keys(prefix?: string): Promise<string[]>;
  /** While on, a DELETE answers 500 (every one, or only keys containing `only`): a delete cut short. */
  failDeletes(on: boolean, only?: string): Promise<void>;
}

// Node's http client sends the path as given. `fetch` resolves `.` and `..` first, which S3 and R2 keep as key text.
function send(port: number, method: string, path: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      // A response cut off mid-body ends with 'aborted' or a close that never saw 'end': reject, do not hang.
      res.on('error', reject);
      res.on('close', () => {
        if (!res.complete) reject(new Error('the fake R2 response was cut off'));
      });
    });
    req.on('error', reject);
    req.end();
  });
}

/** Asks a fake R2 over HTTP, so a test can query one a global setup started in another process. */
export function fakeR2Client(options: { port?: number; bucket?: string } = {}): FakeR2Client {
  const port = options.port ?? defaultPort();
  const bucket = options.bucket ?? FAKE_R2_DEFAULT_BUCKET;
  const objectPath = (key: string) => `/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
  return {
    async has(key) {
      return (await send(port, 'HEAD', objectPath(key))).status === 200;
    },
    async get(key) {
      const res = await send(port, 'GET', objectPath(key));
      return res.status === 200 ? res.body : null;
    },
    async keys(prefix = '') {
      const path = `/__control/keys?bucket=${encodeURIComponent(bucket)}&prefix=${encodeURIComponent(prefix)}`;
      return JSON.parse((await send(port, 'GET', path)).body.toString()) as string[];
    },
    async failDeletes(on, only = '') {
      await send(port, 'POST', `/__control/fail-deletes?on=${on ? 1 : 0}&only=${encodeURIComponent(only)}`);
    },
  };
}
