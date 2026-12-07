import test from 'node:test';
import assert from 'node:assert/strict';
import {
  selectMilestoneScope,
  computeWavePlan,
  formatWaveLabel,
  recommendNextTasks,
  matchTicketIdsInText,
  matchPrTicketLinks,
  matchWorktreeToTasks,
  classifyWorktreeCleanup,
  classifyCloseCandidates,
  deriveTaskMergeState,
  computeCheckpointProgress,
  validateStageOrdering,
} from './graph.js';
import { parseTaskMarkdown } from './task.js';

const sampleTasks = [
  { id: 'T-1', title: 'Base', status: 'Done', deps: [], labels: ['area:core', 'release:v1'] },
  { id: 'T-2', title: 'Spec', status: 'To Do', deps: ['T-1'], labels: ['area:spec', 'release:v1'] },
  { id: 'T-3', title: 'Feature A', status: 'To Do', deps: [], labels: ['area:sim', 'release:v1'] },
  { id: 'T-4', title: 'Feature B', status: 'To Do', deps: ['T-3'], labels: ['area:sim', 'release:v1'] },
  { id: 'T-5', title: 'Engine', status: 'To Do', deps: ['T-2', 'T-4'], labels: ['area:sim', 'release:v1'] },
  { id: 'T-6', title: 'Proof', status: 'To Do', deps: ['T-5'], labels: ['area:qa', 'release:v1'] },
  { id: 'T-99', title: 'Outside', status: 'To Do', deps: [], labels: ['area:other', 'release:v2'] },
];

test('selectMilestoneScope computes transitive closure for target ticket', () => {
  const scoped = selectMilestoneScope(sampleTasks, { target: 'T-6' });
  const ids = scoped.map((t) => t.id).sort();
  assert.deepEqual(ids, ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6']);
});

test('selectMilestoneScope filters by label and pulls unmet upstream deps', () => {
  const tasks = [
    ...sampleTasks,
    { id: 'T-10', title: 'Pre-req', status: 'To Do', deps: [], labels: ['release:v0'] },
    { id: 'T-11', title: 'V2 Item', status: 'To Do', deps: ['T-10'], labels: ['release:v2'] },
  ];
  const scoped = selectMilestoneScope(tasks, { label: 'release:v2', includeDependencies: true });
  assert.deepEqual(scoped.map((t) => t.id).sort(), ['T-10', 'T-11', 'T-99']);
});

test('selectMilestoneScope matches a release label against a native ticket release field', () => {
  const native = parseTaskMarkdown('---\nid: TASK-7\ntitle: Native\nstatus: To Do\nrelease: v0.5\nlabels: []\n---\n', '.waveboard/tasks/TASK-7.md');
  const other = parseTaskMarkdown('---\nid: TASK-8\ntitle: Later\nstatus: To Do\nrelease: v0.6\nlabels: []\n---\n', '.waveboard/tasks/TASK-8.md');
  const tasks = [native, other, { id: 'T-1', status: 'To Do', deps: [], labels: ['release:v0.5'] }];
  assert.deepEqual(selectMilestoneScope(tasks, { label: 'release:v0.5' }).map((t) => t.id).sort(), ['T-1', 'TASK-7']);
  assert.deepEqual(selectMilestoneScope(tasks, { label: 'area:v0.5' }).map((t) => t.id), []);
});

test('recommendations default to the current release and keep parked dependencies blocking', () => {
  const tasks = [
    { id: 'T-1', status: 'To Do', horizon: 'later', release: 'v0.4.0' },
    { id: 'T-2', status: 'To Do', horizon: 'later', release: 'v0.3.0' },
    { id: 'T-3', status: 'To Do', horizon: 'next', release: 'v0.4.0' },
    { id: 'T-4', status: 'To Do', release: 'v0.3.0', deps: ['T-1'] },
    { id: 'T-5', status: 'To Do', labels: ['release:v0.3.0'] },
    { id: 'T-6', status: 'To Do', horizon: 'now' },
  ];
  const plan = computeWavePlan(tasks);
  const current = { tasks, plan, releaseVocab: { beingCut: 'v0.3.0' } };
  const picks = recommendNextTasks(current).picks;
  assert.deepEqual(picks.map(({ id }) => id), ['T-5']);
  const unscoped = recommendNextTasks({ tasks, plan }).picks;
  assert.deepEqual(unscoped.map(({ id }) => id), ['T-3', 'T-5', 'T-6']);
});

test('recommendations rank active stages first and honor an explicit parked stage and occupied seam', () => {
  const tasks = [
    { id: 'T-1', status: 'To Do' },
    { id: 'T-2', status: 'To Do', deps: ['T-1'] },
    { id: 'T-3', status: 'To Do' },
    { id: 'T-4', status: 'To Do', horizon: 'later', seam: 'packaging' },
  ];
  const checkpoints = [
    { id: 'active', code: 'S1', active: true, gateIds: ['T-3'] },
    { id: 'parked', code: 'S6', gateIds: ['T-4'] },
  ];
  const snapshot = { tasks, checkpoints, plan: computeWavePlan(tasks) };
  assert.deepEqual(recommendNextTasks(snapshot).picks.map(({ id }) => id), ['T-3', 'T-1']);
  assert.deepEqual(recommendNextTasks(snapshot, { stage: 'S6' }).picks.map(({ id }) => id), ['T-4']);
  assert.deepEqual(recommendNextTasks(snapshot, { stage: 'parked', excludeSeams: ['packaging'] }).picks, []);
  assert.deepEqual(recommendNextTasks(snapshot, { stage: 'missing' }).picks, []);
});

test('recommendNextTasks boosts ready failing-receipt tasks ahead of graph fan-out and applies no boost when exitCode === 0', () => {
  const tasks = [
    { id: 'T-fanout', status: 'To Do', deps: [] },
    { id: 'T-dep-1', status: 'To Do', deps: ['T-fanout'] },
    { id: 'T-dep-2', status: 'To Do', deps: ['T-fanout'] },
    { id: 'T-failing', status: 'To Do', deps: [] },
    { id: 'T-blocked-failing', status: 'To Do', deps: ['T-fanout'] },
  ];
  const plan = computeWavePlan(tasks);

  const failingSnapshot = {
    tasks,
    plan,
    executionReceipt: {
      exitCode: 1,
      failingTaskIds: ['T-failing', 'T-blocked-failing'],
    },
  };
  const boosted = recommendNextTasks(failingSnapshot).picks;
  assert.deepEqual(boosted.map(({ id }) => id), ['T-failing', 'T-fanout']);
  assert.ok(boosted[0].reasons.includes('named by failing verification receipt'));
  assert.ok(!boosted[1].reasons.includes('named by failing verification receipt'));

  const passingSnapshot = {
    tasks,
    plan,
    executionReceipt: {
      exitCode: 0,
      failingTaskIds: ['T-failing'],
    },
  };
  const unboosted = recommendNextTasks(passingSnapshot).picks;
  assert.deepEqual(unboosted.map(({ id }) => id), ['T-fanout', 'T-failing']);
  assert.ok(!unboosted[1].reasons.includes('named by failing verification receipt'));
});

test('computeWavePlan derives exact waves, critical path, and unlock counts', () => {
  const scoped = selectMilestoneScope(sampleTasks, { target: 'T-6' });
  const seams = [{ id: 'engine', label: 'Serialize: engine', detail: 'Shared loop', matchIds: ['T-5'] }];
  const plan = computeWavePlan(scoped, {
    target: 'T-6',
    lanes: [
      { id: 'spec', code: 'Lane A', name: 'Specs', matchLabels: ['area:spec'] },
      { id: 'sim', code: 'Lane B', name: 'Simulation', matchLabels: ['area:sim'] },
      { id: 'qa', code: 'Final', name: 'QA', matchLabels: ['area:qa'] },
    ],
    seams,
  });

  assert.equal(plan.cycles.length, 0);
  // T-1 Done -> wave 0; T-2, T-3 -> wave 1; T-4 -> wave 2; T-5 -> wave 3; T-6 -> wave 4
  assert.equal(plan.waveById['T-1'], 0);
  assert.equal(plan.waveById['T-2'], 1);
  assert.equal(plan.waveById['T-3'], 1);
  assert.equal(plan.waveById['T-4'], 2);
  assert.equal(plan.waveById['T-5'], 3);
  assert.equal(plan.waveById['T-6'], 4);
  assert.deepEqual(plan.waveLabelById, {
    'T-1': 'Completed',
    'T-2': 'Ready now',
    'T-3': 'Ready now',
    'T-4': 'Next up',
    'T-5': '2 steps out',
    'T-6': '3 steps out',
  });
  assert.equal(formatWaveLabel(0), 'Completed');
  assert.equal(formatWaveLabel(1), 'Ready now');
  assert.equal(formatWaveLabel(2), 'Next up');
  assert.equal(formatWaveLabel(3), '2 steps out');
  assert.equal(formatWaveLabel(1.9), 'Ready now');
  assert.equal(formatWaveLabel(-1), '');
  assert.equal(formatWaveLabel(Number.NaN), '');
  assert.equal(formatWaveLabel(Number.POSITIVE_INFINITY), '');
  assert.equal(formatWaveLabel(null), '');
  assert.equal(formatWaveLabel(undefined), '');

  // Critical path is T-3 -> T-4 -> T-5 -> T-6 (4 waves)
  assert.deepEqual(plan.criticalPath, ['T-3', 'T-4', 'T-5', 'T-6']);
  assert.deepEqual(plan.directUnblocks['T-3'], ['T-4']);
  assert.equal(plan.transitiveUnlockCount['T-3'], 3);
  assert.equal(plan.laneById['T-2'], 'spec');
  assert.equal(plan.seamById['T-5'], 'engine');
});

test('computeWavePlan detects cycles safely without infinite recursion', () => {
  const cyclic = [
    { id: 'A', title: 'A', status: 'To Do', deps: ['B'], labels: [] },
    { id: 'B', title: 'B', status: 'To Do', deps: ['A'], labels: [] },
  ];
  const plan = computeWavePlan(cyclic, {});
  assert.ok(plan.cycles.length >= 1);
  assert.ok(plan.waveById['A'] >= 1);
  assert.ok(plan.waveById['B'] >= 1);
});

test('matchTicketIdsInText avoids substring collisions like TASK-1 inside TASK-159', () => {
  const known = ['TASK-1', 'TASK-15', 'TASK-159', 'TASK-039.06.01.02'];
  assert.deepEqual(
    matchTicketIdsInText('feature/task-159-preparation-source-conflicts', known),
    ['TASK-159']
  );
  assert.deepEqual(
    matchTicketIdsInText('worktree/task-039.06.01.02-retry', known),
    ['TASK-039.06.01.02']
  );
  assert.deepEqual(
    matchTicketIdsInText('chore/unrelated-branch', known),
    []
  );
});

test('matchPrTicketLinks parses Closes, Related, and No-close trailers without false body hits', () => {
  const known = ['TASK-184', 'TASK-176', 'TASK-039.06.03.01', 'TASK-039.06.03.02'];

  const planningPr = {
    headRefName: 'chore/promote-terminal-slice',
    title: 'docs: promote terminal pro run slice',
    body: 'Wires TASK-176 order.\n\n## Backlog\nRelated: TASK-184\nNo-close: TASK-184 - planning only\n',
  };
  assert.deepEqual(matchPrTicketLinks(planningPr, known), [
    { taskId: 'TASK-184', fromHeader: false, closes: false, related: true, noClose: true },
  ]);

  const closingPr = {
    headRefName: 'feature/TASK-039.06.03.01-runner-outcome-linkage',
    title: 'feat(sim): wire outcome resolver',
    body: 'Unblocks TASK-039.06.03.02 downstream.\n\nCloses: TASK-039.06.03.01\n',
  };
  assert.deepEqual(matchPrTicketLinks(closingPr, known), [
    { taskId: 'TASK-039.06.03.01', fromHeader: true, closes: true, related: false, noClose: false },
  ]);

  const stackedLayerPr = {
    headRefName: 'feature/TASK-039.06.03.01-outcome-resolver',
    title: 'feat(sim): add outcome resolver',
    body: 'Related: TASK-039.06.03.01\n',
  };
  assert.deepEqual(matchPrTicketLinks(stackedLayerPr, known), [
    { taskId: 'TASK-039.06.03.01', fromHeader: true, closes: false, related: true, noClose: false },
  ]);

  const bulkPlanningPr = {
    headRefName: 'docs/pro-demo-plan',
    title: 'docs: wire pro demo dependencies',
    body: '## Backlog\nRelated: TASK-184, TASK-176, TASK-039.06.03.01, TASK-039.06.03.02\n',
  };
  const bulkLinks = matchPrTicketLinks(bulkPlanningPr, known);
  assert.equal(bulkLinks.length, 4);
  assert.equal(bulkLinks.every((l) => l.noClose === true && l.closes === false), true);
});

test('deriveTaskMergeState distinguishes repo Done, merged awaiting close, partial stack, and no-close', () => {
  assert.equal(deriveTaskMergeState({ status: 'Done' }, [{ number: 1, closes: true, noClose: false }]), 'done');
  assert.equal(deriveTaskMergeState({ status: 'To Do' }, [{ number: 10, closes: true, noClose: false }]), 'merged_awaiting_close');
  assert.equal(deriveTaskMergeState({ status: 'To Do' }, [{ number: 11, fromHeader: true, closes: false, noClose: false }]), 'merged_partial');
  assert.equal(deriveTaskMergeState({ status: 'To Do' }, [{ number: 12, closes: false, noClose: true }]), '');
  // Related-only planning/docs PRs (no branch/title header match and no Closes:) must NOT mark an open task merged_partial.
  assert.equal(deriveTaskMergeState({ status: 'To Do' }, [{ number: 342, fromHeader: false, related: true, closes: false, noClose: false }]), '');
  assert.equal(deriveTaskMergeState({ status: 'To Do' }, []), '');
});

test('computeCheckpointProgress scores cross-lane checkpoints and marks first incomplete active', () => {
  const scoped = selectMilestoneScope(sampleTasks, { target: 'T-6' });
  const plan = computeWavePlan(scoped, {
    target: 'T-6',
    lanes: [
      { id: 'spec', code: 'Lane A', name: 'Specs', matchLabels: ['area:spec'] },
      { id: 'sim', code: 'Lane B', name: 'Simulation', matchLabels: ['area:sim'] },
      { id: 'qa', code: 'Final', name: 'QA', matchLabels: ['area:qa'] },
    ],
  });
  const cps = computeCheckpointProgress(
    scoped,
    [
      { id: 'c0', code: 'C0', name: 'Done gate', waves: 'Wave 0', goal: 'Already done', gateIds: ['T-1'] },
      { id: 'c1', code: 'C1', name: 'Integrated early cut', waves: 'Waves 1–2', goal: 'Spec + Feature', gateIds: ['T-2', 'T-3', 'T-4', 'NOPE'] },
      { id: 'c2', code: 'C2', name: 'Final gate', waves: 'Waves 3–4', goal: 'Engine + QA', gateIds: ['T-5', 'T-6'] },
    ],
    plan.waveById,
    plan.laneById
  );
  assert.equal(cps.length, 3);
  assert.equal(cps[0].done, 1);
  assert.equal(cps[0].total, 1);
  assert.equal(cps[0].active, false);

  assert.equal(cps[1].total, 3);
  assert.equal(cps[1].done, 0);
  assert.deepEqual(cps[1].readyIds, ['T-2', 'T-3']);
  assert.deepEqual(cps[1].lanes.sort(), ['sim', 'spec']);
  assert.equal(cps[1].active, true);

  assert.equal(cps[2].active, false);
});

test('validateStageOrdering catches backwards stage dependencies and unassigned open tasks', () => {
  const scoped = selectMilestoneScope(sampleTasks, { target: 'T-6' });
  // T-4 depends on T-3; placing T-4 in S1 and T-3 in S2 is a backwards violation; omitting T-6 is unassigned
  const bad = validateStageOrdering(scoped, [
    { id: 's1', code: 'S1', gateIds: ['T-2', 'T-4'] },
    { id: 's2', code: 'S2', gateIds: ['T-3', 'T-5'] },
  ]);
  assert.equal(bad.backwards.length, 1);
  assert.equal(bad.backwards[0].taskId, 'T-4');
  assert.equal(bad.backwards[0].depId, 'T-3');
  assert.deepEqual(bad.unassignedIds, ['T-6']);

  const good = validateStageOrdering(scoped, [
    { id: 's1', code: 'S1', gateIds: ['T-2', 'T-3'] },
    { id: 's2', code: 'S2', gateIds: ['T-4', 'T-5', 'T-6'] },
  ]);
  assert.equal(good.backwards.length, 0);
  assert.deepEqual(good.unassignedIds, []);
  assert.deepEqual(good.duplicateIds, []);
});

test('matchWorktreeToTasks matches by ID, touched task files, commit subjects, and unambiguous branch slug', () => {
  const tasks = [
    { id: 'TASK-039.05.01', title: 'Define sample catalog schema and activation policy', status: 'To Do' },
    { id: 'TASK-039.13.01', title: 'Implement event/stat/hash conformance harness CLI and artifacts', status: 'To Do' },
    { id: 'TASK-039.13.02', title: 'Implement replay/resume conformance harness CLI and artifacts', status: 'To Do' },
    { id: 'TASK-161', title: 'Transcribe simulation symbol definitions into a repo contract', status: 'To Do' },
  ];

  // Tier 1: explicit ID in branch
  assert.deepEqual(
    matchWorktreeToTasks({ branch: 'feature/TASK-161-simulation-symbols-contract', path: '/repo/.claude/worktrees/random-ff3559' }, tasks),
    { taskIds: ['TASK-161'], matchSource: 'id' }
  );

  // Modified ticket file without ownership evidence.
  assert.deepEqual(
    matchWorktreeToTasks({
      branch: 'dev/scratch',
      path: '/repo/.claude/worktrees/unrelated-ui-work-ab9f72',
      touchedTaskPaths: ['backlog/tasks/task-039.05.01 - Define-sample-catalog-schema-and-activation-policy.md'],
      unmergedSubjects: [],
    }, tasks),
    { taskIds: ['TASK-039.05.01'], matchSource: 'files' }
  );

  // Unambiguous branch slug without ticket ID.
  assert.deepEqual(
    matchWorktreeToTasks({
      branch: 'dev/replay-resume-conformance-cli-dee456',
      path: '/repo/.claude/worktrees/unrelated-design-5ddcc2',
      touchedTaskPaths: [],
      unmergedSubjects: [],
    }, tasks),
    { taskIds: ['TASK-039.13.02'], matchSource: 'branch-slug' }
  );

  // Tier 1b: Codex detached worktree with hyphenated dotted ID in parent directory (must not match parent prefix TASK-039.06.03)
  assert.deepEqual(
    matchWorktreeToTasks({
      branch: 'detached',
      path: '/tmp/agent-home/.codex/worktrees/task-039-06-03-02-sample-sequence/SampleApp',
      touchedTaskPaths: [],
      unmergedSubjects: [],
    }, [
      ...tasks,
      { id: 'TASK-039.06.03', title: 'Sample parent', status: 'To Do' },
      { id: 'TASK-039.06.03.02', title: 'Sample sequence', status: 'To Do' },
    ]),
    { taskIds: ['TASK-039.06.03.02'], matchSource: 'id' }
  );

  // Unrelated branch must not false-match
  assert.deepEqual(
    matchWorktreeToTasks({
      branch: 'dev/response-style-pragmatic-4b1836',
      path: '/repo/.claude/worktrees/response-style-pragmatic-4b1836',
      touchedTaskPaths: [],
      unmergedSubjects: [],
    }, tasks),
    { taskIds: [], matchSource: '' }
  );
});

test('a current branch ticket takes precedence over a reused worktree directory', () => {
  const tasks = [
    { id: 'TASK-010.02', title: 'Original worktree task' },
    { id: 'TASK-020', title: 'Current branch task' },
  ];
  const path = '/repo/.claude/worktrees/task-010-02-original';
  assert.deepEqual(
    matchWorktreeToTasks({ path, branch: 'feature/TASK-020-current' }, tasks),
    { taskIds: ['TASK-020'], matchSource: 'id' },
  );
  assert.deepEqual(
    matchWorktreeToTasks({ path, branch: 'detached' }, tasks),
    { taskIds: ['TASK-010.02'], matchSource: 'id' },
  );
});

test('a named branch cannot claim a task from its worktree directory', () => {
  const tasks = ['TASK-010.02', 'TASK-020'];
  const checkout = {
    path: '/repo/.claude/worktrees/task-010-02-original',
    branch: 'dev/unrelated-checkout',
  };
  assert.deepEqual(
    matchWorktreeToTasks(checkout, tasks),
    { taskIds: [], matchSource: '' },
  );
  assert.deepEqual(
    matchWorktreeToTasks({ ...checkout, unmergedSubjects: ['fix: complete TASK-020'] }, tasks),
    { taskIds: ['TASK-020'], matchSource: 'commits' },
  );
});

test('worktree ownership evidence takes precedence over touched ticket files', () => {
  const tasks = [
    { id: 'TASK-001', title: 'Edit upstream ticket metadata' },
    { id: 'TASK-002', title: 'Implement replay conformance harness' },
  ];
  const touchedTaskPaths = ['backlog/tasks/task-001 - Edit-upstream-ticket-metadata.md'];
  assert.deepEqual(
    matchWorktreeToTasks({ branch: 'detached', touchedTaskPaths, unmergedSubjects: ['TASK-002: add replay tests'] }, tasks),
    { taskIds: ['TASK-002'], matchSource: 'commits', advisoryTaskIds: ['TASK-001'] },
  );
  assert.deepEqual(
    matchWorktreeToTasks({ branch: 'feature/replay-conformance-harness', touchedTaskPaths }, tasks),
    { taskIds: ['TASK-002'], matchSource: 'branch-slug', advisoryTaskIds: ['TASK-001'] },
  );
  assert.deepEqual(
    matchWorktreeToTasks({ branch: 'feature/TASK-001', touchedTaskPaths }, tasks),
    { taskIds: ['TASK-001'], matchSource: 'id' },
  );
});

test('classifyWorktreeCleanup separates safe Done cleanup, Done with local changes, and active in-flight worktrees', () => {
  const tasks = [
    { id: 'TASK-158', title: 'Usage caps', status: 'Done' },
    { id: 'TASK-159', title: 'Prep policy', status: 'Done' },
    { id: 'TASK-161', title: 'Symbols', status: 'To Do' },
  ];
  const linked = [
    { path: '/repo/.claude/worktrees/wt-159', branch: 'feature/TASK-159-prep', head: 'aaaa1111', dirtyCount: 0, aheadCount: 0, taskIds: ['TASK-159'] },
    { path: '/repo/.claude/worktrees/wt-158', branch: 'worktree/task-158-usage', head: 'bbbb2222', dirtyCount: 0, aheadCount: 1, taskIds: ['TASK-158'] },
    { path: '/repo/.claude/worktrees/wt-161', branch: 'feature/TASK-161-symbols', head: 'cccc3333', dirtyCount: 2, aheadCount: 3, taskIds: ['TASK-161'] },
    { path: '/repo/.claude/worktrees/wt-old', branch: 'dev/response-style-4b1836', head: 'dddd4444', dirtyCount: 0, aheadCount: 0, taskIds: [] },
  ];

  const report = classifyWorktreeCleanup(linked, tasks);
  assert.equal(report.safeCount, 1);
  assert.equal(report.needsReviewCount, 1);
  assert.equal(report.untrackedSafeCount, 1);
  assert.equal(report.activeCount, 1);
  assert.equal(report.items.find((x) => x.path.endsWith('wt-159'))?.category, 'safe_done');
  assert.equal(report.items.find((x) => x.path.endsWith('wt-158'))?.category, 'done_with_local_changes');
  assert.equal(report.items.find((x) => x.path.endsWith('wt-old'))?.category, 'safe_merged_untracked');
  assert.equal(report.items.some((x) => x.path.endsWith('wt-161')), false);
});

test('classifyCloseCandidates distinguishes ready_to_close (all ACs + merged PR), merged_unmet_ac, and ac_done_no_pr', () => {
  const tasks = [
    {
      id: 'TASK-1',
      title: 'Merged and all ACs met',
      status: 'To Do',
      mergeState: 'merged_awaiting_close',
      mergedPrs: [{ number: 384, closes: true, noClose: false, url: 'https://example/384' }],
      guide: { f: 'backlog/tasks/task-1.md', ac: [{ d: 1, t: 'A' }, { d: 1, t: 'B' }] },
    },
    {
      id: 'TASK-2',
      title: 'Merged but AC unchecked',
      status: 'In Progress',
      mergeState: 'merged_awaiting_close',
      mergedPrs: [{ number: 385, closes: true, noClose: false, url: 'https://example/385' }],
      guide: { f: 'backlog/tasks/task-2.md', ac: [{ d: 1, t: 'A' }, { d: 0, t: 'B' }] },
    },
    {
      id: 'TASK-3',
      title: 'All ACs checked without closing PR',
      status: 'In Progress',
      mergeState: '',
      mergedPrs: [],
      guide: { f: 'backlog/tasks/task-3.md', ac: [{ d: 1, t: 'A' }] },
    },
    {
      id: 'TASK-4',
      title: 'Already Done',
      status: 'Done',
      mergeState: 'done',
      mergedPrs: [{ number: 380, closes: true, noClose: false }],
      guide: { f: 'backlog/tasks/task-4.md', ac: [{ d: 1, t: 'A' }] },
    },
    {
      id: 'TASK-5',
      title: 'Normal open task',
      status: 'To Do',
      mergeState: '',
      mergedPrs: [],
      guide: { f: 'backlog/tasks/task-5.md', ac: [{ d: 0, t: 'A' }] },
    },
  ];

  const report = classifyCloseCandidates(tasks);
  assert.equal(report.readyCount, 1);
  assert.equal(report.needsReviewCount, 2);
  assert.equal(report.items.length, 3);
  assert.equal(report.items[0].id, 'TASK-1');
  assert.equal(report.items[0].category, 'ready_to_close');
  assert.equal(report.items[0].ready, true);
  assert.equal(report.items.find((i) => i.id === 'TASK-2')?.category, 'merged_unmet_ac');
  assert.equal(report.items.find((i) => i.id === 'TASK-3')?.category, 'ac_done_no_pr');
});

test('deriveTaskMergeState and classifyCloseCandidates honor landed closing commits under closeOn commit vs pr', () => {
  const landed = [{ sha: 'abcdef1234567890', shortSha: 'abcdef12', subject: 'feat: land wave', closes: true }];

  assert.equal(
    deriveTaskMergeState({ status: 'In Progress' }, [], { landedCommits: landed, closeOn: 'commit' }),
    'merged_awaiting_close',
  );
  assert.equal(
    deriveTaskMergeState({ status: 'In Progress' }, [], { landedCommits: landed, closeOn: 'pr' }),
    '',
  );
  assert.equal(
    deriveTaskMergeState({ status: 'In Progress' }, [{ number: 99, closes: true, noClose: false }], { landedCommits: landed, closeOn: 'pr' }),
    'merged_awaiting_close',
  );
  assert.equal(
    deriveTaskMergeState({ status: 'Done' }, [], { landedCommits: landed, closeOn: 'commit' }),
    'done',
  );

  const tasks = [
    {
      id: 'WBT-1',
      title: 'Landed commit with all ACs done',
      status: 'In Progress',
      mergedPrs: [],
      landedCommits: landed,
      guide: { f: '.waveboard/tasks/WBT-1.md', ac: [{ d: 1, t: 'A' }] },
    },
    {
      id: 'WBT-2',
      title: 'Landed commit with unmet AC',
      status: 'In Progress',
      mergedPrs: [],
      landedCommits: landed,
      guide: { f: '.waveboard/tasks/WBT-2.md', ac: [{ d: 0, t: 'A' }] },
    },
  ];

  const commitMode = classifyCloseCandidates(tasks, { closeOn: 'commit' });
  assert.equal(commitMode.readyCount, 1);
  assert.equal(commitMode.items.find((i) => i.id === 'WBT-1')?.category, 'ready_to_close');
  assert.equal(commitMode.items.find((i) => i.id === 'WBT-1')?.ready, true);
  assert.match(commitMode.items.find((i) => i.id === 'WBT-1')?.reason || '', /abcdef12/);
  assert.equal(commitMode.items.find((i) => i.id === 'WBT-2')?.category, 'merged_unmet_ac');

  const prMode = classifyCloseCandidates(tasks, { closeOn: 'pr' });
  assert.equal(prMode.readyCount, 0);
  assert.equal(prMode.items.find((i) => i.id === 'WBT-1')?.category, 'ac_done_no_pr');
  assert.equal(prMode.items.find((i) => i.id === 'WBT-2'), undefined);

  // Even when a caller supplies a commit-derived mergeState, closeOn='pr' must require a closing PR.
  const staleState = classifyCloseCandidates(
    [{ ...tasks[0], mergeState: 'merged_awaiting_close' }],
    { closeOn: 'pr' },
  );
  assert.equal(staleState.readyCount, 0);
  assert.equal(staleState.items[0]?.category, 'ac_done_no_pr');
});
