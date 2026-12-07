import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  UNSUPPORTED_MUTATION,
  createTaskSource,
  registerTaskSource,
  resolveFetchSpec,
  resolveSourceLocation,
  resolveTaskSource,
} from './task-source.mjs';
import type { TaskSourceDependencies } from './task-source.mjs';

function makeTmpDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function closeObserver() {
  type CloseTasks = NonNullable<TaskSourceDependencies['closeTasksInRepo']>;
  const calls: Parameters<CloseTasks>[] = [];
  const closeTasksInRepo: CloseTasks = (repoDir, targets = [], opts = {}) => {
    calls.push([repoDir, targets, opts]);
    return Promise.resolve({ ok: true, status: 200, closedIds: targets.map((target) => target.id), commitSha: 'abc1234', pushed: false, message: '', steps: [] });
  };
  return { calls, closeTasksInRepo };
}

function makeGitRepoWithTasks(tasksSubdir = 'backlog/tasks') {
  const repo = makeTmpDir('waveboard-ts-git-');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgSign', 'false');
  const dir = path.join(repo, tasksSubdir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'task-001 - Init.md'),
    '---\nid: TASK-001\ntitle: Init project\nstatus: To Do\n---\n'
  );
  fs.writeFileSync(
    path.join(dir, 'task-002 - Ship.md'),
    '---\nid: TASK-002\ntitle: Ship build\nstatus: In Progress\ndependencies:\n  - TASK-001\n---\n'
  );
  git('add', '-A');
  git('commit', '-q', '-m', 'seed tasks');
  return { repo, git };
}

test('UNSUPPORTED_MUTATION builds structured 405 error', () => {
  const err = UNSUPPORTED_MUTATION('createTask', 'backlog');
  assert.ok(err instanceof Error);
  assert.equal(err.status, 405);
  assert.equal(err.code, 'UNSUPPORTED_MUTATION');
  assert.match(err.message, /createTask/);
  assert.match(err.message, /backlog/);
});

test('resolveTaskSource handles backlog dir: reads, getTask, watchTargets, fail-closed mutations, and closeTasks', async () => {
  const root = makeTmpDir('waveboard-ts-backlog-');
  const tasksDir = path.join(root, 'backlog', 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.writeFileSync(
    path.join(tasksDir, 'task-010 - First.md'),
    '---\nid: TASK-010\ntitle: First task\nstatus: To Do\n---\n'
  );

  const { calls: closeCalls, closeTasksInRepo } = closeObserver();

  try {
    const preset = {
      id: 'main',
      source: { type: 'backlog', root, fetchRemote: 'upstream', fetchBranch: 'develop' },
      postCloseCommands: ['npm test'],
    };
    const config = { worktreePrefix: '.wt', signCloseCommit: false };
    const src = resolveTaskSource(preset, config, { closeTasksInRepo });

    assert.equal(src.type, 'backlog');
    assert.deepEqual(src.capabilities, {
      read: true,
      write: false,
      gitRef: false,
      closeInRepo: true,
      docs: false,
    });

    const tasks = src.listTasks();
    assert.ok(Array.isArray(tasks));
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, 'TASK-010');
    const worktree = tasks[0].guide?.wt;
    assert.ok(worktree);
    assert.match(worktree, /\.wt\//);

    const first = src.getTask('TASK-010');
    assert.ok(first && !('then' in first));
    assert.equal(first.title, 'First task');
    assert.equal(src.getTask('TASK-999'), null);

    // Legacy 'dir' alias resolves to the same backlog directory adapter
    const dirAlias = resolveTaskSource({ id: 'legacy', source: { type: 'dir', root } }, config);
    assert.equal(dirAlias.type, 'backlog');
    const aliased = dirAlias.getTask('TASK-010');
    assert.ok(aliased && !('then' in aliased));
    assert.equal(aliased.title, 'First task');

    // requireTasksDir is preserved through listTasks opts
    const missingSrc = resolveTaskSource(
      { id: 'miss', source: { type: 'backlog', root, tasksSubdir: 'nope/tasks' } },
      config
    );
    assert.deepEqual(missingSrc.listTasks(), []);
    assert.throws(() => missingSrc.listTasks({ requireTasksDir: true }));

    const wt = src.watchTargets();
    assert.deepEqual(wt.paths, [
      path.join(root, 'backlog/tasks'),
      path.join(root, '.git', 'refs', 'heads'),
      path.join(root, '.git', 'refs', 'remotes', 'upstream'),
      path.join(root, '.git', 'packed-refs'),
      path.join(root, '.git', 'worktrees'),
    ]);
    assert.deepEqual(wt.recursive, [
      path.join(root, '.git', 'refs', 'heads'),
      path.join(root, '.git', 'refs', 'remotes', 'upstream'),
      path.join(root, '.git', 'worktrees'),
    ]);

    for (const call of [
      () => src.createTask({ title: 'X' }),
      () => src.updateTask('TASK-010', { status: 'Done' }),
      () => src.toggleAc('TASK-010', 'AC-001', true),
    ]) {
      assert.throws(call, { status: 405, code: 'UNSUPPORTED_MUTATION' });
    }

    const targets = [{ id: 'TASK-010', file: 'backlog/tasks/task-010 - First.md' }];
    const closeRes = await src.closeTasks(targets, { push: false });
    assert.equal(closeRes.ok, true);
    assert.equal(closeCalls.length, 1);
    const [calledRepo, calledTargets, calledOptions] = closeCalls[0];
    assert.equal(calledRepo, root);
    assert.deepEqual(calledTargets, targets);
    assert.ok(calledOptions);
    assert.equal(calledOptions.remote, 'upstream');
    assert.equal(calledOptions.branch, 'develop');
    assert.deepEqual(calledOptions.postCloseCommands, ['npm test']);
    assert.equal(calledOptions.sign, false);
    assert.equal(calledOptions.push, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveTaskSource handles git-ref source with opts preservation and closeTasks delegation', async () => {
  const { repo } = makeGitRepoWithTasks('backlog/tasks');
  const { calls: closeCalls, closeTasksInRepo } = closeObserver();

  try {
    const preset = {
      id: 'git',
      source: { type: 'git-ref', repo, ref: 'main' },
    };
    const src = resolveTaskSource(preset, {}, { closeTasksInRepo });

    assert.equal(src.type, 'git-ref');
    assert.deepEqual(src.capabilities, {
      read: true,
      write: false,
      gitRef: true,
      closeInRepo: true,
      docs: false,
    });

    const tasks = src.listTasks({ requireTasksDir: true, noReplaceObjects: true });
    assert.ok(Array.isArray(tasks));
    assert.deepEqual(tasks.map((t) => t.id), ['TASK-001', 'TASK-002']);
    const second = src.getTask('TASK-002');
    assert.ok(second && !('then' in second));
    assert.equal(second.status, 'In Progress');
    assert.equal(src.getTask('TASK-404'), null);

    // requireTasksDir throws when tasksSubdir is absent in git tree
    const badSubdir = resolveTaskSource(
      { id: 'bad', source: { type: 'git-ref', repo, ref: 'main', tasksSubdir: 'missing/dir' } },
      {}
    );
    assert.throws(() => badSubdir.listTasks({ requireTasksDir: true }));

    // ref with remote prefix flows into watchTargets and closeTasks
    const remotePreset = {
      id: 'rem',
      source: { type: 'git-ref', repo, ref: 'upstream/release/v1' },
    };
    const remSrc = resolveTaskSource(remotePreset, {}, { closeTasksInRepo });
    const wt = remSrc.watchTargets();
    assert.ok(wt.paths.includes(path.join(repo, '.git', 'refs', 'remotes', 'upstream')));
    assert.ok(wt.recursive.includes(path.join(repo, '.git', 'refs', 'remotes', 'upstream')));

    await remSrc.closeTasks([{ id: 'TASK-001', file: 'backlog/tasks/task-001 - Init.md' }]);
    assert.equal(closeCalls.length, 1);
    const [, , calledOptions] = closeCalls[0];
    assert.ok(calledOptions);
    assert.equal(calledOptions.remote, 'upstream');
    assert.equal(calledOptions.branch, 'release/v1');

    assert.throws(() => src.createTask({}), { status: 405, code: 'UNSUPPORTED_MUTATION' });
    assert.throws(() => src.updateTask('TASK-001', {}), { status: 405, code: 'UNSUPPORTED_MUTATION' });
    assert.throws(() => src.toggleAc('TASK-001', 'AC-001', true), { status: 405, code: 'UNSUPPORTED_MUTATION' });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveTaskSource handles json source as fully read-only including closeTasks 405', () => {
  const dir = makeTmpDir('waveboard-ts-json-');
  const file = path.join(dir, 'plan.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      tasks: [
        { id: 'J-1', title: 'JSON task one', status: 'To Do', deps: [] },
        { id: 'J-2', title: 'JSON task two', status: 'Done', deps: ['J-1'] },
      ],
    })
  );

  try {
    const src = resolveTaskSource({ id: 'json', source: { type: 'json', file } }, {});
    assert.equal(src.type, 'json');
    assert.deepEqual(src.capabilities, {
      read: true,
      write: false,
      gitRef: false,
      closeInRepo: false,
      docs: false,
    });

    const tasks = src.listTasks();
    assert.ok(Array.isArray(tasks));
    assert.deepEqual(tasks.map((t) => t.id), ['J-1', 'J-2']);
    const second = src.getTask('J-2');
    assert.ok(second && !('then' in second));
    assert.equal(second.status, 'Done');
    assert.equal(src.getTask('J-9'), null);

    assert.deepEqual(src.watchTargets(), { paths: [dir], recursive: [] });

    for (const call of [
      () => src.createTask({ title: 'X' }),
      () => src.updateTask('J-1', { status: 'Done' }),
      () => src.toggleAc('J-1', 'AC-001', true),
      () => src.closeTasks([{ id: 'J-1' }]),
    ]) {
      assert.throws(call, { status: 405, code: 'UNSUPPORTED_MUTATION' });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('registerTaskSource allows plugging in new sources and unknown source types fail closed', async () => {
  registerTaskSource('mock-waveboard-test', (preset) => ({
    type: 'mock-waveboard-test',
    capabilities: { read: true, write: true, gitRef: false, closeInRepo: true, docs: true },
    listTasks: async () => [{ id: 'W-1', title: preset.name || 'Mock', status: 'To Do' }],
    watchTargets: () => ({ paths: ['/tmp/mock'], recursive: [] }),
    createTask: (input) => ({ id: 'W-2', ...(input && typeof input === 'object' ? input : {}) }),
  }));

  const src = resolveTaskSource({ id: 'm', name: 'Native', source: { type: 'mock-waveboard-test' } }, {});
  assert.equal(src.type, 'mock-waveboard-test');
  assert.equal(src.capabilities.write, true);
  assert.equal(src.capabilities.docs, true);
  assert.equal((await src.getTask('W-1'))?.title, 'Native');
  assert.equal(await src.getTask('W-99'), null);
  assert.deepEqual(src.createTask({ title: 'Created' }), { id: 'W-2', title: 'Created' });
  assert.throws(() => src.updateTask('W-1', {}), { status: 405, code: 'UNSUPPORTED_MUTATION' });

  assert.throws(
    () => resolveTaskSource({ id: 'x', source: { type: 'unknown-source-xyz' } }, {}),
    { status: 400, code: 'UNKNOWN_TASK_SOURCE' }
  );

  // createTaskSource normalizes minimal adapter
  const minimal = createTaskSource({ type: 'minimal', listTasks: () => [] });
  assert.deepEqual(minimal.watchTargets(), { paths: [], recursive: [] });
  assert.equal(minimal.capabilities.read, true);
  assert.equal(minimal.capabilities.write, false);
});

test('resolveFetchSpec and resolveSourceLocation align waveboard, git-ref, backlog, dir, and json sources', () => {
  assert.deepEqual(
    resolveFetchSpec({ source: { type: 'waveboard', repo: '/repo', ref: 'origin/main' } }),
    { remote: 'origin', branch: 'main' }
  );
  assert.deepEqual(
    resolveFetchSpec({ source: { type: 'waveboard', repo: '/repo', ref: ' origin/main ' } }),
    { remote: 'origin', branch: 'main' }
  );
  assert.deepEqual(
    resolveFetchSpec({ source: { type: 'waveboard', repo: '/repo', ref: 'upstream/release/v1' } }),
    { remote: 'upstream', branch: 'release/v1' }
  );
  assert.equal(resolveFetchSpec({ source: { type: 'waveboard', repo: '/repo' } }), null);
  assert.equal(resolveFetchSpec({ source: { type: 'waveboard', repo: '/repo', ref: 'origin/main', fetchRemote: false } }), null);
  assert.deepEqual(
    resolveFetchSpec({ source: { type: 'git-ref', repo: '/repo', ref: 'origin/main' } }),
    { remote: 'origin', branch: 'main' }
  );

  assert.deepEqual(
    resolveSourceLocation({ source: { type: 'waveboard', repo: '/repo', ref: ' origin/main ' } }, {}),
    { type: 'waveboard', repo: '/repo', ref: 'origin/main', file: undefined }
  );
  assert.deepEqual(
    resolveSourceLocation({ source: { type: 'dir', root: '/legacy' } }, {}),
    { type: 'backlog', repo: '/legacy', ref: undefined, file: undefined }
  );
  assert.deepEqual(
    resolveSourceLocation({ source: { type: 'git-ref', repo: '/repo' } }, {}),
    { type: 'git-ref', repo: '/repo', ref: 'main', file: undefined }
  );
  assert.deepEqual(
    resolveSourceLocation({ source: { type: 'json', file: '/tmp/plan.json' } }, {}),
    { type: 'json', repo: undefined, ref: undefined, file: '/tmp/plan.json' }
  );
});
