import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'cms-site',
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
