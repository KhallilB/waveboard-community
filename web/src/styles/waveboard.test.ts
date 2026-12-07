import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const kbuiStyles = readFileSync(require.resolve('@kb.ui/react/styles.css'), 'utf8');
const flowStyles = readFileSync(require.resolve('@xyflow/react/dist/style.css'), 'utf8');
const styles = readFileSync(require.resolve('./waveboard.css'), 'utf8');

it('bridges real graph style hooks to published kbui tokens', () => {
  const aliases = [...styles.matchAll(/(--xy-[\w-]+):[^;]*var\((--kb-[\w-]+)\)/g)];
  const consumedProperties = new Set([...flowStyles.matchAll(/var\((--xy-[\w-]+)/g)].map((match) => match[1]));
  const providedTokens = new Set([...kbuiStyles.matchAll(/(--kb-[\w-]+):/g)].map((match) => match[1]));

  expect(aliases).not.toHaveLength(0);
  expect(aliases.some(([, , token]) => token.startsWith('--kb-viz-'))).toBe(true);
  for (const [, property, token] of aliases) {
    expect(consumedProperties.has(property), property).toBe(true);
    expect(providedTokens.has(token), token).toBe(true);
  }
});

it('themes only published kbui tokens from a layer that yields to forced colors', () => {
  const theme = styles.match(
    /@media \(forced-colors: none\) \{\s*@layer waveboard\.theme \{([\s\S]*?)\n {2}\}\n\}/,
  )?.[1];
  const providedTokens = new Set([...kbuiStyles.matchAll(/(--kb-[\w-]+):/g)].map((match) => match[1]));
  const overrides = [...(theme ?? '').matchAll(/^\s*(--kb-[\w-]+):/gm)].map((match) => match[1]);

  expect(overrides.length).toBeGreaterThan(20);
  for (const token of overrides) expect(providedTokens.has(token), token).toBe(true);
});
