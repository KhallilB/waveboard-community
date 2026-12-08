import { defineConfig } from '@playwright/test';

const chromePath = process.env.WAVEBOARD_CHROME_PATH;

export default defineConfig({
  testDir: './test/e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  use: {
    ...(chromePath ? { launchOptions: { executablePath: chromePath } } : { channel: 'chrome' }),
    reducedMotion: 'reduce',
    viewport: { width: 1280, height: 800 },
  },
});
