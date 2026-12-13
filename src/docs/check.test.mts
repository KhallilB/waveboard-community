import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeWavePlan } from '../tasks/graph.js';
import { parseTaskMarkdown } from '../tasks/task.js';
import {
  DOC_KINDS,
  DEFAULT_ID_PREFIXES,
  DEFAULT_REQUIRED_HEADINGS,
  renderDocTemplate,
} from './templates.js';
import {
  parseDocMarkdown,
  validateTraceability,
  renderTraceabilityIndex,
  deriveSliceStatus,
  deriveJourneyStatus,
  deriveJourneyExecutionStatus,
  deriveJourneyScopeProgress,
  deriveVerticalStatus,
} from './check.js';
import { scanTestIndex } from './store.js';
import { createDocsService } from './service.js';

const BASE_MANIFEST = {
  schemaVersion: 1,
  project: 'WaveboardTest',
  paths: { tasks: '.waveboard/tasks', docs: 'docs', index: 'docs/traceability.md', graph: '.waveboard/graph.json' },
  layout: { areas: 'areas', adrs: 'adrs', slices: 'slices', journeys: 'journeys', verticals: 'verticals', glossary: 'glossary.md' },
  tickets: { idPrefix: 'TASK', statuses: ['Draft', 'To Do', 'In Progress', 'Done'] },
  vocabularies: {
    verticals: ['core', 'ops'],
    internalVerticals: ['ops'],
    kinds: ['slice', 'spike', 'chore', 'parent'],
    slicelessKinds: ['spike', 'chore', 'parent'],
    horizons: ['now', 'next', 'later'],
    evidenceClasses: ['unit', 'integration', 'contract', 'determinism', 'e2e', 'manual'],
    release: { shape: '^v\\d+(\\.\\d+)?$', beingCut: 'v1', cutNext: 'v2' },
  },
};

const VALID_WHY = 'Players can start a match directly from the lobby without manual server config, cutting setup time to one click.';

function makeCleanCorpus() {
  const docs = [
    parseDocMarkdown(renderDocTemplate('charter', { area: 'engine', title: 'Engine' }), 'docs/areas/engine/README.md'),
    parseDocMarkdown(renderDocTemplate('contract', { slug: 'rules', area: 'engine', title: 'Rules Contract', source: 'docs/source.md' }), 'docs/areas/engine/contracts/CONTRACT-rules.md'),
    parseDocMarkdown(
      [
        '---',
        'id: SLICE-quick-start',
        'kind: slice',
        'area: engine',
        'vertical: core',
        'journey: JOURNEY-play',
        'release: v1',
        'status: active',
        '---',
        '# Quick Start',
        '',
        '## Why',
        VALID_WHY,
        '',
        '## Promise',
        'Clicking start launches a deterministic match.',
        '',
        '## Preconditions',
        '- Engine initialized.',
        '',
        '## Steps',
        '1. Click start.',
        '',
        '## Expected Result',
        'Match begins immediately.',
        '',
        '## Failure Paths',
        '- Invalid config returns error.',
        '',
        '## Evidence',
        '- `TestQuickStartMatch` in `test/quick-start.test.mjs` (TASK-001)',
        '',
        '## Owning Tickets',
        '| Ticket | What it delivers |',
        '|---|---|',
        '| TASK-001 | Launch match flow |',
        '',
        '## Status',
        'Demonstrable — proven by TestQuickStartMatch.',
      ].join('\n'),
      'docs/slices/SLICE-quick-start.md'
    ),
    parseDocMarkdown(
      [
        '---',
        'id: JOURNEY-play',
        'kind: journey',
        'vertical: core',
        'status: active',
        '---',
        '# Play Journey',
        '',
        '## Outcome',
        'User launches and completes a match.',
        '',
        '## Who',
        'Any player.',
        '',
        '## Path',
        '1. Quick start.',
        '',
        '## Signals',
        '- Match start latency under 100ms.',
        '',
        '## Slices',
        '- `SLICE-quick-start` — launch match flow.',
        '',
        '## Status',
        'Walkable — all slices demonstrable.',
      ].join('\n'),
      'docs/journeys/JOURNEY-play.md'
    ),
    parseDocMarkdown(
      [
        '---',
        'id: VERTICAL-core',
        'kind: vertical',
        'vertical: core',
        'status: active',
        '---',
        '# Core Vertical',
        '',
        '## North Star',
        'Fast, reliable match execution.',
        '',
        '## Why It Exists',
        'Core gameplay loop.',
        '',
        '## Journeys',
        '- `JOURNEY-play` — play flow.',
        '',
        '## Not This Vertical',
        '- Deployment tooling (ops).',
        '',
        '## Status',
        '1 of 1 journeys walkable',
      ].join('\n'),
      'docs/verticals/VERTICAL-core.md'
    ),
    parseDocMarkdown(
      [
        '---',
        'id: VERTICAL-ops',
        'kind: vertical',
        'vertical: ops',
        'status: active',
        '---',
        '# Ops Vertical',
        '',
        '## North Star',
        'Zero-friction operations.',
        '',
        '## Why It Exists',
        'Operational reliability.',
        '',
        '## Journeys',
        '- None yet.',
        '',
        '## Not This Vertical',
        '- Core match loop.',
        '',
        '## Status',
        '0 of 0 journeys walkable',
      ].join('\n'),
      'docs/verticals/VERTICAL-ops.md'
    ),
  ];

  type CorpusTask = Omit<NonNullable<NonNullable<Parameters<typeof validateTraceability>[0]>['tasks']>[number], 'evidence'> & { evidence?: readonly { class: string; target: string }[] };
  const tasks: CorpusTask[] = [
    {
      id: 'TASK-001',
      title: 'Launch match flow',
      status: 'Done',
      kind: 'slice',
      area: 'engine',
      vertical: 'core',
      slice: 'SLICE-quick-start',
      release: 'v1',
      horizon: 'now',
      deps: [],
      typedDeps: [],
      docs: ['docs/areas/engine/contracts/CONTRACT-rules.md'],
      evidence: [{ class: 'unit', target: 'TestQuickStartMatch' }],
      labels: [],
      guide: { f: '.waveboard/tasks/TASK-001.md' },
    },
  ];

  const testIndex = {
    files: new Set(['test/quick-start.test.mjs']),
    functions: new Set(['TestQuickStartMatch']),
  };

  return { docs, tasks, manifest: BASE_MANIFEST, wavePlan: computeWavePlan(tasks), testIndex };
}

test('doc-templates exports all 10 DOC_KINDS, prefixes, required headings, and valid round-trip templates', () => {
  assert.deepEqual(
    [...DOC_KINDS],
    ['charter', 'contract', 'spec', 'slice', 'journey', 'vertical', 'guide', 'adr', 'glossary', 'index']
  );
  assert.equal(DEFAULT_ID_PREFIXES.charter, 'CAP-');
  assert.equal(DEFAULT_ID_PREFIXES.contract, 'CONTRACT-');
  assert.equal(DEFAULT_ID_PREFIXES.slice, 'SLICE-');
  assert.equal(DEFAULT_ID_PREFIXES.journey, 'JOURNEY-');
  assert.equal(DEFAULT_ID_PREFIXES.vertical, 'VERTICAL-');
  assert.equal(DEFAULT_ID_PREFIXES.adr, 'ADR-');
  assert.deepEqual(DEFAULT_REQUIRED_HEADINGS.slice, [
    'Why', 'Promise', 'Preconditions', 'Steps', 'Expected Result', 'Failure Paths', 'Evidence', 'Owning Tickets', 'Status',
  ]);
  assert.deepEqual(DEFAULT_REQUIRED_HEADINGS.journey, ['Outcome', 'Who', 'Path', 'Signals', 'Slices', 'Status']);
  assert.deepEqual(DEFAULT_REQUIRED_HEADINGS.vertical, ['North Star', 'Why It Exists', 'Journeys', 'Not This Vertical', 'Status']);

  for (const kind of DOC_KINDS) {
    const rendered = renderDocTemplate(kind, {
      slug: 'sample',
      area: 'engine',
      vertical: 'core',
      journey: 'JOURNEY-play',
      source: 'docs/origin.md',
      title: 'Sample Doc',
    });
    const parsed = parseDocMarkdown(rendered, `docs/${kind}/sample.md`);
    assert.equal(parsed.kind, kind, `kind mismatch for ${kind}`);
    assert.ok(parsed.id, `id missing for ${kind}`);
    assert.ok(parsed.status, `status missing for ${kind}`);
    const prefix = kind in DEFAULT_ID_PREFIXES ? DEFAULT_ID_PREFIXES[kind as keyof typeof DEFAULT_ID_PREFIXES] : undefined;
    if (prefix) {
      assert.ok(parsed.id.startsWith(prefix), `prefix mismatch for ${kind}: ${parsed.id}`);
    }
    for (const h of DEFAULT_REQUIRED_HEADINGS[kind] || []) {
      assert.ok(parsed.headings.includes(h), `${kind} template missing ## ${h}`);
    }
  }

  assert.throws(
    // @ts-expect-error Unknown kinds must fail at runtime.
    () => renderDocTemplate('unknown-kind', {}), /unknown|unsupported/i,
  );
});

test('parseDocMarkdown extracts frontmatter, headings outside code fences, and structured sections', () => {
  const raw = [
    '---',
    'id: SLICE-demo',
    'kind: slice',
    'area: engine',
    'vertical: core',
    'journey: JOURNEY-demo',
    'related:',
    '  - CAP-engine',
    'status: active',
    '---',
    '# Demo Slice',
    '',
    '## Why',
    VALID_WHY,
    '',
    '## Notes',
    '```md',
    '## Fake Heading Inside Fence',
    '```',
    '',
    '## Evidence',
    '- `TestDemo`',
    '',
    '## Owning Tickets',
    '| TASK-001 | First |',
    '| TASK-002.01 | Second |',
    '',
    '## Status',
    'Demonstrable',
  ].join('\n');

  const doc = parseDocMarkdown(raw, 'docs/slices/SLICE-demo.md');
  assert.equal(doc.id, 'SLICE-demo');
  assert.equal(doc.kind, 'slice');
  assert.deepEqual(doc.related, ['CAP-engine']);
  assert.ok(!doc.headings.includes('Fake Heading Inside Fence'));
  assert.deepEqual(doc.owningTickets, ['TASK-001', 'TASK-002.01']);
  assert.equal(doc.statusText, 'Demonstrable');
  assert.equal(doc.whyText, VALID_WHY);
  assert.match(doc.evidenceText, /TestDemo/);
});

test('validateTraceability returns ok:true, derived statuses, and graph for a clean corpus', () => {
  const corpus = makeCleanCorpus();
  const result = validateTraceability(corpus);

  assert.equal(result.ok, true, JSON.stringify(result.findings, null, 2));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.byRule, {});
  assert.equal(result.derived.slices['SLICE-quick-start'], 'Demonstrable');
  assert.equal(result.derived.journeys['JOURNEY-play'], 'Walkable');
  assert.equal(result.derived.verticals['VERTICAL-core'], '1 of 1 journeys walkable');
  assert.equal(result.derived.verticals['VERTICAL-ops'], '0 of 0 journeys walkable');
  assert.ok(result.graph.nodes.some((n) => n.id === 'TASK-001' && n.type === 'ticket'));
  assert.ok(result.graph.nodes.some((n) => n.id === 'SLICE-quick-start' && n.type === 'doc'));
  assert.ok(result.graph.edges.some((e) => e.from === 'TASK-001' && e.to === 'SLICE-quick-start'));
});

test('doc rules catch incomplete frontmatter, duplicate IDs, bad prefix, path mismatch, undeclared area, broken related, missing headings, missing source, and exempt Accepted ADRs', () => {
  const corpus = makeCleanCorpus();
  corpus.docs.push(
    parseDocMarkdown('---\nkind: spec\n---\n# No ID or status', 'docs/areas/engine/specs/no-id/spec.md'),
    parseDocMarkdown(renderDocTemplate('charter', { area: 'engine' }), 'docs/areas/engine/dup.md'),
    parseDocMarkdown('---\nid: WRONG-spec\nkind: spec\narea: ghost\nstatus: active\nrelated:\n  - CAP-missing\n---\n# Bad Spec', 'docs/areas/ghost/specs/other-slug/spec.md'),
    parseDocMarkdown('---\nid: CONTRACT-nosrc\nkind: contract\narea: engine\nstatus: active\n---\n# No Source\n\n## Purpose\nOnly one heading.', 'docs/areas/engine/contracts/CONTRACT-nosrc.md'),
    parseDocMarkdown('---\nid: SPEC-mismatch\nkind: spec\narea: engine\nstatus: active\n---\n# Path Mismatch', 'docs/areas/engine/specs/wrong-dir/spec.md'),
    // Accepted ADR must be exempt from every doc rule even with missing source, bad related, odd filename
    parseDocMarkdown('---\nid: ADR-0001\nkind: adr\nstatus: Accepted\nrelated:\n  - DOC-DOES-NOT-EXIST\n---\n# Frozen Decision', 'docs/adrs/legacy-decision-name.md')
  );

  const res = validateTraceability(corpus);
  assert.equal(res.ok, false);
  const rules = new Set(res.findings.map((f) => f.rule));
  for (const expected of [
    'doc-frontmatter-complete',
    'doc-id-unique',
    'doc-id-prefix',
    'doc-id-matches-path',
    'doc-area-declared',
    'doc-related-resolves',
    'doc-required-headings',
    'doc-source-present',
  ]) {
    assert.ok(rules.has(expected), `expected rule ${expected} in ${[...rules].join(', ')}`);
  }
  assert.equal(
    res.findings.filter((f) => f.id === 'ADR-0001' || f.file === 'docs/adrs/legacy-decision-name.md').length,
    0,
    'Accepted ADR must be exempt from all doc rules'
  );
});

test('task rules validate prefix, single/declared area, vertical match, horizon, Wave 1 startability via computeWavePlan, evidence targets, docs, deps, and parent', () => {
  const corpus = makeCleanCorpus();
  corpus.tasks.push(
    {
      id: 'TASK-002',
      title: 'Blocker open task',
      status: 'To Do',
      kind: 'chore',
      area: 'engine',
      vertical: 'core',
      release: 'v1',
      horizon: 'now',
      deps: [],
      typedDeps: [],
      docs: ['docs/areas/engine/README.md'],
      evidence: [{ class: 'unit', target: 'test/quick-start.test.mjs' }],
      labels: [],
      guide: { f: '.waveboard/tasks/TASK-002.md' },
    },
    {
      id: 'TASK-003',
      title: 'Blocked task wrongly claiming horizon now',
      status: 'To Do',
      kind: 'chore',
      area: 'engine',
      vertical: 'core',
      release: 'v1',
      horizon: 'now',
      deps: ['TASK-002'],
      typedDeps: [{ id: 'TASK-002', kind: 'requires' }],
      docs: [],
      evidence: [],
      labels: [],
      guide: { f: '.waveboard/tasks/TASK-003.md' },
    },
    {
      id: 'TASK-004',
      title: 'Soft dep does not block horizon now',
      status: 'To Do',
      kind: 'chore',
      area: 'engine',
      vertical: 'core',
      release: 'v1',
      horizon: 'now',
      deps: ['TASK-002'],
      typedDeps: [{ id: 'TASK-002', kind: 'soft' }],
      docs: [],
      evidence: [],
      labels: [],
      guide: { f: '.waveboard/tasks/TASK-004.md' },
    },
    {
      id: 'BAD-99',
      title: 'Many task violations',
      status: 'To Do',
      kind: 'slice',
      area: 'unknown-area',
      vertical: 'ops',
      slice: 'SLICE-quick-start',
      release: 'v1',
      horizon: '',
      parent: 'TASK-999',
      deps: ['TASK-888'],
      typedDeps: [{ id: 'TASK-888', kind: 'requires' }],
      docs: ['docs/does-not-exist.md'],
      evidence: [{ class: 'unit', target: 'TestDoesNotExist' }],
      labels: [],
      guide: { f: '.waveboard/tasks/BAD-99.md' },
    },
    {
      id: 'TASK-005',
      title: 'Missing area and vertical and slice',
      status: 'To Do',
      kind: 'slice',
      area: '',
      vertical: '',
      slice: '',
      release: 'v1',
      horizon: 'next',
      deps: [],
      typedDeps: [],
      docs: [],
      evidence: [],
      labels: [],
      guide: { f: '.waveboard/tasks/TASK-005.md' },
    }
  );
  corpus.wavePlan = computeWavePlan(corpus.tasks);
  assert.equal(corpus.wavePlan.waveById['TASK-002'], 1);
  assert.equal(corpus.wavePlan.waveById['TASK-003'], 2);
  assert.equal(corpus.wavePlan.waveById['TASK-004'], 1);

  const res = validateTraceability(corpus);
  const rules = new Set(res.findings.map((f) => f.rule));
  for (const expected of [
    'ticket-id-prefix',
    'ticket-area-single',
    'ticket-area-declared',
    'ticket-vertical-single',
    'ticket-vertical-matches-slice',
    'ticket-horizon-present',
    'ticket-horizon-now-startable',
    'ticket-evidence-target-resolves',
    'ticket-documentation-exists',
    'ticket-dependencies-resolve',
    'ticket-parent-resolves',
    'ticket-slice-present',
  ]) {
    assert.ok(rules.has(expected), `expected rule ${expected} in ${[...rules].join(', ')}`);
  }

  // Verify TASK-003 triggers horizon-now-startable, while TASK-002 and soft-dep TASK-004 do not
  const startableIds = res.findings.filter((f) => f.rule === 'ticket-horizon-now-startable').map((f) => f.id);
  assert.deepEqual(startableIds, ['TASK-003']);
  // Verify file-based evidence on TASK-002 resolved, while BAD-99's missing symbol failed
  const evIds = res.findings.filter((f) => f.rule === 'ticket-evidence-target-resolves').map((f) => f.id);
  assert.deepEqual(evIds, ['BAD-99']);
});

test('bidirectional citation checks catch missing back-links in both directions for ticket<->slice, slice<->journey, and journey<->vertical', () => {
  // Direction 1: child claims parent, parent omits child
  const c1 = makeCleanCorpus();
  c1.docs = c1.docs.map((d) => {
    if (d.id === 'SLICE-quick-start') {
      return parseDocMarkdown(d.body.replace('TASK-001', 'TASK-999') && [
        '---', 'id: SLICE-quick-start', 'kind: slice', 'area: engine', 'vertical: core', 'journey: JOURNEY-play', 'status: active', '---',
        '# Quick Start', '## Why', VALID_WHY, '## Promise', 'x', '## Preconditions', '- x', '## Steps', '1. x', '## Expected Result', 'x', '## Failure Paths', '- x',
        '## Evidence', '- `TestQuickStartMatch`', '## Owning Tickets', '| Ticket | Desc |', '|---|---|', '## Status', 'Demonstrable',
      ].join('\n'), d.filePath);
    }
    if (d.id === 'JOURNEY-play') {
      return parseDocMarkdown([
        '---', 'id: JOURNEY-play', 'kind: journey', 'vertical: core', 'status: active', '---',
        '# Play', '## Outcome', 'x', '## Who', 'x', '## Path', '1. x', '## Signals', '- x',
        '## Slices', '- none', '## Status', 'Walkable',
      ].join('\n'), d.filePath);
    }
    if (d.id === 'VERTICAL-core') {
      return parseDocMarkdown([
        '---', 'id: VERTICAL-core', 'kind: vertical', 'vertical: core', 'status: active', '---',
        '# Core', '## North Star', 'x', '## Why It Exists', 'x',
        '## Journeys', '- none', '## Not This Vertical', '- x', '## Status', '1 of 1 journeys walkable',
      ].join('\n'), d.filePath);
    }
    return d;
  });
  const r1 = validateTraceability(c1);
  const rules1 = new Set(r1.findings.map((f) => f.rule));
  assert.ok(rules1.has('slice-citation-bidirectional'), 'ticket->slice missing back-link must fail');
  assert.ok(rules1.has('journey-citation-bidirectional'), 'slice->journey missing back-link must fail');
  assert.ok(rules1.has('journey-owns-a-slice'), 'journey with no slices must fail');
  assert.ok(rules1.has('vertical-citation-bidirectional'), 'journey->vertical missing back-link must fail');

  // Direction 2: parent lists child, child does not point back to parent
  const c2 = makeCleanCorpus();
  c2.tasks[0].slice = '';
  c2.tasks[0].kind = 'chore';
  c2.docs = c2.docs.map((d) => {
    if (d.id === 'SLICE-quick-start') {
      return parseDocMarkdown([
        '---', 'id: SLICE-quick-start', 'kind: slice', 'area: engine', 'vertical: core', 'journey: JOURNEY-other', 'status: active', '---',
        '# Quick Start', '## Why', VALID_WHY, '## Promise', 'x', '## Preconditions', '- x', '## Steps', '1. x', '## Expected Result', 'x', '## Failure Paths', '- x',
        '## Evidence', '- `TestQuickStartMatch`', '## Owning Tickets', '| TASK-001 | x |', '## Status', 'Not yet demonstrable',
      ].join('\n'), d.filePath);
    }
    if (d.id === 'JOURNEY-play') {
      return parseDocMarkdown([
        '---', 'id: JOURNEY-play', 'kind: journey', 'vertical: ops', 'status: active', '---',
        '# Play', '## Outcome', 'x', '## Who', 'x', '## Path', '1. x', '## Signals', '- x',
        '## Slices', '- `SLICE-quick-start`', '## Status', 'Not yet walkable',
      ].join('\n'), d.filePath);
    }
    return d;
  });
  const r2 = validateTraceability(c2);
  const rules2 = new Set(r2.findings.map((f) => f.rule));
  assert.ok(rules2.has('slice-citation-bidirectional'), 'slice->ticket missing back-link must fail');
  assert.ok(rules2.has('journey-citation-bidirectional'), 'journey->slice missing back-link must fail');
  assert.ok(rules2.has('vertical-citation-bidirectional'), 'vertical->journey missing back-link must fail');
  assert.ok(rules2.has('slice-journey-resolves'), 'dangling slice journey must fail');
});

test('derived status ladder transitions accurately across all 4 states for slices, journeys, and vertical arithmetic', () => {
  const testIndex = { files: new Set(['test/a.test.mjs']), functions: new Set(['TestA', 'TestB']) };
  const tOpen = { id: 'TASK-1', status: 'To Do', evidence: [] };
  const tDoneUnproven = { id: 'TASK-2', status: 'Done', evidence: [] };
  const tDoneProvenA = { id: 'TASK-3', status: 'Done', evidence: [{ class: 'unit', target: 'TestA' }] };
  const tDoneProvenB = { id: 'TASK-4', status: 'Done', evidence: [{ class: 'unit', target: 'TestB' }] };
  const tDoneBrokenProof = { id: 'TASK-5', status: 'Done', evidence: [{ class: 'unit', target: 'TestMissing' }] };

  // Slice ladder: 4 states
  assert.equal(deriveSliceStatus([], testIndex), 'Not yet demonstrable');
  assert.equal(deriveSliceStatus([tOpen], testIndex), 'Not yet demonstrable');
  assert.equal(deriveSliceStatus([tOpen, tDoneProvenA], testIndex), 'Partially demonstrable');
  assert.equal(deriveSliceStatus([tDoneUnproven], testIndex), 'Built but unproven');
  assert.equal(deriveSliceStatus([tDoneProvenA, tDoneUnproven], testIndex), 'Built but unproven');
  assert.equal(deriveSliceStatus([tDoneBrokenProof], testIndex), 'Built but unproven');
  assert.equal(deriveSliceStatus([tDoneProvenA, tDoneProvenB], testIndex), 'Demonstrable');

  // Journey ladder: 4 states
  assert.equal(deriveJourneyStatus([]), 'Not yet walkable');
  assert.equal(deriveJourneyStatus(['Not yet demonstrable']), 'Not yet walkable');
  assert.equal(deriveJourneyStatus(['Partially demonstrable']), 'Partially walkable');
  assert.equal(deriveJourneyStatus(['Demonstrable', 'Not yet demonstrable']), 'Partially walkable');
  assert.equal(deriveJourneyStatus(['Demonstrable', 'Built but unproven']), 'Built but unproven');
  assert.equal(deriveJourneyStatus(['Demonstrable', 'Demonstrable']), 'Walkable');
  assert.equal(deriveJourneyStatus(['Demonstrable'], 'test/missing.test.mjs', testIndex), 'Built but unproven');
  assert.equal(deriveJourneyStatus(['Demonstrable'], 'test/a.test.mjs', testIndex), 'Walkable');

  // Vertical arithmetic
  assert.equal(deriveVerticalStatus([]), '0 of 0 journeys walkable');
  assert.equal(deriveVerticalStatus(['Not yet walkable', 'Walkable']), '1 of 2 journeys walkable');
  assert.equal(deriveVerticalStatus(['Walkable', 'Walkable']), '2 of 2 journeys walkable');

  // End-to-end drift check in validateTraceability
  const corpus = makeCleanCorpus();
  corpus.tasks[0].evidence = []; // Done with no proof -> Built but unproven
  const res = validateTraceability(corpus);
  assert.equal(res.derived.slices['SLICE-quick-start'], 'Built but unproven');
  assert.equal(res.derived.journeys['JOURNEY-play'], 'Built but unproven');
  assert.equal(res.derived.verticals['VERTICAL-core'], '0 of 1 journeys walkable');
  const rules = new Set(res.findings.map((f) => f.rule));
  assert.ok(rules.has('slice-status-derived'));
  assert.ok(rules.has('journey-status-derived'));
  assert.ok(rules.has('vertical-status-derived'));
});

test('slice, journey, and vertical structural rules fire on bad evidence, short why, missing refs, and missing vertical doc', () => {
  const corpus = makeCleanCorpus();
  // Remove VERTICAL-ops doc so vertical-doc-exists fires
  corpus.docs = corpus.docs.filter((d) => d.id !== 'VERTICAL-ops');
  corpus.docs.push(
    parseDocMarkdown([
      '---', 'id: SLICE-bad', 'kind: slice', 'area: engine', 'vertical: bogus', 'status: active', '---',
      '# Bad Slice', '## Why', 'Too short.', '## Promise', 'x', '## Preconditions', '- x', '## Steps', '1. x',
      '## Expected Result', 'x', '## Failure Paths', '- x', '## Evidence', '- To be decided',
      '## Owning Tickets', '| TASK-404 | Missing |', '## Status', 'Not yet demonstrable',
    ].join('\n'), 'docs/slices/SLICE-bad.md'),
    parseDocMarkdown([
      '---', 'id: JOURNEY-bad', 'kind: journey', 'vertical: bogus', 'status: active', '---',
      '# Bad Journey', '## Outcome', 'x', '## Who', 'x', '## Path', '1. x', '## Signals', '- x',
      '## Slices', '- `SLICE-missing`', '## Status', 'Not yet walkable',
    ].join('\n'), 'docs/journeys/JOURNEY-bad.md'),
    parseDocMarkdown([
      '---', 'id: VERTICAL-bogus', 'kind: vertical', 'vertical: bogus', 'status: active', '---',
      '# Bogus Vertical', '## North Star', 'x', '## Why It Exists', 'x',
      '## Journeys', '- `JOURNEY-missing`', '## Not This Vertical', '- x', '## Status', '0 of 0 journeys walkable',
    ].join('\n'), 'docs/verticals/VERTICAL-bogus.md'),
    parseDocMarkdown([
      '---', 'id: VERTICAL-core-extra', 'kind: vertical', 'vertical: core', 'status: active', '---',
      '# Extra Core', '## North Star', 'x', '## Why It Exists', 'x',
      '## Journeys', '- `JOURNEY-missing`', '## Not This Vertical', '- x', '## Status', '1 of 1 journeys walkable',
    ].join('\n'), 'docs/verticals/VERTICAL-core-extra.md')
  );
  corpus.tasks.push({
    id: 'TASK-009',
    title: 'Missing slice ref',
    status: 'To Do',
    kind: 'slice',
    area: 'engine',
    vertical: 'core',
    slice: 'SLICE-nonexistent',
    release: 'v1',
    horizon: 'now',
    deps: [],
    typedDeps: [],
    docs: [],
    evidence: [],
    labels: [],
    guide: { f: '.waveboard/tasks/TASK-009.md' },
  });

  const res = validateTraceability(corpus);
  const rules = new Set(res.findings.map((f) => f.rule));
  for (const expected of [
    'ticket-slice-resolves',
    'slice-evidence-cites-a-proof',
    'slice-why-states-an-outcome',
    'slice-vertical-declared',
    'slice-journey-declared',
    'slice-owning-tickets-exist',
    'journey-vertical-declared',
    'journey-slices-exist',
    'vertical-slug-declared',
    'vertical-journeys-exist',
    'vertical-doc-exists',
  ]) {
    assert.ok(rules.has(expected), `expected rule ${expected} in ${[...rules].join(', ')}`);
  }
});

test('renderTraceabilityIndex produces deterministic byte-identical output with generated header', () => {
  const corpus = makeCleanCorpus();
  const res = validateTraceability(corpus);
  const md1 = renderTraceabilityIndex({
    docs: corpus.docs,
    tasks: corpus.tasks,
    manifest: corpus.manifest,
    derived: res.derived,
    findings: res.findings,
  });
  const md2 = renderTraceabilityIndex({
    docs: [...corpus.docs].reverse(),
    tasks: [...corpus.tasks].reverse(),
    manifest: corpus.manifest,
    derived: res.derived,
    findings: res.findings,
  });

  assert.ok(md1.startsWith('<!-- generated by waveboard docs sync -->\n'));
  assert.equal(md1, md2, 'Index output must be byte-identical regardless of input order');
  assert.match(md1, /VERTICAL-core/);
  assert.match(md1, /1 of 1 journeys walkable/);
  assert.match(md1, /JOURNEY-play/);
  assert.match(md1, /Walkable/);
  assert.match(md1, /SLICE-quick-start/);
  assert.match(md1, /Demonstrable/);
  assert.match(md1, /Clean \(0 findings\)/);

  const mdWithFindings = renderTraceabilityIndex({
    docs: corpus.docs,
    tasks: corpus.tasks,
    manifest: corpus.manifest,
    derived: res.derived,
    findings: [
      { rule: 'slice-status-derived', file: 'docs/slices/SLICE-quick-start.md', id: 'SLICE-quick-start', message: 'drift' },
      { rule: 'doc-source-present', file: 'docs/areas/engine/contracts/CONTRACT-rules.md', id: 'CONTRACT-rules', message: 'missing source' },
    ],
  });
  assert.match(mdWithFindings, /2 finding\(s\):/);
  assert.ok(mdWithFindings.indexOf('| doc-source-present | 1 |') < mdWithFindings.indexOf('| slice-status-derived | 1 |'));
});

test('multi-area/multi-vertical labels fail single-axis checks and custom ticket prefixes resolve cleanly', () => {
  const corpus = makeCleanCorpus();
  corpus.tasks.push({
    id: 'TASK-020',
    title: 'Duplicate axis labels',
    status: 'To Do',
    kind: 'chore',
    area: 'engine',
    vertical: 'core',
    release: 'v1',
    horizon: 'now',
    deps: [],
    typedDeps: [],
    docs: [],
    evidence: [],
    labels: ['area:ui', 'vertical:ops'],
    guide: { f: '.waveboard/tasks/TASK-020.md' },
  });
  const res = validateTraceability(corpus);
  assert.equal(res.byRule['ticket-area-single'], 1);
  assert.equal(res.byRule['ticket-vertical-single'], 1);

  // Custom prefix (WBT)
  const customManifest = { ...BASE_MANIFEST, tickets: { ...BASE_MANIFEST.tickets, idPrefix: 'WBT' } };
  const sliceDoc = parseDocMarkdown(
    [
      '---', 'id: SLICE-custom', 'kind: slice', 'area: engine', 'vertical: core', 'journey: JOURNEY-play', 'status: active', '---',
      '# Custom', '## Why', VALID_WHY, '## Promise', 'x', '## Preconditions', '- x', '## Steps', '1. x',
      '## Expected Result', 'x', '## Failure Paths', '- x', '## Evidence', '- `TestQuickStartMatch` (WBT-15)',
      '## Owning Tickets', '| WBT-15 | Custom prefix task |', '## Status', 'Demonstrable',
    ].join('\n'),
    'docs/slices/SLICE-custom.md',
    { ticketIdPrefix: 'WBT' }
  );
  const customDocs = [
    ...corpus.docs.filter((d) => d.id !== 'SLICE-quick-start' && d.id !== 'JOURNEY-play'),
    sliceDoc,
    parseDocMarkdown(
      [
        '---', 'id: JOURNEY-play', 'kind: journey', 'vertical: core', 'status: active', '---',
        '# Play', '## Outcome', 'x', '## Who', 'x', '## Path', '1. x', '## Signals', '- x',
        '## Slices', '- `SLICE-custom`', '## Status', 'Walkable',
      ].join('\n'),
      'docs/journeys/JOURNEY-play.md'
    ),
  ];
  const customTasks = [{
    id: 'WBT-15', title: 'Custom task', status: 'Done', kind: 'slice', area: 'engine', vertical: 'core',
    slice: 'SLICE-custom', release: 'v1', horizon: 'now', deps: [], typedDeps: [], docs: [],
    evidence: [{ class: 'unit', target: 'TestQuickStartMatch' }], labels: [], guide: { f: '.waveboard/tasks/WBT-15.md' },
  }];
  const customRes = validateTraceability({ docs: customDocs, tasks: customTasks, manifest: customManifest, testIndex: corpus.testIndex });
  assert.equal(customRes.ok, true, JSON.stringify(customRes.findings, null, 2));
});

test('ticket-slice-present fires on unreleased kind:slice tickets unless tickets.sliceKindRequiresSlice is false', () => {
  const corpus = makeCleanCorpus();
  const ticket = (id: string, release: string) => ({
    id, title: id, status: 'To Do', kind: 'slice', area: 'engine', vertical: 'core', release, horizon: release ? 'later' : '',
    deps: [], typedDeps: [], docs: [], evidence: [], labels: [], guide: { f: `.waveboard/tasks/${id}.md` },
  });
  corpus.tasks.push(ticket('TASK-030', ''), ticket('TASK-031', 'v2'));
  const sliceless = (manifest: typeof BASE_MANIFEST) => validateTraceability({ ...corpus, manifest }).findings
    .filter((f) => f.rule === 'ticket-slice-present').map((f) => f.id);
  assert.deepEqual(sliceless(BASE_MANIFEST), ['TASK-030', 'TASK-031']);
  const releaseOnly = { ...BASE_MANIFEST, tickets: { ...BASE_MANIFEST.tickets, sliceKindRequiresSlice: false } };
  assert.deepEqual(sliceless(releaseOnly), ['TASK-031']);
});

test('deriveJourneyExecutionStatus detects Walkable, Unenforced (build tag and .skip), Missing test, and command targets', (t) => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-journey-exec-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts: { 'test:e2e': 'echo ok' } }));
  fs.writeFileSync(path.join(repoDir, 'test', 'ok.test.mjs'), 'test("walks flow", () => {});\n');
  fs.writeFileSync(path.join(repoDir, 'test', 'skipped.test.mjs'), 'test.skip("skipped flow", () => {});\n');
  fs.writeFileSync(path.join(repoDir, 'pkg', 'journey_test.go'), '//go:build journey\npackage pkg\nfunc TestGoJourney() {}\n');

  const baseTests = {
    files: ['**/*.test.mjs', '**/*_test.go'],
    commands: [{ prefix: 'npm', manifest: 'package.json', json: 'scripts' }],
  };
  const withPatterns = scanTestIndex(repoDir, {
    tests: {
      ...baseTests,
      unenforcedPatterns: ['//go:build.*\\bjourney\\b', '\\b(?:test|it|describe)\\.skip\\('],
    },
  });
  assert.equal(deriveJourneyExecutionStatus('test/ok.test.mjs', withPatterns), 'Walkable');
  assert.equal(deriveJourneyExecutionStatus('walks flow', withPatterns), 'Walkable');
  assert.equal(deriveJourneyExecutionStatus('test/skipped.test.mjs', withPatterns), 'Unenforced');
  assert.equal(deriveJourneyExecutionStatus('skipped flow', withPatterns), 'Unenforced');
  assert.equal(deriveJourneyExecutionStatus('pkg/journey_test.go', withPatterns), 'Unenforced');
  assert.equal(deriveJourneyExecutionStatus('TestGoJourney', withPatterns), 'Unenforced');
  assert.equal(deriveJourneyExecutionStatus('test/does-not-exist.test.mjs', withPatterns), 'Missing test');
  assert.equal(deriveJourneyExecutionStatus('', withPatterns), 'Missing test');
  // Command-prefix targets resolve without reading disk or matching unenforcedPatterns.
  assert.equal(deriveJourneyExecutionStatus('npm:test:e2e', withPatterns), 'Walkable');
  assert.equal(deriveJourneyExecutionStatus('npm:missing', withPatterns), 'Missing test');

  // Empty unenforcedPatterns treats any resolving signalTest as Walkable.
  const withoutPatterns = scanTestIndex(repoDir, { tests: { ...baseTests, unenforcedPatterns: [] } });
  assert.equal(deriveJourneyExecutionStatus('test/skipped.test.mjs', withoutPatterns), 'Walkable');
  assert.equal(deriveJourneyExecutionStatus('pkg/journey_test.go', withoutPatterns), 'Walkable');
});

test('decoupled journey execution vs scope progress, direct task journey links, and optional release on journeys', () => {
  const corpus = makeCleanCorpus();
  const journeyIdx = corpus.docs.findIndex((d) => d.id === 'JOURNEY-play');
  corpus.docs[journeyIdx] = parseDocMarkdown(
    [
      '---',
      'id: JOURNEY-play',
      'kind: journey',
      'vertical: core',
      'release: v1',
      'signal_test: test/quick-start.test.mjs',
      'status: active',
      '---',
      '# Play Journey',
      '## Outcome', 'User launches and completes a match.',
      '## Who', 'Any player.',
      '## Path', '1. Quick start.',
      '## Signals', '- Fast start.',
      '## Slices', '- `SLICE-quick-start` — launch match flow.',
      '## Status', 'Walkable',
    ].join('\n'),
    'docs/journeys/JOURNEY-play.md',
  );
  // Add a direct task parsed from markdown (journey: in frontmatter -> extra.journey) without a slice:.
  corpus.tasks.push(
    parseTaskMarkdown(
      [
        '---',
        'id: TASK-002',
        'title: Direct journey polish',
        'status: To Do',
        'kind: slice',
        'area: engine',
        'vertical: core',
        'journey: JOURNEY-play',
        'release: v1',
        'horizon: next',
        '---',
        '',
      ].join('\n'),
      '.waveboard/tasks/TASK-002.md',
    ) as (typeof corpus.tasks)[number],
  );

  const res = validateTraceability(corpus);
  assert.equal(res.ok, true, JSON.stringify(res.findings, null, 2));
  // Execution is Walkable even though scope has an open direct task.
  assert.equal(res.derived.journeyExecution['JOURNEY-play'], 'Walkable');
  assert.deepEqual(res.derived.journeyScope['JOURNEY-play'], { done: 1, total: 2, label: '1 of 2 tasks done' });
  assert.deepEqual(deriveJourneyScopeProgress(corpus.tasks), { done: 1, total: 2, label: '1 of 2 tasks done' });
  assert.ok(res.graph.edges.some((e) => e.from === 'TASK-002' && e.to === 'JOURNEY-play' && e.kind === 'delivers_journey'));

  // Traceability index renders both Execution and Scope columns.
  const indexMd = renderTraceabilityIndex({ ...corpus, derived: res.derived, findings: res.findings });
  assert.match(indexMd, /\| Journey \| Vertical \| Slices \| Execution \| Scope \| Status \|/);
  assert.match(indexMd, /\| JOURNEY-play \| core \| SLICE-quick-start \| Walkable \| 1 of 2 tasks done \|/);

  // Unknown journey: on a task fails waveboard docs check; invalid release: on journey fails too.
  corpus.tasks.push({
    id: 'TASK-003',
    title: 'Broken journey link',
    status: 'To Do',
    kind: 'chore',
    area: 'engine',
    vertical: 'core',
    journey: 'JOURNEY-nonexistent',
    deps: [],
    typedDeps: [],
    docs: [],
    evidence: [],
    labels: [],
    guide: { f: '.waveboard/tasks/TASK-003.md' },
  } as (typeof corpus.tasks)[number]);
  corpus.docs[journeyIdx] = parseDocMarkdown(
    corpus.docs[journeyIdx].body ? [
      '---',
      'id: JOURNEY-play',
      'kind: journey',
      'vertical: core',
      'release: bad-release',
      'signal_test: test/quick-start.test.mjs',
      'status: active',
      '---',
      corpus.docs[journeyIdx].body,
    ].join('\n') : '',
    'docs/journeys/JOURNEY-play.md',
  );
  const badRes = validateTraceability(corpus);
  const rules = new Set(badRes.findings.map((f) => f.rule));
  assert.ok(rules.has('ticket-journey-resolves'), 'unknown journey: on task must fail');
  assert.ok(rules.has('journey-release-valid'), 'invalid release: on journey must fail');
});

test('syncAfterTaskClose does not churn JOURNEY-*.md ## Status prose unless explicitly opted in', (t) => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-journey-nochurn-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(repoDir, 'docs', 'areas', 'engine'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs', 'slices'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs', 'journeys'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs', 'verticals'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'test', 'quick.test.mjs'), 'test("quick", () => {});\n');
  fs.writeFileSync(path.join(repoDir, 'waveboard.json'), JSON.stringify(BASE_MANIFEST));
  fs.writeFileSync(path.join(repoDir, 'docs', 'areas', 'engine', 'README.md'), renderDocTemplate('charter', { area: 'engine', title: 'Engine' }));
  fs.writeFileSync(
    path.join(repoDir, 'docs', 'slices', 'SLICE-quick.md'),
    [
      '---', 'id: SLICE-quick', 'kind: slice', 'area: engine', 'vertical: core', 'journey: JOURNEY-play', 'status: active', '---',
      '# Quick', '## Why', VALID_WHY, '## Promise', 'x', '## Preconditions', '- x', '## Steps', '1. x',
      '## Expected Result', 'x', '## Failure Paths', '- x', '## Evidence', '- `test/quick.test.mjs`',
      '## Owning Tickets', '| TASK-001 | Ship quick |', '## Status', 'Not yet demonstrable',
    ].join('\n'),
  );
  const journeyRel = 'docs/journeys/JOURNEY-play.md';
  const initialJourney = [
    '---', 'id: JOURNEY-play', 'kind: journey', 'vertical: core', 'signal_test: test/quick.test.mjs', 'status: active', '---',
    '# Play', '## Outcome', 'x', '## Who', 'x', '## Path', '1. x', '## Signals', '- x',
    '## Slices', '- `SLICE-quick`', '## Status', 'Not yet walkable',
  ].join('\n');
  fs.writeFileSync(path.join(repoDir, journeyRel), initialJourney);
  fs.writeFileSync(
    path.join(repoDir, 'docs', 'verticals', 'VERTICAL-core.md'),
    [
      '---', 'id: VERTICAL-core', 'kind: vertical', 'vertical: core', 'status: active', '---',
      '# Core', '## North Star', 'x', '## Why It Exists', 'x', '## Journeys', '- `JOURNEY-play`',
      '## Not This Vertical', '- x', '## Status', '0 of 1 journeys walkable',
    ].join('\n'),
  );

  const openTasks = [{
    id: 'TASK-001', title: 'Ship quick', status: 'To Do', kind: 'slice', area: 'engine', vertical: 'core',
    slice: 'SLICE-quick', deps: [], typedDeps: [], docs: [], evidence: [], labels: [],
  }];
  const doneTasks = [{
    ...openTasks[0], status: 'Done', evidence: [{ class: 'unit', target: 'test/quick.test.mjs' }],
  }];

  const svc = createDocsService({ repoDir, loadTasks: () => doneTasks });
  svc.syncAfterTaskClose(openTasks);
  // Default syncAfterTaskClose updates slice + traceability.md, but leaves JOURNEY-*.md untouched.
  assert.equal(fs.readFileSync(path.join(repoDir, journeyRel), 'utf8'), initialJourney);
  assert.match(fs.readFileSync(path.join(repoDir, 'docs', 'slices', 'SLICE-quick.md'), 'utf8'), /Demonstrable/);

  // Explicit opt-in updates JOURNEY-*.md ## Status prose.
  svc.syncAfterTaskClose(openTasks, { syncJourneyStatus: true });
  assert.match(fs.readFileSync(path.join(repoDir, journeyRel), 'utf8'), /Walkable/);
});

test('validateTraceability emits non-fatal deprecation warnings for the legacy vertical field only', () => {
  const corpus = makeCleanCorpus();
  const res = validateTraceability(corpus);
  assert.equal(res.ok, true);
  assert.deepEqual(res.findings, []);
  const legacyWarnings = res.warnings.filter((w) => w.rule === 'ticket-legacy-axes-deprecated');
  assert.ok(legacyWarnings.length > 0, 'expected deprecation warnings for tasks using the legacy vertical field');
  assert.ok(
    legacyWarnings.every(
      (w) => /capability \/ spec/.test(w.message) && /v0\.8\.0/.test(w.message) && !/journey|slice/.test(w.message),
    ),
    `unexpected warning messages: ${JSON.stringify(legacyWarnings)}`,
  );

  const cleanRes = validateTraceability({
    docs: [],
    tasks: [
      {
        id: 'TASK-900',
        title: 'Clean capability task',
        status: 'To Do',
        area: 'engine',
        deps: [],
        typedDeps: [],
        docs: [],
        evidence: [],
        labels: [],
      },
    ],
  });
  assert.deepEqual(
    cleanRes.warnings.filter((w) => w.rule === 'ticket-legacy-axes-deprecated'),
    [],
  );
});

test('validateTraceability resolves external docsSources anchors and skips optional unbound sources', () => {
  const baseTask = {
    id: 'TASK-901',
    title: 'External doc anchor task',
    status: 'To Do',
    area: 'engine',
    deps: [],
    typedDeps: [],
    docs: ['product:direction.md'],
    evidence: [],
    labels: [],
  };
  const okRes = validateTraceability({
    docs: [],
    tasks: [baseTask],
    resolveExternalDoc: (raw) => (raw === 'product:direction.md' ? { ok: true } : { ok: false, reason: 'not_found' }),
  });
  assert.deepEqual(okRes.findings.filter((f) => f.rule === 'ticket-documentation-exists'), []);

  const optionalRes = validateTraceability({
    docs: [],
    tasks: [baseTask],
    resolveExternalDoc: () => ({ ok: false, reason: 'optional_source_unavailable' }),
  });
  assert.deepEqual(optionalRes.findings.filter((f) => f.rule === 'ticket-documentation-exists'), []);

  const missingRes = validateTraceability({
    docs: [],
    tasks: [baseTask],
    resolveExternalDoc: () => ({ ok: false, reason: 'not_found' }),
  });
  assert.equal(missingRes.findings.filter((f) => f.rule === 'ticket-documentation-exists').length, 1);
});
