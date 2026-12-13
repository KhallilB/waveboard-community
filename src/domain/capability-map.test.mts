import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildCapabilityMap,
  type CapabilityDocInput,
  type CapabilityTaskInput,
  formatLegacyFieldsDeprecationWarning,
  LEGACY_TRACEABILITY_FIELDS,
} from './capability-map.js';

test('journey and slice stay the release grouping: only vertical is deprecated (ADR-0009)', () => {
  assert.deepEqual([...LEGACY_TRACEABILITY_FIELDS], ['vertical']);
  assert.equal(formatLegacyFieldsDeprecationWarning(['journey', 'slice']), null);
  const warning = formatLegacyFieldsDeprecationWarning(['vertical', 'slice']);
  assert.match(String(warning), /\bvertical\b/);
  assert.doesNotMatch(String(warning), /journey|slice/);
});

test('buildCapabilityMap rolls up proven, in_progress, and needs_proof capabilities', () => {
  const capabilities: CapabilityDocInput[] = [
    {
      id: 'cap-start',
      title: 'Single-step task start',
      anchor: 'product:capabilities/wave-overview.md#overview',
    },
    {
      id: 'cap-review',
      title: 'Review tab',
      filePath: 'docs/capabilities/review.md',
    },
    {
      id: 'cap-sync',
      title: 'Docs sync',
      anchor: 'docs/capabilities/sync.md',
    },
    {
      id: 'cap-empty',
      title: 'Unstarted capability',
    },
  ];

  const tasks: CapabilityTaskInput[] = [
    {
      id: 'WBT-1',
      title: 'Implement single-step start',
      status: 'Done',
      capability: 'cap-start',
      ac: [
        { id: 'AC-001', text: 'Starts in one click', done: true, test: 'test/start.test.ts' },
        { id: 'AC-002', text: 'Creates worktree', done: true },
      ],
      evidence: [{ class: 'unit', target: 'test/start.test.ts' }],
    },
    {
      id: 'WBT-2',
      title: 'Build review summary',
      status: 'In Progress',
      docs: ['docs/capabilities/review.md'],
      ac: [{ id: 'AC-001', text: 'Shows diff summary', done: false }],
    },
    {
      id: 'WBT-3',
      title: 'Add sync command',
      status: 'To Do',
      docs: ['repo:docs/capabilities/sync.md'],
      ac: [{ id: 'AC-001', text: 'Syncs index', done: false }],
    },
    {
      id: 'WBT-9',
      title: 'Orphaned cleanup task',
      status: 'To Do',
    },
  ];

  const map = buildCapabilityMap({ capabilities, tasks });

  const byId = new Map(map.capabilities.map((c) => [c.id, c]));

  const start = byId.get('cap-start');
  assert.ok(start);
  assert.equal(start.status, 'proven');
  assert.deepEqual(start.counts, { total: 1, done: 1, active: 0, open: 0 });
  assert.deepEqual(start.acCoverage, { total: 2, done: 2, verified: 2, ratio: 1 });
  assert.deepEqual(start.unprovenTaskIds, []);

  const review = byId.get('cap-review');
  assert.ok(review);
  assert.equal(review.status, 'in_progress');
  assert.deepEqual(review.counts, { total: 1, done: 0, active: 1, open: 1 });
  assert.deepEqual(review.acCoverage, { total: 1, done: 0, verified: 0, ratio: 0 });

  const sync = byId.get('cap-sync');
  assert.ok(sync);
  assert.equal(sync.status, 'needs_proof');
  assert.deepEqual(sync.counts, { total: 1, done: 0, active: 0, open: 1 });

  const empty = byId.get('cap-empty');
  assert.ok(empty);
  assert.equal(empty.status, 'needs_proof');
  assert.deepEqual(empty.counts, { total: 0, done: 0, active: 0, open: 0 });

  assert.deepEqual(
    map.unlinkedTasks.map((t) => t.id),
    ['WBT-9'],
  );
  assert.deepEqual(map.summary, {
    totalCapabilities: 4,
    proven: 1,
    in_progress: 1,
    needs_proof: 2,
    unlinkedTasks: 1,
  });
});

test('Done tasks missing proof or with unchecked ACs roll up to needs_proof', () => {
  const capabilities: CapabilityDocInput[] = [
    { id: 'cap-no-evidence' },
    { id: 'cap-unchecked-ac' },
    { id: 'cap-unverified-target' },
    { id: 'cap-explicit-false' },
  ];

  const tasks: CapabilityTaskInput[] = [
    {
      id: 'WBT-10',
      status: 'Done',
      capability: 'cap-no-evidence',
      ac: [{ id: 'AC-001', text: 'Works', done: true }],
      evidence: [],
    },
    {
      id: 'WBT-11',
      status: 'Done',
      capability: 'cap-unchecked-ac',
      ac: [
        { id: 'AC-001', text: 'First', done: true },
        { id: 'AC-002', text: 'Second', done: false },
      ],
      evidence: ['test/a.test.ts'],
    },
    {
      id: 'WBT-12',
      status: 'Done',
      capability: 'cap-unverified-target',
      ac: [{ id: 'AC-001', text: 'Checked', done: true, test: 'test/missing.test.ts' }],
      evidence: [{ target: 'test/missing.test.ts' }],
    },
    {
      id: 'WBT-13',
      status: 'Done',
      capability: 'cap-explicit-false',
      proofVerified: false,
      evidence: ['test/ok.test.ts'],
    },
  ];

  const map = buildCapabilityMap({
    capabilities,
    tasks,
    isProofVerified: (target) => target === 'test/ok.test.ts' || target === 'test/a.test.ts',
  });

  for (const cap of map.capabilities) {
    assert.equal(cap.status, 'needs_proof', `${cap.id} should be needs_proof`);
    assert.equal(cap.unprovenTaskIds.length, 1);
  }
  assert.equal(map.summary.proven, 0);
  assert.equal(map.summary.needs_proof, 4);
});

test('capability with passing proof and zero open/unproven tasks is proven', () => {
  const map = buildCapabilityMap({
    capabilities: [{ id: 'cap-signal', title: 'Verified by signal test', hasPassingProof: true }],
    tasks: [],
  });

  assert.equal(map.capabilities[0]?.status, 'proven');
  assert.equal(map.summary.proven, 1);
});

test('partially done or in-review capabilities roll up to in_progress', () => {
  const map = buildCapabilityMap({
    capabilities: [{ id: 'cap-partial' }, { id: 'cap-review-status' }],
    tasks: [
      { id: 'WBT-20', status: 'Done', capability: 'cap-partial', proofVerified: true },
      { id: 'WBT-21', status: 'To Do', capability: 'cap-partial' },
      { id: 'WBT-22', status: 'In Review', capability: 'cap-review-status' },
    ],
  });

  const byId = new Map(map.capabilities.map((c) => [c.id, c]));
  assert.equal(byId.get('cap-partial')?.status, 'in_progress');
  assert.deepEqual(byId.get('cap-partial')?.counts, { total: 2, done: 1, active: 0, open: 1 });
  assert.equal(byId.get('cap-review-status')?.status, 'in_progress');
  assert.deepEqual(byId.get('cap-review-status')?.counts, { total: 1, done: 0, active: 1, open: 1 });
});

test('links via labels, aliases, and doc anchors deduplicate per capability and ignore malformed anchors', () => {
  const map = buildCapabilityMap({
    capabilities: [
      {
        id: 'cap-alpha',
        anchor: 'product:specs/alpha.md#overview',
        aliases: ['SLICE-alpha'],
      },
      {
        id: 'cap-beta',
        filePath: 'docs/beta.md',
      },
    ],
    tasks: [
      {
        id: 'WBT-30',
        status: 'Done',
        capability: ['cap-alpha', 'SLICE-alpha'],
        labels: ['capability:cap-alpha'],
        docs: ['product:specs/alpha.md#overview', 'http://invalid-anchor', '../escape.md', 'docs/beta.md'],
        proofVerified: true,
      },
    ],
  });

  const byId = new Map(map.capabilities.map((c) => [c.id, c]));
  assert.equal(byId.get('cap-alpha')?.counts.total, 1);
  assert.equal(byId.get('cap-beta')?.counts.total, 1);
  assert.deepEqual(map.unlinkedTasks, []);
  assert.equal(map.summary.proven, 2);
});

test('heading-qualified anchors in the same doc stay isolated per capability', () => {
  const map = buildCapabilityMap({
    capabilities: [
      { id: 'cap-a', anchor: 'product:specs/core.md#alpha' },
      { id: 'cap-b', anchor: 'product:specs/core.md#beta' },
    ],
    tasks: [
      {
        id: 'WBT-40',
        status: 'Done',
        docs: ['product:specs/core.md#alpha'],
        proofVerified: true,
      },
    ],
  });

  const byId = new Map(map.capabilities.map((c) => [c.id, c]));
  assert.equal(byId.get('cap-a')?.counts.total, 1);
  assert.equal(byId.get('cap-a')?.status, 'proven');
  assert.equal(byId.get('cap-b')?.counts.total, 0);
  assert.equal(byId.get('cap-b')?.status, 'needs_proof');
});

