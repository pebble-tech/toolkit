import * as cmsSite from '@pebbletech/cms-site';
import { expect, test } from 'vitest';

import * as site from './site.js';

test('@pebbletech/cms/site exports the same functions and constants as @pebbletech/cms-site', () => {
  expect(Object.keys(site).sort()).toEqual(Object.keys(cmsSite).sort());
  expect(Object.keys(site).length).toBeGreaterThan(10);
  for (const [name, value] of Object.entries(cmsSite)) expect(site[name as keyof typeof site]).toBe(value);
});
