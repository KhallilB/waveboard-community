import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyValidationCommands } from './validation-commands.js';

test('a focused command is not shadowed by a full suite listed first', () => {
  const text = [
    '- Full: `npm test`',
    '- Focused: `npm run build:node && node --test dist/current/src/tasks/brief.test.mjs`',
  ].join('\n');
  assert.deepEqual(classifyValidationCommands(text), {
    focused: 'npm run build:node && node --test dist/current/src/tasks/brief.test.mjs',
    full: 'npm test',
  });
});

test('focused and full forms are recognized across ecosystems', () => {
  const focused = [
    'node --test dist/current/test/cli.test.mjs',
    'npm run test:web -- web/src/App.test.tsx',
    'npm run test:fast',
    'go test ./internal/board -run TestWaves',
    'pytest tests/test_board.py',
    'cargo test parse_manifest',
  ];
  for (const command of focused) assert.deepEqual(classifyValidationCommands(`\`${command}\``), { focused: command, full: '' }, command);
  for (const command of ['npm test', 'pnpm test', 'yarn test', 'go test ./...', 'pytest', 'cargo test']) {
    assert.deepEqual(classifyValidationCommands(`\`${command}\``), { focused: '', full: command }, command);
  }
});

test('typecheck, lint, docs checks, and prose classify as neither', () => {
  const text = ['`npm run typecheck`', '`npm run lint`', '`waveboard docs check`', 'Unit tests in src/tasks/brief.test.mts.'].join('\n');
  assert.deepEqual(classifyValidationCommands(text), { focused: '', full: '' });
});

test('&& chains keep setup steps and split focused from full segments', () => {
  assert.deepEqual(classifyValidationCommands('`npm test && npm run test:package`'), { focused: '', full: 'npm test && npm run test:package' });
  assert.deepEqual(classifyValidationCommands('`node --test dist/a.test.mjs && npm test`'), {
    focused: 'node --test dist/a.test.mjs',
    full: 'npm test',
  });
});

test('bare command lines without code spans are classified', () => {
  assert.deepEqual(classifyValidationCommands('npm run test:fast\nnpm test'), { focused: 'npm run test:fast', full: 'npm test' });
});

test('flags before the test path and ; chains still classify as focused', () => {
  assert.deepEqual(classifyValidationCommands('`node --test --test-name-pattern=brief dist/a.test.mjs`'), {
    focused: 'node --test --test-name-pattern=brief dist/a.test.mjs', full: '',
  });
  assert.deepEqual(classifyValidationCommands('`npm run build:node; node --test dist/a.test.mjs`'), {
    focused: 'npm run build:node && node --test dist/a.test.mjs', full: '',
  });
});

test('queue prefixes survive classification and mixed chains split at suite boundaries', () => {
  for (const command of [
    'npx vitest run src/chat',
    'npx vitest run -t "renders a message"',
    'light --front vitest run --config web/vitest.config.ts src/chat',
    'cargo test -p example --lib agent::',
    'light cargo test --manifest-path Cargo.toml --lib agent::',
  ]) {
    const full = 'heavy --front cargo test --workspace';
    assert.deepEqual(classifyValidationCommands(command + ' && ' + full), { focused: command, full }, command);
  }
});

test('flag values, unrelated commands and missing selectors never imply focus', () => {
  for (const command of [
    '', 'npx vitest run', 'vitest run --config web/vitest.config.ts', 'npx vitest run --reporter verbose',
    'cargo test -p example --lib', 'cargo test --workspace --exclude example', 'cargo test --workspace',
    'cargo test -- --test-threads 1', 'npm run typecheck', 'echo vitest run src/chat', 'vitest run ""',
    'vitest run --config="folder with spaces/vitest.ts"', 'vitest run -t', 'vitest run --testNamePattern=""',
  ]) assert.equal(classifyValidationCommands(command).focused, '', command);
});
