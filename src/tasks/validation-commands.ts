type CommandKind = 'focused' | 'full' | 'neither';

const FOCUSED = [
  /^node\b.*\s--test(?:\s+-\S+)*\s+[^-\s]/,
  /^npm\s+run\s+test:web\s+--\s+\S/,
  /^npm\s+run\s+test:fast\b/,
  /^go\s+test\s.*\s-run\b/,
  /^(?:python3?\s+-m\s+)?pytest\s+[^-\s]/,
  /^cargo\s+test\s+[^-\s]/,
];
const FULL = [
  /^(?:npm|pnpm|yarn)\s+(?:run\s+)?test$/,
  /^go\s+test\s+(?:-\S+\s+)*\.\/\.\.\.(?:\s+-\S+)*$/,
  /^(?:python3?\s+-m\s+)?pytest$/,
  /^cargo\s+test$/,
];

function kindOf(segment: string): CommandKind {
  if (FOCUSED.some(pattern => pattern.test(segment))) return 'focused';
  return FULL.some(pattern => pattern.test(segment)) ? 'full' : 'neither';
}

/** Splits validation text into the first focused and first full-suite command; setup steps in a chain stay attached. */
export function classifyValidationCommands(text: string): { focused: string; full: string } {
  const result = { focused: '', full: '' };
  for (const line of String(text || '').split('\n')) {
    const spans = [...line.matchAll(/`([^`]+)`/g)].map(match => match[1]);
    const bare = line.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim();
    for (const command of spans.length ? spans : [bare]) {
      const segments = command.split(/&&|;/).map(segment => segment.trim()).filter(Boolean);
      const kinds = segments.map(kindOf);
      for (const want of ['focused', 'full'] as const) {
        if (result[want] || !kinds.includes(want)) continue;
        const other = want === 'focused' ? 'full' : 'focused';
        result[want] = segments.filter((_, index) => kinds[index] !== other).join(' && ');
      }
    }
  }
  return result;
}
