// Zero-dependency strict YAML frontmatter subset parser and deterministic serializer.

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const INT_RE = /^-?(?:0|[1-9]\d*)$/;
const FLOAT_RE = /^-?(?:0|[1-9]\d*)\.\d+(?:[eE][+-]?\d+)?$/;
const QUOTE_RE = /[:#[\]{},"'\n\r\t]|^\s|\s$|^[&*!|>%@`?]|^-\s|^-$|^(?:true|false|null|~)$/;

export type FrontmatterValue = string | number | boolean | null | FrontmatterValue[] | FrontmatterData;
export interface FrontmatterData {
  [key: string]: FrontmatterValue;
}

interface FrontmatterRow {
  indent: number;
  trimmed: string;
  line: number;
  rawIndex: number;
}

const BLOCK_SCALAR_RE = /^[>|][-+]?$/;

function readBlockScalar(lines: string[], startIdx: number, endIdx: number, parentIndent: number, indicator: string) {
  const mode = indicator[0];
  let idx = startIdx, blockIndent = -1;
  const collected: string[] = [];
  while (idx < endIdx) {
    const line = lines[idx];
    if (!line.trim()) { collected.push(''); idx++; continue; }
    const indent = line.match(/^ */)![0].length;
    if (indent <= parentIndent) break;
    if (blockIndent === -1) blockIndent = indent;
    collected.push(line.slice(Math.min(blockIndent, indent)));
    idx++;
  }
  while (collected.length && collected[collected.length - 1] === '') collected.pop();
  const value = mode === '|'
    ? collected.join('\n')
    : collected.reduce((acc, part, j) => {
        if (!part) return acc ? `${acc}\n` : '';
        if (!acc) return part.trim();
        return collected[j - 1] === '' ? `${acc}\n${part.trim()}` : `${acc} ${part.trim()}`;
      }, '').trim();
  return { value, nextRawIndex: idx };
}

type FrontmatterErrorCode = 'FORBIDDEN_KEY' | 'UNCLOSED_QUOTE' | 'INVALID_SYNTAX'
  | 'UNCLOSED_ARRAY' | 'UNSUPPORTED_ANCHOR_ALIAS' | 'MALFORMED_KEY'
  | 'MISSING_FRONTMATTER' | 'UNTERMINATED_FRONTMATTER' | 'TAB_INDENT' | 'INVALID_VALUE';

export class FrontmatterError extends Error {
  declare readonly code: FrontmatterErrorCode;
  declare readonly line: number;

  constructor(code: FrontmatterErrorCode, message: string, line = 1) {
    super(`Line ${line}: ${message}`);
    Object.assign(this, { name: 'FrontmatterError', code, line });
  }
}

function fail(code: FrontmatterErrorCode, message: string, line: number): never {
  throw new FrontmatterError(code, message, line);
}
const setSafe = (obj: FrontmatterData, key: string, value: FrontmatterValue, line: number) => {
  if (FORBIDDEN.has(key)) fail('FORBIDDEN_KEY', `Forbidden key "${key}"`, line);
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
};

function scanUnquoted(str: string, onChar: (char: string, index: number) => false | void) {
  let q = null;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (q === '"') { if (c === '\\') i++; else if (c === '"') q = null; }
    else if (q === "'") { if (c === "'" && str[i + 1] === "'") i++; else if (c === "'") q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (onChar(c, i) === false) return q;
  }
  return q;
}

function stripComment(raw: string) {
  let cut = raw.length;
  scanUnquoted(raw, (c, i) => { if (c === '#' && (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t')) { cut = i; return false; } });
  return raw.slice(0, cut).trimEnd();
}

function parseQuoted(text: string, line: number): string {
  const q = text[0];
  let out = '';
  for (let i = 1; i < text.length; i++) {
    const c = text[i];
    if (q === '"' && c === '\\') {
      const n = text[++i];
      if (n === undefined) fail('UNCLOSED_QUOTE', 'Unclosed quote', line);
      out += n === 'n' ? '\n' : n === 'r' ? '\r' : n === 't' ? '\t' : n;
    } else if (q === "'" && c === "'" && text[i + 1] === "'") { out += "'"; i++; }
    else if (c === q) return text.slice(i + 1).trim() ? fail('INVALID_SYNTAX', 'Unexpected text after quote', line) : out;
    else out += c;
  }
  fail('UNCLOSED_QUOTE', 'Unclosed quote', line);
}

function parseInlineArray(text: string, line: number, lenient = false): FrontmatterValue[] {
  if (!text.endsWith(']')) fail('UNCLOSED_ARRAY', 'Unclosed inline array', line);
  const inner = text.slice(1, -1).trim();
  if (!inner) return [];
  const items: FrontmatterValue[] = [];
  let start = 0;
  const push = (s: string) => { const p = s.trim(); if (!p) fail('INVALID_SYNTAX', 'Empty array element', line); items.push(parseScalar(p, line, lenient)); };
  if (scanUnquoted(inner, (c, i) => { if (c === ',') { push(inner.slice(start, i)); start = i + 1; } })) fail('UNCLOSED_QUOTE', 'Unclosed quote in array', line);
  push(inner.slice(start));
  return items;
}

function parseScalar(raw: string, line: number, lenient = false): FrontmatterValue {
  const s = raw.trim();
  if (!s) return null;
  try {
    if (s[0] === '"' || s[0] === "'") return parseQuoted(s, line);
    if (s[0] === '&' || s[0] === '*') fail('UNSUPPORTED_ANCHOR_ALIAS', 'YAML anchors/aliases unsupported', line);
    if (s[0] === '[') return parseInlineArray(s, line, lenient);
    if (s === '{}') return {};
    if (s[0] === '{') fail('INVALID_SYNTAX', 'Inline objects unsupported', line);
  } catch (err) {
    if (lenient) return s;
    throw err;
  }
  if (s === 'true' || s === 'false') return s === 'true';
  if (s === 'null' || s === '~') return null;
  return (INT_RE.test(s) || FLOAT_RE.test(s)) ? Number(s) : s;
}

function splitKV(text: string, lenient = false) {
  const idx = text.indexOf(':');
  if (idx <= 0) return null;
  const key = text.slice(0, idx);
  if (!KEY_RE.test(key) || (text[idx + 1] !== undefined && text[idx + 1] !== ' ')) return null;
  const rawVal = text.slice(idx + 1).trim();
  return { key, val: lenient ? rawVal : stripComment(rawVal) };
}

function advanceRows(rows: FrontmatterRow[], i: number, nextRawIndex: number) {
  while (i < rows.length && rows[i].rawIndex < nextRawIndex) i++;
  return i;
}

function readObject(rows: FrontmatterRow[], i: number, minIndent: number, exactIndent: number | null, lines: string[], endIdx: number, lenient = false, obj: FrontmatterData = {}) {
  while (i < rows.length && rows[i].indent > minIndent) {
    const r = rows[i++];
    if (!lenient && exactIndent !== null && r.indent !== exactIndent) fail('INVALID_SYNTAX', 'Misaligned nested key', r.line);
    const kv = splitKV(r.trimmed, lenient);
    if (!kv) { if (lenient) continue; fail('MALFORMED_KEY', 'Malformed nested key', r.line); }
    if (BLOCK_SCALAR_RE.test(kv.val)) {
      const blk = readBlockScalar(lines, r.rawIndex + 1, endIdx, r.indent, kv.val);
      setSafe(obj, kv.key, blk.value, r.line);
      i = advanceRows(rows, i, blk.nextRawIndex);
    } else {
      setSafe(obj, kv.key, kv.val ? parseScalar(kv.val, r.line, lenient) : null, r.line);
    }
  }
  return { val: obj, next: i };
}

function readArray(rows: FrontmatterRow[], i: number, cInd: number, lines: string[], endIdx: number, lenient = false) {
  const arr: FrontmatterValue[] = [];
  while (i < rows.length && rows[i].indent >= cInd) {
    const r = rows[i++];
    if (r.indent !== cInd || !/^-(?:\s|$)/.test(r.trimmed)) { if (lenient) continue; fail('INVALID_SYNTAX', 'Invalid array item', r.line); }
    const rawRest = r.trimmed.slice(1).trim();
    const rest = lenient ? rawRest : stripComment(rawRest);
    if (BLOCK_SCALAR_RE.test(rest)) {
      const blk = readBlockScalar(lines, r.rawIndex + 1, endIdx, cInd, rest);
      arr.push(blk.value);
      i = advanceRows(rows, i, blk.nextRawIndex);
      continue;
    }
    const firstKv = splitKV(rest, lenient);
    const hasChild = i < rows.length && rows[i].indent > cInd;
    if ((lenient ? hasChild && (firstKv || !rest) : Boolean(firstKv || (!rest && hasChild)))) {
      const seed = {};
      if (firstKv) setSafe(seed, firstKv.key, firstKv.val ? parseScalar(firstKv.val, r.line, lenient) : null, r.line);
      const res = readObject(rows, i, cInd, null, lines, endIdx, lenient, seed);
      arr.push(res.val);
      i = res.next;
    } else arr.push(parseScalar(rest, r.line, lenient));
  }
  return { val: arr, next: i };
}

export function parseFrontmatter(raw: unknown, opts: { requireFrontmatter?: boolean; lenient?: boolean } = {}): { data: FrontmatterData; body: string } {
  const lenient = Boolean(opts.lenient);
  const text = String(raw ?? '').replace(/\r\n?/g, '\n'), lines = text.split('\n');
  if (!/^---\s*$/.test(lines[0])) {
    if (opts.requireFrontmatter === false) return { data: {}, body: text };
    fail('MISSING_FRONTMATTER', 'Frontmatter must start with ---', 1);
  }
  const endIdx = lines.findIndex((l, idx) => idx > 0 && /^---\s*$/.test(l));
  if (endIdx === -1) {
    if (opts.requireFrontmatter === false && lenient) return { data: {}, body: text };
    fail('UNTERMINATED_FRONTMATTER', 'Missing closing --- delimiter', 1);
  }
  const rows: FrontmatterRow[] = [];
  for (let idx = 1; idx < endIdx; idx++) {
    const line = lines[idx], indent = line.match(/^ */)![0].length;
    if (!lenient && line[indent] === '\t') fail('TAB_INDENT', 'Tab indentation is not allowed', idx + 1);
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) rows.push({ indent, trimmed, line: idx + 1, rawIndex: idx });
  }
  const data: FrontmatterData = {};
  for (let i = 0; i < rows.length;) {
    const r = rows[i++];
    if (r.indent > 0) { if (lenient) continue; fail('INVALID_SYNTAX', 'Unexpected indentation', r.line); }
    const kv = splitKV(r.trimmed, lenient);
    if (!kv) { if (lenient) continue; fail('MALFORMED_KEY', `Malformed key "${r.trimmed}"`, r.line); }
    if (BLOCK_SCALAR_RE.test(kv.val)) {
      const blk = readBlockScalar(lines, r.rawIndex + 1, endIdx, 0, kv.val);
      setSafe(data, kv.key, blk.value, r.line);
      i = advanceRows(rows, i, blk.nextRawIndex);
      continue;
    }
    if (kv.val) { setSafe(data, kv.key, parseScalar(kv.val, r.line, lenient), r.line); continue; }
    if (i >= rows.length || rows[i].indent === 0) { setSafe(data, kv.key, null, r.line); continue; }
    const res = /^-(?:\s|$)/.test(rows[i].trimmed)
      ? readArray(rows, i, rows[i].indent, lines, endIdx, lenient)
      : readObject(rows, i, 0, rows[i].indent, lines, endIdx, lenient);
    setSafe(data, kv.key, res.val, r.line);
    i = res.next;
  }
  return { data, body: lines.slice(endIdx + 1).join('\n').replace(/^\n+/, '') };
}

function fmtScalar(val: unknown) {
  if (val === null) return 'null';
  if (typeof val === 'boolean') return String(val);
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : fail('INVALID_VALUE', 'Non-finite number', 0);
  const s = String(val);
  return (!s || QUOTE_RE.test(s) || INT_RE.test(s) || FLOAT_RE.test(s))
    ? `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`
    : s;
}

export function serializeFrontmatter(data: Record<string, unknown> = {}, body: unknown = '', keyOrder: readonly string[] | null = null) {
  const seen = new Set();
  const keys = [
    ...(keyOrder || []).filter((k) => Object.hasOwn(data, k) && data[k] !== undefined && !seen.has(k) && seen.add(k)),
    ...Object.keys(data).filter((k) => data[k] !== undefined && !seen.has(k)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  ];
  const out = ['---'];
  const emitObj = (obj: object, p0: string, p1: string) => Object.keys(obj).filter((k) => (obj as Record<string, unknown>)[k] !== undefined).forEach((k, idx) => {
    if (FORBIDDEN.has(k)) fail('FORBIDDEN_KEY', `Forbidden key "${k}"`, 0);
    out.push(`${idx === 0 ? p0 : p1}${k}: ${fmtScalar((obj as Record<string, unknown>)[k])}`);
  });
  for (const key of keys) {
    if (FORBIDDEN.has(key)) fail('FORBIDDEN_KEY', `Forbidden key "${key}"`, 0);
    const val = data[key];
    if (Array.isArray(val)) {
      if (!val.length) out.push(`${key}: []`);
      else { out.push(`${key}:`); for (const it of val) (it && typeof it === 'object' && !Array.isArray(it)) ? emitObj(it, '  - ', '    ') : out.push(`  - ${fmtScalar(it)}`); }
    } else if (val && typeof val === 'object') {
      if (!Object.keys(val).some((k) => (val as Record<string, unknown>)[k] !== undefined)) out.push(`${key}: {}`);
      else { out.push(`${key}:`); emitObj(val, '  ', '  '); }
    } else out.push(`${key}: ${fmtScalar(val)}`);
  }
  out.push('---');
  const clean = String(body || '').replace(/\r\n?/g, '\n').replace(/^\n+/, '');
  return clean ? `${out.join('\n')}\n\n${clean.endsWith('\n') ? clean : `${clean}\n`}` : `${out.join('\n')}\n`;
}
