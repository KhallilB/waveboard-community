import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTaskStatus, type TaskStatus } from './task-status.js';

test('buildTaskStatus marks Done tasks as done with nobody to move', () => {
  const result: TaskStatus = buildTaskStatus({
    taskId: 'TASK-001',
    status: 'Done',
    openDependencies: ['TASK-000'],
  });
  assert.equal(result.taskId, 'TASK-001');
  assert.equal(result.phase, 'done');
  assert.equal(result.move, 'nobody');
  assert.equal(result.need, 'none');
  assert.equal(result.next, 'Done');
  assert.equal(result.summary.phase, 'done');
  assert.equal(result.summary.move, 'nobody');
});

test('buildTaskStatus marks unblocked To Do task without worktrees or PRs as ready', () => {
  const result = buildTaskStatus({
    taskId: 'TASK-002',
    status: 'To Do',
  });
  assert.equal(result.phase, 'ready');
  assert.equal(result.move, 'nobody');
  assert.equal(result.need, 'none');
  assert.equal(result.next, 'Can start');
  assert.equal(result.summary.worktreeCount, 0);
  assert.deepEqual(result.summary.openDependencies, []);
});

test('buildTaskStatus marks Draft tasks as draft when unblocked and idle', () => {
  const result = buildTaskStatus({
    taskId: 'TASK-003',
    status: 'Draft',
  });
  assert.equal(result.phase, 'draft');
  assert.equal(result.move, 'nobody');
  assert.equal(result.need, 'none');
  assert.equal(result.next, 'Draft task');
});

test('buildTaskStatus marks task with open dependencies as blocked', () => {
  const result = buildTaskStatus({
    taskId: 'TASK-004',
    status: 'To Do',
    openDependencies: ['TASK-001', 'TASK-002'],
  });
  assert.equal(result.phase, 'blocked');
  assert.equal(result.move, 'blocked');
  assert.equal(result.need, 'none');
  assert.equal(result.next, 'Blocked by TASK-001, TASK-002');
  assert.deepEqual(result.summary.openDependencies, ['TASK-001', 'TASK-002']);
});

test('buildTaskStatus tracks linked worktree headway and progress', () => {
  const dirty = buildTaskStatus({
    taskId: 'TASK-005',
    status: 'In Progress',
    worktrees: [{ path: '/repo/.waveboard/worktrees/task-005', branch: 'feat/task-005', head: 'abc12345', dirtyCount: 2, aheadCount: 1 }],
    taskNote: 'Changed: Added parser.\nBlocked: None.\nNext: Write tests.',
  });
  assert.equal(dirty.phase, 'in_progress');
  assert.equal(dirty.move, 'you');
  assert.equal(dirty.need, 'check');
  assert.match(dirty.next, /feat\/task-005/);
  assert.equal(dirty.summary.worktreeCount, 1);
  assert.deepEqual(dirty.summary.checkpoint, {
    changed: 'Added parser.',
    blocked: 'None.',
    next: 'Write tests.',
  });
});

test('buildTaskStatus derives PR review, CI, conflict, mergeable, and merged states deterministically', () => {
  const failedCi = buildTaskStatus({
    taskId: 'TASK-010',
    status: 'In Progress',
    worktrees: [{ branch: 'feat/task-010', head: 'aaaa1111' }],
    pullRequests: [{
      number: 12,
      branch: 'feat/task-010',
      baseRefName: 'main',
      headRefOid: 'aaaa1111',
      statusCheckRollup: [{ conclusion: 'FAILURE' }],
    }],
  });
  assert.equal(failedCi.phase, 'in_review');
  assert.equal(failedCi.move, 'you');
  assert.equal(failedCi.need, 'fix');
  assert.equal(failedCi.next, 'Fix failing checks on #12');
  assert.equal(failedCi.summary.freshness.primaryHeadMatchesWorktree, true);

  const pendingCi = buildTaskStatus({
    taskId: 'TASK-011',
    status: 'In Progress',
    pullRequests: [{
      number: 14,
      branch: 'feat/task-011',
      statusCheckRollup: [{ status: 'IN_PROGRESS' }],
    }],
  });
  assert.equal(pendingCi.phase, 'in_review');
  assert.equal(pendingCi.move, 'ci');
  assert.equal(pendingCi.need, 'none');
  assert.equal(pendingCi.next, 'Waiting on checks for #14');

  const threads = buildTaskStatus({
    taskId: 'TASK-012',
    status: 'In Progress',
    pullRequests: [{
      number: 15,
      unresolvedReviewThreads: 2,
      statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    }],
  });
  assert.equal(threads.phase, 'in_review');
  assert.equal(threads.move, 'you');
  assert.equal(threads.need, 'fix');
  assert.equal(threads.next, 'Address 2 review threads on #15');

  const behind = buildTaskStatus({
    taskId: 'TASK-013',
    status: 'In Progress',
    pullRequests: [{
      number: 16,
      baseRefName: 'main',
      mergeStateStatus: 'BEHIND',
      statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    }],
  });
  assert.equal(behind.move, 'you');
  assert.equal(behind.need, 'fix');
  assert.equal(behind.next, 'Update #16 from main');
  assert.equal(behind.summary.freshness.behindBase, true);

  const needsReview = buildTaskStatus({
    taskId: 'TASK-014',
    status: 'In Progress',
    pullRequests: [{
      number: 17,
      reviewDecision: 'REVIEW_REQUIRED',
      statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    }],
  });
  assert.equal(needsReview.phase, 'in_review');
  assert.equal(needsReview.move, 'reviewer');
  assert.equal(needsReview.next, 'Waiting on review of #17');

  const mergeable = buildTaskStatus({
    taskId: 'TASK-015',
    status: 'In Progress',
    pullRequests: [{
      number: 18,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    }],
  });
  assert.equal(mergeable.phase, 'mergeable');
  assert.equal(mergeable.move, 'you');
  assert.equal(mergeable.need, 'merge');
  assert.equal(mergeable.next, 'Merge #18');

  const mergeableWithUncheckedAc = buildTaskStatus({
    taskId: 'TASK-016',
    status: 'In Progress',
    uncheckedCriteria: 1,
    pullRequests: [{
      number: 19,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    }],
  });
  assert.equal(mergeableWithUncheckedAc.phase, 'mergeable');
  assert.equal(mergeableWithUncheckedAc.move, 'you');
  assert.equal(mergeableWithUncheckedAc.need, 'review');
  assert.equal(mergeableWithUncheckedAc.next, 'Verify the remaining acceptance criterion');

  const merged = buildTaskStatus({
    taskId: 'TASK-017',
    status: 'In Progress',
    pullRequests: [{
      number: 20,
      mergedAt: '2026-12-01T00:00:00Z',
      closes: true,
    }],
  });
  assert.equal(merged.phase, 'merged');
  assert.equal(merged.move, 'you');
  assert.equal(merged.need, 'close');
  assert.equal(merged.next, 'Close the task: PR #20 merged');
});
