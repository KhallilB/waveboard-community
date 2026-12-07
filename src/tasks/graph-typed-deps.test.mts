import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeWavePlan,
  matchTicketIdsInText,
  matchPrTicketLinks,
  matchWorktreeToTasks,
  simulateGraphChange,
  computeStackPlan,
} from './graph.js';
import { createDependencyTrace, isOwningWorktree, isRepoDone } from '../domain/dependency-trace.mjs';

test('computeWavePlan handles typed deps: contract blocks, soft does not block, verifies indexes without blocking', () => {
  const tasks = [
    { id: 'WBT-01', title: 'Contract spec', status: 'To Do', deps: [] },
    { id: 'WBT-02', title: 'Producer core', status: 'To Do', deps: [{ id: 'WBT-01', kind: 'contract' }] },
    { id: 'WBT-03', title: 'Shift-left harness', status: 'To Do', typedDeps: [{ id: 'WBT-02', kind: 'verifies' }] },
    { id: 'WBT-04', title: 'Nice-to-have order', status: 'To Do', deps: [{ id: 'WBT-02', kind: 'soft' }] },
    { id: 'WBT-05', title: 'Downstream slice', status: 'To Do', deps: ['WBT-02', { id: 'WBT-04', kind: 'soft' }] },
  ];

  const plan = computeWavePlan(tasks, { target: 'WBT-05' });

  assert.deepEqual(plan.cycles, []);
  // WBT-01 -> Wave 1; WBT-02 waits on contract WBT-01 -> Wave 2; WBT-05 waits on WBT-02 -> Wave 3
  assert.equal(plan.waveById['WBT-01'], 1);
  assert.equal(plan.waveById['WBT-02'], 2);
  assert.equal(plan.waveById['WBT-05'], 3);
  // Shift-left verifies harness and soft-dep task stay unblocked in Wave 1
  assert.equal(plan.waveById['WBT-03'], 1);
  assert.equal(plan.waveById['WBT-04'], 1);
  assert.deepEqual(plan.criticalPath, ['WBT-01', 'WBT-02', 'WBT-05']);

  // Direct/transitive unblocks reflect only hard (requires + contract) edges
  assert.deepEqual(plan.directUnblocks['WBT-01'], ['WBT-02']);
  assert.deepEqual(plan.directUnblocks['WBT-02'], ['WBT-05']);
  assert.deepEqual(plan.directUnblocks['WBT-04'], []);
  assert.equal(plan.transitiveUnlockCount['WBT-01'], 2);

  // Open contract blockers tracked per task, cleared once Done
  assert.deepEqual(plan.contractBlockersById['WBT-02'], ['WBT-01']);
  assert.equal(plan.contractBlockersById['WBT-05'], undefined);

  // Verifies bidirectional index
  assert.deepEqual(plan.verifiesById['WBT-03'], ['WBT-02']);
  assert.deepEqual(plan.verifiedBy['WBT-02'], ['WBT-03']);

  // Once WBT-01 is Done, WBT-02 has no open contract blockers
  const afterDone = computeWavePlan(
    tasks.map((t) => (t.id === 'WBT-01' ? { ...t, status: 'Done' } : t)),
    { target: 'WBT-05' }
  );
  assert.equal(afterDone.contractBlockersById['WBT-02'], undefined);
  assert.equal(afterDone.waveById['WBT-02'], 1);
});

test('computeWavePlan ignores soft-edge cycles while detecting contract/requires cycles', () => {
  const softCycle = [
    { id: 'T-1', title: 'A', status: 'To Do', deps: [{ id: 'T-2', kind: 'soft' }] },
    { id: 'T-2', title: 'B', status: 'To Do', deps: [{ id: 'T-1', kind: 'soft' }] },
  ];
  const softPlan = computeWavePlan(softCycle);
  assert.deepEqual(softPlan.cycles, []);
  assert.equal(softPlan.waveById['T-1'], 1);
  assert.equal(softPlan.waveById['T-2'], 1);

  const hardCycle = [
    { id: 'T-1', title: 'A', status: 'To Do', deps: [{ id: 'T-2', kind: 'contract' }] },
    { id: 'T-2', title: 'B', status: 'To Do', deps: [{ id: 'T-1', kind: 'requires' }] },
  ];
  const hardPlan = computeWavePlan(hardCycle);
  assert.ok(hardPlan.cycles.length >= 1);
});

test('aliases[] matching resolves external IDs (#142, ENG-104) to canonical task IDs across text, PRs, and worktrees', () => {
  const tasks = [
    { id: 'TASK-104', title: 'Auth token refresh', status: 'To Do', aliases: ['ENG-104', '#142'] },
    { id: 'TASK-105', title: 'Billing sync', status: 'To Do', aliases: ['ENG-105', '#1420'] },
  ];

  // Text matching with task objects + deduplication + collision safety
  assert.deepEqual(matchTicketIdsInText('feat: implement ENG-104 refresh', tasks), ['TASK-104']);
  assert.deepEqual(matchTicketIdsInText('Closes: #142', tasks), ['TASK-104']);
  assert.deepEqual(matchTicketIdsInText('Closes: org/repo#142', tasks), ['TASK-104']);
  assert.deepEqual(matchTicketIdsInText('feat: TASK-104 (ENG-104 / #142)', tasks), ['TASK-104']);
  assert.deepEqual(matchTicketIdsInText('Fixes #1420', tasks), ['TASK-105']);
  assert.deepEqual(matchTicketIdsInText('feat: ENG-1040 unrelated', tasks), []);
  // Backwards compatibility with plain string[]
  assert.deepEqual(matchTicketIdsInText('feat: TASK-104', ['TASK-104', 'TASK-105']), ['TASK-104']);

  // PR matching across branch, title, and body trailers
  const prFromAlias = {
    headRefName: 'feature/eng-104-refresh-flow',
    title: 'feat(auth): handle token rotation (#142)',
    body: '## Tickets\nCloses: #142\nRelated: ENG-105\n',
  };
  assert.deepEqual(matchPrTicketLinks(prFromAlias, tasks), [
    { taskId: 'TASK-104', fromHeader: true, closes: true, related: false, noClose: false },
    { taskId: 'TASK-105', fromHeader: false, closes: false, related: true, noClose: false },
  ]);

  const prGithubCloses = {
    headRefName: 'fix/token-refresh',
    title: 'fix: rotate expired tokens',
    body: 'Closes #142\n',
  };
  assert.deepEqual(matchPrTicketLinks(prGithubCloses, tasks), [
    { taskId: 'TASK-104', fromHeader: false, closes: true, related: false, noClose: false },
  ]);

  // Worktree matching via alias in branch and commit subjects
  assert.deepEqual(
    matchWorktreeToTasks({ branch: 'feature/eng-104-token-refresh', path: '/repo/.claude/worktrees/eng-104' }, tasks),
    { taskIds: ['TASK-104'], matchSource: 'id' }
  );
  assert.deepEqual(
    matchWorktreeToTasks({
      branch: 'dev/misc-work',
      path: '/repo/.claude/worktrees/misc-work',
      touchedTaskPaths: [],
      unmergedSubjects: ['fix: address #142 edge case'],
    }, tasks),
    { taskIds: ['TASK-104'], matchSource: 'commits' }
  );
});

test('simulateGraphChange computes critical path delta, newly ready/blocked, new cycles, backwards stages, and seam collisions', () => {
  const before = [
    { id: 'T-1', title: 'Base', status: 'To Do', deps: [], seam: 'seam:core' },
    { id: 'T-2', title: 'Middle', status: 'To Do', deps: ['T-1'], seam: 'seam:core' },
    { id: 'T-3', title: 'Leaf', status: 'To Do', deps: ['T-2'] },
  ];
  const stages = [
    { id: 's1', code: 'S1', gateIds: ['T-1'] },
    { id: 's2', code: 'S2', gateIds: ['T-2', 'T-3'] },
  ];

  // Retyping T-2's dep on T-1 to soft compresses CP, unlocks T-2 into Wave 1, and triggers a Wave 1 seam collision on seam:core
  const afterUnlock = [
    { id: 'T-1', title: 'Base', status: 'To Do', deps: [], seam: 'seam:core' },
    { id: 'T-2', title: 'Middle', status: 'To Do', deps: [{ id: 'T-1', kind: 'soft' }], seam: 'seam:core' },
    { id: 'T-3', title: 'Leaf', status: 'To Do', deps: ['T-2'] },
  ];
  const sim1 = simulateGraphChange(before, afterUnlock, { stages });
  assert.deepEqual(sim1.before.criticalPath, ['T-1', 'T-2', 'T-3']);
  assert.deepEqual(sim1.after.criticalPath, ['T-2', 'T-3']);
  assert.equal(sim1.criticalPathDelta, -1);
  assert.deepEqual(sim1.newlyReadyIds, ['T-2']);
  assert.deepEqual(sim1.newlyBlockedIds, []);
  assert.deepEqual(sim1.newCycles, []);
  assert.deepEqual(sim1.backwardsStages, []);
  assert.deepEqual(sim1.seamCollisions, [{ seam: 'seam:core', taskIds: ['T-1', 'T-2'] }]);

  // Adding a backwards cycle T-1 -> T-3 reports newCycles, newlyBlockedIds, and backwardsStages
  const afterCyclic = [
    { id: 'T-1', title: 'Base', status: 'To Do', deps: ['T-3'], seam: 'seam:core' },
    { id: 'T-2', title: 'Middle', status: 'To Do', deps: ['T-1'], seam: 'seam:core' },
    { id: 'T-3', title: 'Leaf', status: 'To Do', deps: ['T-2'] },
  ];
  const sim2 = simulateGraphChange(before, afterCyclic, { stages });
  assert.ok(sim2.newCycles.length >= 1);
  assert.deepEqual(sim2.newlyBlockedIds, ['T-1']);
  assert.equal(sim2.backwardsStages.length, 1);
  assert.equal(sim2.backwardsStages[0].taskId, 'T-1');
  assert.equal(sim2.backwardsStages[0].depId, 'T-3');
});

test('computeStackPlan emits bottom-up parallel vs serial PR stack with seam serialization and ceiling warnings', () => {
  const tasks = [
    { id: 'T-0', title: 'Already merged', status: 'Done', deps: [] },
    { id: 'T-1', title: 'Domain model', status: 'To Do', deps: ['T-0'], lane: 'domain', seam: 'seam:a', readiness: { sizeProjection: 180 } },
    { id: 'T-2', title: 'Infra store', status: 'To Do', deps: ['T-0'], lane: 'infra', seam: 'seam:b', readiness: { sizeProjection: 450 } },
    { id: 'T-3', title: 'Domain extra', status: 'To Do', deps: [], lane: 'domain', seam: 'seam:a', readiness: { sizeProjection: 120 } },
    { id: 'T-4', title: 'Service join', status: 'To Do', deps: [{ id: 'T-1', kind: 'contract' }, 'T-2'], lane: 'app', readiness: { sizeProjection: 200 } },
    { id: 'T-9', title: 'Unrelated', status: 'To Do', deps: [] },
  ];

  const plan = computeStackPlan(tasks, ['T-4', 'T-3'], { reviewSizeCeilingLines: 400 });
  assert.deepEqual(plan.target, ['T-4', 'T-3']);
  assert.deepEqual(plan.cycles, []);
  // Done T-0 and unrelated T-9 excluded
  const ids = plan.entries.map((e) => e.id);
  assert.equal(ids.includes('T-0'), false);
  assert.equal(ids.includes('T-9'), false);
  assert.equal(plan.entries.length, 4);

  const byId = Object.fromEntries(plan.entries.map((e) => [e.id, e]));
  // T-1 and T-2 are Wave 1 on distinct seams -> parallel_pr off trunk
  assert.equal(byId['T-1'].baseKind, 'trunk');
  assert.equal(byId['T-1'].parentId, null);
  assert.equal(byId['T-1'].mode, 'parallel_pr');
  assert.equal(byId['T-1'].closesLine, 'Closes: T-1');
  assert.equal(byId['T-1'].overCeiling, false);

  assert.equal(byId['T-2'].baseKind, 'trunk');
  assert.equal(byId['T-2'].mode, 'parallel_pr');
  assert.equal(byId['T-2'].sizeProjection, 450);
  assert.equal(byId['T-2'].overCeiling, true);

  // T-3 shares seam:a with Wave 1 T-1 -> serialized after T-1
  assert.equal(byId['T-3'].baseKind, 'parent');
  assert.equal(byId['T-3'].parentId, 'T-1');
  assert.equal(byId['T-3'].mode, 'serial_stack');

  // T-4 depends on T-1 & T-2 -> serial_stack off parent in Wave 2
  assert.equal(byId['T-4'].wave, 2);
  assert.equal(byId['T-4'].baseKind, 'parent');
  assert.ok(['T-1', 'T-2'].includes(byId['T-4'].parentId ?? ''));
  assert.equal(byId['T-4'].mode, 'serial_stack');
  assert.ok(byId['T-4'].order > byId['T-1'].order);
  assert.ok(byId['T-4'].order > byId['T-2'].order);

  // Parallel groups keep T-1 and T-2 together and separate seam-colliding T-3
  assert.ok(plan.parallelGroups.some((g) => g.wave === 1 && g.taskIds.includes('T-1') && g.taskIds.includes('T-2') && !g.taskIds.includes('T-3')));
  assert.ok(plan.warnings.some((w) => w.includes('T-2') && w.includes('450')));
  assert.ok(plan.warnings.some((w) => w.includes('seam:a')));

  // Single string target scopes only its dependency closure
  const single = computeStackPlan(tasks, 'T-4');
  assert.equal(single.target, 'T-4');
  assert.deepEqual(single.entries.map((e) => e.id).sort(), ['T-1', 'T-2', 'T-4']);

  // Cyclic graph surfaces cycle IDs and warning
  const cyclicPlan = computeStackPlan([
    { id: 'C-1', title: 'One', status: 'To Do', deps: ['C-2'] },
    { id: 'C-2', title: 'Two', status: 'To Do', deps: ['C-1'] },
  ], 'C-1');
  assert.ok(cyclicPlan.cycles.length >= 1);
  assert.ok(cyclicPlan.warnings.some((w) => /cycle/i.test(w)));
});

test('createDependencyTrace respects typed deps, adds pendingDetailed and hardContractBlockers, and stays browser-self-contained', () => {
  const tasks = [
    { id: 'T-1', title: 'Contract', status: 'To Do', deps: [] },
    { id: 'T-2', title: 'Helper', status: 'To Do', deps: [] },
    {
      id: 'T-3',
      title: 'Consumer',
      status: 'To Do',
      typedDeps: [
        { id: 'T-1', kind: 'contract' },
        { id: 'T-2', kind: 'requires' },
        { id: 'T-4', kind: 'soft' },
        { id: 'T-5', kind: 'verifies' },
      ],
    },
    { id: 'T-4', title: 'Soft preference', status: 'To Do', deps: [] },
    { id: 'T-5', title: 'Harness target', status: 'To Do', deps: [] },
  ];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const waveById: Record<string, number> = { 'T-1': 1, 'T-2': 1, 'T-3': 2, 'T-4': 1, 'T-5': 1 };
  const trace = createDependencyTrace(byId, waveById);
  const consumer = byId.get('T-3');
  assert.ok(consumer);

  assert.deepEqual(trace.pending(consumer), ['T-1', 'T-2']);
  assert.deepEqual(trace.pendingDetailed(consumer), [
    { id: 'T-1', kind: 'contract' },
    { id: 'T-2', kind: 'requires' },
  ]);
  // pickupPath traverses only hard deps, never soft or verifies
  assert.deepEqual(trace.pickupPath('T-3', 'T-1')?.map((t) => t.id), ['T-1', 'T-3']);
  assert.equal(trace.pickupPath('T-3', 'T-4'), null);
  assert.equal(trace.pickupPath('T-3', 'T-5'), null);

  // Completing T-2 leaves contract blocker T-1
  const partial = trace.completionOutcome(consumer, new Set(['T-2']));
  assert.deepEqual(partial.blockersAfter, ['T-1']);
  assert.deepEqual(partial.hardContractBlockers, ['T-1']);
  assert.equal(partial.becomesReady, false);

  // Completing both T-1 and T-2 clears hardContractBlockers and makes T-3 ready (ignoring soft/verifies)
  const ready = trace.completionOutcome(consumer, new Set(['T-1', 'T-2']));
  assert.deepEqual(ready.blockersAfter, []);
  assert.deepEqual(ready.hardContractBlockers, []);
  assert.equal(ready.becomesReady, true);

  // Task with only soft/verifies deps is immediately ready
  const softOnly = {
    id: 'T-6',
    title: 'Shift-left',
    status: 'To Do',
    typedDeps: [{ id: 'T-1', kind: 'verifies' }, { id: 'T-2', kind: 'soft' }],
  };
  byId.set('T-6', softOnly);
  waveById['T-6'] = 1;
  assert.deepEqual(trace.pending(softOnly), []);
  assert.equal(trace.cue(softOnly).kind, 'ready');

  // Verify browser inline serialization compatibility (server.mjs injects createDependencyTrace.toString())
  const browserFactory = new Function(`${isRepoDone}\n${isOwningWorktree}\n${createDependencyTrace}\nreturn createDependencyTrace;`)();
  const browserTrace = browserFactory(byId, waveById);
  assert.equal(browserTrace.cue({ ...softOnly, worktrees: [{ matchSource: 'files' }] }).kind, 'ready');
  assert.deepEqual(browserTrace.pendingDetailed(byId.get('T-3')), [
    { id: 'T-1', kind: 'contract' },
    { id: 'T-2', kind: 'requires' },
  ]);
});
