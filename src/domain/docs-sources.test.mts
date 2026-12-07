import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDocAnchor, validateDocsSourceDecls } from './docs-sources.js';

test('parseDocAnchor parses namespaced product, repo, and legacy unprefixed anchors', () => {
  assert.deepEqual(parseDocAnchor('product:journeys/core.md#gaps'), {
    sourceId: 'product',
    relPath: 'journeys/core.md',
    heading: 'gaps',
  });
  assert.deepEqual(parseDocAnchor('repo:architecture.md#flows'), {
    sourceId: 'repo',
    relPath: 'architecture.md',
    heading: 'flows',
  });
  assert.deepEqual(parseDocAnchor('docs/workspace-design.md#work'), {
    sourceId: 'repo',
    relPath: 'docs/workspace-design.md',
    heading: 'work',
  });
  assert.deepEqual(parseDocAnchor('./docs/architecture.md'), {
    sourceId: 'repo',
    relPath: 'docs/architecture.md',
  });
  assert.deepEqual(parseDocAnchor('docs/architecture.md#'), {
    sourceId: 'repo',
    relPath: 'docs/architecture.md',
  });
});

test('parseDocAnchor rejects traversal, absolute paths, URLs, null bytes, and invalid source ids', () => {
  const invalid = [
    '',
    '   ',
    '../secret.md',
    'docs/../secret.md',
    'docs/../../secret.md',
    'product:../secret.md',
    'product:/etc/passwd',
    '/etc/passwd',
    'C:\\Windows\\system.ini',
    'C:/Windows/system.ini',
    'docs/bad\0file.md',
    'https://example.com/private.md',
    'UPPER:doc.md',
    ':doc.md',
    'product:',
    'product:.',
  ];
  for (const raw of invalid) {
    assert.throws(() => parseDocAnchor(raw), { code: 'PATH_TRAVERSAL' }, `expected rejection for ${JSON.stringify(raw)}`);
  }
});

test('validateDocsSourceDecls accepts logical declarations and rejects private remotes or escaping paths', () => {
  assert.deepEqual(validateDocsSourceDecls(undefined), []);
  assert.deepEqual(
    validateDocsSourceDecls([
      { id: 'repo', path: 'docs', role: 'architecture', required: true },
      { id: 'product', role: 'product', required: false },
    ]),
    [
      { id: 'repo', path: 'docs', role: 'architecture', required: true },
      { id: 'product', role: 'product', required: false },
    ],
  );

  for (const bad of [
    [{ id: 'product', remote: 'git@github.com:org/private-docs.git' }],
    [{ id: 'product', url: 'https://github.com/org/private-docs' }],
    [{ id: 'product', localPath: '../private-docs' }],
    [{ id: 'product', path: '/Users/dev/private-docs' }],
    [{ id: 'product', path: '../private-docs' }],
    [{ id: 'product', path: 'C:\\private-docs' }],
    [{ id: 'repo' }, { id: 'repo' }],
    [{ id: 'BadId' }],
    [{ id: 'product', role: 'secret' }],
    [{ id: 'product', required: 'no' }],
  ]) {
    assert.throws(() => validateDocsSourceDecls(bad), /docsSources/i);
  }
});
