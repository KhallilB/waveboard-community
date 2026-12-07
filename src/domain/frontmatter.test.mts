import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FrontmatterError,
  parseFrontmatter,
  serializeFrontmatter,
} from './frontmatter.mjs';

test('parseFrontmatter + serializeFrontmatter round-trip scalars, quotes, nested objects, arrays, and x_* keys', () => {
  const input = {
    id: 'TASK-035.05',
    title: 'Asset: import, "quoted", #tag & normal',
    status: 'To Do',
    enabled: true,
    archived: false,
    count: 42,
    ratio: -3.25,
    externalRef: null,
    singleLineEscaped: 'line1\nline2\\end "ok"',
    emptyArr: [],
    inlineMixed: ['alpha', 'beta, gamma', 'true', '123', 99, false, null],
    deps: [
      'TASK-008.11',
      { id: 'TASK-008.01', kind: 'contract' },
      { id: 'TASK-035.02', kind: 'verifies' },
    ],
    evidence: [
      { class: 'integration', target: 'TestImportRejectsOpaqueAsset' },
    ],
    ac: [
      {
        id: 'AC-001',
        text: 'Given an opaque source: reject with "transparency" error.',
        test: 'Import integration test',
        done: false,
      },
      {
        id: 'AC-002',
        text: 'Keep #142 and &literal safe',
        test: 'Unit test',
        done: true,
      },
    ],
    readiness: {
      verdict: 'ready',
      checkedAt: '2026-11-23T19:00:00Z',
      sizeProjection: 180,
      ceiling: 400,
    },
    x_custom_scalar: 'preserve-me',
    x_custom_list: ['one', 'two: three'],
    x_custom_obj: { owner: 'qa', score: 7, active: true },
  };
  const body = '## Goal\nValidate assets cleanly.\n';

  const serialized = serializeFrontmatter(input, body);
  const parsed = parseFrontmatter(serialized);

  assert.deepEqual(parsed.data, input);
  assert.equal(parsed.body, body);
  // Deterministic idempotency on second pass
  assert.equal(serializeFrontmatter(parsed.data, parsed.body), serialized);
});

test('parseFrontmatter handles single quotes, escaped quotes, inline arrays, inline comments, and CRLF', () => {
  const raw = [
    '---',
    'id: TASK-001 # trailing comment',
    "single: 'it''s: fine # not a comment'",
    'double: "hello \\"world\\" # keep"',
    'url: https://example.com/a#frag',
    'tags: [a, "b, c", \'d, e\', true, 12, null]',
    'empty: []',
    '---',
    '',
    'Body line 1',
    'Body line 2',
  ].join('\r\n');

  const { data, body } = parseFrontmatter(raw);
  assert.equal(data.id, 'TASK-001');
  assert.equal(data.single, "it's: fine # not a comment");
  assert.equal(data.double, 'hello "world" # keep');
  assert.equal(data.url, 'https://example.com/a#frag');
  assert.deepEqual(data.tags, ['a', 'b, c', 'd, e', true, 12, null]);
  assert.deepEqual(data.empty, []);
  assert.equal(body, 'Body line 1\nBody line 2');
});

test('serializeFrontmatter respects explicit keyOrder and preserves unknown keys deterministically', () => {
  const out = serializeFrontmatter(
    { z_extra: 1, title: 'Hello', a_extra: 2, id: 'TASK-1' },
    '',
    ['id', 'title']
  );
  assert.equal(out, '---\nid: TASK-1\ntitle: Hello\na_extra: 2\nz_extra: 1\n---\n');
});

test('parseFrontmatter handles huge scalar lines without catastrophic backtracking', () => {
  const big = 'x'.repeat(200_000);
  const raw = `---\nid: TASK-9\nnote: "${big}"\n---\n`;
  const start = Date.now();
  const { data } = parseFrontmatter(raw);
  assert.ok(typeof data.note === 'string');
  assert.equal(data.note.length, 200_000);
  assert.ok(Date.now() - start < 2000);
});

test('parseFrontmatter fails closed with FrontmatterError(line, code) on hostile inputs', () => {
  const cases = [
    {
      name: 'missing opening delimiter',
      raw: 'id: TASK-1\ntitle: No fence\n',
      code: 'MISSING_FRONTMATTER',
      line: 1,
    },
    {
      name: 'unterminated closing delimiter',
      raw: '---\nid: TASK-1\ntitle: No end\n',
      code: 'UNTERMINATED_FRONTMATTER',
      line: 1,
    },
    {
      name: 'unclosed double quote',
      raw: '---\nid: TASK-1\ntitle: "unclosed\n---\n',
      code: 'UNCLOSED_QUOTE',
      line: 3,
    },
    {
      name: 'unclosed single quote',
      raw: "---\nid: TASK-1\ntitle: 'unclosed\n---\n",
      code: 'UNCLOSED_QUOTE',
      line: 3,
    },
    {
      name: 'tab indentation',
      raw: '---\ndeps:\n\t- TASK-1\n---\n',
      code: 'TAB_INDENT',
      line: 3,
    },
    {
      name: 'malformed key syntax',
      raw: '---\n123bad key: value\n---\n',
      code: 'MALFORMED_KEY',
      line: 2,
    },
    {
      name: 'YAML anchor &a',
      raw: '---\nbase: &anchor value\n---\n',
      code: 'UNSUPPORTED_ANCHOR_ALIAS',
      line: 2,
    },
    {
      name: 'YAML alias *a',
      raw: '---\nref: *anchor\n---\n',
      code: 'UNSUPPORTED_ANCHOR_ALIAS',
      line: 2,
    },
    {
      name: 'YAML alias inside inline array',
      raw: '---\nitems: [ok, *bad]\n---\n',
      code: 'UNSUPPORTED_ANCHOR_ALIAS',
      line: 2,
    },
    {
      name: 'top-level __proto__ pollution',
      raw: '---\n__proto__:\n  polluted: true\n---\n',
      code: 'FORBIDDEN_KEY',
      line: 2,
    },
    {
      name: 'nested constructor pollution',
      raw: '---\nreadiness:\n  constructor: evil\n---\n',
      code: 'FORBIDDEN_KEY',
      line: 3,
    },
    {
      name: 'array object prototype pollution',
      raw: '---\ndeps:\n  - prototype: evil\n---\n',
      code: 'FORBIDDEN_KEY',
      line: 3,
    },
  ];

  for (const tc of cases) {
    assert.throws(
      () => parseFrontmatter(tc.raw),
      (err) => {
        assert.ok(err instanceof FrontmatterError, `${tc.name}: expected FrontmatterError, got ${err}`);
        assert.equal(err.code, tc.code, `${tc.name}: wrong code`);
        assert.equal(err.line, tc.line, `${tc.name}: wrong line`);
        return true;
      },
      tc.name
    );
  }
  assert.equal(Reflect.get({}, 'polluted'), undefined, 'Object.prototype must never be polluted');
});

test('parseFrontmatter allows optional frontmatter when requireFrontmatter is false', () => {
  const res = parseFrontmatter('# Plain doc\n', { requireFrontmatter: false });
  assert.deepEqual(res.data, {});
  assert.equal(res.body, '# Plain doc\n');
});

test('parseFrontmatter handles empty objects, leading-dash block objects, and extra hostile shapes', () => {
  const raw = '---\nmeta: {}\nitems:\n  -\n    id: AC-001\n    done: true\n---\n';
  const { data } = parseFrontmatter(raw);
  assert.deepEqual(data, { meta: {}, items: [{ id: 'AC-001', done: true }] });
  assert.equal(serializeFrontmatter({ meta: {} }), '---\nmeta: {}\n---\n');

  assert.throws(
    () => parseFrontmatter('---\ntags: [a, b\n---\n'),
    (e) => e instanceof FrontmatterError && e.code === 'UNCLOSED_ARRAY' && e.line === 2
  );
  assert.throws(
    () => parseFrontmatter('---\ntags: ["unclosed]\n---\n'),
    (e) => e instanceof FrontmatterError && e.code === 'UNCLOSED_QUOTE' && e.line === 2
  );
  assert.throws(
    () => parseFrontmatter('---\ntitle: "ok" trailing\n---\n'),
    (e) => e instanceof FrontmatterError && e.code === 'INVALID_SYNTAX' && e.line === 2
  );
  assert.throws(
    () => serializeFrontmatter({ constructor: 'evil' }),
    (e) => e instanceof FrontmatterError && e.code === 'FORBIDDEN_KEY'
  );
});

test('parseFrontmatter parses folded and literal block scalars with paragraph breaks and lenient Backlog.md headers', () => {
  const raw = [
    '---',
    'id: TASK-020',
    'title: >-',
    '  Implement unified',
    '  task source reader',
    'summary: >-',
    '  Paragraph one',
    '',
    '  Paragraph two',
    'notes: |',
    '  Line one',
    '  Line two',
    'labels:',
    '  - >-',
    '    area:core',
    '  - plain',
    '---',
    '',
    'Body text',
  ].join('\n');

  const { data, body } = parseFrontmatter(raw);
  assert.equal(data.id, 'TASK-020');
  assert.equal(data.title, 'Implement unified task source reader');
  assert.equal(data.summary, 'Paragraph one\n\nParagraph two');
  assert.equal(data.notes, 'Line one\nLine two');
  assert.deepEqual(data.labels, ['area:core', 'plain']);
  assert.equal(body, 'Body text');

  // Lenient mode preserves legacy Backlog.md titles/labels while still rejecting prototype pollution.
  const legacy = parseFrontmatter([
    '---',
    'id: TASK-021',
    'title: Fix issue #42',
    'star: *urgent* fix',
    'mixed: "alpha" and beta',
    'tags: [*wip*, area: core]',
    'labels:',
    '  - area: core',
    '---',
  ].join('\n'), { requireFrontmatter: false, lenient: true });
  assert.equal(legacy.data.title, 'Fix issue #42');
  assert.equal(legacy.data.star, '*urgent* fix');
  assert.equal(legacy.data.mixed, '"alpha" and beta');
  assert.deepEqual(legacy.data.tags, ['*wip*', 'area: core']);
  assert.deepEqual(legacy.data.labels, ['area: core']);

  assert.throws(
    () => parseFrontmatter('---\n__proto__:\n  polluted: true\n---\n', { requireFrontmatter: false, lenient: true }),
    (e) => e instanceof FrontmatterError && e.code === 'FORBIDDEN_KEY',
  );
});
