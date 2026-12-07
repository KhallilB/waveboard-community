// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL_MAX_WORKERS = process.env.VITEST_MAX_WORKERS;

async function loadConfig(envValue: string | undefined) {
  if (envValue === undefined) {
    delete process.env.VITEST_MAX_WORKERS;
  } else {
    process.env.VITEST_MAX_WORKERS = envValue;
  }
  vi.resetModules();
  const mod = await import('../vitest.config');
  return mod.default;
}

describe('web/vitest.config.ts maxWorkers', () => {
  afterEach(() => {
    if (ORIGINAL_MAX_WORKERS === undefined) {
      delete process.env.VITEST_MAX_WORKERS;
    } else {
      process.env.VITEST_MAX_WORKERS = ORIGINAL_MAX_WORKERS;
    }
    vi.resetModules();
  });

  it('defaults test.maxWorkers to 3 when VITEST_MAX_WORKERS is unset', async () => {
    const config = await loadConfig(undefined);
    expect(config.test?.maxWorkers).toBe(3);
  });

  it('uses positive integer VITEST_MAX_WORKERS override', async () => {
    const config = await loadConfig('2');
    expect(config.test?.maxWorkers).toBe(2);
    const trimmed = await loadConfig(' 5 ');
    expect(trimmed.test?.maxWorkers).toBe(5);
  });

  it('falls back to 3 for invalid or non-positive VITEST_MAX_WORKERS values', async () => {
    for (const invalid of ['', '   ', '0', '-2', 'abc', 'NaN', 'Infinity', '1.5', '2workers']) {
      const config = await loadConfig(invalid);
      expect(config.test?.maxWorkers, `expected fallback 3 for ${JSON.stringify(invalid)}`).toBe(3);
    }
  });
});
