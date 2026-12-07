import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export const DEFAULT_VITEST_MAX_WORKERS = 3;

export function resolveMaxWorkers(raw: string | undefined): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^[1-9]\d*$/.test(trimmed)) return DEFAULT_VITEST_MAX_WORKERS;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : DEFAULT_VITEST_MAX_WORKERS;
}

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    environment: 'jsdom',
    maxWorkers: resolveMaxWorkers(process.env.VITEST_MAX_WORKERS),
  },
});
