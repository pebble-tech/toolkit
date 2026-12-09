import { describe, expect, test } from 'vitest';

import { closeFirstAdminDoor } from './index.js';

const request = (pathname: string) => ({ nextUrl: { pathname } });

describe('closeFirstAdminDoor', () => {
  test.each([
    '/admin/create-first-user',
    '/api/users/first-register',
    '/ADMIN//create-first-user/',
    '/admin/%63reate-first-user',
    '/admin/%2563reate-first-user',
    '/admin/create-first-user;x=1',
    '/admin/./create-first-user',
    '/admin/x/../create-first-user',
    '/admin\\create-first-user',
    '/API/users/first-register/',
  ])('answers 404 for %s', async (path) => {
    const response = closeFirstAdminDoor(request(path));
    expect(response?.status).toBe(404);
    expect(await response?.text()).toBe('Not found');
  });

  test.each(['/', '/admin', '/admin/collections/pages', '/api/users', '/api/users/login', '/api/users/%zz'])(
    'lets %s through',
    (path) => {
      expect(closeFirstAdminDoor(request(path))).toBeUndefined();
    }
  );
});
