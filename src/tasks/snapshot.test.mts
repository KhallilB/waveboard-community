import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PRE_RESTORE_REF_NAME,
  SNAPSHOT_MAX_BYTES,
  SNAPSHOT_MAX_RETRIES,
  SNAPSHOT_REF_PREFIX,
  SNAPSHOT_RETENTION_LIMIT,
  buildPreRestoreRef,
  buildSnapshotRef,
  evaluateRestoreSafety,
  formatSnapshotCommitMessage,
  formatSnapshotSeq,
  isExcludedSnapshotPath,
  isSnapshotTaskPath,
  parseSnapshotCommitMessage,
  parseSnapshotRef,
  parseSnapshotTarget,
  planRestorePaths,
  selectExpiredSnapshotRefs,
  sortSnapshotsNewestFirst,
  validateSnapshotSize,
} from './snapshot.js';

test('buildSnapshotRef and parseSnapshotRef enforce valid task IDs and positive sequences', () => {
  assert.equal(SNAPSHOT_REF_PREFIX, 'refs/waveboard/snapshots');
  assert.equal(SNAPSHOT_MAX_BYTES, 20 * 1024 * 1024);
  assert.equal(SNAPSHOT_RETENTION_LIMIT, 10);
  assert.equal(SNAPSHOT_MAX_RETRIES, 5);
  assert.equal(formatSnapshotSeq(1), '0001');
  assert.equal(formatSnapshotSeq(12), '0012');
  assert.equal(formatSnapshotSeq(10000), '10000');

  const ref = buildSnapshotRef('TASK-100.01', 3);
  assert.equal(ref, 'refs/waveboard/snapshots/TASK-100.01/0003');
  assert.deepEqual(parseSnapshotRef(ref), {
    taskId: 'TASK-100.01',
    seq: 3,
    seqStr: '0003',
    id: 'TASK-100.01/0003',
    ref,
  });

  // Unpadded sequences still parse cleanly.
  assert.deepEqual(parseSnapshotRef('refs/waveboard/snapshots/TASK-100/7'), {
    taskId: 'TASK-100',
    seq: 7,
    seqStr: '7',
    id: 'TASK-100/7',
    ref: 'refs/waveboard/snapshots/TASK-100/7',
  });

  assert.throws(() => buildSnapshotRef('../escape', 1), /Invalid task ID/i);
  assert.throws(() => buildSnapshotRef('TASK-100', 0), /sequence/i);
  assert.equal(parseSnapshotRef('refs/heads/main'), null);
  assert.equal(parseSnapshotRef('refs/waveboard/snapshots/bad-id/0001'), null);
  assert.equal(parseSnapshotRef('refs/waveboard/snapshots/TASK-100/0000'), null);
  assert.equal(parseSnapshotRef('refs/waveboard/snapshots/TASK-100/abc'), null);
});

test('formatSnapshotCommitMessage and parseSnapshotCommitMessage round-trip metadata without AI trailers or raw secrets', () => {
  const msg = formatSnapshotCommitMessage({
    taskId: 'TASK-100',
    kind: 'worktree',
    baseHeadOid: 'a'.repeat(40),
    worktreePath: '/repo/.waveboard/worktrees/task-100',
    createdAt: '2026-12-01T12:00:00.000Z',
    fileCount: 3,
    totalBytes: 2048,
    excludedCount: 2,
    checkLabel: 'npm run test:fast\nCo-Authored-By: Bot <noreply@example.com>',
    note: 'token=ghp_123456789012345678901234567890123456\nCo-Authored-By: Bot <bot@example.com>',
  });

  assert.doesNotMatch(msg, /Co-Authored-By/i);
  assert.doesNotMatch(msg, /ghp_123456789012345678901234567890123456/);
  assert.match(msg, /^waveboard snapshot TASK-100/m);

  const parsed = parseSnapshotCommitMessage(msg);
  assert.ok(parsed);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.taskId, 'TASK-100');
  assert.equal(parsed.kind, 'worktree');
  assert.equal(parsed.baseHeadOid, 'a'.repeat(40));
  assert.equal(parsed.worktreePath, '/repo/.waveboard/worktrees/task-100');
  assert.equal(parsed.fileCount, 3);
  assert.equal(parsed.totalBytes, 2048);
  assert.equal(parsed.excludedCount, 2);
  assert.equal(parsed.checkLabel, 'npm run test:fast');
  assert.ok(parsed.note && !parsed.note.includes('ghp_123456789012345678901234567890123456'));

  assert.equal(parseSnapshotCommitMessage('feat: ordinary commit message\n'), null);
  assert.equal(parseSnapshotCommitMessage('waveboard-snapshot-v1: {bad json'), null);
});

test('isExcludedSnapshotPath excludes secrets, lockfiles, and generated output', () => {
  for (const excluded of [
    '.env',
    '.env.local',
    'config/.env.production',
    'id_rsa',
    'keys/id_ed25519',
    'certs/server.pem',
    'certs/private.key',
    'credentials.json',
    'secrets.yaml',
    'node_modules/pkg/index.js',
    'dist/current/app.js',
    '.waveboard/tasks/TASK-100.md',
    'package-lock.json',
  ]) {
    assert.equal(isExcludedSnapshotPath(excluded), true, `expected excluded: ${excluded}`);
  }

  for (const allowed of ['src/tasks/snapshot.ts', 'test/git-snapshots.test.mts', 'docs/guide.md', 'README.md']) {
    assert.equal(isExcludedSnapshotPath(allowed), false, `expected allowed: ${allowed}`);
  }
});

test('selectExpiredSnapshotRefs keeps newest 10 refs and sortSnapshotsNewestFirst orders newest first', () => {
  const entries = Array.from({ length: 12 }, (_, i) => ({
    taskId: 'TASK-100',
    seq: i + 1,
    ref: buildSnapshotRef('TASK-100', i + 1),
    createdAt: `2026-12-01T12:${String(i).padStart(2, '0')}:00.000Z`,
  }));

  const expired = selectExpiredSnapshotRefs(entries);
  assert.deepEqual(expired, [
    'refs/waveboard/snapshots/TASK-100/0002',
    'refs/waveboard/snapshots/TASK-100/0001',
  ]);
  assert.deepEqual(selectExpiredSnapshotRefs(entries.slice(0, 10)), []);

  const sorted = sortSnapshotsNewestFirst([...entries].reverse());
  assert.equal(sorted[0].seq, 12);
  assert.equal(sorted.at(-1)?.seq, 1);
});

test('validateSnapshotSize enforces the 20 MB cap', () => {
  assert.equal(validateSnapshotSize(SNAPSHOT_MAX_BYTES).ok, true);
  const over = validateSnapshotSize(SNAPSHOT_MAX_BYTES + 1);
  assert.equal(over.ok, false);
  if (!over.ok) {
    assert.equal(over.code, 'SNAPSHOT_TOO_LARGE');
    assert.match(over.error, /20 MB/i);
  }
});

test('parseSnapshotTarget and buildPreRestoreRef handle numbered and pre-restore refs strictly', () => {
  assert.equal(PRE_RESTORE_REF_NAME, 'pre-restore');
  assert.equal(buildPreRestoreRef('TASK-100.01'), 'refs/waveboard/snapshots/TASK-100.01/pre-restore');
  assert.deepEqual(parseSnapshotTarget('TASK-100/0002'), {
    taskId: 'TASK-100',
    id: 'TASK-100/0002',
    ref: 'refs/waveboard/snapshots/TASK-100/0002',
    isPreRestore: false,
    seq: 2,
  });
  assert.deepEqual(parseSnapshotTarget('TASK-100/pre-restore'), {
    taskId: 'TASK-100',
    id: 'TASK-100/pre-restore',
    ref: 'refs/waveboard/snapshots/TASK-100/pre-restore',
    isPreRestore: true,
  });
  assert.deepEqual(parseSnapshotTarget('refs/waveboard/snapshots/TASK-100/pre-restore'), {
    taskId: 'TASK-100',
    id: 'TASK-100/pre-restore',
    ref: 'refs/waveboard/snapshots/TASK-100/pre-restore',
    isPreRestore: true,
  });
  assert.equal(parseSnapshotTarget('refs/heads/main'), null);
  assert.equal(parseSnapshotTarget('TASK-100'), null);
  assert.equal(parseSnapshotTarget('../escape/0001'), null);
});

test('planRestorePaths never touches excluded/secret paths and skips .waveboard/tasks/** unless includeTasks is true', () => {
  assert.equal(isSnapshotTaskPath('.waveboard/tasks/TASK-100.md'), true);
  assert.equal(isSnapshotTaskPath('.waveboard/graph.json'), false);
  assert.equal(isSnapshotTaskPath('src/app.ts'), false);

  const defaultPlan = planRestorePaths({
    diffFromSnapshot: ['src/app.ts', '.waveboard/tasks/TASK-100.md', '.env.local', 'dist/current/index.js'],
    untrackedOrExtra: ['scratch.ts', '.env.local', 'id_rsa', '.waveboard/tasks/TASK-999.md', 'node_modules/a/index.js'],
  });
  assert.deepEqual(defaultPlan, {
    filesToReset: ['src/app.ts'],
    filesToRemove: ['scratch.ts'],
    excludedTaskFiles: ['.waveboard/tasks/TASK-100.md', '.waveboard/tasks/TASK-999.md'],
  });

  const withTasks = planRestorePaths({
    diffFromSnapshot: ['src/app.ts', '.waveboard/tasks/TASK-100.md', '.env.local'],
    untrackedOrExtra: ['scratch.ts', '.env.local', '.waveboard/tasks/TASK-999.md'],
    includeTasks: true,
  });
  assert.deepEqual(withTasks, {
    filesToReset: ['.waveboard/tasks/TASK-100.md', 'src/app.ts'],
    filesToRemove: ['.waveboard/tasks/TASK-999.md', 'scratch.ts'],
    excludedTaskFiles: [],
  });
});

test('evaluateRestoreSafety enforces expectedHeadOid and ancestor base', () => {
  const head = 'a'.repeat(40);
  assert.deepEqual(evaluateRestoreSafety({ baseIsAncestor: true, currentHeadOid: head, expectedHeadOid: head }), { safe: true });

  const stale = evaluateRestoreSafety({ baseIsAncestor: true, currentHeadOid: head, expectedHeadOid: 'b'.repeat(40) });
  assert.equal(stale.safe, false);
  if (!stale.safe) {
    assert.equal(stale.status, 409);
    assert.equal(stale.code, 'SNAPSHOT_PREVIEW_STALE');
  }

  const diverged = evaluateRestoreSafety({ baseIsAncestor: false, currentHeadOid: head });
  assert.equal(diverged.safe, false);
  if (!diverged.safe) assert.equal(diverged.code, 'SNAPSHOT_BASE_NOT_ANCESTOR');
});
