import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createHealthProbeCache, discoverProjects, PROJECTS_HEALTH_TIMEOUT_MS, type ProjectHealth } from './projects.js';

test('createHealthProbeCache reuses fresh probes, coalesces concurrent misses, and serves stale-while-revalidate', async () => {
  let now = 1_000;
  let calls = 0;
  let releaseSecond: (() => void) | undefined;
  let resolveSecondDone!: () => void;
  const secondDone = new Promise<void>((resolve) => { resolveSecondDone = resolve; });
  const cache = createHealthProbeCache({
    ttlMs: 10_000,
    now: () => now,
    probe: async (_origin, _timeoutMs): Promise<ProjectHealth> => {
      calls += 1;
      if (calls === 1) return { status: 'live', project: 'Alpha', slug: 'alpha' };
      if (calls === 2) {
        await new Promise<void>((resolve) => { releaseSecond = resolve; });
        queueMicrotask(resolveSecondDone);
        return { status: 'offline' };
      }
      return { status: 'live', project: 'Alpha', slug: 'alpha' };
    },
  });

  // Concurrent cold misses coalesce onto one probe.
  const [first, concurrent] = await Promise.all([
    cache.probe('http://127.0.0.1:4317', 400),
    cache.probe('http://127.0.0.1:4317', 400),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(first, { status: 'live', project: 'Alpha', slug: 'alpha' });
  assert.deepEqual(concurrent, first);

  // Within TTL, cached value is returned without re-probing.
  now += 5_000;
  const cached = await cache.probe('http://127.0.0.1:4317', 400);
  assert.equal(calls, 1);
  assert.deepEqual(cached, first);

  // Past TTL, stale value returns immediately while one background refresh runs.
  now += 6_000;
  const stale = await cache.probe('http://127.0.0.1:4317', 400);
  assert.deepEqual(stale, first);
  assert.equal(calls, 2);

  // Second caller during background refresh does not spawn another probe.
  const staleAgain = await cache.probe('http://127.0.0.1:4317', 400);
  assert.deepEqual(staleAgain, first);
  assert.equal(calls, 2);

  releaseSecond?.();
  await secondDone;
  await new Promise((resolve) => setImmediate(resolve));

  const updated = await cache.probe('http://127.0.0.1:4317', 400);
  assert.deepEqual(updated, { status: 'offline' });
  assert.equal(calls, 2);

  // Explicit clear forces a fresh probe on next read.
  cache.clear();
  const afterClear = await cache.probe('http://127.0.0.1:4317', 400);
  assert.equal(calls, 3);
  assert.deepEqual(afterClear, { status: 'live', project: 'Alpha', slug: 'alpha' });
});

test('PROJECTS_HEALTH_TIMEOUT_MS is bounded to <= 500ms for loopback probes', () => {
  assert.ok(PROJECTS_HEALTH_TIMEOUT_MS > 0 && PROJECTS_HEALTH_TIMEOUT_MS <= 500);
});

test('discoverProjects reports unresponsive when /api/board/health times out', async (t) => {
  const pendingRes: http.ServerResponse[] = [];
  const server = http.createServer((_req, res) => {
    pendingRes.push(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const res of pendingRes) res.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  const discovered = await discoverProjects(
    [{ slug: 'lantern-catalog', filePath: '/tmp/lantern-catalog.json', revision: 'r1', config: { project: 'Lantern Catalog', livePort: addr.port } }],
    { defaultUrl: `http://127.0.0.1:${addr.port}`, timeoutMs: 80 },
  );
  assert.equal(discovered.projects[0]?.liveStatus, 'unresponsive');
});
