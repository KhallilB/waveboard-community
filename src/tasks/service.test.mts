import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MANIFEST_FILENAME } from './manifest.js';
import { createTaskService } from './service.js';

function makeWorkspace(prefix: string) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(
    path.join(repo, MANIFEST_FILENAME),
    JSON.stringify({
      schemaVersion: 1,
      project: 'CommunityDemo',
      tickets: { idPrefix: 'TASK' },
      board: {
        lanes: [{ id: 'core', name: 'Core' }],
        seams: [{ id: 'seam:api', label: 'API' }],
        checkpoints: [{ id: 'cp1', code: 'S1', name: 'Stage 1', gateIds: ['TASK-001', 'TASK-002'] }],
      },
    }),
  );
  return repo;
}

test('createTaskService supports full Open Core CRUD, planning, tracing, readiness, audit, and summary', (t) => {
  const repo = makeWorkspace('wb-task-svc-');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  const service = createTaskService({
    config: {
      project: 'CommunityDemo',
      repo,
      observePrs: false,
      presets: [{ id: 'main', name: 'Main', source: { type: 'waveboard', repo } }],
    },
  });

  // Ensure private orchestration methods are absent from Open Core service.
  const svcRecord = service as Record<string, unknown>;
  for (const dropped of ['startTask', 'pickupTask', 'recordReadinessOverride', 'closeReadyTasks', 'saveClaimedAcceptance']) {
    assert.equal(svcRecord[dropped], undefined, `expected ${dropped} to be omitted`);
  }

  const created1 = service.createTask({
    title: 'Build task formatter',
    status: 'To Do',
    lane: 'core',
    seam: 'seam:api',
    ac: [{ text: 'Formats valid files' }],
    sections: { goal: 'Format task files.', mechanism: 'Size projection: 150 against 400' },
  });
  assert.equal(created1.ok, true);
  assert.equal(created1.applied, true);
  assert.equal(created1.task.id, 'TASK-001');

  const created2 = service.createTask({
    title: 'Wire CLI commands',
    status: 'To Do',
    deps: ['TASK-001'],
    lane: 'core',
    ac: [{ text: 'Lists tasks' }, { text: 'Shows task details' }],
    sections: { goal: 'Expose CLI.', mechanism: 'Size projection: 180 against 400' },
  });
  assert.equal(created2.task.id, 'TASK-002');

  const fetched = service.getTask('TASK-001');
  assert.equal(fetched.task.title, 'Build task formatter');

  const listed = service.listTasks({ readyOnly: true });
  assert.deepEqual(listed.tasks.map((task) => task.id), ['TASK-001']);

  const updated = service.updateTask('TASK-001', { priority: 'high' });
  assert.equal(updated.applied, true);
  assert.equal(updated.task.priority, 'high');

  const toggled = service.toggleCheck('TASK-001', 'AC-001', true);
  assert.equal(toggled.ok, true);
  assert.equal(toggled.task.ac[0].done, true);

  const trace = service.traceDependencies('TASK-002');
  assert.equal(trace.ok, true);
  assert.deepEqual(trace.pendingDeps, ['TASK-001']);
  assert.equal(trace.wave, 2);

  const trace1 = service.traceDependencies('TASK-001');
  assert.deepEqual(trace1.directUnblocks, ['TASK-002']);
  assert.equal(trace1.transitiveUnlockCount, 1);

  const rec = service.recommendNext({ slots: 2 });
  assert.equal(rec.ok, true);
  assert.deepEqual(rec.picks.map((p) => p.id), ['TASK-001']);

  const audit = service.auditGraph();
  assert.equal(audit.ok, true);
  assert.deepEqual(audit.cycles, []);

  const readiness = service.checkReadiness({ taskId: 'TASK-001' });
  assert.equal(readiness.ok, true);
  assert.equal(readiness.verdict, 'ready');

  const summary = service.getBoardSummary();
  assert.equal(summary.ok, true);
  assert.equal(summary.counts.total, 2);
  assert.equal(summary.counts.ready, 1);
  assert.deepEqual(summary.criticalPath, ['TASK-001', 'TASK-002']);

  const relink = service.relinkDeps([{ taskId: 'TASK-002', set: [{ id: 'TASK-001', kind: 'soft' }] }], { apply: true });
  assert.equal(relink.ok, true);
  assert.equal(relink.applied, true);
  assert.equal(service.traceDependencies('TASK-002').wave, 1);

  const split = service.splitTask(
    'TASK-002',
    {
      slices: [
        { title: 'Wire list CLI', sections: { goal: 'List command.', mechanism: 'Size projection: 100 against 400' } },
        { title: 'Wire show CLI', sections: { goal: 'Show command.', mechanism: 'Size projection: 100 against 400' } },
      ],
    },
    { apply: true },
  );
  assert.equal(split.ok, true);
  assert.equal(split.applied, true);
  assert.equal(split.created.length, 1);
  assert.equal(split.created[0].id, 'TASK-002.01');
});
