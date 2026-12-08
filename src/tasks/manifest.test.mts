import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanTestIndex } from '../docs/store.js';
import {
  MANIFEST_FILENAME,
  DEFAULT_MANIFEST,
  validateProjectManifest,
  loadProjectManifest,
  loadProjectManifestAtRef,
  mergeManifestWithLocalConfig,
} from './manifest.js';

function makeTmpDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('project-owned closeout requires non-empty repository checks', () => {
  assert.partialDeepStrictEqual(validateProjectManifest({ schemaVersion: 1 }).tickets, { closeoutDocs: 'waveboard' });
  assert.partialDeepStrictEqual(validateProjectManifest({
    schemaVersion: 1,
    tickets: { closeoutDocs: 'project', postCloseCommands: ['node scripts/traceability.mjs --check'] },
  }).tickets, { closeoutDocs: 'project' });
  assert.throws(() => validateProjectManifest({
    schemaVersion: 1, tickets: { closeoutDocs: 'project', postCloseCommands: [] },
  }), /tickets\.postCloseCommands must not be empty/);
  assert.throws(() => validateProjectManifest({
    schemaVersion: 1, tickets: { closeoutDocs: null },
  }), /tickets\.closeoutDocs/);
});

test('tracked manifest reads stay in the requested repository', (t) => {
  const dir = makeTmpDir('waveboard-manifest-ref-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seed = (name: string) => {
    const repo = path.join(dir, name);
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
    git('init', '-q');
    fs.writeFileSync(path.join(repo, MANIFEST_FILENAME), JSON.stringify({ schemaVersion: 1, project: name }));
    git('add', MANIFEST_FILENAME);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'seed');
    return repo;
  };
  const destination = seed('destination');
  const sibling = seed('sibling');
  const previous = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = path.join(sibling, '.git');
    assert.equal(loadProjectManifestAtRef(destination, 'HEAD')?.project, 'destination');
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previous;
  }
});

test('loadProjectManifest returns null when waveboard.json is absent', () => {
  const dir = makeTmpDir('waveboard-manifest-absent-');
  try {
    assert.equal(MANIFEST_FILENAME, 'waveboard.json');
    assert.equal(loadProjectManifest(dir), null);
    assert.equal(loadProjectManifest(''), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadProjectManifest parses valid manifest and fills DEFAULT_MANIFEST fields', () => {
  const dir = makeTmpDir('waveboard-manifest-valid-');
  try {
    fs.writeFileSync(
      path.join(dir, MANIFEST_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        project: 'SampleApp',
        paths: { tasks: '.waveboard/tasks', docs: 'docs' },
        tickets: {
          idPrefix: 'SA',
          reviewSizeCeilingLines: 350,
          postCloseCommands: ['waveboard docs check'],
        },
        vocabularies: {
          verticals: ['gameplay', 'platform'],
          internalVerticals: ['platform'],
        },
        board: {
          defaultRef: 'origin/main',
          lanes: [{ id: 'core', name: 'Core' }],
        },
      })
    );

    const manifest = loadProjectManifest(dir);
    assert.ok(manifest);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.project, 'SampleApp');
    assert.equal(manifest.paths.tasks, '.waveboard/tasks');
    assert.equal(manifest.paths.docs, 'docs');
    assert.equal(manifest.paths.index, DEFAULT_MANIFEST.paths.index);
    assert.equal(manifest.paths.graph, DEFAULT_MANIFEST.paths.graph);
    assert.deepEqual(manifest.layout, DEFAULT_MANIFEST.layout);
    assert.equal(manifest.tickets.idPrefix, 'SA');
    assert.equal(manifest.tickets.reviewSizeCeilingLines, 350);
    assert.equal(manifest.tickets.freezeAcAtStatus, 'To Do');
    assert.equal(manifest.tickets.prHeading, 'Tickets');
    assert.deepEqual(manifest.tickets.prHeadingAliases, ['Backlog']);
    assert.deepEqual(manifest.tickets.postCloseCommands, ['waveboard docs check']);
    assert.deepEqual(manifest.vocabularies.verticals, ['gameplay', 'platform']);
    assert.deepEqual(manifest.vocabularies.kinds, DEFAULT_MANIFEST.vocabularies.kinds);
    assert.deepEqual(manifest.board.lanes, [{ id: 'core', name: 'Core' }]);
    assert.deepEqual(manifest.tests, DEFAULT_MANIFEST.tests);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manifest defaults index TypeScript ESM and colocated React .test.tsx files and their evidence names', (t) => {
  const dir = makeTmpDir('waveboard-manifest-test-files-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'web', 'src', 'components'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'proof.mts'), 'export const answer = 42;\n');
  fs.writeFileSync(path.join(dir, 'proof.test.mts'), "test('answers the question', () => {});\n");
  fs.writeFileSync(path.join(dir, 'web', 'src', 'components', 'Panel.test.tsx'), "it('renders panel', () => {});\n");

  const manifest = validateProjectManifest({ schemaVersion: 1 });
  assert.ok(manifest.tests.files.includes('**/*.test.{js,mjs,ts,mts,tsx}'));

  const index = scanTestIndex(dir, manifest);
  assert.deepEqual(index.files, new Set(['proof.test.mts', 'web/src/components/Panel.test.tsx']));
  assert.ok(index.functions.has('answers the question'));
  assert.ok(index.functions.has('renders panel'));

  const explicit = validateProjectManifest({ schemaVersion: 1, tests: { files: ['**/*.test.mjs'] } });
  assert.equal(scanTestIndex(dir, explicit).files.size, 0);

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const repoManifestPath = fs.existsSync(path.join(repoRoot, MANIFEST_FILENAME))
    ? repoRoot
    : path.resolve(repoRoot, '..', '..');
  const repoManifest = loadProjectManifest(repoManifestPath);
  if (repoManifest) {
    assert.ok(repoManifest.tests.files.some((pattern) => pattern.includes('tsx')));
  }
});

test('tests.commands defaults to none and rejects malformed command sources', () => {
  assert.deepEqual(validateProjectManifest({ schemaVersion: 1 }).tests.commands, []);
  const run = { prefix: 'run', manifest: 'package.json', json: 'scripts' };
  assert.deepEqual(validateProjectManifest({ schemaVersion: 1, tests: { commands: [run] } }).tests.commands, [run]);
  for (const bad of [
    { prefix: 'Run', manifest: 'package.json', json: 'scripts' },
    { prefix: 'run', manifest: '../package.json', json: 'scripts' },
    { prefix: 'run', manifest: 'package.json' },
    { prefix: 'run', manifest: 'package.json', json: 'scripts', pattern: '^x' },
    { prefix: 'mage', manifest: 'magefile.go', pattern: '[' },
    { prefix: 'mage', manifest: 'magefile.go', pattern: '^func (\\w+)', caseInsensitive: 'yes' },
  ]) assert.throws(() => validateProjectManifest({ schemaVersion: 1, tests: { commands: [bad] } }), { status: 400 }, JSON.stringify(bad));
  assert.throws(() => validateProjectManifest({ schemaVersion: 1, tests: { commands: [run, run] } }), { status: 400 });
});

test('tests.unenforcedPatterns defaults to [] and rejects invalid regexes naming the bad pattern', () => {
  assert.deepEqual(validateProjectManifest({ schemaVersion: 1 }).tests.unenforcedPatterns, []);
  const patterns = ['//go:build.*\\bjourney\\b', '\\b(?:test|it|describe)\\.skip\\('];
  assert.deepEqual(
    validateProjectManifest({ schemaVersion: 1, tests: { unenforcedPatterns: patterns } }).tests.unenforcedPatterns,
    patterns,
  );
  assert.throws(
    () => validateProjectManifest({ schemaVersion: 1, tests: { unenforcedPatterns: ['ok', '[unclosed'] } }),
    { status: 400, code: 'INVALID_MANIFEST', message: /\[unclosed/ },
  );
  assert.throws(
    () => validateProjectManifest({ schemaVersion: 1, tests: { unenforcedPatterns: 'not-an-array' } }),
    { status: 400, code: 'INVALID_MANIFEST' },
  );
});

test('tickets.sliceKindRequiresSlice defaults to true and must be a boolean', () => {
  assert.equal(validateProjectManifest({ schemaVersion: 1 }).tickets.sliceKindRequiresSlice, true);
  assert.equal(validateProjectManifest({ schemaVersion: 1, tickets: { sliceKindRequiresSlice: false } }).tickets.sliceKindRequiresSlice, false);
  assert.throws(() => validateProjectManifest({ schemaVersion: 1, tickets: { sliceKindRequiresSlice: 'no' } }), { status: 400 });
});

test('loadProjectManifest and validateProjectManifest fail closed with 400 on malformed JSON or invalid schema', () => {
  const dir = makeTmpDir('waveboard-manifest-bad-');
  try {
    fs.writeFileSync(path.join(dir, MANIFEST_FILENAME), '{ not valid json');
    assert.throws(() => loadProjectManifest(dir), { status: 400 });

    assert.throws(() => validateProjectManifest(null), { status: 400 });
    assert.throws(() => validateProjectManifest([]), { status: 400 });
    assert.throws(() => validateProjectManifest({ schemaVersion: 2 }), { status: 400 });
    assert.throws(() => validateProjectManifest({ schemaVersion: '1' }), { status: 400 });
    assert.throws(() => validateProjectManifest({ schemaVersion: 1, tickets: { reviewSizeCeilingLines: 0 } }), { status: 400 });
    assert.throws(() => validateProjectManifest({ schemaVersion: 1, tickets: { statuses: [] } }), { status: 400 });
    assert.throws(() => validateProjectManifest({ schemaVersion: 1, vocabularies: { release: { shape: '[invalid' } } }), { status: 400 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validateProjectManifest enforces strict repo-root containment on paths.* and layout.*', () => {
  const badPaths = [
    '../outside',
    'docs/../../outside',
    '/etc/passwd',
    '/tmp/tasks',
    '.',
    './',
    '',
    'tasks\0evil',
    'C:\\Windows\\System32',
  ];

  for (const field of ['tasks', 'docs', 'index', 'graph']) {
    for (const bad of badPaths) {
      assert.throws(
        () => validateProjectManifest({ schemaVersion: 1, paths: { [field]: bad } }),
        { status: 400 },
        `expected paths.${field}=${JSON.stringify(bad)} to be rejected`
      );
    }
  }

  assert.throws(
    () => validateProjectManifest({ schemaVersion: 1, layout: { adrs: '../adrs' } }),
    { status: 400 }
  );

  const ok = validateProjectManifest({
    schemaVersion: 1,
    paths: {
      tasks: './.waveboard/tasks',
      docs: 'docs/canon',
      index: 'docs/canon/traceability.md',
      graph: '.waveboard/graph.json',
    },
  });
  assert.equal(ok.paths.tasks, '.waveboard/tasks');
  assert.equal(ok.paths.docs, 'docs/canon');
});

test('mergeManifestWithLocalConfig applies manifest defaults while local livePort and notesFile win', () => {
  const manifest = validateProjectManifest({
    schemaVersion: 1,
    project: 'RepoProject',
    tickets: { postCloseCommands: ['waveboard docs check'] },
    board: {
      worktreePrefix: '.claude/worktrees',
      northStars: ['docs/vision.md'],
      lanes: [{ id: 'l1', name: 'Lane 1' }],
      seams: [{ id: 's1', label: 'Seam 1' }],
      checkpoints: [{ id: 'c1', name: 'CP 1' }],
      presets: [{ id: 'main', name: 'Main', source: { type: 'waveboard', root: '/repo' } }],
    },
  });

  // Absent manifest returns localConfig intact
  const localOnly = mergeManifestWithLocalConfig(null, { project: 'Solo', livePort: 4318 });
  assert.deepEqual(localOnly, { project: 'Solo', livePort: 4318 });

  // Local machine settings win; manifest supplies structural fields; undefined local fields do not clobber manifest
  const merged = mergeManifestWithLocalConfig(manifest, {
    livePort: 4399,
    notesFile: '.local/notes.json',
    lanes: undefined,
    repo: '/repo',
  });

  assert.equal(merged.project, 'RepoProject');
  assert.equal(merged.livePort, 4399);
  assert.equal(merged.notesFile, '.local/notes.json');
  assert.equal(merged.worktreePrefix, '.claude/worktrees');
  assert.deepEqual(merged.northStars, ['docs/vision.md']);
  assert.deepEqual(merged.lanes, [{ id: 'l1', name: 'Lane 1' }]);
  assert.deepEqual(merged.seams, [{ id: 's1', label: 'Seam 1' }]);
  assert.deepEqual(merged.checkpoints, [{ id: 'c1', name: 'CP 1' }]);
  assert.deepEqual(merged.presets, manifest.board.presets);
  assert.equal(merged.postCloseCommands, undefined);
  const mergedManifest = merged.manifest as { schemaVersion: number; tickets: { postCloseCommands: string[] } };
  assert.ok(typeof mergedManifest === 'object' && mergedManifest !== null && 'schemaVersion' in mergedManifest);
  assert.equal(mergedManifest.schemaVersion, 1);
  assert.deepEqual(mergedManifest.tickets.postCloseCommands, ['waveboard docs check']);

  // Explicit local override of project/presets/allowlist wins over manifest
  const overridden = mergeManifestWithLocalConfig(manifest, {
    project: 'LocalOverride',
    livePort: 4401,
    notesFile: '.local/override-notes.json',
    presets: [{ id: 'local', name: 'Local' }],
    allowedPostCloseCommands: ['waveboard docs check'],
    postCloseCommands: ['npm test'],
  });
  assert.equal(overridden.project, 'LocalOverride');
  assert.equal(overridden.livePort, 4401);
  assert.equal(overridden.notesFile, '.local/override-notes.json');
  assert.deepEqual(overridden.presets, [{ id: 'local', name: 'Local' }]);
  assert.deepEqual(overridden.allowedPostCloseCommands, ['waveboard docs check']);
  assert.deepEqual(overridden.postCloseCommands, ['npm test']);
});

test('allowManualIds defaults off and accepts only an explicit boolean', (t) => {
  const repo = makeTmpDir('waveboard-manifest-manual-ids-');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const manifestPath = path.join(repo, MANIFEST_FILENAME);
  fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1 }));
  assert.equal(loadProjectManifest(repo)?.tickets.allowManualIds, false);

  for (const invalid of [null, 'true', 1]) {
    fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, tickets: { allowManualIds: invalid } }));
    assert.throws(() => loadProjectManifest(repo), { code: 'INVALID_MANIFEST', message: /tickets.allowManualIds/ });
  }

  fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, tickets: { allowManualIds: true } }));
  assert.equal(loadProjectManifest(repo)?.tickets.allowManualIds, true);
});

test('tickets.closeOn defaults to commit, accepts commit or pr, and rejects invalid values with 400 INVALID_MANIFEST', (t) => {
  const repo = makeTmpDir('waveboard-manifest-close-on-');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const manifestPath = path.join(repo, MANIFEST_FILENAME);

  fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1 }));
  assert.equal(loadProjectManifest(repo)?.tickets.closeOn, 'commit');

  for (const valid of ['commit', 'pr'] as const) {
    fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, tickets: { closeOn: valid } }));
    assert.equal(loadProjectManifest(repo)?.tickets.closeOn, valid);
  }

  for (const invalid of ['branch', '', 'COMMIT', null, 1, true]) {
    fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, tickets: { closeOn: invalid } }));
    assert.throws(() => loadProjectManifest(repo), { status: 400, code: 'INVALID_MANIFEST', message: /tickets\.closeOn/ });
  }
});

test('validates context budgets and readiness mode with backward-compatible defaults', () => {
  const defaults = validateProjectManifest({});
  assert.deepEqual(defaults.context, {
    budgets: { briefChars: 10_000, launchChars: 16_000, listChars: 6_000 },
  });
  assert.deepEqual(defaults.readiness, { requireAnchors: 'warn' });
  for (const requireAnchors of ['off', 'warn', 'error']) {
    const parsed = validateProjectManifest({ context: { budgets: { briefChars: 900 } }, readiness: { requireAnchors } });
    assert.deepEqual(parsed.context.budgets, { briefChars: 900, launchChars: 16_000, listChars: 6_000 });
    assert.equal(parsed.readiness.requireAnchors, requireAnchors);
  }
  for (const field of ['briefChars', 'launchChars', 'listChars']) {
    for (const value of [null, '5', 0, -1, 2.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => validateProjectManifest({ context: { budgets: { [field]: value } } }),
        { code: 'INVALID_MANIFEST', message: new RegExp('context\\.budgets\\.' + field) });
    }
  }
  for (const requireAnchors of [null, true, 'strict', 'WARN']) {
    assert.throws(() => validateProjectManifest({ readiness: { requireAnchors } }),
      { code: 'INVALID_MANIFEST', message: /readiness\.requireAnchors/ });
  }
  for (const input of [{ context: [] }, { context: { budgets: null } }, { readiness: false }]) {
    assert.throws(() => validateProjectManifest(input), { code: 'INVALID_MANIFEST' });
  }
});
