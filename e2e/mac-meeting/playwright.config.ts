import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'desktop.spec.ts',
  workers: 1,
  timeout: 240_000,
  expect: { timeout: 35_000 },
  reporter: 'list',
});
