import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MANIFEST_FILENAME, validateProjectManifest } from '../tasks/manifest.js';
import { DocsRepoAdapter, cacheDirForDocsSource, fetchDocsSource } from './sources.js';

function makeTmpDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

test('DocsRepoAdapter resolves repo:, external, and legacy docs/... anchors and lists docs', (t) => {
  const root = makeTmpDir('wb-docs-sources-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repoRoot = path.join(root, 'repo');
  const productRoot = path.join(root, 'external-docs');
  const configsDir = path.join(root, 'state', 'configs');

  writeFile(
    path.join(repoRoot, MANIFEST_FILENAME),
    JSON.stringify({
      schemaVersion: 1,
      project: 'Waveboard',
      docsSources: [
        { id: 'repo', path: 'docs', role: 'architecture', required: true },
        { id: 'product', role: 'product', required: false },
      ],
    }),
  );
  writeFile(path.join(repoRoot, 'docs/architecture.md'), '# Architecture\n\nDomain -> Core -> Transport.\n');
  writeFile(path.join(repoRoot, 'docs/workspace-design.md'), '# Workspace\n\nKeep the active task legible.\n');
  writeFile(path.join(productRoot, 'journeys/core.md'), '# Core Journey\n\nExternal product docs.\n');
  writeFile(
    path.join(configsDir, 'waveboard.json'),
    JSON.stringify({
      project: 'Waveboard',
      repo: repoRoot,
      docsSources: {
        product: { localPath: '../external-docs' },
      },
    }),
  );

  const adapter = new DocsRepoAdapter({ repoRoot, configsDir });
  assert.equal(adapter.sources.length, 2);
  assert.equal(adapter.hasSource('repo'), true);
  assert.equal(adapter.hasSource('product'), true);
  assert.equal(adapter.hasSource('unknown'), false);

  const productDoc = adapter.resolveDoc('product:journeys/core.md');
  assert.equal(productDoc.ok, true);
  if (productDoc.ok) {
    assert.equal(productDoc.displayPath, 'product:journeys/core.md');
    assert.match(fs.readFileSync(productDoc.filePath, 'utf8'), /External product docs/);
  }

  const repoNamespaced = adapter.resolveAnchor('repo:architecture.md');
  assert.equal(repoNamespaced.ok, true);
  if (repoNamespaced.ok) {
    assert.equal(repoNamespaced.displayPath, 'repo:architecture.md');
  }

  const legacy = adapter.resolveDoc('docs/workspace-design.md');
  assert.equal(legacy.ok, true);
  if (legacy.ok) {
    assert.equal(legacy.displayPath, 'docs/workspace-design.md');
  }

  assert.deepEqual(adapter.listDocs('repo'), ['architecture.md', 'workspace-design.md']);
  assert.deepEqual(adapter.listDocs('product'), ['journeys/core.md']);
});

test('manifest validation accepts logical docsSources and rejects committed remote or absolute paths', () => {
  const valid = validateProjectManifest({
    schemaVersion: 1,
    docsSources: [
      { id: 'repo', path: 'docs', role: 'architecture', required: true },
      { id: 'product', role: 'product', required: false },
    ],
  });
  assert.equal(valid.docsSources.length, 2);

  assert.throws(
    () =>
      validateProjectManifest({
        schemaVersion: 1,
        docsSources: [{ id: 'product', remote: 'https://github.com/private/docs.git' }],
      }),
    { code: 'INVALID_MANIFEST' },
  );
  assert.throws(
    () =>
      validateProjectManifest({
        schemaVersion: 1,
        docsSources: [{ id: 'product', path: '/tmp/private-docs' }],
      }),
    { code: 'PATH_TRAVERSAL' },
  );
});

test('optional docs source degrades gracefully when absent and never auto-fetches on read', (t) => {
  const root = makeTmpDir('wb-docs-optional-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repoRoot = path.join(root, 'repo');
  const cacheDir = path.join(root, 'docs-cache');
  writeFile(
    path.join(repoRoot, MANIFEST_FILENAME),
    JSON.stringify({
      schemaVersion: 1,
      project: 'Demo',
      docsSources: [{ id: 'product', role: 'product', required: false }],
    }),
  );

  const adapter = new DocsRepoAdapter({
    repoRoot,
    cacheDir,
    projectSlug: 'demo',
    bindings: { product: { remote: 'https://invalid.example.test/should-never-fetch.git' } },
  });

  const res = adapter.resolveAnchor('product:journeys/core.md');
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reason, 'optional_source_unavailable');
  assert.equal(fs.existsSync(cacheDirForDocsSource(cacheDir, 'demo', 'product')), false);

  const requiredAdapter = new DocsRepoAdapter({
    repoRoot,
    cacheDir,
    projectSlug: 'demo',
    docsSources: [{ id: 'product', role: 'product', required: true }],
    bindings: {},
  });
  const reqRes = requiredAdapter.resolveAnchor('product:journeys/core.md');
  assert.equal(reqRes.ok, false);
  if (!reqRes.ok) assert.equal(reqRes.reason, 'source_unavailable');
});

test('DocsRepoAdapter rejects symlink escapes inside external docs sources', (t) => {
  const root = makeTmpDir('wb-docs-symlink-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repoRoot = path.join(root, 'repo');
  const productRoot = path.join(root, 'product');
  const outsideFile = path.join(root, 'secret.md');
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(productRoot, { recursive: true });
  writeFile(outsideFile, '# Secret\n');
  fs.symlinkSync(outsideFile, path.join(productRoot, 'leak.md'));

  const adapter = new DocsRepoAdapter({
    repoRoot,
    docsSources: [{ id: 'product', role: 'product', required: false }],
    bindings: { product: { localPath: productRoot } },
  });
  assert.throws(() => adapter.resolveAnchor('product:leak.md'), { code: 'SYMLINK_ESCAPE' });
});

test('fetchDocsSource performs opt-in clone and update with hooks disabled and prompt disabled', (t) => {
  const root = makeTmpDir('wb-docs-fetch-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const bare = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  const cacheDir = path.join(root, 'docs-cache');
  const targetDir = cacheDirForDocsSource(cacheDir, 'demo', 'product');

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      encoding: 'utf8',
    });

  fs.mkdirSync(bare, { recursive: true });
  git(bare, 'init', '--bare', '-q');
  fs.mkdirSync(seed, { recursive: true });
  git(seed, 'init', '-q');
  git(seed, 'checkout', '-qb', 'main');
  writeFile(path.join(seed, 'journeys/core.md'), '# Core\n\nInitial version.\n');
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'v1');
  git(seed, 'remote', 'add', 'origin', bare);
  git(seed, 'push', '-q', 'origin', 'main');

  const first = fetchDocsSource({ remote: bare, ref: 'main', targetDir });
  assert.equal(first.ok, true);
  assert.match(first.head, /^[0-9a-f]{40}$/);

  const adapter = new DocsRepoAdapter({
    repoRoot: seed,
    cacheDir,
    projectSlug: 'demo',
    docsSources: [{ id: 'product', role: 'product', required: false }],
    bindings: {},
  });
  const firstDoc = adapter.resolveDoc('product:journeys/core.md');
  assert.equal(firstDoc.ok, true);
  if (firstDoc.ok) {
    assert.match(fs.readFileSync(firstDoc.filePath, 'utf8'), /Initial version/);
  }

  writeFile(path.join(seed, 'journeys/core.md'), '# Core\n\nUpdated version.\n');
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'v2');
  git(seed, 'push', '-q', 'origin', 'main');

  // Plant an executable post-checkout hook to prove core.hooksPath=/dev/null suppresses it.
  const hookMarker = path.join(root, 'hook-ran.txt');
  const hookPath = path.join(targetDir, '.git/hooks/post-checkout');
  writeFile(hookPath, `#!/bin/sh\necho ran > ${JSON.stringify(hookMarker)}\n`);
  fs.chmodSync(hookPath, 0o755);

  const second = fetchDocsSource({ remote: bare, ref: 'main', targetDir });
  assert.equal(second.ok, true);
  assert.notEqual(second.head, first.head);
  assert.equal(fs.existsSync(hookMarker), false);

  const secondDoc = adapter.resolveDoc('product:journeys/core.md');
  assert.equal(secondDoc.ok, true);
  if (secondDoc.ok) {
    assert.match(fs.readFileSync(secondDoc.filePath, 'utf8'), /Updated version/);
  }
});
