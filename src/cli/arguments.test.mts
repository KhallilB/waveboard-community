import assert from 'node:assert/strict';
import test from 'node:test';
import { createCliArgParser, parseCliArgs, resolveApply } from './arguments.js';

test('parseCliArgs stops option parsing at POSIX -- terminator', () => {
  const parsed = parseCliArgs(['task', 'create', '--dry-run', '--', '--json', '--repo', 'foo', '-h']);
  assert.equal(parsed['dry-run'], true);
  assert.equal(parsed.json, undefined);
  assert.equal(parsed.repo, undefined);
  assert.deepEqual(parsed._, ['task', 'create', '--json', '--repo', 'foo', '-h']);
});

test('parseCliArgs treats --install and --uninstall as booleans that do not eat positionals', () => {
  const installed = parseCliArgs(['hook', 'merge-driver', '--install', 'extra']);
  assert.equal(installed.install, true);
  assert.deepEqual(installed._, ['hook', 'merge-driver', 'extra']);

  const uninstalled = parseCliArgs(['hook', 'merge-driver', '--uninstall', 'extra']);
  assert.equal(uninstalled.uninstall, true);
  assert.deepEqual(uninstalled._, ['hook', 'merge-driver', 'extra']);
});

test('parseCliArgs accumulates multi-flags and parses string values without eating boolean positionals', () => {
  const parsed = parseCliArgs([
    'task',
    'create',
    '--dry-run',
    'My Task',
    '--repo',
    '/tmp/demo',
    '--out=/tmp/out.json',
    '--dep',
    'TASK-001',
    '--dep=TASK-002',
    '--ac',
    'First AC',
    '--ac',
    'Second AC',
    '--json',
  ]);
  assert.deepEqual(parsed._, ['task', 'create', 'My Task']);
  assert.equal(parsed['dry-run'], true);
  assert.equal(parsed.json, true);
  assert.equal(parsed.repo, '/tmp/demo');
  assert.equal(parsed.out, '/tmp/out.json');
  assert.deepEqual(parsed.dep, ['TASK-001', 'TASK-002']);
  assert.deepEqual(parsed.ac, ['First AC', 'Second AC']);
});

test('parseCliArgs preserves single-dash flags as positionals and does not eat -- after unknown flag', () => {
  const shortHelp = parseCliArgs(['task', '-h']);
  assert.deepEqual(shortHelp._, ['task', '-h']);

  const unknownBeforeEnd = parseCliArgs(['--custom', '--', '--later']);
  assert.equal(unknownBeforeEnd.custom, true);
  assert.deepEqual(unknownBeforeEnd._, ['--later']);

  const unknownWithDashValue = parseCliArgs(['--offset', '-1']);
  assert.equal(unknownWithDashValue.offset, '-1');
  assert.deepEqual(unknownWithDashValue._, []);
});

test('createCliArgParser extends boolean flags without mutating core default parser', () => {
  const extended = createCliArgParser({ extraBoolFlags: ['ack-seam', 'takeover'] });
  const parsed = extended(['task', 'pickup', '--ack-seam', 'TASK-004', '--takeover', 'extra']);
  assert.equal(parsed['ack-seam'], true);
  assert.equal(parsed.takeover, true);
  assert.deepEqual(parsed._, ['task', 'pickup', 'TASK-004', 'extra']);

  // Core parser still treats extension-only flags as unknown value-taking flags.
  const coreParsed = parseCliArgs(['task', 'pickup', '--ack-seam', 'TASK-004']);
  assert.equal(coreParsed['ack-seam'], 'TASK-004');
  assert.deepEqual(coreParsed._, ['task', 'pickup']);
});

test('resolveApply rejects conflicting --apply and --dry-run flags', () => {
  assert.equal(resolveApply({ _: [], apply: true }, false), true);
  assert.equal(resolveApply({ _: [], 'dry-run': true }, true), false);
  assert.equal(resolveApply({ _: [] }, true), true);
  assert.throws(() => resolveApply({ _: [], apply: true, 'dry-run': true }, false), /not both/i);
});
