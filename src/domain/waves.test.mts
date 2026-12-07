import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeAutoWaves, isOpenTaskStatus } from './waves.js';

describe('isOpenTaskStatus', () => {
  it('treats Done as closed case-insensitively and all other statuses as open', () => {
    assert.equal(isOpenTaskStatus('Done'), false);
    assert.equal(isOpenTaskStatus('done'), false);
    assert.equal(isOpenTaskStatus('  DONE  '), false);
    assert.equal(isOpenTaskStatus('In review'), true);
    assert.equal(isOpenTaskStatus('In Progress'), true);
    assert.equal(isOpenTaskStatus('To Do'), true);
    assert.equal(isOpenTaskStatus('Draft'), true);
    assert.equal(isOpenTaskStatus(''), true);
  });
});

describe('computeAutoWaves', () => {
  it('returns an empty plan for empty or all-Done input', () => {
    assert.deepEqual(computeAutoWaves([]), {
      waves: [],
      waveById: {},
      invalid: [],
    });

    assert.deepEqual(
      computeAutoWaves([
        { id: 'WBT-1', status: 'Done' },
        { id: 'WBT-2', status: 'done', deps: ['WBT-1'] },
      ]),
      {
        waves: [],
        waveById: {},
        invalid: [],
      },
    );
  });

  it('keeps In review tasks open so they still block downstream waves', () => {
    const plan = computeAutoWaves([
      { id: 'WBT-1', status: 'In review' },
      { id: 'WBT-2', status: 'To Do', deps: ['WBT-1'] },
    ]);

    assert.deepEqual(plan.waveById, { 'WBT-1': 1, 'WBT-2': 2 });
    assert.equal(plan.waves.length, 2);
    assert.deepEqual(
      plan.waves.map((w) => ({ wave: w.wave, ids: w.tasks.map((t) => t.id) })),
      [
        { wave: 1, ids: ['WBT-1'] },
        { wave: 2, ids: ['WBT-2'] },
      ],
    );
    assert.deepEqual(plan.waves[1].tasks[0].openDepIds, ['WBT-1']);
    assert.deepEqual(plan.invalid, []);
  });

  it('partitions multi-wave chains, ignores Done deps, and computes unlockCount and downstreamDepth', () => {
    const plan = computeAutoWaves([
      { id: 'WBT-0', status: 'Done' },
      { id: 'WBT-1', status: 'To Do', deps: ['WBT-0'] },
      { id: 'WBT-2', status: 'To Do', deps: ['WBT-1', 'WBT-0'] },
      { id: 'WBT-3', status: 'In Progress', deps: ['WBT-1'] },
      { id: 'WBT-4', status: 'To Do', deps: ['WBT-2', 'WBT-3'] },
    ]);

    assert.deepEqual(plan.waveById, {
      'WBT-1': 1,
      'WBT-2': 2,
      'WBT-3': 2,
      'WBT-4': 3,
    });
    assert.deepEqual(plan.invalid, []);

    const byId = new Map(plan.waves.flatMap((w) => w.tasks).map((t) => [t.id, t]));
    assert.deepEqual(byId.get('WBT-1')?.openDepIds, []);
    assert.equal(byId.get('WBT-1')?.unlockCount, 3);
    assert.equal(byId.get('WBT-1')?.downstreamDepth, 2);
    assert.equal(byId.get('WBT-2')?.unlockCount, 1);
    assert.equal(byId.get('WBT-2')?.downstreamDepth, 1);
    assert.equal(byId.get('WBT-4')?.unlockCount, 0);
    assert.equal(byId.get('WBT-4')?.downstreamDepth, 0);
  });

  it('reports missing dependency IDs and cycles in invalid without dropping valid tasks', () => {
    const plan = computeAutoWaves([
      { id: 'OK-1', status: 'To Do' },
      { id: 'MISS-1', status: 'To Do', deps: ['GHOST-1'] },
      { id: 'MISS-2', status: 'To Do', deps: ['MISS-1'] },
      { id: 'CYC-1', status: 'To Do', deps: ['CYC-2'] },
      { id: 'CYC-2', status: 'To Do', deps: ['CYC-1'] },
      { id: 'CYC-3', status: 'To Do', deps: ['CYC-1'] },
      { id: 'SELF-1', status: 'To Do', deps: ['SELF-1'] },
    ]);

    assert.deepEqual(plan.waveById, { 'OK-1': 1 });
    assert.deepEqual(plan.invalid, [
      { taskId: 'CYC-1', reason: 'cycle', cycleIds: ['CYC-1', 'CYC-2'] },
      { taskId: 'CYC-2', reason: 'cycle', cycleIds: ['CYC-1', 'CYC-2'] },
      { taskId: 'CYC-3', reason: 'cycle', cycleIds: ['CYC-1', 'CYC-2'] },
      { taskId: 'MISS-1', reason: 'missing_dependency', missingIds: ['GHOST-1'] },
      { taskId: 'MISS-2', reason: 'missing_dependency', missingIds: ['GHOST-1'] },
      { taskId: 'SELF-1', reason: 'cycle', cycleIds: ['SELF-1'] },
    ]);
  });

  it('marks disjoint seams and seam-free tasks in the same wave as parallelSafe', () => {
    const plan = computeAutoWaves([
      { id: 'WBT-1', status: 'To Do', seam: 'web-shell' },
      { id: 'WBT-2', status: 'To Do', seam: 'mcp-tools' },
      { id: 'WBT-3', status: 'To Do' },
    ]);

    assert.equal(plan.waves.length, 1);
    for (const task of plan.waves[0].tasks) {
      assert.equal(task.parallelSafe, true);
      assert.equal(task.serializedReason, undefined);
    }
  });

  it('picks one recommendedFirstId per shared seam by critical-path weight with deterministic ID tie-breaker', () => {
    const plan = computeAutoWaves([
      { id: 'WBT-1', status: 'To Do', seam: 'board-service' },
      { id: 'WBT-2', status: 'To Do', seam: 'board-service' },
      { id: 'WBT-3', status: 'To Do', deps: ['WBT-2'] },
      { id: 'WBT-4', status: 'To Do', deps: ['WBT-3'] },
      { id: 'TIE-B', status: 'To Do', seam: 'docs' },
      { id: 'TIE-A', status: 'To Do', seam: 'docs' },
    ]);

    const wave1 = new Map(plan.waves[0].tasks.map((t) => [t.id, t]));

    assert.equal(wave1.get('WBT-2')?.parallelSafe, true);
    assert.equal(wave1.get('WBT-2')?.serializedReason, undefined);
    assert.equal(wave1.get('WBT-1')?.parallelSafe, false);
    assert.deepEqual(wave1.get('WBT-1')?.serializedReason, {
      seam: 'board-service',
      recommendedFirstId: 'WBT-2',
    });

    assert.equal(wave1.get('TIE-A')?.parallelSafe, true);
    assert.equal(wave1.get('TIE-A')?.serializedReason, undefined);
    assert.equal(wave1.get('TIE-B')?.parallelSafe, false);
    assert.deepEqual(wave1.get('TIE-B')?.serializedReason, {
      seam: 'docs',
      recommendedFirstId: 'TIE-A',
    });
  });

  it('serializes wave tasks when an external activeSeamHolder locks their seam', () => {
    const plan = computeAutoWaves(
      [
        { id: 'WBT-1', status: 'To Do', seam: 'board-service' },
        { id: 'WBT-2', status: 'To Do', seam: 'board-service' },
        { id: 'WBT-3', status: 'To Do', deps: ['WBT-2'] },
        { id: 'WBT-4', status: 'To Do', seam: 'web-shell' },
      ],
      {
        activeSeamHolders: new Map([['board-service', 'WBT-99']]),
      },
    );

    const wave1 = new Map(plan.waves[0].tasks.map((t) => [t.id, t]));
    assert.equal(wave1.get('WBT-2')?.parallelSafe, false);
    assert.deepEqual(wave1.get('WBT-2')?.serializedReason, {
      seam: 'board-service',
      holderId: 'WBT-99',
      recommendedFirstId: 'WBT-2',
    });
    assert.equal(wave1.get('WBT-1')?.parallelSafe, false);
    assert.deepEqual(wave1.get('WBT-1')?.serializedReason, {
      seam: 'board-service',
      holderId: 'WBT-99',
      recommendedFirstId: 'WBT-2',
    });
    assert.equal(wave1.get('WBT-4')?.parallelSafe, true);
    assert.equal(wave1.get('WBT-4')?.serializedReason, undefined);
  });

  it('keeps an in-wave active seam holder parallelSafe while serializing its siblings', () => {
    const plan = computeAutoWaves(
      [
        { id: 'WBT-1', status: 'In Progress', seam: 'board-service' },
        { id: 'WBT-2', status: 'To Do', seam: 'board-service' },
        { id: 'WBT-3', status: 'To Do', deps: ['WBT-2'] },
      ],
      {
        activeSeamHolders: new Map([['board-service', 'WBT-1']]),
      },
    );

    const wave1 = new Map(plan.waves[0].tasks.map((t) => [t.id, t]));
    assert.equal(wave1.get('WBT-1')?.parallelSafe, true);
    assert.equal(wave1.get('WBT-1')?.serializedReason, undefined);
    assert.equal(wave1.get('WBT-2')?.parallelSafe, false);
    assert.deepEqual(wave1.get('WBT-2')?.serializedReason, {
      seam: 'board-service',
      holderId: 'WBT-1',
      recommendedFirstId: 'WBT-1',
    });
  });

  it('breaks equal downstreamDepth ties by unlockCount and stays invariant to input order', () => {
    const tasks = [
      { id: 'WBT-1', status: 'To Do', seam: 'api' },
      { id: 'WBT-2', status: 'To Do', seam: 'api' },
      { id: 'WBT-3', status: 'To Do', deps: ['WBT-1'] },
      { id: 'WBT-4', status: 'To Do', deps: ['WBT-2'] },
      { id: 'WBT-5', status: 'To Do', deps: ['WBT-2'] },
    ];

    const forward = computeAutoWaves(tasks);
    const reversed = computeAutoWaves([...tasks].reverse());

    assert.deepEqual(forward, reversed);
    const wave1 = new Map(forward.waves[0].tasks.map((t) => [t.id, t]));
    assert.equal(wave1.get('WBT-2')?.parallelSafe, true);
    assert.equal(wave1.get('WBT-1')?.parallelSafe, false);
    assert.deepEqual(wave1.get('WBT-1')?.serializedReason, {
      seam: 'api',
      recommendedFirstId: 'WBT-2',
    });
  });
});
