import { parseFrontmatter, serializeFrontmatter, type FrontmatterData } from '../domain/frontmatter.mjs';

const marker = '<!-- waveboard:goal-first-v1 -->';
const checksHeading = '## Acceptance criteria';
const fence = '```';
type Criterion = { id: string; text: string; done: boolean; test: string };

function fail(message: string): never {
  throw new Error('Invalid goal-first ticket: ' + message);
}

export function outsideCodeFences(lines: string[]) {
  let fence = '';
  return lines.map(line => {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark?.[1].startsWith(fence) && !mark[2].trim()) fence = '';
      return false;
    }
    if (!mark) return true;
    fence = mark[1];
    return false;
  });
}

export function isGoalFirst(text: string) {
  return text.startsWith('# ') && text.split('\n', 2)[1]?.trimEnd() === marker;
}

function fold(name: string, values: Record<string, unknown>, order?: readonly string[]) {
  const yaml = serializeFrontmatter(values, '', order).split('\n').slice(1, -2);
  return ['<details>', '<summary>' + name + '</summary>', '', fence + 'yaml', ...yaml, fence, '', '</details>'].join('\n');
}

export function writeGoalFirst(metadata: Record<string, unknown>, title: string, goal: string, ac: Criterion[], sections: string, order: readonly string[]) {
  if (/[\r\n]/.test(title)) fail('title must fit one line');
  const checks = ac.map(c => '- [' + (c.done ? 'x' : ' ') + '] ' + c.id + ' ' + c.text.replaceAll('\n', '\n  '));
  const tests = Object.fromEntries(ac.filter(c => c.test).map(c => [c.id, c.test]));
  return ['# ' + title + '\n' + marker, goal, [checksHeading, ...checks].join('\n'), fold('Tests', tests), sections, fold('Metadata', metadata, order)]
    .filter(Boolean).join('\n\n') + '\n';
}

function readFold(lines: string[], start: number, name: string) {
  const open = start + 3;
  if (lines[start + 2] !== '' || lines[open] !== fence + 'yaml') fail('malformed ' + name);
  const keys = new Set<string>();
  let end = open + 1;
  for (; end < lines.length && lines[end] !== fence; end++) {
    const key = /^([\w-]+):/.exec(lines[end])?.[1];
    if (key && keys.has(key)) fail('duplicate ' + name + ' key ' + key);
    if (key) keys.add(key);
    if (/^---\s*$/.test(lines[end])) fail('unexpected delimiter in ' + name);
  }
  if (lines[end + 1] !== '' || lines[end + 2] !== '</details>') fail('unterminated ' + name);
  return { data: parseFrontmatter(['---', ...lines.slice(open + 1, end), '---'].join('\n')).data, end: end + 2 };
}

function parseChecks(lines: string[], tests: FrontmatterData) {
  const ac: Criterion[] = [];
  for (const line of lines) {
    if (!line) continue;
    const row = /^- \[([ xX])\] (AC-\d{3,}) (.+)$/.exec(line);
    if (!row) {
      if (!line.startsWith('  ') || !ac.length) fail('malformed acceptance criterion');
      ac[ac.length - 1].text += '\n' + line.slice(2);
      continue;
    }
    const ref = tests[row[2]] ?? '';
    if (typeof ref !== 'string') fail('invalid test for ' + row[2]);
    ac.push({ id: row[2], done: row[1] !== ' ', text: row[3], test: ref });
  }
  for (const id of Object.keys(tests)) if (!ac.some(c => c.id === id)) fail('unknown test criterion ' + id);
  return ac;
}

export function readGoalFirst(text: string) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const title = /^# (.+)$/.exec(lines[0])?.[1];
  if (!title) fail('missing title');
  let metadata: FrontmatterData | undefined, tests: FrontmatterData | undefined;
  const body: string[] = [], checks: string[] = [];
  let seenChecks = false, readingChecks = false;
  const outside = outsideCodeFences(lines);
  for (let i = 2; i < lines.length; i++) {
    const line = lines[i];
    if (!outside[i]) {
      (readingChecks ? checks : body).push(line);
      continue;
    }
    if (line === checksHeading) {
      if (seenChecks) fail('duplicate acceptance criteria');
      readingChecks = seenChecks = true;
      continue;
    } else if (line === '<details>' && /^<summary>(Metadata|Tests)<\/summary>$/.test(lines[i + 1])) {
      const isMeta = lines[i + 1] === '<summary>Metadata</summary>';
      const name = isMeta ? 'metadata' : 'tests';
      if (isMeta ? metadata : tests) fail('duplicate ' + name);
      const result = readFold(lines, i, name);
      if (isMeta) metadata = result.data;
      else tests = result.data;
      i = result.end;
      readingChecks = false;
      continue;
    } else if (line.startsWith('## ')) {
      readingChecks = false;
    }
    (readingChecks ? checks : body).push(line);
  }
  if (!metadata) fail('missing metadata');
  if (!tests || !seenChecks) fail('missing tests or acceptance criteria');
  if ('title' in metadata || 'ac' in metadata) fail('title and criteria cannot be repeated in metadata');
  return { data: { ...metadata, title, ac: parseChecks(checks, tests) } as FrontmatterData, body: '## Goal\n' + body.join('\n') };
}
