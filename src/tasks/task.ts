// Pure domain aggregate for Waveboard-native tasks (.waveboard/tasks/<ID>.md).

import { isGoalFirst, outsideCodeFences, readGoalFirst, writeGoalFirst } from './goal-first.js';
import { createHash } from 'node:crypto';
import { parseFrontmatter, serializeFrontmatter } from '../domain/frontmatter.mjs';
import { makeTaskWorktreeSpec } from '../domain/worktree-prefix.mjs';
import { classifyValidationCommands } from './validation-commands.js';

export const TASK_ID_RE = /^[A-Z][A-Z0-9_-]*-\d+(?:\.\d+)*$/;
export const DEP_KINDS = ['requires', 'contract', 'verifies', 'soft'] as const;
export type DependencyKind = typeof DEP_KINDS[number];

export interface TypedDependency {
  id: string;
  kind: DependencyKind;
}

export type DependencyInput = string | { id: string; kind?: string | null };

export interface AcceptanceCriterion {
  id: string;
  text: string;
  test: string;
  done: boolean;
}

type AcceptanceCriterionInput = string | Pick<AcceptanceCriterion, 'text'> & Partial<AcceptanceCriterion>;

export interface TaskEvidence {
  class: string;
  target: string;
}


const DEP_RANK = { contract: 3, requires: 2, verifies: 1, soft: 0 };
const AC_ID_RE = /^AC-\d{3,}$/;
const DEFAULT_STATUSES = ['Draft', 'To Do', 'In Progress', 'Done'];
const STR_FIELDS = ['parent', 'kind', 'area', 'vertical', 'slice', 'milestone', 'release', 'horizon', 'maturity', 'priority', 'lane', 'seam'] as const;
const FM_KEY_ORDER = ['id', 'title', 'status', ...STR_FIELDS, 'ordinal', 'deps', 'docs', 'evidence', 'ac', 'readiness', 'labels', 'aliases', 'externalRef', 'createdAt', 'updatedAt'];
const KNOWN_FM = new Set(FM_KEY_ORDER);
const SECTIONS = [['goal', 'Goal'], ['boundary', 'Boundary'], ['precision', 'Precision'], ['contract', 'Contract'], ['mechanism', 'Mechanism'], ['validation', 'Validation'], ['drift', 'Progress / Drift'], ['importedContext', 'Imported Context']] as const;
const HEADING_MAP: Partial<Record<string, keyof TaskSections>> = { goal: 'goal', boundary: 'boundary', precision: 'precision', contract: 'contract', mechanism: 'mechanism', validation: 'validation', 'progress / drift': 'drift', progress: 'drift', drift: 'drift', 'imported context': 'importedContext' };

// Contract stays optional for backwards compatibility with older readers.
export type TaskSections = Record<Exclude<typeof SECTIONS[number][0], 'contract'>, string> & { contract?: string };
type TaskStringFields = Record<typeof STR_FIELDS[number], string>;

export interface Task extends TaskStringFields {
  layout?: 'goal-first';
  id: string;
  title: string;
  status: string;
  ordinal: number | null;
  deps: string[];
  typedDeps: TypedDependency[];
  docs: string[];
  evidence: TaskEvidence[];
  ac: AcceptanceCriterion[];
  readiness: Record<string, unknown> | null;
  labels: string[];
  aliases: string[];
  externalRef: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  sections: TaskSections;
  extra: Record<string, unknown>;
  revision: string;
  guide: TaskGuide;
}

interface TaskGuide {
  f: string;
  g: string;
  s: string[];
  b: string[];
  wt: string;
  vc: string;
  vcFocused?: string;
  vcFull?: string;
  ac: { id: string; d: number; t: string; c?: string }[];
  d: string[];
}

interface TaskParseOptions {
  idPrefix?: string;
  worktreePrefix?: string;
  verifyCmd?: string;
}

type TaskWriteInput = Pick<Task, 'id'> & Partial<Omit<Task, 'id' | 'typedDeps' | 'deps' | 'ac' | 'sections'>> & {
  typedDeps?: readonly DependencyInput[] | null;
  deps?: readonly DependencyInput[] | null;
  ac?: readonly AcceptanceCriterionInput[] | null;
  sections?: Partial<TaskSections>;
};

export type TaskPatch = Partial<TaskStringFields> & {
  title?: string;
  status?: string;
  ordinal?: number | null;
  externalRef?: Task['externalRef'];
  readiness?: Task['readiness'];
  sections?: Partial<TaskSections>;
  extra?: Task['extra'];
  ac?: readonly AcceptanceCriterionInput[] | null;
  addAc?: readonly AcceptanceCriterionInput[];
  removeAc?: readonly string[];
  allowScopeChange?: boolean;
  toggleAc?: AcceptanceCriterionToggle | AcceptanceCriterionToggle[];
  deps?: readonly DependencyInput[] | null;
  addDeps?: readonly DependencyInput[];
  removeDeps?: readonly DependencyInput[];
  docs?: readonly string[] | null;
  addDocs?: readonly string[];
  removeDocs?: readonly string[];
  evidence?: readonly TaskEvidence[] | null;
  addEvidence?: readonly TaskEvidence[];
  removeEvidence?: readonly TaskEvidence[];
  labels?: readonly string[] | null;
  addLabels?: readonly string[];
  removeLabels?: readonly string[];
  aliases?: readonly string[] | null;
  addAliases?: readonly string[];
  removeAliases?: readonly string[];
};

interface AcceptanceCriterionToggle {
  id: string;
  done?: boolean;
}

interface TaskPolicy {
  statuses?: readonly string[];
  freezeAcAtStatus?: string | null;
  now?: string;
}

interface TaskValidationManifest {
  tickets?: { idPrefix?: string; statuses?: readonly string[] };
  vocabularies?: {
    kinds?: readonly string[];
    verticals?: readonly string[];
    horizons?: readonly string[];
    maturities?: readonly string[];
    release?: { shape?: string };
    evidenceClasses?: readonly string[];
  };
}

interface TaskFinding {
  field: string;
  code: string;
  message: string;
}

type TaskIdValidation = { ok: true; id: string }
  | { ok: false; code: 'INVALID_TASK_ID' | 'INVALID_TASK_PREFIX'; error: string };

const ERROR_STATUS: Partial<Record<string, number>> = { AC_FROZEN: 409, AC_NOT_FOUND: 404 };
export class TaskValidationError extends Error {
  declare readonly code: string;
  declare readonly status: number;
  declare readonly details: unknown;

  constructor(code: string, message: string, details: unknown = null) {
    super(message);
    Object.assign(this, { name: 'TaskValidationError', code, status: ERROR_STATUS[code] || 400, details });
  }
}

export function validateTaskId(id: unknown, prefix = ''): TaskIdValidation {
  if (typeof id !== 'string' || !id || /[\x00-\x1f\x7f/\\]/.test(id) || id.includes('..') || !TASK_ID_RE.test(id)) {
    return { ok: false, code: 'INVALID_TASK_ID', error: `Invalid task ID "${String(id)}"` };
  }
  return prefix && !id.startsWith(`${prefix}-`)
    ? { ok: false, code: 'INVALID_TASK_PREFIX', error: `Task ID "${id}" must start with "${prefix}-"` }
    : { ok: true, id };
}

const assertTaskId = (id: unknown, prefix = '') => {
  const result = validateTaskId(id, prefix);
  if (!result.ok) throw new TaskValidationError(result.code, result.error);
  return result.id;
};
const isSafeDocPath = (p: unknown) => typeof p === 'string' && Boolean(p) && !/[\x00-\x1f\x7f\\]/.test(p) && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.split('/').includes('..');
const asStrList = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
const asObj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : null);
const linesOf = (t: unknown) => String(t || '').split('\n').map((l) => l.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim()).filter(Boolean);

export function normalizeDeps(rawDeps: unknown): TypedDependency[] {
  if (rawDeps == null) return [];
  if (!Array.isArray(rawDeps)) throw new TaskValidationError('INVALID_DEPS', 'deps must be an array');
  const byId = new Map<string, TypedDependency>();
  for (const item of rawDeps as unknown[]) {
    const obj = asObj(item);
    const id = assertTaskId(typeof item === 'string' ? item : obj?.id);
    const rawKind = obj ? (obj.kind ?? 'requires') : 'requires';
    if (!Object.hasOwn(DEP_RANK, rawKind as PropertyKey)) throw new TaskValidationError('INVALID_DEP_KIND', `Invalid dep kind "${rawKind}"`);
    const kind = rawKind as DependencyKind;
    const prev = byId.get(id);
    if (!prev || DEP_RANK[kind] > DEP_RANK[prev.kind]) byId.set(id, { id, kind });
  }
  return [...byId.values()];
}

export function normalizeAc(rawAc: unknown): AcceptanceCriterion[] {
  if (rawAc == null) return [];
  if (!Array.isArray(rawAc)) throw new TaskValidationError('INVALID_AC', 'ac must be an array');
  const used = new Set<string>();
  for (const item of rawAc as unknown[]) {
    const id = item && typeof item === 'object' ? (item as Record<string, unknown>).id : null;
    if (id == null) continue;
    if (typeof id !== 'string' || !AC_ID_RE.test(id)) throw new TaskValidationError('INVALID_AC_ID', `Invalid AC id "${id}"`);
    if (used.has(id)) throw new TaskValidationError('DUPLICATE_AC_ID', `Duplicate AC id "${id}"`);
    used.add(id);
  }
  let n = 1;
  return (rawAc as unknown[]).map((item) => {
    const o: Record<string, unknown> | null = typeof item === 'string' ? { text: item } : asObj(item);
    if (!o || typeof o.text !== 'string' || !o.text.trim()) throw new TaskValidationError('INVALID_AC', 'AC requires non-empty text');
    let id = o.id as string | undefined;
    if (!id) { while (used.has(`AC-${String(n).padStart(3, '0')}`)) n++; id = `AC-${String(n++).padStart(3, '0')}`; used.add(id); }
    return { id, text: o.text.trim(), test: typeof o.test === 'string' ? o.test : '', done: Boolean(o.done) };
  });
}

export function normalizeEvidence(rawEvidence: unknown): TaskEvidence[] {
  if (rawEvidence == null) return [];
  if (!Array.isArray(rawEvidence)) throw new TaskValidationError('INVALID_EVIDENCE', 'evidence must be an array');
  const seen = new Set<string>();
  const out: TaskEvidence[] = [];
  for (const item of rawEvidence as (Record<string, unknown> | null)[]) {
    if (!item || typeof item !== 'object' || typeof item.class !== 'string' || !item.class.trim() || typeof item.target !== 'string' || !item.target.trim()) {
      throw new TaskValidationError('INVALID_EVIDENCE', 'Evidence requires class and target');
    }
    const cls = item.class.trim(), target = item.target.trim(), key = `${cls}\0${target}`;
    if (!seen.has(key)) { seen.add(key); out.push({ class: cls, target }); }
  }
  return out;
}

export const computeTaskRevision = (rawText: unknown) => createHash('sha256').update(String(rawText ?? ''), 'utf8').digest('hex').slice(0, 16);

function parseSections(body: string, goalFirst: boolean) {
  const sections: TaskSections = { goal: '', boundary: '', precision: '', contract: '', mechanism: '', validation: '', drift: '', importedContext: '' }, bufs = new Map<keyof TaskSections, string[]>();
  let cur: keyof TaskSections | null = null;
  const lines = body.split('\n');
  const outside = goalFirst ? outsideCodeFences(lines) : null;
  for (const [i, line] of lines.entries()) {
    const m = (!outside || outside[i]) && line.match(/^##\s+(.+?)\s*$/);
    if (m) { cur = HEADING_MAP[m[1].trim().toLowerCase()] || null; if (cur && !bufs.has(cur)) bufs.set(cur, []); }
    else if (cur) bufs.get(cur)!.push(line);
  }
  for (const [k, ls] of bufs) sections[k] = ls.join('\n').trim();
  return sections;
}
function buildGuide(task: Pick<Task, 'id' | 'title' | 'sections' | 'ac' | 'docs' | 'externalRef' | 'extra'>, relPath?: string, opts: TaskParseOptions = {}): TaskGuide {
  const steps = linesOf(task.sections.mechanism), valLine = linesOf(task.sections.validation)[0] || '', code = valLine.match(/`([^`]+)`/);
  const { focused, full } = classifyValidationCommands(task.sections.validation);
  return {
    f: relPath || `.waveboard/tasks/${task.id}.md`, g: linesOf(task.sections.goal)[0] || task.title,
    s: steps.length ? steps : ['Write failing tests for ACs, implement minimal change, and verify.'],
    b: [...linesOf(task.sections.boundary), ...linesOf(task.sections.precision)],
    wt: makeTaskWorktreeSpec(task.id, task.title, opts.worktreePrefix).cmd,
    vc: focused || full || (code ? code[1] : (valLine || opts.verifyCmd || 'Run project test & lint suite')), vcFocused: focused, vcFull: full,
    ac: task.ac.map((a) => ({ id: a.id, d: a.done ? 1 : 0, t: a.text, ...(a.test.trim() ? { c: a.test.trim() } : {}) })), d: [...task.docs],
  };
}
export function parseTaskMarkdown(rawText: unknown, relPath = '', opts: TaskParseOptions = {}): Task {
  const text = String(rawText ?? '');
  const goalFirst = isGoalFirst(text);
  const { data, body } = goalFirst ? readGoalFirst(text) : parseFrontmatter(text);
  const id = assertTaskId(data.id, opts.idPrefix), typedDeps = normalizeDeps(data.deps);
  const task = {
    ...(goalFirst && { layout: 'goal-first' }),
    id, title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : id,
    status: typeof data.status === 'string' && data.status.trim() ? data.status.trim() : 'To Do',
    ordinal: typeof data.ordinal === 'number' ? data.ordinal : null,
    deps: typedDeps.map((d) => d.id), typedDeps, docs: asStrList(data.docs),
    evidence: normalizeEvidence(data.evidence), ac: normalizeAc(data.ac),
    readiness: asObj(data.readiness), labels: asStrList(data.labels), aliases: asStrList(data.aliases),
    externalRef: asObj(data.externalRef), createdAt: typeof data.createdAt === 'string' ? data.createdAt : '',
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : '', sections: parseSections(body, goalFirst),
    extra: Object.fromEntries(Object.entries(data).filter(([k]) => !KNOWN_FM.has(k))), revision: computeTaskRevision(rawText),
  } as Omit<Task, 'guide'>;
  for (const k of STR_FIELDS) task[k] = typeof data[k] === 'string' ? data[k] : '';
  return Object.assign(task, { guide: buildGuide(task, relPath, opts) });
}
export function renderTaskSections(task: TaskWriteInput, previousMarkdown?: string) {
  const goalFirst = task.layout === 'goal-first';
  const previousBody = previousMarkdown === undefined ? ''
    : (goalFirst ? readGoalFirst(previousMarkdown) : parseFrontmatter(previousMarkdown)).body;
  const previousSections = parseSections(previousBody, goalFirst);
  const lines = previousBody.split('\n');
  const outside = goalFirst ? outsideCodeFences(lines) : null;
  const rendered: string[] = [];
  const seen = new Set<keyof TaskSections>();
  let start = 0;
  let key: keyof TaskSections | undefined;

  function appendBlock(end: number) {
    if (goalFirst && key === 'goal') return;
    if (!key || task.sections?.[key] === previousSections[key]) {
      rendered.push(lines.slice(start, end).join('\n'));
    } else if (!seen.has(key) && task.sections?.[key]?.trim()) {
      rendered.push(lines[start], task.sections[key]!.trim(), '');
    }
    if (key) seen.add(key);
  }

  for (const [index, line] of lines.entries()) {
    const heading = (!outside || outside[index]) && /^##\s+(.+?)\s*$/.exec(line);
    if (!heading) continue;
    appendBlock(index);
    start = index;
    key = HEADING_MAP[heading[1].trim().toLowerCase()];
  }
  appendBlock(lines.length);
  for (const [name, heading] of SECTIONS) {
    const value = task.sections?.[name]?.trim();
    if (!seen.has(name) && value && !(goalFirst && name === 'goal')) rendered.push('', '## ' + heading, value);
  }
  return rendered.join('\n').replace(/^\n+|\n+$/g, '');
}

export function serializeTaskMarkdown(task: TaskWriteInput) {
  return serializeTaskUpdate(task);
}

export function serializeTaskUpdate(task: TaskWriteInput, previousMarkdown?: string) {
  assertTaskId(task.id);
  const typedDeps = normalizeDeps(task.typedDeps ?? task.deps);
  const fm: Record<string, unknown> = { id: task.id, title: task.title || task.id, status: task.status || 'To Do' };
  for (const k of [...STR_FIELDS, 'createdAt', 'updatedAt'] as const) if (task[k]) fm[k] = task[k];
  if (typeof task.ordinal === 'number' && Number.isFinite(task.ordinal)) fm.ordinal = task.ordinal;
  if (task.readiness) fm.readiness = { ...task.readiness };
  Object.assign(fm, {
    deps: typedDeps.map((d) => (d.kind === 'requires' ? d.id : { id: d.id, kind: d.kind })),
    docs: [...(task.docs || [])], evidence: normalizeEvidence(task.evidence), ac: normalizeAc(task.ac),
    labels: [...(task.labels || [])], aliases: [...(task.aliases || [])],
    externalRef: task.externalRef ? { ...task.externalRef } : null,
  });
  if (task.extra) for (const [k, v] of Object.entries(task.extra)) if (!KNOWN_FM.has(k) && v !== undefined) fm[k] = v;
  const goalFirst = task.layout === 'goal-first';
  const body = renderTaskSections(task, previousMarkdown);
  if (goalFirst) {
    const { title, ac, ...metadata } = fm;
    return writeGoalFirst(metadata, String(title), task.sections?.goal?.trim() || '', ac as AcceptanceCriterion[], body, FM_KEY_ORDER);
  }
  return serializeFrontmatter(fm, body, FM_KEY_ORDER);
}
export function validateTask(task: Partial<TaskWriteInput> | null | undefined, manifest: TaskValidationManifest | null = null) {
  const errors: TaskFinding[] = [];
  const add = (field: string, code: string, message: string) => errors.push({ field, code, message });
  const check = (field: string, fallback: string, validate: () => unknown) => {
    try {
      validate();
    } catch (error) {
      const { code, message } = error as TaskValidationError;
      add(field, code || fallback, message);
    }
  };
  const idCheck = validateTaskId(task?.id, manifest?.tickets?.idPrefix);
  if (!idCheck.ok) add('id', idCheck.code, idCheck.error);
  if (typeof task?.title !== 'string' || !task.title.trim()) add('title', 'REQUIRED', 'Title is required');
  if (task?.parent && (!validateTaskId(task.parent).ok || task.parent === task.id)) add('parent', 'INVALID_PARENT', `Invalid parent "${task.parent}"`);
  if (!(manifest?.tickets?.statuses || DEFAULT_STATUSES).includes(task?.status as string)) add('status', 'INVALID_STATUS', `Invalid status "${task?.status}"`);
  const v = manifest?.vocabularies || {};
  for (const [f, list] of [['kind', v.kinds], ['vertical', v.verticals], ['horizon', v.horizons], ['maturity', v.maturities]] as const) {
    if (task?.[f] && Array.isArray(list) && list.length && !list.includes(task[f])) add(f, 'INVALID_VOCAB', `Invalid ${f} "${task[f]}"`);
  }
  if (task?.release && v.release?.shape && !new RegExp(v.release.shape).test(task.release)) add('release', 'INVALID_RELEASE', `Invalid release "${task.release}"`);
  check('deps', 'INVALID_DEPS', () => { if (normalizeDeps(task?.typedDeps ?? task?.deps).some((d) => d.id === task?.id)) add('deps', 'SELF_DEP', 'Self-dependency'); });
  check('ac', 'INVALID_AC', () => normalizeAc(task?.ac));
  check('evidence', 'INVALID_EVIDENCE', () => {
    for (const ev of normalizeEvidence(task?.evidence)) if (v.evidenceClasses?.length && !v.evidenceClasses.includes(ev.class)) add('evidence', 'INVALID_EVIDENCE_CLASS', `Unknown evidence class "${ev.class}"`);
  });
  for (const doc of task?.docs || []) if (!isSafeDocPath(doc)) add('docs', 'UNSAFE_DOC_PATH', `Unsafe doc path "${doc}"`);
  return { ok: errors.length === 0, errors };
}
export function allocateChildId(parentId: unknown, existingIds: readonly unknown[] = []) {
  const id = assertTaskId(parentId);
  const re = new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(\\d+)$`);
  let maxNum = 0, width = 2;
  for (const id of existingIds) { const m = typeof id === 'string' ? id.match(re) : null; if (m) { maxNum = Math.max(maxNum, Number(m[1])); width = Math.max(width, m[1].length); } }
  return `${id}.${String(maxNum + 1).padStart(width, '0')}`;
}
const patchList = (base: readonly string[] | null | undefined, add?: readonly string[], remove?: readonly string[]) => { const rem = new Set(remove || []), seen = new Set(); return [...(base || []), ...(add || [])].filter((x) => !rem.has(x) && !seen.has(x) && seen.add(x)); };
export function applyTaskPatch(task: Task, patch: TaskPatch = {}, policy: TaskPolicy = {}): Task {
  const statuses = policy.statuses || DEFAULT_STATUSES, freezeIdx = statuses.indexOf(policy.freezeAcAtStatus ?? 'To Do');
  const isFrozen = freezeIdx !== -1 && statuses.indexOf(task.status) >= freezeIdx, now = policy.now || new Date().toISOString();
  let ac = normalizeAc(task.ac);
  if (patch.ac !== undefined || patch.addAc?.length || patch.removeAc?.length) {
    let nextAc = patch.ac !== undefined ? normalizeAc(patch.ac) : [...ac];
    if (patch.removeAc?.length) { const r = new Set(patch.removeAc); nextAc = nextAc.filter((a) => !r.has(a.id)); }
    if (patch.addAc?.length) nextAc = normalizeAc([...nextAc, ...patch.addAc]);
    if (isFrozen && (nextAc.length !== ac.length || nextAc.some((a, i) => a.id !== ac[i].id || a.text !== ac[i].text)) && patch.allowScopeChange !== true) throw new TaskValidationError('AC_FROZEN', `ACs frozen at "${task.status}"`);
    ac = nextAc;
  }
  if (patch.toggleAc) {
    ac = ac.map((a) => ({ ...a }));
    for (const t of Array.isArray(patch.toggleAc) ? patch.toggleAc : [patch.toggleAc]) {
      const hit = ac.find((a) => a.id === t.id);
      if (!hit) throw new TaskValidationError('AC_NOT_FOUND', `Unknown AC "${t.id}"`);
      hit.done = Boolean(t.done);
    }
  }
  const remDep = new Set((patch.removeDeps || []).map((d) => (typeof d === 'string' ? d : d.id)));
  const typedDeps = normalizeDeps([...normalizeDeps(patch.deps ?? task.typedDeps ?? task.deps), ...(patch.addDeps || [])]).filter((d) => !remDep.has(d.id));
  if (typedDeps.some((d) => d.id === task.id)) throw new TaskValidationError('SELF_DEP', 'Self-dependency not allowed');
  const docs = patchList(patch.docs ?? task.docs, patch.addDocs, patch.removeDocs);
  for (const d of docs) if (!isSafeDocPath(d)) throw new TaskValidationError('UNSAFE_DOC_PATH', `Unsafe doc path "${d}"`);
  const remEv = new Set((patch.removeEvidence || []).map((e) => `${e.class}\0${e.target}`));
  const evidence = normalizeEvidence([...normalizeEvidence(patch.evidence ?? task.evidence), ...(patch.addEvidence || [])]).filter((e) => !remEv.has(`${e.class}\0${e.target}`));
  const nextStatus = patch.status ?? task.status;
  let readiness = patch.readiness !== undefined ? (patch.readiness ? { ...(task.readiness || {}), ...patch.readiness } : null) : asObj(task.readiness);
  if (!isFrozen && freezeIdx !== -1 && statuses.indexOf(nextStatus) >= freezeIdx) readiness = { ...(readiness || {}), frozenAt: readiness?.frozenAt || now };
  const next = {
    ...task, title: patch.title ?? task.title, status: nextStatus,
    ordinal: patch.ordinal !== undefined ? patch.ordinal : task.ordinal,
    externalRef: patch.externalRef !== undefined ? patch.externalRef : task.externalRef,
    deps: typedDeps.map((d) => d.id), typedDeps, docs, evidence, ac, readiness,
    labels: patchList(patch.labels ?? task.labels, patch.addLabels, patch.removeLabels),
    aliases: patchList(patch.aliases ?? task.aliases, patch.addAliases, patch.removeAliases),
    sections: patch.sections ? { ...task.sections, ...patch.sections } : { ...task.sections },
    extra: patch.extra ? { ...task.extra, ...patch.extra } : { ...task.extra }, updatedAt: now,
  };
  for (const k of STR_FIELDS) if (patch[k] !== undefined) next[k] = patch[k];
  next.guide = buildGuide(next, task.guide?.f);
  return next;
}
