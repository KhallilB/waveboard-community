import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseBacklogTask, readBacklogDir, readBacklogGitRef, readGitRefMarkdownFiles, readJsonPlan } from './readers.mjs';

function gitTaskRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'waveboard-gitref-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgSign', 'false');
  const tasksDir = path.join(repo, 'backlog', 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  const addTask = (n: number) => {
    fs.writeFileSync(path.join(tasksDir, `task-${n}.md`), `---\nid: TASK-${n}\ntitle: Task ${n}\nstatus: To Do\n---\n`);
    git('add', '-A');
    git('commit', '-q', '-m', `task ${n}`);
  };
  return { repo, git, addTask };
}

test('readBacklogGitRef reuses the parse for an unchanged commit and re-reads when the ref moves', () => {
  const { repo, git, addTask } = gitTaskRepo();
  try {
    addTask(1);
    addTask(2);
    assert.deepEqual(readBacklogGitRef(repo, 'main').map((t) => t.id), ['TASK-1', 'TASK-2']);

    // Content at a commit is immutable: an unchanged ref must not need the task blobs again.
    for (const line of git('ls-tree', '-r', 'main', 'backlog/tasks').trim().split('\n')) {
      const sha = line.split(/\s+/)[2];
      fs.rmSync(path.join(repo, '.git', 'objects', sha.slice(0, 2), sha.slice(2)));
    }
    const cached = readBacklogGitRef(repo, 'main');
    assert.deepEqual(cached.map((t) => t.title), ['Task 1', 'Task 2']);

    cached[0].title = 'mutated by caller';
    assert.equal(readBacklogGitRef(repo, 'main')[0].title, 'Task 1');

    git('hash-object', '-w', 'backlog/tasks/task-1.md', 'backlog/tasks/task-2.md');
    addTask(3);
    assert.deepEqual(readBacklogGitRef(repo, 'main').map((t) => t.id), ['TASK-1', 'TASK-2', 'TASK-3']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('readBacklogDir parses YAML frontmatter, multiline titles, ACs, and guide fields', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waveboard-reader-'));
  const tasksDir = path.join(tmp, 'backlog', 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });

  fs.writeFileSync(
    path.join(tasksDir, 'task-010 - Sample-task.md'),
    `---
id: TASK-010
title: >-
  Implement deterministic sample
  resolver
status: In Progress
labels:
  - 'area:simulation'
  - 'release:v0.5'
milestone: m-1
dependencies:
  - TASK-001
documentation:
  - backlog/docs/specs/sample.md
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
## Goal

Build the deterministic sample resolver cleanly.

## Scope

In:
- Validate inputs fail-closed.
- Compute integer PPM weights.

Out:
- Do not touch persistence or UI.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Rejects invalid input with typed error
- [ ] #2 Produces identical hash on repeated runs
<!-- AC:END -->
`
  );

  const tasks = readBacklogDir(tmp);
  assert.equal(tasks.length, 1);
  const t = tasks[0];
  assert.equal(t.id, 'TASK-010');
  assert.equal(t.title, 'Implement deterministic sample resolver');
  assert.equal(t.status, 'In Progress');
  assert.equal(t.milestone, 'm-1');
  assert.deepEqual(t.deps, ['TASK-001']);
  assert.equal(t.guide.ac.length, 2);
  assert.equal(t.guide.ac[0].d, 1);
  assert.equal(t.guide.ac[1].d, 0);
  assert.match(t.guide.g, /deterministic sample resolver/i);
  assert.ok(t.guide.s.some((s) => /Validate inputs fail-closed/i.test(s)));
  assert.ok(t.guide.b.some((b) => /persistence or UI/i.test(b)));
  assert.deepEqual(t.guide.d, ['backlog/docs/specs/sample.md']);
  assert.match(
    t.guide.wt,
    /^git fetch origin main && git worktree add --no-track -b worktree\/task-010-[a-z0-9-]+ \.waveboard\/worktrees\/task-010-[a-z0-9-]+ origin\/main$/
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('readBacklogDir verify command is the configured verifyCmd or one generic fallback, never title or area guesses', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waveboard-reader-verify-'));
  const tasksDir = path.join(tmp, 'backlog', 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  // Titles and areas that once selected project-specific verify commands.
  const cases = [
    ['Decide retention policy', 'area:docs'],
    ['Define export format', ''],
    ['Polish renderer hud controls', ''],
    ['Add mode-select setup flow', 'area:desktop'],
    ['Expose read model over proto api', ''],
    ['Stream playback stream frames', ''],
    ['Implement resolver', 'area:league'],
    ['Implement scorer', 'area:simulation'],
    ['Tidy readme', ''],
  ];
  cases.forEach(([title, label], i) => {
    const labels = label ? `labels:\n  - '${label}'\n` : '';
    fs.writeFileSync(path.join(tasksDir, `task-${i + 1}.md`), `---\nid: TASK-${i + 1}\ntitle: ${title}\nstatus: To Do\n${labels}---\n`);
  });

  const fallback = readBacklogDir(tmp).map((t) => t.guide.vc);
  assert.equal(fallback.length, cases.length);
  assert.deepEqual(new Set(fallback), new Set([fallback[0]]), `fallback varied by title or area: ${JSON.stringify(fallback)}`);
  assert.doesNotMatch(fallback[0], /traceability|bun|backend|frontend|desktop|renderer|proto|schema|league|simulation/i);
  assert.deepEqual(readBacklogDir(tmp, { verifyCmd: '' }).map((t) => t.guide.vc), fallback, 'an empty verifyCmd must fall back');

  const configured = readBacklogDir(tmp, { verifyCmd: 'npm test' }).map((t) => t.guide.vc);
  assert.deepEqual(configured, cases.map(() => 'npm test'));

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('readJsonPlan loads a standalone non-Backlog project milestone file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waveboard-json-'));
  const file = path.join(tmp, 'plan.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      project: 'DemoApp',
      tasks: [
        {
          id: 'M1-1',
          title: 'Define API schema',
          status: 'To Do',
          deps: [],
          lane: 'api',
          goal: 'Freeze JSON schema.',
          steps: ['Write schema.json', 'Add validation tests'],
          ac: ['Schema validates valid payloads', 'Invalid payloads fail closed'],
        },
      ],
    })
  );

  const tasks = readJsonPlan(file);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, 'M1-1');
  assert.equal(tasks[0].guide.ac.length, 2);
  assert.equal(tasks[0].guide.s.length, 2);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('readGitRefMarkdownFiles rejects option-like subdir and delimits git ls-tree pathspecs', (t) => {
  const { repo, addTask } = gitTaskRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  addTask(1);
  assert.throws(
    () => readGitRefMarkdownFiles(repo, 'main', '--full-tree', {}, (c, rel) => ({ c, rel })),
    { code: 'INVALID_TASKS_SUBDIR' },
  );
  const items = readGitRefMarkdownFiles(repo, 'main', 'backlog/tasks', { cacheTag: 'test' }, (_c, rel) => rel);
  assert.deepEqual(items, ['backlog/tasks/task-1.md']);
});

test('readBacklogDir and readJsonPlan emit canonical Task fields and preserve legacy Backlog.md syntax', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waveboard-aligned-readers-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const tasksDir = path.join(tmp, 'backlog', 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.writeFileSync(
    path.join(tasksDir, 'task-020.md'),
    `---
id: TASK-020
title: Fix issue #42 (*urgent* "alpha" and beta)
status: To Do
labels:
  - area:core
  - vertical:board
  - slice:SLICE-core
  - release:v1.2
  - horizon:now
  - kind:slice
  - evidence:unit@src/core.test.ts
  - note: keep string
dependencies:
  - TASK-001
documentation:
  - backlog/docs/core.md
---

## Goal

Align task shapes across sources.

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Emits top-level ac and typedDeps
- [ ] #2 Preserves guide fields
<!-- AC:END -->
`
  );

  const [bt] = readBacklogDir(tmp) as Record<string, unknown>[];
  assert.equal(bt.title, 'Fix issue #42 (*urgent* "alpha" and beta)');
  assert.deepEqual(bt.typedDeps, [{ id: 'TASK-001', kind: 'requires' }]);
  assert.deepEqual(bt.ac, [
    { id: 'AC-001', text: 'Emits top-level ac and typedDeps', test: '', done: true },
    { id: 'AC-002', text: 'Preserves guide fields', test: '', done: false },
  ]);
  assert.deepEqual(bt.docs, ['backlog/docs/core.md']);
  assert.deepEqual(bt.evidence, [{ class: 'unit', target: 'src/core.test.ts' }]);
  assert.ok((bt.labels as string[]).includes('note: keep string'));
  assert.equal(bt.area, 'core');
  assert.equal(bt.vertical, 'board');
  assert.equal(bt.slice, 'SLICE-core');
  assert.equal(bt.release, 'v1.2');
  assert.equal(bt.horizon, 'now');
  assert.equal(bt.kind, 'slice');

  const jsonFile = path.join(tmp, 'plan.json');
  fs.writeFileSync(
    jsonFile,
    JSON.stringify({
      tasks: [
        {
          id: 'M1-2',
          title: 'Typed JSON task',
          status: 'To Do',
          vertical: 'board',
          horizon: 'now',
          deps: ['M1-1', { id: 'M1-0', kind: 'contract' }],
          docs: ['docs/api.md'],
          evidence: [{ class: 'integration', target: 'test/api.test.ts' }],
          ac: ['First check', { id: 'AC-002', text: 'Second check', done: true }],
        },
      ],
    })
  );
  const [jt] = readJsonPlan(jsonFile) as Record<string, unknown>[];
  assert.deepEqual(jt.deps, ['M1-1', 'M1-0']);
  assert.deepEqual(jt.typedDeps, [
    { id: 'M1-1', kind: 'requires' },
    { id: 'M1-0', kind: 'contract' },
  ]);
  assert.deepEqual(jt.ac, [
    { id: 'AC-001', text: 'First check', test: '', done: false },
    { id: 'AC-002', text: 'Second check', test: '', done: true },
  ]);
  assert.deepEqual(jt.docs, ['docs/api.md']);
  assert.deepEqual(jt.evidence, [{ class: 'integration', target: 'test/api.test.ts' }]);
  assert.equal(jt.vertical, 'board');
  assert.equal(jt.horizon, 'now');

  assert.throws(
    () => parseBacklogTask('---\n__proto__:\n  polluted: true\nid: TASK-99\n---\n', 'bad.md'),
    { code: 'FORBIDDEN_KEY' },
  );
});
