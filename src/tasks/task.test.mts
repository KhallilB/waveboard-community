import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEP_KINDS,
  TASK_ID_RE,
  TaskValidationError,
  allocateChildId,
  applyTaskPatch,
  computeTaskRevision,
  normalizeAc,
  normalizeDeps,
  normalizeEvidence,
  parseTaskMarkdown,
  serializeTaskMarkdown,
  validateTask,
  validateTaskId,
} from './task.js';

test('TASK_ID_RE and validateTaskId enforce allowlist and reject traversal/control chars', () => {
  assert.ok(TASK_ID_RE instanceof RegExp);
  assert.deepEqual(DEP_KINDS, ['requires', 'contract', 'verifies', 'soft']);

  for (const good of ['TASK-1', 'TASK-035', 'TASK-035.01', 'WBT-02.1.3', 'FE_2-10']) {
    assert.equal(validateTaskId(good).ok, true, `expected valid: ${good}`);
  }
  assert.equal(validateTaskId('TASK-035.01', 'TASK').ok, true);
  assert.equal(validateTaskId('WBT-02', 'TASK').ok, false);

  for (const bad of [
    '',
    '../evil',
    'TASK-1/../../x',
    'TASK-1\\evil',
    'task-1',
    'TASK-1 extra',
    'TASK-01..02',
    'TASK-1\nTASK-2',
    'TASK-1\x00',
    '123-45',
    'TASK-',
  ]) {
    assert.equal(validateTaskId(bad).ok, false, `expected rejected: ${JSON.stringify(bad)}`);
  }
});

test('normalizeDeps normalizes bare IDs, validates kinds, and deduplicates by precedence contract > requires > verifies > soft', () => {
  const out = normalizeDeps([
    'TASK-1',
    { id: 'TASK-2', kind: 'soft' },
    { id: 'TASK-1', kind: 'contract' },
    { id: 'TASK-2', kind: 'verifies' },
    { id: 'TASK-3', kind: 'soft' },
    { id: 'TASK-2', kind: 'requires' },
    { id: 'TASK-1', kind: 'soft' },
  ]);

  assert.deepEqual(out, [
    { id: 'TASK-1', kind: 'contract' },
    { id: 'TASK-2', kind: 'requires' },
    { id: 'TASK-3', kind: 'soft' },
  ]);

  assert.throws(
    () => normalizeDeps([{ id: 'TASK-1', kind: 'unknown' }]),
    TaskValidationError
  );
  assert.throws(
    () => normalizeDeps(['../escape']),
    TaskValidationError
  );
});

test('normalizeAc assigns stable AC-### IDs and normalizeEvidence deduplicates pointers', () => {
  const ac = normalizeAc([
    { text: 'First criterion' },
    { id: 'AC-005', text: 'Explicit ID', test: 'unit', done: true },
    { text: 'Next criterion' },
  ]);
  assert.deepEqual(ac, [
    { id: 'AC-001', text: 'First criterion', test: '', done: false },
    { id: 'AC-005', text: 'Explicit ID', test: 'unit', done: true },
    { id: 'AC-002', text: 'Next criterion', test: '', done: false },
  ]);

  const ev = normalizeEvidence([
    { class: 'unit', target: 'test/a.test.mjs' },
    { class: 'unit', target: 'test/a.test.mjs' },
    { class: 'contract', target: 'TestGate' },
  ]);
  assert.deepEqual(ev, [
    { class: 'unit', target: 'test/a.test.mjs' },
    { class: 'contract', target: 'TestGate' },
  ]);
});

test('allocateChildId returns deterministic zero-padded next child ID ignoring grandchildren', () => {
  assert.equal(allocateChildId('TASK-035', []), 'TASK-035.01');
  assert.equal(
    allocateChildId('TASK-035', ['TASK-035', 'TASK-035.01', 'TASK-035.01.01', 'TASK-035.01.02']),
    'TASK-035.02'
  );
  assert.equal(allocateChildId('TASK-035', ['TASK-035.09']), 'TASK-035.10');
  assert.equal(allocateChildId('TASK-035', ['TASK-035.002']), 'TASK-035.003');
  assert.throws(() => allocateChildId('../bad', []), TaskValidationError);
});

test('parseTaskMarkdown <-> serializeTaskMarkdown round-trips full canonical task including guide, sections, revision, aliases, externalRef, and x_*', () => {
  const raw = `---
id: TASK-035.05
title: Asset import validation and normalization gate
status: To Do
parent: TASK-035
kind: slice
area: desktop
vertical: admin
slice: SLICE-render-the-themed-court
release: v3
horizon: now
maturity: alpha
priority: high
ordinal: 10
lane: frontend
seam: asset-pipeline
deps:
  - TASK-008.11
  - id: TASK-008.01
    kind: contract
  - id: TASK-035.02
    kind: verifies
docs:
  - docs/areas/desktop/specs/court-theming/spec.md
evidence:
  - class: integration
    target: TestImportRejectsOpaqueAsset
ac:
  - id: AC-001
    text: "Given an opaque source, importing rejects it."
    test: "Import integration test"
    done: false
readiness:
  verdict: ready
  checkedAt: "2026-11-23T19:00:00Z"
  sizeProjection: 180
  ceiling: 400
  frozenAt: "2026-11-23T19:00:00Z"
labels:
  - security
aliases:
  - ENG-104
  - "#142"
externalRef:
  provider: linear
  id: ENG-104
  url: "https://linear.app/team/issue/ENG-104"
createdAt: "2026-11-20T12:00:00Z"
updatedAt: "2026-11-23T19:00:00Z"
x_owner_note: keep-intact
---

## Goal
Validate and normalize user-imported court assets before persistence.

## Boundary
Non-goals: runtime shader composition, remote asset fetching.

## Precision
- Must catch: opaque assets in transparent slots.

## Mechanism
Reject at the import application boundary before disk write.

## Validation
- \`pnpm test --filter desktop import-gate\`

## Progress / Drift
- Readiness pass: 2026-11-23 Added Boundary/Precision.
`;

  const task = parseTaskMarkdown(raw, '.waveboard/tasks/TASK-035.05.md');
  assert.equal(task.id, 'TASK-035.05');
  assert.equal(task.revision, computeTaskRevision(raw));
  assert.equal(task.revision.length, 16);
  assert.deepEqual(task.deps, ['TASK-008.11', 'TASK-008.01', 'TASK-035.02']);
  assert.deepEqual(task.typedDeps, [
    { id: 'TASK-008.11', kind: 'requires' },
    { id: 'TASK-008.01', kind: 'contract' },
    { id: 'TASK-035.02', kind: 'verifies' },
  ]);
  assert.deepEqual(task.aliases, ['ENG-104', '#142']);
  assert.deepEqual(task.externalRef, {
    provider: 'linear',
    id: 'ENG-104',
    url: 'https://linear.app/team/issue/ENG-104',
  });
  assert.equal(task.extra.x_owner_note, 'keep-intact');
  assert.match(task.sections.goal, /Validate and normalize/);
  assert.match(task.sections.boundary, /runtime shader/);
  assert.match(task.sections.precision, /opaque assets/);
  assert.match(task.sections.mechanism, /application boundary/);
  assert.match(task.sections.validation, /import-gate/);
  assert.match(task.sections.drift, /Readiness pass/);

  // Backward-compatible Waveboard guide object
  assert.equal(task.guide.f, '.waveboard/tasks/TASK-035.05.md');
  assert.match(task.guide.g, /Validate and normalize/);
  assert.ok(Array.isArray(task.guide.s) && task.guide.s.length > 0);
  assert.ok(Array.isArray(task.guide.b) && task.guide.b.length > 0);
  assert.match(task.guide.wt, /git worktree add/);
  assert.match(task.guide.vc, /import-gate/);
  assert.deepEqual(task.guide.ac, [
    { id: 'AC-001', d: 0, t: 'Given an opaque source, importing rejects it.', c: 'Import integration test' },
  ]);
  assert.deepEqual(task.guide.d, ['docs/areas/desktop/specs/court-theming/spec.md']);

  const serialized = serializeTaskMarkdown(task);
  assert.match(serialized, /  - TASK-008\.11\n/);
  assert.match(serialized, /  - id: TASK-008\.01\n    kind: contract\n/);
  assert.match(serialized, /x_owner_note: keep-intact/);

  const reparsed = parseTaskMarkdown(serialized, '.waveboard/tasks/TASK-035.05.md');
  assert.deepEqual(reparsed.typedDeps, task.typedDeps);
  assert.deepEqual(reparsed.sections, task.sections);
  assert.deepEqual(reparsed.aliases, task.aliases);
  assert.deepEqual(reparsed.externalRef, task.externalRef);
  assert.deepEqual(reparsed.readiness, task.readiness);
  assert.deepEqual(reparsed.extra, task.extra);
  assert.deepEqual(reparsed.guide.ac, task.guide.ac);
});

test('validateTask validates manifest vocabularies, self-deps, and doc path traversal', () => {
  const manifest = {
    tickets: { idPrefix: 'TASK', statuses: ['Draft', 'To Do', 'In Progress', 'Done'] },
    vocabularies: {
      verticals: ['gameplay', 'platform'],
      kinds: ['slice', 'spike'],
      horizons: ['now', 'next'],
      maturities: ['alpha', 'beta'],
      evidenceClasses: ['unit', 'integration'],
      release: { shape: '^v\\d+$' },
    },
  };

  const badTask = {
    id: 'WBT-1',
    title: '',
    status: 'Bogus',
    kind: 'epic',
    vertical: 'marketing',
    horizon: 'someday',
    maturity: 'unknown',
    release: 'release-1',
    typedDeps: [{ id: 'WBT-1', kind: 'requires' }],
    docs: ['../secret.md', '/etc/passwd', 'docs/ok.md'],
    evidence: [{ class: 'vibes', target: 'TestX' }],
    ac: [{ id: 'AC-001', text: 'ok', test: '', done: false }],
  };

  const res = validateTask(badTask, manifest);
  assert.equal(res.ok, false);
  const fields = new Set(res.errors.map((e) => e.field));
  assert.ok(fields.has('id'));
  assert.ok(fields.has('title'));
  assert.ok(fields.has('status'));
  assert.ok(fields.has('kind'));
  assert.ok(fields.has('vertical'));
  assert.ok(fields.has('horizon'));
  assert.ok(fields.has('maturity'));
  assert.ok(fields.has('release'));
  assert.ok(fields.has('deps'));
  assert.ok(fields.has('docs'));
  assert.ok(fields.has('evidence'));
});

test('applyTaskPatch enforces AC freeze policy, stamps frozenAt on Draft->To Do, and applies non-destructive array ops', () => {
  const draft = parseTaskMarkdown(`---
id: TASK-010
title: Draft task
status: Draft
deps:
  - TASK-001
docs:
  - docs/a.md
labels:
  - alpha
aliases:
  - OLD-1
evidence:
  - class: unit
    target: TestA
ac:
  - id: AC-001
    text: Original AC
    test: TestA
    done: false
---

## Goal
Initial goal.
`);

  // In Draft: AC additions and rewording are allowed freely; transitioning to To Do stamps readiness.frozenAt
  const ready = applyTaskPatch(
    draft,
    {
      status: 'To Do',
      addAc: [{ text: 'Second AC added in Draft' }],
      addDeps: [{ id: 'TASK-002', kind: 'contract' }],
      removeDeps: ['TASK-001'],
      addDocs: ['docs/b.md'],
      removeDocs: ['docs/a.md'],
      addLabels: ['beta'],
      removeLabels: ['alpha'],
      addAliases: ['NEW-2'],
      removeAliases: ['OLD-1'],
      addEvidence: [{ class: 'integration', target: 'TestB' }],
      removeEvidence: [{ class: 'unit', target: 'TestA' }],
    },
    { freezeAcAtStatus: 'To Do', now: '2026-11-24T05:00:00Z' }
  );

  assert.equal(ready.status, 'To Do');
  assert.equal(ready.readiness?.frozenAt, '2026-11-24T05:00:00Z');
  assert.equal(ready.ac.length, 2);
  assert.equal(ready.ac[1].id, 'AC-002');
  assert.deepEqual(ready.typedDeps, [{ id: 'TASK-002', kind: 'contract' }]);
  assert.deepEqual(ready.deps, ['TASK-002']);
  assert.deepEqual(ready.docs, ['docs/b.md']);
  assert.deepEqual(ready.labels, ['beta']);
  assert.deepEqual(ready.aliases, ['NEW-2']);
  assert.deepEqual(ready.evidence, [{ class: 'integration', target: 'TestB' }]);
  // Original task was not mutated
  assert.equal(draft.status, 'Draft');
  assert.equal(draft.ac.length, 1);

  // At To Do (frozen): adding, removing, or rewording AC without allowScopeChange fails closed
  assert.throws(
    () => applyTaskPatch(ready, { addAc: [{ text: 'Sneaky scope creep' }] }),
    (err) => err instanceof TaskValidationError && err.code === 'AC_FROZEN'
  );
  assert.throws(
    () => applyTaskPatch(ready, { removeAc: ['AC-001'] }),
    (err) => err instanceof TaskValidationError && err.code === 'AC_FROZEN'
  );
  assert.throws(
    () => applyTaskPatch(ready, { ac: [{ id: 'AC-001', text: 'Reworded', test: 'TestA', done: false }, ready.ac[1]] }),
    (err) => err instanceof TaskValidationError && err.code === 'AC_FROZEN'
  );

  // Toggling done via toggleAc is ALWAYS allowed while frozen
  const toggled = applyTaskPatch(ready, { toggleAc: { id: 'AC-001', done: true } });
  assert.equal(toggled.ac[0].done, true);
  assert.equal(toggled.guide.ac[0].d, 1);

  // Explicit allowScopeChange permits AC mutation while frozen
  const expanded = applyTaskPatch(ready, {
    addAc: [{ text: 'Authorized scope addition' }],
    allowScopeChange: true,
  });
  assert.equal(expanded.ac.length, 3);
  assert.equal(expanded.ac[2].id, 'AC-003');

  // Guardrails on self-dep, unsafe doc traversal, and unknown AC toggle
  assert.throws(
    () => applyTaskPatch(ready, { addDeps: ['TASK-010'] }),
    (e) => e instanceof TaskValidationError && e.code === 'SELF_DEP'
  );
  assert.throws(
    () => applyTaskPatch(ready, { addDocs: ['../escape.md'] }),
    (e) => e instanceof TaskValidationError && e.code === 'UNSAFE_DOC_PATH'
  );
  assert.throws(
    () => applyTaskPatch(ready, { toggleAc: { id: 'AC-999', done: true } }),
    (e) => e instanceof TaskValidationError && e.code === 'AC_NOT_FOUND'
  );
});

test('validateTask passes valid task against manifest and parsers reject malformed task inputs', () => {
  const manifest = {
    tickets: { idPrefix: 'TASK', statuses: ['Draft', 'To Do', 'In Progress', 'Done'] },
    vocabularies: {
      verticals: ['platform'],
      kinds: ['slice'],
      horizons: ['now'],
      maturities: ['alpha'],
      evidenceClasses: ['unit'],
      release: { shape: '^v\\d+$' },
    },
  };
  const good = parseTaskMarkdown(`---
id: TASK-001
title: Valid task
status: To Do
kind: slice
vertical: platform
horizon: now
maturity: alpha
release: v1
deps: []
docs:
  - docs/areas/platform/README.md
evidence:
  - class: unit
    target: test/a.test.mjs
ac:
  - id: AC-001
    text: Works cleanly
    test: unit
    done: false
---
`);
  assert.deepEqual(validateTask(good, manifest), { ok: true, errors: [] });
  assert.throws(() => parseTaskMarkdown('---\nid: ../evil\ntitle: Bad\n---\n'), TaskValidationError);
  assert.throws(() => normalizeAc([{ id: 'AC-001', text: 'a' }, { id: 'AC-001', text: 'b' }]), TaskValidationError);
  assert.throws(() => normalizeEvidence([{ class: 'unit', target: '' }]), TaskValidationError);
});

test('TaskValidationError exposes semantic status codes (409 AC_FROZEN, 404 AC_NOT_FOUND, 400 validation)', () => {
  const base = parseTaskMarkdown(serializeTaskMarkdown({
    id: 'TASK-099',
    title: 'Frozen',
    status: 'To Do',
    ac: [{ id: 'AC-001', text: 'Keep invariant', done: false }],
    deps: [],
    typedDeps: [],
    docs: [],
    evidence: [],
    labels: [],
    aliases: [],
    sections: {},
    extra: {},
  }));
  assert.throws(
    () => applyTaskPatch(base, { ac: [{ id: 'AC-001', text: 'Changed', done: false }] }),
    (err) => err instanceof TaskValidationError && err.code === 'AC_FROZEN' && err.status === 409
  );
  assert.throws(
    () => applyTaskPatch(base, { toggleAc: { id: 'AC-999', done: true } }),
    (err) => err instanceof TaskValidationError && err.code === 'AC_NOT_FOUND' && err.status === 404
  );
  assert.throws(
    () => applyTaskPatch(base, { addDeps: ['TASK-099'] }),
    (err) => err instanceof TaskValidationError && err.code === 'SELF_DEP' && err.status === 400
  );
});

test('optional ## Contract parses, serializes between Precision and Mechanism, and survives patches', () => {
  const contract = Array.from({ length: 100 }, (_, i) => `term${i}`).join(' ');
  const raw = `---
id: TASK-9
title: Contract carrier
status: To Do
deps: []
ac: []
---

## Boundary
In: parser.

## Precision
- Must catch: drift.

## Contract
${contract}

## Mechanism
Parse it.
`;
  const task = parseTaskMarkdown(raw);
  assert.equal(task.sections.contract, contract);
  const serialized = serializeTaskMarkdown(task);
  assert.match(serialized, /## Precision\n- Must catch: drift\.\n\n## Contract\nterm0 [^\n]*term99\n\n## Mechanism/);
  assert.deepEqual(parseTaskMarkdown(serialized).sections, task.sections);
  const patched = applyTaskPatch(task, { sections: { mechanism: 'Parse it twice.' } });
  assert.equal(patched.sections.contract, contract);
  assert.match(serializeTaskMarkdown(patched), /## Contract\nterm0/);
  assert.doesNotMatch(serializeTaskMarkdown(parseTaskMarkdown(raw.replace(/## Contract\n[^\n]*\n\n/, ''))), /## Contract/);
});

test('guide keeps AC checks and splits focused from full validation commands', () => {
  const raw = `---
id: TASK-10
title: Guide checks
status: To Do
deps: []
ac:
  - id: AC-001
    text: Renders checks.
    test: Unit test in src/tasks/brief.test.mts
    done: false
  - id: AC-002
    text: No check yet.
    done: true
---

## Validation
- \`npm test\`
- \`npm run build:node && node --test dist/current/src/tasks/brief.test.mjs\`
`;
  const { guide } = parseTaskMarkdown(raw);
  assert.deepEqual(guide.ac, [
    { id: 'AC-001', d: 0, t: 'Renders checks.', c: 'Unit test in src/tasks/brief.test.mts' },
    { id: 'AC-002', d: 1, t: 'No check yet.' },
  ]);
  assert.equal(guide.vcFocused, 'npm run build:node && node --test dist/current/src/tasks/brief.test.mjs');
  assert.equal(guide.vcFull, 'npm test');
  assert.equal(guide.vc, guide.vcFocused);
  const unknown = parseTaskMarkdown(raw.replace(/## Validation[\s\S]*$/, '## Validation\n- `make verify`\n'));
  assert.equal(unknown.guide.vc, 'make verify');
  assert.equal(unknown.guide.vcFocused, '');
  assert.equal(unknown.guide.vcFull, '');
});
