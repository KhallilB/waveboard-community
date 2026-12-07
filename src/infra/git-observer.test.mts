import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  fetchGitRef,
  observeLandedCommits,
  observeMergedPrs,
  observeOpenPrs,
  observeWorktrees,
  resolveGitCommit,
  runGit,
} from './git-observer.mjs';

function makeRepo(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    }).trim();
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Test User');
  git(root, 'config', 'user.email', 'test@example.test');
  git(root, 'config', 'commit.gpgSign', 'false');
  fs.writeFileSync(path.join(root, 'README.md'), '# Demo\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'chore: initial commit');
  return { root, git };
}

test('runGit and resolveGitCommit read git state with scrubbed env and redacted errors', async (t) => {
  const { root } = makeRepo('wb-git-obs-run-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const branch = await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  assert.equal(branch.ok, true);
  if (branch.ok) assert.equal(branch.stdout.trim(), 'main');

  const headSha = await resolveGitCommit(root, 'HEAD');
  assert.ok(headSha && /^[0-9a-f]{40}$/.test(headSha));
  assert.equal(await resolveGitCommit(root, 'refs/heads/does-not-exist'), null);

  const bad = await runGit(root, ['rev-parse', '--verify', 'ghp_123456789012345678901234567890123456']);
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.doesNotMatch(bad.error, /ghp_123456789012345678901234567890123456/);
  }
});

test('observeWorktrees links secondary worktrees and inspects dirty/ahead counts', async (t) => {
  const { root, git } = makeRepo('wb-git-obs-wt-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const wtDir = path.join(root, '.waveboard', 'worktrees', 'task-001-demo');
  fs.mkdirSync(path.dirname(wtDir), { recursive: true });
  git(root, 'worktree', 'add', '-q', '-b', 'feature/TASK-001-demo', wtDir, 'main');
  fs.writeFileSync(path.join(wtDir, 'feature.txt'), 'hello\n');
  git(wtDir, 'add', 'feature.txt');
  git(wtDir, 'commit', '-q', '-m', 'feat: implement TASK-001');
  fs.writeFileSync(path.join(wtDir, 'untracked.txt'), 'wip\n');

  const tasks = [
    { id: 'TASK-001', title: 'Demo feature', status: 'In Progress' },
    { id: 'TASK-002', title: 'Other task', status: 'To Do' },
  ];

  const obs = await observeWorktrees(root, tasks, 'main');
  assert.equal(obs.linked.length, 1);
  assert.equal(obs.linked[0].branch, 'feature/TASK-001-demo');
  assert.equal(obs.linked[0].dirtyCount, 1);
  assert.equal(obs.linked[0].aheadCount, 1);
  assert.deepEqual(obs.linked[0].taskIds, ['TASK-001']);
  assert.equal(obs.byId['TASK-001']?.length, 1);
  assert.equal(obs.byId['TASK-002'], undefined);
});

test('observeLandedCommits matches Closes trailers and respects No-close trailers', async (t) => {
  const { root, git } = makeRepo('wb-git-obs-landed-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
  git(root, 'add', 'a.txt');
  git(root, 'commit', '-q', '-m', 'feat: ship task 1', '-m', 'Closes: TASK-001\nNo-close: TASK-002');

  const obs = await observeLandedCommits(root, 'main', ['TASK-001', 'TASK-002'], 20);
  assert.equal(obs.resolvedRef, 'main');
  assert.equal(obs.byId['TASK-001']?.length, 1);
  assert.equal(obs.byId['TASK-001'][0].closes, true);
  assert.equal(obs.byId['TASK-002'], undefined);
});

test('fetchGitRef syncs remote ref without interactive prompts', async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-git-obs-fetch-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));

  const bare = path.join(parent, 'remote.git');
  const local = path.join(parent, 'local');
  fs.mkdirSync(bare, { recursive: true });
  execFileSync('git', ['-C', bare, 'init', '--bare', '-q']);
  const { root: seed, git } = makeRepo('wb-git-obs-seed-');
  t.after(() => fs.rmSync(seed, { recursive: true, force: true }));

  git(seed, 'remote', 'add', 'origin', bare);
  git(seed, 'push', '-q', 'origin', 'main');
  execFileSync('git', ['clone', '-q', bare, local]);

  const res = await fetchGitRef(local, 'origin', 'main');
  assert.equal(res.ok, true);
  const missing = await fetchGitRef(path.join(parent, 'nope'), 'origin', 'main');
  assert.equal(missing.ok, false);

  // Leading-dash remotes and branches must be refused before invoking git.
  const marker = path.join(parent, 'upload-pack-marker');
  const injectedRemote = await fetchGitRef(local, `--upload-pack=touch ${marker}`, 'main');
  assert.equal(injectedRemote.ok, false);
  assert.equal(fs.existsSync(marker), false);
  const injectedBranch = await fetchGitRef(local, 'origin', '--all');
  assert.equal(injectedBranch.ok, false);
  assert.equal(await resolveGitCommit(local, '--all'), null);
});

test('observeOpenPrs and observeMergedPrs link PRs via injected reader and degrade when unavailable', async (t) => {
  const { root } = makeRepo('wb-git-obs-prs-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const openRead = async (args: string[]) => {
    if (args[0] === 'pr') {
      return JSON.stringify([
        {
          number: 42,
          title: 'feat: wire TASK-001',
          headRefName: 'feature/TASK-001-wire',
          url: 'https://github.com/example/repo/pull/42',
          isDraft: false,
          reviewDecision: 'APPROVED',
          body: 'Closes: TASK-001',
          baseRefName: 'main',
          mergeStateStatus: 'CLEAN',
          mergeable: 'MERGEABLE',
          headRefOid: 'a'.repeat(40),
          statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
        },
      ]);
    }
    return JSON.stringify({
      data: {
        repository: {
          pr42: {
            reviewThreads: {
              nodes: [{ isResolved: false }, { isResolved: true }],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      },
    });
  };

  const open = await observeOpenPrs(root, ['TASK-001'], openRead);
  assert.equal(open.byId['TASK-001']?.length, 1);
  assert.equal(open.byId['TASK-001'][0].number, 42);
  assert.equal(open.byId['TASK-001'][0].unresolvedReviewThreads, 1);
  assert.equal(open.byId['TASK-001'][0].closes, true);

  const mergedRead = async () =>
    JSON.stringify([
      {
        number: 41,
        title: 'feat: TASK-002',
        headRefName: 'feature/TASK-002',
        url: 'https://github.com/example/repo/pull/41',
        mergedAt: '2026-12-01T00:00:00Z',
        body: 'Closes: TASK-002',
      },
    ]);
  const merged = await observeMergedPrs(root, ['TASK-002'], 20, mergedRead);
  assert.equal(merged.byId['TASK-002']?.length, 1);
  assert.equal(merged.byId['TASK-002'][0].number, 41);

  const unavailable = await observeOpenPrs(root, ['TASK-001'], async () => null);
  assert.deepEqual(unavailable.byId, {});
});
