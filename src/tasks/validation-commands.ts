type CommandKind = 'focused' | 'full' | 'neither';

const FOCUSED = [
  /^node\b.*\s--test(?:\s+-\S+)*\s+[^-\s]/,
  /^npm\s+run\s+test:web\s+--\s+\S/,
  /^npm\s+run\s+test:fast\b/,
  /^go\s+test\s.*\s-run\b/,
  /^(?:python3?\s+-m\s+)?pytest\s+[^-\s]/,
];
const FULL = [
  /^(?:npm|pnpm|yarn)\s+(?:run\s+)?test$/,
  /^go\s+test\s+(?:-\S+\s+)*\.\/\.\.\.(?:\s+-\S+)*$/,
  /^(?:python3?\s+-m\s+)?pytest$/,
];

function filteredRun(args: string, cargo: boolean): CommandKind {
  const valueFlags = cargo
    ? /^(?:-p|--package|--exclude|--manifest-path|--features|--target|--target-dir|--jobs|-j|--profile|--test|--bin)$/
    : /^(?:--config|-c|--reporter|--root|--project|--environment|--pool|--maxWorkers)$/;
  const switches = cargo
    ? /^(?:--workspace|--lib|--release|--locked|--offline|--all-features|--no-default-features|--all-targets|--quiet|-q)$/
    : /^(?:--coverage|--silent|--run|--passWithNoTests)$/;
  const tokens: string[] = args.match(/(?:--[\w-]+=)?(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    let token = tokens[i];
    if (!cargo && /^(?:-t|--testNamePattern)(?:=|$)/.test(token)) {
      token = token.includes('=') ? token.slice(token.indexOf('=') + 1) : tokens[++i];
      if (!token) return 'neither';
    }
    if (switches.test(token) || /^--[\w-]+=/.test(token)) continue;
    if (valueFlags.test(token)) {
      i++;
      continue;
    }
    if (token.startsWith('-') || /^(?:"\s*"|'\s*')$/.test(token)) return 'neither';
    return 'focused';
  }
  return !args || (cargo && tokens.includes('--workspace')) ? 'full' : 'neither';
}

function kindOf(raw: string): CommandKind {
  const segment = raw.replace(/^(?:light|heavy)\s+(?:(?:--front|--long)\s+)*/, '');
  const run = /^(cargo\s+test|(?:npx\s+)?vitest\s+run)(?:\s+(.*))?$/.exec(segment);
  if (run) return filteredRun(run[2] ?? '', run[1].startsWith('cargo'));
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
