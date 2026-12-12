import { createServer, request } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, test } from 'vitest';

import { fakeR2Client, fakeR2Port, startFakeR2 } from './testing.js';

// The fake R2 is spoken to the way the CMS speaks to R2: path-style S3 requests over HTTP.
describe('the fake R2', () => {
  const started: Server[] = [];
  afterEach(async () => {
    await Promise.all(started.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });
  const start = async (bucket?: string) => {
    const server = await startFakeR2({ port: 0, bucket });
    started.push(server);
    const port = fakeR2Port(server);
    return { port, url: `http://127.0.0.1:${port}`, r2: fakeR2Client({ port, bucket }) };
  };

  test('keeps what is PUT, serves it back, and forgets it on DELETE', async () => {
    const { url, r2 } = await start();
    const put = await fetch(`${url}/test-bucket/stamps/a%20b.png`, { method: 'PUT', body: Buffer.from([1, 2, 3]) });
    expect(put.status).toBe(200);
    expect(await r2.has('stamps/a b.png')).toBe(true);
    expect([...((await r2.get('stamps/a b.png')) ?? [])]).toEqual([1, 2, 3]);
    expect((await fetch(`${url}/test-bucket/stamps/a%20b.png`, { method: 'DELETE' })).status).toBe(204);
    expect(await r2.has('stamps/a b.png')).toBe(false);
    expect(await r2.get('stamps/a b.png')).toBeNull();
  });

  test('keeps the PUT Content-Type and returns it on GET and HEAD, application/octet-stream when none was sent', async () => {
    const { url } = await start();
    await fetch(`${url}/test-bucket/docs/a.pdf`, {
      method: 'PUT',
      body: Buffer.from('%PDF-'),
      headers: { 'content-type': 'application/pdf' },
    });
    await fetch(`${url}/test-bucket/docs/raw`, { method: 'PUT', body: Buffer.from([1]) });
    for (const method of ['GET', 'HEAD']) {
      expect((await fetch(`${url}/test-bucket/docs/a.pdf`, { method })).headers.get('content-type')).toBe(
        'application/pdf'
      );
      expect((await fetch(`${url}/test-bucket/docs/raw`, { method })).headers.get('content-type')).toBe(
        'application/octet-stream'
      );
    }
  });

  test('answers an object it does not hold with S3 NoSuchKey', async () => {
    const { url } = await start();
    const res = await fetch(`${url}/test-bucket/missing.png`);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('NoSuchKey');
  });

  test('lists the keys under a prefix, sorted, without the bucket', async () => {
    const { url, r2 } = await start();
    for (const key of ['photos/b.jpg', 'photos/a.jpg', 'media/c.png']) {
      await fetch(`${url}/test-bucket/${key}`, { method: 'PUT', body: 'x' });
    }
    expect(await r2.keys('photos/')).toEqual(['photos/a.jpg', 'photos/b.jpg']);
    expect(await r2.keys()).toEqual(['media/c.png', 'photos/a.jpg', 'photos/b.jpg']);
  });

  test('fails every delete, or only those of a matching key, while switched on, and keeps the object', async () => {
    const { url, r2 } = await start();
    for (const key of ['photos/a.jpg', 'photos/a-600x.jpg']) {
      await fetch(`${url}/test-bucket/${key}`, { method: 'PUT', body: 'x' });
    }
    await r2.failDeletes(true, '-600x');
    expect((await fetch(`${url}/test-bucket/photos/a-600x.jpg`, { method: 'DELETE' })).status).toBe(500);
    expect((await fetch(`${url}/test-bucket/photos/a.jpg`, { method: 'DELETE' })).status).toBe(204);
    expect(await r2.keys('photos/')).toEqual(['photos/a-600x.jpg']);
    await r2.failDeletes(true);
    expect((await fetch(`${url}/test-bucket/photos/a-600x.jpg`, { method: 'DELETE' })).status).toBe(500);
    await r2.failDeletes(false);
    expect((await fetch(`${url}/test-bucket/photos/a-600x.jpg`, { method: 'DELETE' })).status).toBe(204);
    expect(await r2.keys('photos/')).toEqual([]);
  });

  test('a selective delete failure matches the key, not the bucket name in the path', async () => {
    const { url, r2 } = await start('photo-bucket');
    await fetch(`${url}/photo-bucket/a.jpg`, { method: 'PUT', body: 'x' });
    await r2.failDeletes(true, 'photo');
    expect((await fetch(`${url}/photo-bucket/a.jpg`, { method: 'DELETE' })).status).toBe(204);
    expect(await r2.keys()).toEqual([]);
  });

  test('a conditional PUT (If-None-Match: *) refuses to replace a key that exists', async () => {
    const { url, r2 } = await start();
    const put = (body: string, headers: Record<string, string> = {}) =>
      fetch(`${url}/test-bucket/a.png`, { method: 'PUT', body, headers });
    expect((await put('first', { 'if-none-match': '*' })).status).toBe(200);
    const again = await put('second', { 'if-none-match': '*' });
    expect(again.status).toBe(412);
    expect(await again.text()).toContain('PreconditionFailed');
    expect((await r2.get('a.png'))?.toString()).toBe('first');
    expect((await put('third')).status).toBe(200);
    expect((await r2.get('a.png'))?.toString()).toBe('third');
  });

  test('a client lists the bucket it names, not the one the server was started with', async () => {
    const { url, port } = await start('server-bucket');
    await fetch(`${url}/client-bucket/a.png`, { method: 'PUT', body: 'x' });
    expect(await fakeR2Client({ port, bucket: 'client-bucket' }).keys()).toEqual(['a.png']);
    expect(await fakeR2Client({ port, bucket: 'server-bucket' }).keys()).toEqual([]);
  });

  test('a selective delete failure matches the key when the request names a shorter bucket than the server', async () => {
    const { url, r2 } = await start('a-much-longer-bucket');
    await fetch(`${url}/b/photos/a-600x.jpg`, { method: 'PUT', body: 'x' });
    await r2.failDeletes(true, 'photos/a-600x');
    expect((await fetch(`${url}/b/photos/a-600x.jpg`, { method: 'DELETE' })).status).toBe(500);
  });

  test('keeps dot segments in a key as literal text and never reaches the control path through them', async () => {
    const { port, r2 } = await start();
    // fetch resolves dot segments before sending; the AWS SDK does not, so send the raw path.
    const put = (path: string) =>
      new Promise<number>((resolve) => {
        const req = request({ port, host: '127.0.0.1', method: 'PUT', path }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.end('x');
      });
    expect(await put('/test-bucket/a/../b.png')).toBe(200);
    expect(await put('/test-bucket/../__control/fail-deletes?on=1')).toBe(200);
    expect(await r2.keys()).toEqual(['../__control/fail-deletes', 'a/../b.png']);
  });

  test('the client reads a key with dot segments as the literal key, not the one they resolve to', async () => {
    const { port, r2 } = await start();
    await new Promise<void>((resolve) => {
      const req = request({ port, host: '127.0.0.1', method: 'PUT', path: '/test-bucket/a/../b.png' }, (res) => {
        res.resume();
        resolve();
      });
      req.end('literal');
    });
    await fetch(`http://127.0.0.1:${port}/test-bucket/b.png`, { method: 'PUT', body: 'resolved' });
    expect((await r2.get('a/../b.png'))?.toString()).toBe('literal');
    expect(await r2.has('a/../b.png')).toBe(true);
    expect((await r2.get('b.png'))?.toString()).toBe('resolved');
  });

  test('the client rejects when the response is cut off mid-body, instead of waiting for it', async () => {
    const cutting = createServer((_req, res) => {
      res.writeHead(200, { 'content-length': 100 });
      res.write('part');
      setTimeout(() => res.destroy(), 20);
    });
    await new Promise<void>((resolve) => cutting.listen(0, '127.0.0.1', resolve));
    started.push(cutting);
    const port = fakeR2Port(cutting);
    await expect(fakeR2Client({ port }).get('a.png')).rejects.toThrow(/aborted|cut off/);
  });

  test('serves the bucket it is given and nothing in another', async () => {
    const { url, r2 } = await start('other-bucket');
    await fetch(`${url}/other-bucket/a.png`, { method: 'PUT', body: 'x' });
    expect(await r2.has('a.png')).toBe(true);
    expect(await fakeR2Client({ port: Number(new URL(url).port) }).has('a.png')).toBe(false);
  });
});
