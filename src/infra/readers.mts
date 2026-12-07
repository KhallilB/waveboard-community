import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseFrontmatter, type FrontmatterData } from '../domain/frontmatter.mjs';
import { makeTaskWorktreeSpec } from '../domain/worktree-prefix.mjs';
import type { AcceptanceCriterion, DependencyInput, DependencyKind, TaskEvidence, TaskSections, TypedDependency } from '../tasks/task.js';

export type ReadTaskOptions = { tasksSubdir?: string; worktreePrefix?: string; verifyCmd?: string; requireTasksDir?: boolean; noReplaceObjects?: boolean };
type JsonPlanTask = {
  id: string; title?: string; status?: string; deps?: DependencyInput[]; dependencies?: DependencyInput[]; typedDeps?: DependencyInput[];
  labels?: string[]; milestone?: string; release?: string; area?: string; vertical?: string; slice?: string; horizon?: string;
  maturity?: string; kind?: string; priority?: string; lane?: string; seam?: string; file?: string; goal?: string;
  steps?: string[]; bounds?: string[]; guardrails?: string[]; worktreeCmd?: string; verifyCmd?: string;
  ac?: (string | { id?: string; done?: boolean; text?: string; t?: string; test?: string })[];
  docs?: string[]; evidence?: { class?: string; target?: string }[]; sections?: Partial<TaskSections>;
};

const DEP_RANK: Record<DependencyKind, number> = { contract: 3, requires: 2, verifies: 1, soft: 0 };
const AXES = ['area', 'vertical', 'slice', 'release', 'horizon', 'maturity', 'kind', 'priority', 'lane', 'seam'] as const;
type AxisKey = typeof AXES[number];
const isAxisKey = (k: string): k is AxisKey => AXES.some((a) => a === k);
const asStr = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const asStrList = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : []);

function normalizeLooseDeps(raw: unknown): { deps: string[]; typedDeps: TypedDependency[] } {
  const byId = new Map<string, TypedDependency>();
  for (const item of Array.isArray(raw) ? raw : []) {
    const obj = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : null;
    const id = typeof item === 'string' ? item.trim() : asStr(obj?.id);
    if (!id) continue;
    const kind = obj && typeof obj.kind === 'string' && Object.hasOwn(DEP_RANK, obj.kind) ? (obj.kind as DependencyKind) : 'requires';
    const prev = byId.get(id);
    if (!prev || DEP_RANK[kind] > DEP_RANK[prev.kind]) byId.set(id, { id, kind });
  }
  const typedDeps = [...byId.values()];
  return { deps: typedDeps.map((d) => d.id), typedDeps };
}

function allocateAcId(explicit: string, used: Set<string>, next: { n: number }) {
  if (explicit && !used.has(explicit)) { used.add(explicit); return explicit; }
  while (used.has(`AC-${String(next.n).padStart(3, '0')}`)) next.n++;
  const id = `AC-${String(next.n++).padStart(3, '0')}`;
  used.add(id);
  return id;
}

function extractAxesAndEvidence(fm: Record<string, unknown>, labels: readonly string[]) {
  const axes = Object.fromEntries(AXES.map((k) => [k, asStr(fm[k])])) as Record<AxisKey, string>;
  const evidence: TaskEvidence[] = [];
  const seen = new Set<string>();
  const addEv = (cls: string, target: string) => {
    const key = `${cls}\0${target}`;
    if (cls && target && !seen.has(key)) { seen.add(key); evidence.push({ class: cls, target }); }
  };
  for (const item of Array.isArray(fm.evidence) ? fm.evidence : []) {
    if (item && typeof item === 'object' && !Array.isArray(item)) addEv(asStr((item as Record<string, unknown>).class), asStr((item as Record<string, unknown>).target));
  }
  for (const lbl of labels) {
    const idx = lbl.indexOf(':');
    if (idx <= 0) continue;
    const axis = lbl.slice(0, idx).trim(), val = lbl.slice(idx + 1).trim();
    if (!val) continue;
    if (axis === 'evidence') { const at = val.indexOf('@'); if (at > 0) addEv(val.slice(0, at).trim(), val.slice(at + 1).trim()); }
    else if (isAxisKey(axis) && !axes[axis]) axes[axis] = val;
  }
  return { axes, evidence };
}


function cleanMd(s: unknown) {
  return String(s || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/\s*Decline findings reachable only through[^.]+\./g, '')
    .replace(/\s*A finding reachable only through[^.]+\./g, '')
    .trim();
}

function capSentence(s: unknown) {
  const t = String(s || '').trim();
  if (!t) return '';
  let out = t;
  if (/^[a-z]/.test(out) && !out.startsWith('`') && !/^[a-z]+[A-Z_]/.test(out)) {
    out = out[0].toUpperCase() + out.slice(1);
  }
  if (!/[.!?…]$/.test(out)) out += '.';
  return out;
}

function trimSentence(s: unknown, limit = 210) {
  const c = cleanMd(s);
  if (!c) return '';
  if (c.length <= limit) return capSentence(c);
  const cut = c.slice(0, limit);
  const idx = cut.lastIndexOf('. ');
  if (idx > 75) return capSentence(cut.slice(0, idx + 1));
  return capSentence(cut.replace(/\s+\S*$/, '').replace(/[,;:]$/, '') + '…');
}

function parseBacklogHeader(txt: string): { fm: FrontmatterData; body: string } {
  const { data, body } = parseFrontmatter(txt, { requireFrontmatter: false, lenient: true });
  return { fm: data, body };
}

function splitSections(desc: string) {
  const secs: Record<string, string> = {};
  let cur = '_intro';
  let buf: string[] = [];
  for (const line of desc.split(/\r?\n/)) {
    const m = line.match(/^#{2,3}\s+(.+?)\s*$/);
    if (m) {
      secs[cur] = buf.join('\n').trim();
      cur = m[1].trim().toLowerCase();
      buf = [];
    } else {
      buf.push(line);
    }
  }
  secs[cur] = buf.join('\n').trim();
  return secs;
}

function extractInOut(text: string) {
  const inItems = [];
  const outItems = [];
  const hasBullets = /^\s*[-*]\s+/m.test(text);
  if (hasBullets) {
    let mode = 'in';
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (/^in\s*:?\s*$/i.test(s)) { mode = 'in'; continue; }
      if (/^out\s*:?\s*$/i.test(s)) { mode = 'out'; continue; }
      const m = line.match(/^\s*(?:[-*]|\d+\.)\s+(.+)$/);
      if (m) {
        if (mode === 'out') outItems.push(cleanMd(m[1]));
        else inItems.push(cleanMd(m[1]));
      }
    }
  } else {
    const mIn = text.match(/(?:^|\n)\s*In:\s*([\s\S]+?)(?=(?:\n\s*Out:|\s+Out:|$))/);
    const mOut = text.match(/(?:^|\n|\s)Out:\s*([\s\S]+?)(?=\n\n|$)/);
    if (mIn && mIn[1].trim()) inItems.push(cleanMd(mIn[1]));
    if (mOut && mOut[1].trim()) outItems.push(cleanMd(mOut[1]));
  }
  return { inItems, outItems };
}

function extractBullets(text: string) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:[-*]|\d+\.)\s+(.+)$/);
    if (m) out.push(cleanMd(m[1]));
  }
  return out;
}

function firstPara(text: string, limit = 240) {
  const paras = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith('|') && !p.startsWith('```') && !/^\s*[-*]\s+/.test(p));
  if (paras.length) return trimSentence(paras[0], limit);
  const bs = extractBullets(text);
  return bs.length ? trimSentence(bs[0], limit) : '';
}

// Projects name their own command via verifyCmd; the reader never guesses one.
const DEFAULT_BACKLOG_VERIFY = 'Run project test & lint suite for touched package(s)';

export function parseBacklogTask(txt: string, relPath: string, opts: ReadTaskOptions = {}) {
  const { fm, body } = parseBacklogHeader(txt);
  const id = asStr(fm.id);
  if (!id) return null;
  const title = asStr(fm.title) || id;
  const labels = asStrList(fm.labels);
  const { deps, typedDeps } = normalizeLooseDeps(fm.dependencies ?? fm.deps);
  const { axes, evidence } = extractAxesAndEvidence(fm, labels);

  const descM = body.match(/<!-- SECTION:DESCRIPTION:BEGIN -->([\s\S]*?)<!-- SECTION:DESCRIPTION:END -->/);
  const desc = descM ? descM[1].trim() : body;
  const secs = splitSections(desc);

  const acM = body.match(/<!-- AC:BEGIN -->([\s\S]*?)<!-- AC:END -->/);
  const ac: AcceptanceCriterion[] = [], guideAc: { d: number; t: string }[] = [], usedAc = new Set<string>(), acSeq = { n: 1 };
  if (acM) {
    for (const line of acM[1].split(/\r?\n/)) {
      const m = line.match(/^\s*-\s*\[( |x|X)\]\s*(?:#(\d+)\s*)?(.+)$/);
      if (!m) continue;
      const done = m[1].toLowerCase() === 'x', text = cleanMd(m[3]);
      ac.push({ id: allocateAcId(m[2] ? `AC-${String(Number(m[2])).padStart(3, '0')}` : '', usedAc, acSeq), text, test: '', done });
      guideAc.push({ d: done ? 1 : 0, t: text });
    }
  }

  let goal = '';
  for (const k of ['goal', 'objective', 'problem', 'purpose', '_intro', 'scope']) {
    if (secs[k]) {
      goal = firstPara(secs[k], 240);
      if (goal) break;
    }
  }
  if (!goal) goal = capSentence(title);

  const rawIn = [];
  const rawOut = [];
  if (secs.scope) {
    const { inItems, outItems } = extractInOut(secs.scope);
    rawIn.push(...inItems);
    rawOut.push(...outItems);
  }
  for (const [k, v] of Object.entries(secs)) {
    if (!v) continue;
    if (/defect|assessment|already present|historical|status|remaining definition|context handoff|context recovery/.test(k)) continue;
    if (/deliverable|scope and evidence|recommended mechanism|questions|outcome|contract|required|implementation|what to/.test(k)) {
      const bs = extractBullets(v);
      if (bs.length) rawIn.push(...bs);
      else {
        const { inItems, outItems } = extractInOut(v);
        rawIn.push(...inItems);
        rawOut.push(...outItems);
      }
    }
    if (/boundary|delivery ownership|precision|constraint|non-goal/.test(k)) {
      const { inItems, outItems } = extractInOut(v);
      if (k.includes('boundary')) rawIn.push(...inItems);
      if (outItems.length) rawOut.push(...outItems);
      else {
        const bs = extractBullets(v);
        if (bs.length) rawOut.push(...bs.slice(0, 2));
        else {
          const fp = firstPara(v, 200);
          if (fp) rawOut.push(fp);
        }
      }
    }
  }

  const steps = [];
  const tl = title.toLowerCase();
  const isDecision = /^(decide|define|resolve player preparation|settle|freeze|formalize|publish|transcribe|migrate)\s/.test(tl);
  const isProof = /^(prove|verify)\s/.test(tl);

  if (isDecision) {
    steps.push('Write explicit decision rules (units, legal bounds, defaults, rejections) with worked examples.');
  } else if (isProof) {
    steps.push('Pin exact fixture/model/seed identities and assert real end-to-end producer outputs (no mocked outcomes).');
  } else {
    steps.push('Write failing Red tests covering each Acceptance Criterion and fail-closed boundary rejections first.');
  }

  const seen = new Set([goal.toLowerCase().slice(0, 55)]);
  for (const item of rawIn) {
    const s = trimSentence(item, 200);
    if (!s || s.length < 16) continue;
    const key = s.toLowerCase().slice(0, 55);
    if (seen.has(key)) continue;
    seen.add(key);
    steps.push(s);
    if (steps.length >= 4) break;
  }
  steps.push(
    isDecision
      ? 'Keep status Proposed until accepted, verify zero frozen ACs changed, and commit signed.'
      : 'Make tests Green, refactor cleanly within owning layer, run verify gate, and commit signed.'
  );

  const bounds = [];
  const seenB = new Set([goal.toLowerCase().slice(0, 55)]);
  for (const b of rawOut) {
    const s = trimSentence(b, 195);
    if (!s || s.length < 15) continue;
    const key = s.toLowerCase().slice(0, 55);
    if (seenB.has(key)) continue;
    seenB.add(key);
    bounds.push(s);
    if (bounds.length >= 2) break;
  }

  const docs = [...new Set([...asStrList(fm.documentation), ...asStrList(fm.docs), ...asStrList(fm.references).filter((r) => !r.startsWith('http'))])].slice(0, 4);
  const sections: TaskSections = {
    goal: secs.goal || secs.objective || secs.purpose || goal,
    boundary: secs.boundary || secs.boundaries || bounds.join('\n'),
    precision: secs.precision || '',
    mechanism: secs.mechanism || secs['implementation plan'] || '',
    validation: secs.validation || '',
    drift: secs['progress / drift'] || secs.progress || secs.drift || '',
    importedContext: secs['implementation notes'] || secs.notes || '',
  };

  return {
    id, title, status: asStr(fm.status) || 'To Do', deps, typedDeps, docs, evidence, ac, labels,
    milestone: asStr(fm.milestone), ...axes, sections,
    guide: {
      f: relPath, g: goal, s: steps, b: bounds,
      wt: makeTaskWorktreeSpec(id, title, opts.worktreePrefix).cmd,
      vc: opts.verifyCmd || DEFAULT_BACKLOG_VERIFY,
      ac: guideAc, d: docs,
    },
  };
}

export function readBacklogDir(rootDir: string, opts: ReadTaskOptions = {}) {
  const tasksDir = path.join(rootDir, opts.tasksSubdir || 'backlog/tasks');
  if (!opts.requireTasksDir && !fs.existsSync(tasksDir)) return [];
  const files = fs.readdirSync(tasksDir).filter((f) => f.endsWith('.md')).sort();
  const tasks = [];
  for (const f of files) {
    const full = path.join(tasksDir, f);
    const rel = path.relative(rootDir, full);
    const parsed = parseBacklogTask(fs.readFileSync(full, 'utf8'), rel, opts);
    if (parsed) tasks.push(parsed);
  }
  return tasks;
}

// Keyed by resolved commit: content at a commit never changes, so polls of an unmoved ref skip git and parsing.
const gitRefCache = new Map<string, unknown[]>();
const GIT_REF_CACHE_MAX = 16;

export interface GitRefReadOptions {
  requireTasksDir?: boolean;
  noReplaceObjects?: boolean;
  env?: NodeJS.ProcessEnv;
  cacheTag?: string;
  cacheKeyExtra?: unknown;
}

export function readGitRefMarkdownFiles<T>(
  repoDir: string,
  ref: string,
  subdir: string,
  opts: GitRefReadOptions,
  parseFile: (content: string, relPath: string) => T | null,
): T[] {
  const cleanSubdir = String(subdir || '').trim();
  if (!cleanSubdir || cleanSubdir.startsWith('-') || cleanSubdir.includes('\0')) {
    throw Object.assign(new Error(`Invalid tasks subdir "${subdir}".`), { status: 400, code: 'INVALID_TASKS_SUBDIR' });
  }
  const gitArgs = ['-C', repoDir, ...(opts.noReplaceObjects ? ['--no-replace-objects'] : [])];
  const execOpts = opts.env ? { env: opts.env } : {};
  const commit = execFileSync('git', [...gitArgs, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
    ...execOpts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const key = JSON.stringify([opts.cacheTag || 'md', path.resolve(repoDir), commit, cleanSubdir, Boolean(opts.requireTasksDir), opts.cacheKeyExtra ?? null]);
  let tasks = gitRefCache.get(key) as T[] | undefined;
  if (!tasks) {
    if (opts.requireTasksDir) {
      const type = execFileSync('git', [...gitArgs, 'cat-file', '-t', `${commit}:${cleanSubdir}`], {
        ...execOpts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (type !== 'tree') {
        throw Object.assign(new Error(`Configured tasks path "${cleanSubdir}" is not a directory.`), { status: 400, code: 'TASKS_DIR_MISSING' });
      }
    }
    const paths = execFileSync('git', [...gitArgs, 'ls-tree', '-r', '--name-only', commit, '--', cleanSubdir], {
      ...execOpts, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024,
    }).split(/\r?\n/).filter((p) => p.endsWith('.md')).sort();
    tasks = [];
    if (paths.length) {
      const buf = execFileSync('git', [...gitArgs, 'cat-file', '--batch'], {
        ...execOpts, input: paths.map((p) => `${commit}:${p}\n`).join(''), maxBuffer: 64 * 1024 * 1024,
      });
      let offset = 0;
      for (const rel of paths) {
        const nl = buf.indexOf(0x0a, offset);
        if (nl === -1) break;
        const parts = buf.subarray(offset, nl).toString('utf8').split(' ');
        offset = nl + 1;
        const size = Number(parts[2]);
        if (parts[1] !== 'blob' || !Number.isFinite(size)) continue;
        const parsed = parseFile(buf.subarray(offset, offset + size).toString('utf8'), rel);
        offset += size + 1;
        if (parsed !== null) tasks.push(parsed);
      }
    }
    gitRefCache.set(key, tasks);
    if (gitRefCache.size > GIT_REF_CACHE_MAX) {
      const oldest = gitRefCache.keys().next();
      if (!oldest.done) gitRefCache.delete(oldest.value);
    }
  }
  return structuredClone(tasks);
}

export function readBacklogGitRef(repoDir: string, ref = 'main', opts: ReadTaskOptions = {}) {
  return readGitRefMarkdownFiles(
    repoDir,
    ref,
    opts.tasksSubdir || 'backlog/tasks',
    {
      requireTasksDir: opts.requireTasksDir,
      noReplaceObjects: opts.noReplaceObjects,
      cacheTag: 'backlog',
      cacheKeyExtra: { worktreePrefix: opts.worktreePrefix, verifyCmd: opts.verifyCmd },
    },
    (content, rel) => parseBacklogTask(content, rel, opts),
  );
}

export function readJsonPlan(jsonFilePath: string, opts: ReadTaskOptions = {}) {
  const raw = JSON.parse(fs.readFileSync(jsonFilePath, 'utf8')) as JsonPlanTask[] | { tasks?: JsonPlanTask[] };
  const list = Array.isArray(raw) ? raw : (raw.tasks || []);
  return list.map((t) => {
    const title = t.title || t.id;
    const labels = asStrList(t.labels);
    const { deps, typedDeps } = normalizeLooseDeps(t.typedDeps ?? t.deps ?? t.dependencies);
    const { axes, evidence } = extractAxesAndEvidence(t as Record<string, unknown>, labels);
    const docs = asStrList(t.docs);
    const ac: AcceptanceCriterion[] = [], guideAc: { id?: string; d: number; t: string | undefined }[] = [], usedAc = new Set<string>(), acSeq = { n: 1 };
    for (const item of t.ac || []) {
      const rawText = typeof item === 'string' ? item : (item.text ?? item.t);
      const done = typeof item === 'string' ? false : Boolean(item.done);
      const rawId = typeof item === 'object' && item && typeof item.id === 'string' ? item.id.trim() : '';
      const acId = allocateAcId(rawId, usedAc, acSeq);
      guideAc.push({ ...(rawId ? { id: rawId } : {}), d: done ? 1 : 0, t: rawText });
      if (typeof rawText === 'string' && rawText.trim()) ac.push({ id: acId, text: rawText.trim(), test: typeof item === 'object' && item && typeof item.test === 'string' ? item.test : '', done });
    }
    const bounds = t.bounds || t.guardrails || [];
    const sections: TaskSections = {
      goal: t.sections?.goal || t.goal || '', boundary: t.sections?.boundary || bounds.join('\n'),
      precision: t.sections?.precision || '', mechanism: t.sections?.mechanism || (t.steps ? t.steps.join('\n') : ''),
      validation: t.sections?.validation || '', drift: t.sections?.drift || '', importedContext: t.sections?.importedContext || '',
    };
    return {
      id: t.id, title, status: t.status || 'To Do', deps, typedDeps, docs, evidence, ac, labels,
      milestone: t.milestone || '', ...axes, sections,
      guide: {
        f: t.file || path.basename(jsonFilePath), g: t.goal || title,
        s: t.steps || ['Write failing tests for acceptance criteria.', 'Implement minimal passing change.', 'Run verify command and commit.'],
        b: bounds, wt: t.worktreeCmd || makeTaskWorktreeSpec(t.id, title, opts.worktreePrefix).cmd,
        vc: t.verifyCmd || opts.verifyCmd || 'Run project tests and lint', ac: guideAc, d: docs,
      },
    };
  });
}
