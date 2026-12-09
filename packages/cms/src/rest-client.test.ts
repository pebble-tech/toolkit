import { describe, expect, test } from 'vitest';

import { createRestClient } from './testing.js';
import type { RestHandler } from './testing.js';

// Payload's route handlers are the boundary: a handler here records the request and the slug it was given, the way
// `REST_POST(config)` receives them, and answers JSON.
function recorder(answer: (request: Request) => Response = () => Response.json({ ok: true })) {
  const seen: { method: string; url: string; slug: string[]; headers: Headers; body: string }[] = [];
  const handler: RestHandler = async (request, { params }) => {
    seen.push({
      method: request.method,
      url: request.url,
      slug: (await params).slug,
      headers: request.headers,
      body: await request.text(),
    });
    return answer(request);
  };
  return { seen, handler };
}

describe('createRestClient', () => {
  test('routes each verb to its handler with the slug Payload expects, query string left out', async () => {
    const get = recorder();
    const post = recorder();
    const patch = recorder();
    const del = recorder();
    const rest = createRestClient({
      handlers: { GET: get.handler, POST: post.handler, PATCH: patch.handler, DELETE: del.handler },
    });
    await rest.get('/api/pages/3?depth=1', { 'x-a': '1' });
    await rest.post('/api/pages', { title: 'Hi' });
    await rest.patch('/api/pages/3', { title: 'Yo' }, { 'x-b': '2' });
    await rest.delete('/api/pages/3');
    expect(get.seen[0]).toMatchObject({
      method: 'GET',
      url: 'http://cms.test/api/pages/3?depth=1',
      slug: ['pages', '3'],
    });
    expect(get.seen[0]!.headers.get('x-a')).toBe('1');
    expect(post.seen[0]).toMatchObject({ method: 'POST', slug: ['pages'], body: '{"title":"Hi"}' });
    expect(post.seen[0]!.headers.get('content-type')).toBe('application/json');
    expect(patch.seen[0]).toMatchObject({ method: 'PATCH', slug: ['pages', '3'], body: '{"title":"Yo"}' });
    expect(patch.seen[0]!.headers.get('x-b')).toBe('2');
    expect(del.seen[0]).toMatchObject({ method: 'DELETE', slug: ['pages', '3'] });
  });

  test('hands the handler decoded slug segments, as Next does, so Payload does not encode them twice', async () => {
    const get = recorder();
    const rest = createRestClient({ handlers: { GET: get.handler } });
    await rest.get('/api/pages/a%20b%25c?depth=1');
    expect(get.seen[0]!.slug).toEqual(['pages', 'a b%c']);
  });

  test('sends a multipart form without forcing a content type, and uses the origin it is given', async () => {
    const post = recorder();
    const rest = createRestClient({ handlers: { POST: post.handler }, origin: 'http://localhost:3000' });
    const form = new FormData();
    form.set('_payload', '{"alt":"x"}');
    form.set('file', new Blob(['png'], { type: 'image/png' }), 'a.png');
    await rest.postForm('/api/media', form, { authorization: 'JWT t' });
    expect(post.seen[0]!.url).toBe('http://localhost:3000/api/media');
    expect(post.seen[0]!.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
    expect(post.seen[0]!.headers.get('authorization')).toBe('JWT t');
    expect(post.seen[0]!.body).toContain('filename="a.png"');
  });

  test('signIn returns the authorization header from the login token, and throws without one', async () => {
    const ok = createRestClient({ handlers: { POST: recorder(() => Response.json({ token: 'abc' })).handler } });
    expect(await ok.signIn('a@example.com', 'pw')).toEqual({ authorization: 'JWT abc' });
    const refused = createRestClient({
      handlers: { POST: recorder(() => Response.json({ errors: [] }, { status: 401 })).handler },
    });
    await expect(refused.signIn('a@example.com', 'pw')).rejects.toThrow('sign-in failed for a@example.com: 401');
  });

  test('a verb with no handler says so', () => {
    const rest = createRestClient({ handlers: { GET: recorder().handler } });
    expect(() => rest.post('/api/pages', {})).toThrow('createRestClient was given no POST handler');
  });
});
