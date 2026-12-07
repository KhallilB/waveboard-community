import assert from 'node:assert/strict';
import test from 'node:test';
import { isSafeGitBranch, isSafeGitRef, isSafeGitRemote } from './git-args.js';

test('git-args validators accept valid remotes, branches, and refs', () => {
  for (const remote of ['origin', 'upstream', 'my-remote.1', '/tmp/bare.git']) {
    assert.equal(isSafeGitRemote(remote), true, remote);
  }
  for (const branch of ['main', 'feature/WBT-888-security-hardening', 'release/v0.7.0']) {
    assert.equal(isSafeGitBranch(branch), true, branch);
  }
  for (const ref of ['HEAD', 'HEAD~1', 'origin/main', 'refs/heads/main', 'v0.7.0']) {
    assert.equal(isSafeGitRef(ref), true, ref);
  }
});

test('git-args validators reject leading dashes, NUL, CRLF, and unsafe ref syntax', () => {
  const badArgs = [
    '',
    '   ',
    '-u',
    '--upload-pack=touch /tmp/pwned',
    'origin\0bad',
    'origin\nbad',
    'origin\rbad',
    'origin bad',
  ];
  for (const arg of badArgs) {
    assert.equal(isSafeGitRemote(arg), false, `remote: ${JSON.stringify(arg)}`);
    assert.equal(isSafeGitBranch(arg), false, `branch: ${JSON.stringify(arg)}`);
    assert.equal(isSafeGitRef(arg), false, `ref: ${JSON.stringify(arg)}`);
  }
  assert.equal(isSafeGitRef('main..evil'), false);
  assert.equal(isSafeGitRef('HEAD@{0}'), false);
  assert.equal(isSafeGitBranch('bad~1'), false);
  assert.equal(isSafeGitBranch('/leading'), false);
  assert.equal(isSafeGitBranch('trailing.lock'), false);
});
