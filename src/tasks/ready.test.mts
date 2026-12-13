import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyTaskChange,
  detectGate,
  evaluateTaskReadiness,
  evaluateWorktreeCollisions,
  hasWorktreeHeadway,
  isDirtyWorktree,
  namesAContract,
} from './ready.js';

test('evaluateTaskReadiness enforces input-rejecting headings, size projection, ACs, and contract blockers', () => {
  const contract = {
    id: 'TASK-001',
    title: 'Define auth token contract',
    status: 'To Do',
    createdAt: '2026-11-01',
  };
  assert.equal(namesAContract(contract.title), true);

  const gateTicket = {
    id: 'TASK-002',
    title: 'Validate incoming webhook signatures',
    status: 'To Do',
    createdAt: '2026-11-01',
    typedDeps: [{ id: 'TASK-001', kind: 'contract' }],
    sections: {
      goal: 'Reject unsigned webhooks.',
      mechanism: 'Size projection: 450 against 400',
    },
    ac: [{ id: 'AC-001', text: 'Rejects bad signature because security matters' }],
  };

  const blocked = evaluateTaskReadiness(gateTicket, [contract, gateTicket]);
  assert.equal(blocked.verdict, 'blocked');
  assert.equal(blocked.gate, true);
  assert.deepEqual(blocked.blockingContracts, ['TASK-001']);
  assert.ok(blocked.reasons.some((r) => /Boundary/.test(r)));
  assert.ok(blocked.reasons.some((r) => /Precision/.test(r)));
  assert.ok(blocked.warnings.some((w) => /450/.test(w)));
  assert.ok(blocked.warnings.some((w) => /rationale/.test(w)));

  const readyTicket = {
    id: 'TASK-003',
    title: 'Add webhook metrics counter',
    status: 'To Do',
    createdAt: '2026-11-01',
    sections: {
      goal: 'Count verified webhooks.',
      mechanism: 'Increment counter.\nSize projection: 120 against 400.',
    },
    ac: [{ id: 'AC-001', text: 'Increments counter on verified request.' }],
  };
  assert.equal(detectGate({ title: readyTicket.title, body: '' }), null);
  const ready = evaluateTaskReadiness(readyTicket, [readyTicket]);
  assert.equal(ready.verdict, 'ready');
  assert.equal(ready.sizeProjection, 120);
  assert.equal(ready.ceiling, 400);
});

test('classifyTaskChange distinguishes additive edits from scope changes', () => {
  const before = `---
id: TASK-010
title: Export board JSON
status: To Do
---

## Goal
Export board state as JSON.

<!-- AC:BEGIN -->
- [ ] #1 Exports valid JSON
<!-- AC:END -->
`;
  const additive = `${before}\nAdditional clarification.\n`;
  assert.equal(classifyTaskChange(before, additive).kind, 'additive');

  const scopeChanged = before.replace('Exports valid JSON', 'Exports valid YAML');
  const res = classifyTaskChange(before, scopeChanged);
  assert.equal(res.ok, false);
  assert.equal(res.kind, 'scope_change');
  assert.ok(res.violations.length > 0);
});

test('evaluateWorktreeCollisions detects dirty or ahead owning worktrees without session coupling', () => {
  const worktrees = [
    { path: '/repo/.waveboard/worktrees/wt-dirty', branch: 'feat/task-1', matchSource: 'id', dirtyCount: 2, aheadCount: 0 },
    { path: '/repo/.waveboard/worktrees/wt-ahead', branch: 'feat/task-1b', matchSource: 'commits', dirtyCount: 0, aheadCount: 1 },
    { path: '/repo/.waveboard/worktrees/wt-clean', branch: 'feat/task-1c', matchSource: 'id', dirtyCount: 0, aheadCount: 0 },
    { path: '/repo/.waveboard/worktrees/wt-advisory', branch: 'feat/other', matchSource: 'files', dirtyCount: 3, aheadCount: 1 },
  ];

  assert.equal(isDirtyWorktree(worktrees[0]), true);
  assert.equal(isDirtyWorktree(worktrees[1]), false);
  assert.equal(hasWorktreeHeadway(worktrees[1]), true);
  assert.equal(hasWorktreeHeadway(worktrees[2]), false);

  const collisions = evaluateWorktreeCollisions(worktrees);
  assert.equal(collisions.hasCollision, true);
  assert.deepEqual(
    collisions.collidingWorktrees.map((w) => w.path),
    ['/repo/.waveboard/worktrees/wt-dirty', '/repo/.waveboard/worktrees/wt-ahead'],
  );

  const cleanOnly = evaluateWorktreeCollisions([worktrees[2], worktrees[3]]);
  assert.equal(cleanOnly.hasCollision, false);
  assert.deepEqual(cleanOnly.collidingWorktrees, []);
});

test('evaluateTaskReadiness warns only on the deprecated vertical field, never on journey or slice (ADR-0009)', () => {
  const base = {
    title: 'Render capability summary',
    status: 'To Do',
    readiness: { sizeProjection: 120, ceiling: 400 },
    createdAt: '2026-11-20T12:00:00Z',
    ac: [{ id: 'AC-001', text: 'Renders summary.', done: false }],
  };
  const groupingOnly = evaluateTaskReadiness({ ...base, id: 'WBT-900', slice: 'SLICE-quick', extra: { journey: 'JOURNEY-play' } });
  assert.equal(groupingOnly.verdict, 'ready');
  assert.deepEqual(groupingOnly.warnings.filter((w) => /deprecated/i.test(w)), []);

  const withVertical = evaluateTaskReadiness({ ...base, id: 'WBT-901', vertical: 'core', slice: 'SLICE-quick' });
  const deprecations = withVertical.warnings.filter((w) => /deprecated/i.test(w));
  assert.equal(deprecations.length, 1);
  assert.match(deprecations[0], /\bvertical\b/);
  assert.doesNotMatch(deprecations[0], /journey|slice/);

  const markdown = (extra: string[]) =>
    evaluateTaskReadiness(
      ['---', 'id: WBT-902', 'title: Render capability summary', 'status: To Do', ...extra,
        'readiness:', '  sizeProjection: 120', '  ceiling: 400', 'createdAt: "2026-11-20T12:00:00Z"', '---'].join('\n'),
    ).warnings.filter((w) => /deprecated/i.test(w));
  assert.deepEqual(markdown(['slice: SLICE-quick', 'journey: JOURNEY-play']), []);
  const labelled = markdown(['slice: SLICE-quick', 'labels:', '  - vertical:core']);
  assert.equal(labelled.length, 1);
  assert.doesNotMatch(labelled[0], /journey|slice/);
});
