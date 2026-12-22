import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'desktop.spec.ts',
  workers: 1,
  timeout: 320_000,
  expect: { timeout: 35_000 },
  reporter: 'list',
});
