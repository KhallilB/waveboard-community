import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTaskMarkdown, serializeTaskMarkdown } from './task.js';

const sample = {
  id: 'TASK-42', title: 'Track the release', status: 'Draft',
  deps: [{ id: 'TASK-10', kind: 'contract' }], extra: { team: 'tools' },
  evidence: [{ class: 'unit', target: 'checks/release.ts' }],
  sections: { goal: 'Make the release visible.', boundary: 'Keep history.' },
  ac: [{ id: 'AC-007', text: 'The release is visible.', test: 'checks/release.ts', done: false }],
};
const input = { ...sample, layout: 'goal-first' as const };
const goalFirst = serializeTaskMarkdown(input);

test('both layouts describe the same ticket and preserve their layout on save', () => {
  const legacy = serializeTaskMarkdown(sample);
  assert.match(legacy, /^---/);
  assert.match(goalFirst, /^# Track the release\n/);
  const comparable = (text: string) => {
    const { revision: _, ...task } = parseTaskMarkdown(text);
    return { ...task, layout: undefined };
  };
  assert.deepEqual(comparable(goalFirst), comparable(legacy));
  for (const raw of [legacy, goalFirst]) assert.equal(serializeTaskMarkdown(parseTaskMarkdown(raw)), raw);
  const goal = goalFirst.indexOf(sample.sections.goal);
  const check = goalFirst.indexOf('- [ ] AC-007');
  assert.ok(goal > 0 && check > goal);
  assert.deepEqual([...goalFirst.matchAll(/<details>\n<summary>(.*?)<\/summary>/g)].map(m => m[1]), ['Tests', 'Metadata']);
  assert.equal(goalFirst.match(/<\/details>/g)?.length, 2);
});

test('checkbox and folded test edits survive the next save', () => {
  const raw = goalFirst.replace('- [ ] AC-007', '- [x] AC-007')
    .replace('AC-007: checks/release.ts', 'AC-007: checks/updated.ts');
  assert.deepEqual(parseTaskMarkdown(raw).ac, [{ ...sample.ac[0], done: true, test: 'checks/updated.ts' }]);
  assert.equal(serializeTaskMarkdown(parseTaskMarkdown(raw)), raw);
});

test('metadata must appear exactly once and cannot be borrowed from a fenced example', () => {
  const start = goalFirst.indexOf('<details>\n<summary>Metadata</summary>');
  assert.ok(start > 0);
  const metadata = goalFirst.slice(start);
  const body = goalFirst.slice(0, start);
  assert.throws(() => parseTaskMarkdown(body), /metadata/i);
  assert.throws(() => parseTaskMarkdown(body + metadata + metadata), /metadata/i);
  assert.throws(() => parseTaskMarkdown(body + '~~~~markdown\n' + metadata + '~~~~\n'), /metadata/i);
  assert.throws(() => parseTaskMarkdown(goalFirst.replace('id: TASK-42', 'id: [')));
});

test('headings and metadata-shaped examples in a fenced goal survive a save', () => {
  const goal = 'A worked example:\n~~~~markdown\n## Boundary\n<details>\n<summary>Metadata</summary>\n</details>\n~~~~';
  const raw = serializeTaskMarkdown({ ...input, sections: { goal, boundary: 'Actual boundary.' } });
  const task = parseTaskMarkdown(raw);
  assert.equal(task.sections.goal, goal);
  assert.equal(task.sections.boundary, 'Actual boundary.');
  assert.equal(serializeTaskMarkdown(task), raw);
});
