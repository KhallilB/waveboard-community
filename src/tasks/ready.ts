// Pure domain readiness checker, scope-change classifier, and worktree collision checker.

import { parseTaskMarkdown } from './task.js';
import type { RequireAnchors } from './manifest.js';
import { formatReviewSizeWarning, parseReviewSize, synthesizeTaskBody } from './review-size.js';
import { classifyValidationCommands } from './validation-commands.js';
import { isOwningWorktree, type WorktreeMatchProvenance } from '../domain/dependency-trace.mjs';
import {
  LEGACY_TRACEABILITY_FIELDS,
  formatLegacyFieldsDeprecationWarning,
  type LegacyTraceabilityField,
} from '../domain/capability-map.js';

export { DEFAULT_REVIEW_CEILING } from './review-size.js';

export const READINESS_CUTOFF = '2026-09-14';
export const SECTION_WORD_LIMIT = 60;
export const MAX_ACS = 5;
export const MAX_AC_WORDS = 30;

const INPUT_REJECTING_TITLE = /\b(gat(?:e|es|ed|ing)|lint\w*|analy[sz]ers?|pars(?:e|er|ers|ing)|validat\w*|enforc\w*|allowlist\w*|authori[sz]\w*|authz|reject\w*)\b/i;
const REMOVAL_TITLE = /^\W*(delete|remove|drop|retire|revert|strip|purge|eliminate)\b/i;
const INPUT_REJECTING_BODY = /\b(reject\w*|refus\w*|disallow\w*|forbid\w*|den(?:y|ies|ied)|denylist|allowlist|ban(?:s|ned|ning)?|fail(?:s|ed)?\s+(?:closed|with|when|if)|must\s+(?:fail|error)|invalid\s+\w+)\b/i;
const INPUT_REJECTING_LABEL = /gate|lint|analy[sz]er|parser|validat|authz|authori[sz]/i;
const TEST_VOCABULARY = /\b(smoke|e2e|end-to-end|regression|tests?|testing|suite|coverage)\b/i;
const INVESTIGATION_LEAD = /^\W*(evaluat|assess|research|investigat|explor|compar|benchmark|survey|spike|prototyp|triage)\w*\b/i;
const STRONG_GATE_WORD = /\b(gat(?:e|es|ed|ing)|enforc\w*|lint\w*|allowlist\w*|authori[sz]\w*|authz|reject\w*)\b/i;
const DEFERRED = /\b(future|later|eventual\w*|planned|upcoming|subsequent|downstream|follow-up)\b/i;
const CONTRACT_TITLE = /\b(specs?|specifications?|contracts?|schemas?|adrs?|decision rights)\b/i;
const DEFINING_VERB = /\b(defin\w*|record\w*|adopt\w*|freez\w*|specif\w*|ratif\w*|publish\w*|models?)\b/i;
const DEFINING_VERB_LEAD = /^(defin\w*|record\w*|adopt\w*|freez\w*|specif\w*|ratif\w*|publish\w*|models?)\b/i;
const WEAK_CONTRACT_NOUN = /\b(protos?|protobufs?|manifests?|envelopes?|interfaces?|grammars?)\b/i;
const DECISION_NOUN = /\bdecisions?\b/i;
const RATIONALE = /\b(because|so that|rather than)\b/i;
const READINESS_LINE = /^[ \t]*(?:[-*]\s+)?(?:\*\*)?readiness pass(?:\*\*)?\s*:/im;
const HEADING = /^#{1,6}\s+(.*?)\s*$/;
const TOP_KEY = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/;
const LIST_ITEM = /^\s+-\s*(.*)$/;
const AC_BLOCK = /<!-- AC:BEGIN -->([\s\S]*?)<!-- AC:END -->/;
const AC_ITEM = /^[ \t]*- \[[ xX]\]\s*(?:#\d+\s*)?(.*)$/gm;
const DATE_RE = /\d{4}-\d{2}-\d{2}/;

interface ReadinessTicket {
  error: string;
  id: string;
  title: string;
  status: string;
  created: string;
  labels: string[];
  typedDeps: { id: string; rawId: string; kind: string }[];
  acs: string[];
  body: string;
  evidence: string[];
  kind: string;
  sections: Record<string, unknown> | null;
  readiness: Record<string, unknown> | null;
  legacyFields: LegacyTraceabilityField[];
}

type LegacyFrontmatter = { error: 'no YAML frontmatter' | 'unterminated YAML frontmatter' }
  | { error: ''; fields: Record<string, string | string[]>; body: string };

interface TicketSource {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  body?: unknown;
  sections?: Record<string, unknown> | null;
  typedDeps?: unknown;
  deps?: unknown;
  dependencies?: unknown;
  extra?: Record<string, unknown> | null;
  ac?: unknown;
  acs?: unknown;
  evidence?: unknown;
  kind?: unknown;
  vertical?: unknown;
  journey?: unknown;
  slice?: unknown;
  createdAt?: unknown;
  created?: unknown;
  created_date?: unknown;
  labels?: unknown;
  readiness?: Record<string, unknown> | null;
}

type TaskDirectory = ReadonlyMap<string, unknown> | unknown[] | Readonly<Record<string, unknown>>;

export interface ReadinessOptions {
  ceiling?: number;
  reviewSizeCeilingLines?: number;
  gateOverride?: boolean | null;
  cutoff?: string;
  allowBlockedDrafts?: boolean;
  requireAnchors?: RequireAnchors;
  anchorExists?: (candidate: string) => boolean;
}

export interface TaskReadinessFinding {
  id: string;
  verdict: 'needs-pass' | 'blocked' | 'ready';
  gate: boolean;
  reasons: string[];
  warnings: string[];
  hints: string[];
  blockingContracts: string[];
  allowedBlockedDraft?: true;
  sizeProjection: number | null;
  ceiling: number;
}

export interface ReadinessWorktree extends WorktreeMatchProvenance {
  path?: string;
  realPath?: string;
  branch?: string;
  dirty?: boolean;
  dirtyCount?: number | string;
  aheadCount?: number | string;
  dirtyFiles?: readonly string[] | null;
}

export interface WorktreeCollisionResult<TWorktree extends ReadinessWorktree = ReadinessWorktree> {
  hasCollision: boolean;
  collidingWorktrees: TWorktree[];
}

const unquote = (v: unknown) => { const s = String(v || '').trim(); return s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === "'" || s[0] === '"') ? s.slice(1, -1) : s; };
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v.filter(Boolean) : (v ? [v] : []));
const countWords = (text: unknown) => String(text || '').trim().split(/\s+/).filter((t) => /\w/.test(t)).length;
const makeTicket = (o: Partial<ReadinessTicket>): ReadinessTicket => ({ error: '', id: '', title: '', status: '', created: '', labels: [], typedDeps: [], acs: [], body: '', evidence: [], kind: '', sections: null, readiness: null, legacyFields: [], ...o });

const hasNonEmptyValue = (v: unknown): boolean =>
  Array.isArray(v) ? v.some((item) => String(item ?? '').trim().length > 0) : String(v ?? '').trim().length > 0;

function detectLegacyFields(
  fields: Partial<Record<LegacyTraceabilityField, unknown>>,
  labels: readonly string[],
): LegacyTraceabilityField[] {
  return LEGACY_TRACEABILITY_FIELDS.filter(
    (axis) =>
      hasNonEmptyValue(fields[axis]) ||
      labels.some((lbl) => typeof lbl === 'string' && lbl.startsWith(`${axis}:`) && lbl.slice(axis.length + 1).trim().length > 0),
  );
}

function parseLegacyFrontmatter(text: unknown): LegacyFrontmatter {
  const lines = String(text ?? '').split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== '---') return { error: 'no YAML frontmatter' };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end === -1) return { error: 'unterminated YAML frontmatter' };
  const fields: Record<string, string | string[]> = {};
  let current: string | null = null;
  let block: { key: string; style: '>' | '|' } | null = null;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (block && (line[0] === ' ' || line[0] === '\t') && line.trim()) {
      fields[block.key] = (String(fields[block.key]) + (block.style === '>' ? ' ' : '\n') + line.trim()).trim();
      continue;
    }
    block = null;
    const item = LIST_ITEM.exec(line);
    if (item && current !== null) {
      if (!Array.isArray(fields[current])) fields[current] = [];
      (fields[current] as string[]).push(unquote(item[1]));
      continue;
    }
    const key = TOP_KEY.exec(line);
    if (!key) continue;
    current = key[1];
    const raw = key[2].trim();
    if (raw[0] === '>' || raw[0] === '|') { fields[current] = ''; block = { key: current, style: raw[0] }; }
    else if (raw.startsWith('[') && raw.endsWith(']')) fields[current] = raw.slice(1, -1).split(',').map((v) => v.trim()).filter(Boolean).map(unquote);
    else fields[current] = unquote(raw);
  }
  return { fields, body: lines.slice(end + 1).join('\n'), error: '' };
}

function extractAcBlock(body: unknown) {
  const block = AC_BLOCK.exec(String(body || ''));
  if (!block) return [];
  const out = [];
  AC_ITEM.lastIndex = 0;
  for (let m; (m = AC_ITEM.exec(block[1])) !== null;) out.push(m[1].trim());
  return out;
}

function normalizeDepEntries(rawDeps: unknown): ReadinessTicket['typedDeps'] {
  const out = [];
  for (const item of asList(rawDeps)) {
    const entry = item && typeof item === 'object' ? item as Record<string, unknown> : null;
    const id = typeof item === 'string' ? item.trim() : (entry?.id ? String(entry.id).trim() : '');
    if (id) out.push({ id: id.toUpperCase(), rawId: id, kind: entry ? String(entry.kind || 'requires').toLowerCase() : 'requires' });
  }
  return out;
}

function parseTicketInput(input: unknown) {
  if (typeof input === 'string') {
    const legacy = parseLegacyFrontmatter(input);
    if (legacy.error) return makeTicket({ error: legacy.error });
    try {
      const native = parseTaskMarkdown(input);
      const hasTitle = Boolean(String(legacy.fields.title || '').trim());
      return makeTicket({
        error: hasTitle ? '' : 'frontmatter lacks id or title',
        id: native.id, title: hasTitle ? native.title : '', status: native.status,
        created: native.createdAt || String(legacy.fields.created_date || ''),
        labels: native.labels,
        typedDeps: native.typedDeps.length ? normalizeDepEntries(native.typedDeps) : normalizeDepEntries(legacy.fields.dependencies),
        acs: native.ac.length ? native.ac.map((a) => a.text) : extractAcBlock(legacy.body),
        body: legacy.body, sections: native.sections, readiness: native.readiness,
        kind: native.kind, evidence: native.evidence.map(({ target }) => target),
        legacyFields: detectLegacyFields(
          {
            vertical: native.vertical || legacy.fields.vertical,
            journey: native.extra?.journey ?? legacy.fields.journey,
            slice: native.slice || legacy.fields.slice,
          },
          native.labels,
        ),
      });
    } catch {
      const f = legacy.fields, id = String(f.id || ''), title = String(f.title || '');
      const labels = asList(f.labels).map(String);
      return makeTicket({
        error: !id || !title ? 'frontmatter lacks id or title' : '',
        id, title, status: String(f.status || ''), created: String(f.created_date || f.createdAt || ''),
        labels, typedDeps: normalizeDepEntries(f.dependencies ?? f.deps),
        acs: extractAcBlock(legacy.body), body: legacy.body,
        legacyFields: detectLegacyFields({ vertical: f.vertical, journey: f.journey, slice: f.slice }, labels),
      });
    }
  }
  if (!input || typeof input !== 'object') return makeTicket({ error: 'missing task input' });
  const taskOrRaw = input as TicketSource;
  const id = String(taskOrRaw.id || ''), title = String(taskOrRaw.title || '');
  const body = typeof taskOrRaw.body === 'string' ? taskOrRaw.body : synthesizeTaskBody(taskOrRaw.sections);
  const rawDeps = Array.isArray(taskOrRaw.typedDeps) && taskOrRaw.typedDeps.length
    ? taskOrRaw.typedDeps : (taskOrRaw.deps ?? taskOrRaw.dependencies ?? taskOrRaw.extra?.dependencies ?? []);
  const acs = Array.isArray(taskOrRaw.ac)
    ? (taskOrRaw.ac as (string | { text?: unknown } | null)[]).map((a) => (typeof a === 'string' ? a : String(a?.text || ''))).filter(Boolean)
    : (Array.isArray(taskOrRaw.acs) ? taskOrRaw.acs.map(String) : extractAcBlock(body));
  const labels = asList(taskOrRaw.labels).map(String);
  return makeTicket({
    error: !id || !title ? 'frontmatter lacks id or title' : '',
    id, title, status: String(taskOrRaw.status || ''),
    created: String(taskOrRaw.createdAt || taskOrRaw.created || taskOrRaw.created_date || taskOrRaw.extra?.created_date || ''),
    labels, typedDeps: normalizeDepEntries(rawDeps),
    acs, body, sections: taskOrRaw.sections || null, kind: String(taskOrRaw.kind || ''),
    evidence: Array.isArray(taskOrRaw.evidence) ? taskOrRaw.evidence.map((item) => String(item?.target || '')) : [],
    readiness: taskOrRaw.readiness && typeof taskOrRaw.readiness === 'object' ? taskOrRaw.readiness : null,
    legacyFields: detectLegacyFields(
      {
        vertical: taskOrRaw.vertical ?? taskOrRaw.extra?.vertical,
        journey: taskOrRaw.journey ?? taskOrRaw.extra?.journey,
        slice: taskOrRaw.slice ?? taskOrRaw.extra?.slice,
      },
      labels,
    ),
  });
}

function sectionWords(ticket: ReadinessTicket, name: string) {
  const lines = String(ticket.body || '').split(/\r?\n/), target = name.toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], heading = HEADING.exec(line);
    if (!((line.startsWith('## ') || line.startsWith('### ')) && heading && heading[1].toLowerCase() === target)) continue;
    let count = 0;
    for (let j = i + 1; j < lines.length; j++) {
      if (HEADING.test(lines[j]) || lines[j].trimStart().startsWith('<!--')) break;
      count += countWords(lines[j]);
    }
    return count;
  }
  const sec = ticket.sections?.[target];
  return typeof sec === 'string' && sec.trim() ? countWords(sec) : null;
}

export function detectGate(ticket: Pick<ReadinessTicket, 'title' | 'body'>, gateOverride: boolean | null = null) {
  if (gateOverride === false) return null;
  if (gateOverride === true) return { source: 'override', match: 'human' };
  if (REMOVAL_TITLE.test(ticket.title)) return null;
  const hit = INPUT_REJECTING_TITLE.exec(ticket.title);
  if (hit && !INVESTIGATION_LEAD.test(ticket.title) && (!TEST_VOCABULARY.test(ticket.title) || STRONG_GATE_WORD.test(ticket.title))) {
    const before = ticket.title.slice(Math.max(0, hit.index - 40), hit.index);
    return DEFERRED.test(before) ? null : { source: 'title', match: hit[0] };
  }
  const bodyHit = INPUT_REJECTING_BODY.exec(ticket.body);
  return bodyHit ? { source: 'body', match: bodyHit[0] } : null;
}

export function namesAContract(title: unknown) {
  const t = String(title || '');
  return CONTRACT_TITLE.test(t) || DEFINING_VERB_LEAD.test(t.trim())
    || (DEFINING_VERB.test(t) && (WEAK_CONTRACT_NOUN.test(t) || DECISION_NOUN.test(t)));
}

function lookupTask(allTasksById: TaskDirectory | null, depId: string) {
  if (!allTasksById) return null;
  const upper = depId.toUpperCase();
  let raw: unknown = null;
  if (allTasksById instanceof Map) {
    raw = allTasksById.get(depId) ?? allTasksById.get(upper) ?? null;
    if (raw === null) for (const [k, v] of allTasksById.entries()) if (String(k).toUpperCase() === upper) { raw = v; break; }
  } else if (Array.isArray(allTasksById)) {
    raw = (allTasksById as (TicketSource | null)[]).find((t) => String(t?.id || '').toUpperCase() === upper) ?? null;
  } else if (typeof allTasksById === 'object') {
    const byId = allTasksById as Readonly<Record<string, unknown>>;
    raw = byId[depId] ?? byId[upper] ?? null;
    if (raw === null) for (const k of Object.keys(byId)) if (k.toUpperCase() === upper) { raw = byId[k]; break; }
  }
  return raw ? parseTicketInput(raw) : null;
}

const ANCHOR_TOKEN = /(?:^|[\s`(\[])([\w./-]+)(?=[:#`),\]\s]|$)/g;
const VERIFY_COMMAND = /^(?:(?:npm|pnpm|bun|yarn)\s+(?:(?:run|exec|dlx|x)\s+[\w@./:][\w@./:-]*|test|lint|check|build|typecheck)|(?:go|cargo|swift|dotnet|deno|uv)\s+(?:test|run|build|check|vet|lint)|(?:make|just|task|waveboard|node|python3?|bash|sh|npx|bunx)\s+[\w@./:][\w@./:-]*|node\s+--test|pytest|\.\/[\w./-]+)(?=\s|$)/;
const NEGATED_INSTRUCTION = /^\s*(?:[-*]\s+)?(?:do not|don't|never|avoid|skip)\b/i;
const ADDS_BEHAVIOR = /\b(?:add|introduce|implement|replace|install|adopt|migrate|enable)\b(?!\s+(?:(?:a|the|new|regression)\s+)*(?:tests?|coverage|docs|documentation)\b)/i;

const anchorExempt = ({ title, kind, sections }: ReadinessTicket) => kind === 'spike' || kind === 'parent' ||
  INVESTIGATION_LEAD.test(title) || (REMOVAL_TITLE.test(title) && !ADDS_BEHAVIOR.test([title, sections?.mechanism].join('\n')));

function anchorFindings(ticket: ReadinessTicket, exists: NonNullable<ReadinessOptions['anchorExists']>) {
  const { evidence, sections } = ticket;
  if (anchorExempt(ticket)) return [];

  const refs = [sections?.mechanism, sections?.boundary].join('\n');
  const candidates = [...evidence, ...[...refs.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]),
    ...[...refs.matchAll(ANCHOR_TOKEN)].map((match) => match[1])];
  const anchored = candidates.some((token) => {
    const candidate = token.trim().replace(/(?:#.*|:\d+(?:-\d+)?)$/, '').replace(/[.]+$/, '').replace(/\/$/, '');
    return candidate && !candidate.startsWith('/') && !candidate.split('/').includes('..') && exists(candidate);
  });
  const lines = String(sections?.validation || '').split('\n').filter((line) => !NEGATED_INSTRUCTION.test(line));
  const commands = lines.flatMap((line) => [
    ...[...line.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]),
    line.replace(/^\s*(?:[-*]\s+)?(?:run\s+)?/i, '').trimEnd().replace(/[.;]$/, ''),
  ]);
  return [
    ...(!anchored ? ['Add an in-repo anchor path in Mechanism, Boundary, or evidence.'] : []),
    ...(!commands.some((command) => VERIFY_COMMAND.test(command.trim())) ? ['Add a concrete verify command in Validation.'] : []),
  ];
}

export function evaluateTaskReadiness(
  taskOrRaw: unknown,
  allTasksById: TaskDirectory | null = null,
  opts: ReadinessOptions = {},
): TaskReadinessFinding {
  const ticket = parseTicketInput(taskOrRaw);
  const reasons: string[] = [];
  const warnings: string[] = [];
  const hints: string[] = [];
  const blocking: string[] = [];
  const blockingContracts: string[] = [];
  let openExplicitContracts = 0;
  const reviewSize = parseReviewSize(ticket, opts);
  const { hasSize, sizeProjection, ceiling } = reviewSize;
  if (ticket.error) {
    return { id: ticket.id, verdict: 'needs-pass', gate: false, reasons: [`malformed: ${ticket.error}`], warnings, hints, blockingContracts, sizeProjection, ceiling };
  }

  for (const dep of ticket.typedDeps) {
    if (dep.kind === 'soft' || dep.kind === 'verifies') continue;
    const target = lookupTask(allTasksById, dep.rawId);
    if (dep.kind === 'contract') {
      if (!target) {
        warnings.push(`dependency ${dep.rawId} not found in the ticket directory`);
        blocking.push(`dependency ${dep.rawId} is an unresolved contract dependency`);
        blockingContracts.push(dep.rawId);
      } else if (target.status.toLowerCase() !== 'done') {
        blocking.push(`dependency ${dep.rawId} is ${target.status || 'not Done'} (contract): ${target.title}`);
        blockingContracts.push(target.id || dep.rawId);
        if (!target.error && target.status.trim()) openExplicitContracts++;
      }
      continue;
    }
    if (!target) warnings.push(`dependency ${dep.rawId} not found in the ticket directory`);
    else if (target.status.toLowerCase() !== 'done' && namesAContract(target.title)) {
      blocking.push(`dependency ${dep.rawId} is ${target.status || 'not Done'} and names a contract/decision: ${target.title}`);
      blockingContracts.push(target.id || dep.rawId);
    }
  }

  const gate = detectGate(ticket, opts.gateOverride ?? null);
  if (gate) {
    for (const name of ['Boundary', 'Precision']) {
      const count = sectionWords(ticket, name);
      if (count === null) reasons.push(`input-rejecting ${gate.source} ('${gate.match}') lacks ## ${name}`);
      else if (count >= SECTION_WORD_LIMIT) reasons.push(`## ${name} has ${count} words; limit is under ${SECTION_WORD_LIMIT} words`);
    }
  } else {
    const hinted = ticket.labels.filter((l) => !l.includes(':') && INPUT_REJECTING_LABEL.test(l));
    if (hinted.length) hints.push(`label ${hinted.join(', ')} suggests input rejection; title does not, so not required`);
  }

  if (!hasSize) reasons.push("no size projection line ('Size projection: <lines> against <ceiling>')");
  const sizeWarning = formatReviewSizeWarning(reviewSize);
  if (sizeWarning) warnings.push(sizeWarning);

  const cutoff = opts.cutoff || READINESS_CUTOFF;
  const created = DATE_RE.exec(ticket.created);
  if ((!created || created[0] < cutoff) && !(READINESS_LINE.test(ticket.body) || Boolean(ticket.readiness?.checkedAt))) {
    reasons.push(`authored before ${cutoff} (${created ? `created ${created[0]}` : 'no created_date'}) with no 'Readiness pass:' record`);
  }

  if (opts.anchorExists && opts.requireAnchors !== 'off') {
    const messages = anchorFindings(ticket, opts.anchorExists);
    (opts.requireAnchors === 'error' ? reasons : warnings).push(...messages);
  }

  if (ticket.kind === 'slice' && !anchorExempt(ticket)) {
    if (ticket.acs.length === 0) {
      warnings.push('Slice task has no acceptance criteria; add at least one verifiable AC.');
    }
    if (opts.requireAnchors !== 'off') {
      const { focused, full } = classifyValidationCommands(String(ticket.sections?.validation || ''));
      if (full && !focused) {
        warnings.push(`Validation lists only a full-suite command ('${full}'); add a focused check for fast iteration.`);
      }
    }
  }

  if (ticket.acs.length > MAX_ACS) warnings.push(`${ticket.acs.length} ACs exceed ${MAX_ACS}`);
  ticket.acs.forEach((ac, idx) => {
    const count = countWords(ac);
    if (count > MAX_AC_WORDS) warnings.push(`AC #${idx + 1} has ${count} words, over ${MAX_AC_WORDS} words`);
    const rat = RATIONALE.exec(ac);
    if (rat) warnings.push(`AC #${idx + 1} carries rationale ('${rat[0]}'); move it to the description`);
  });

  const legacyWarning = formatLegacyFieldsDeprecationWarning(ticket.legacyFields);
  if (legacyWarning) warnings.push(legacyWarning);

  const allowedBlockedDraft = opts.allowBlockedDrafts && ticket.status.trim().toLowerCase() === 'draft' &&
    blocking.length > 0 && blocking.length === openExplicitContracts && reasons.length === 0;
  return {
    id: ticket.id, verdict: blocking.length ? 'blocked' : (reasons.length ? 'needs-pass' : 'ready'),
    gate: Boolean(gate), reasons: [...blocking, ...reasons], warnings, hints,
    ...(allowedBlockedDraft ? { allowedBlockedDraft: true as const } : {}),
    blockingContracts: [...new Set(blockingContracts)], sizeProjection, ceiling,
  };
}

const normalizeAcText = (ac: unknown) => String(ac || '').replace(/^#\d+\s*/, '').trim().split(/\s+/).filter(Boolean).join(' ').toLowerCase();
function proseWordCounts(body: unknown) {
  const counts = new Map<string, number>();
  for (const w of String(body || '').replace(AC_BLOCK, '').trim().split(/\s+/)) {
    if (/\w/.test(w)) { const k = w.toLowerCase(); counts.set(k, (counts.get(k) || 0) + 1); }
  }
  return counts;
}

export function classifyTaskChange(beforeRaw: unknown, afterRaw: unknown) {
  const before = parseTicketInput(beforeRaw), after = parseTicketInput(afterRaw);
  if (before.error) return { ok: false, kind: 'scope_change' as const, violations: [`malformed before: ${before.error}`] };
  if (after.error) return { ok: false, kind: 'scope_change' as const, violations: [`malformed after: ${after.error}`] };

  const violations = [];
  const oldAcs = before.acs.map(normalizeAcText), newAcs = after.acs.map(normalizeAcText);
  const newSet = new Set(newAcs), oldSet = new Set(oldAcs);
  const removedAcs = oldAcs.filter((a) => !newSet.has(a)), addedAcs = newAcs.filter((a) => !oldSet.has(a));
  if (newAcs.length > oldAcs.length && !removedAcs.length) violations.push(`${Math.max(addedAcs.length, newAcs.length - oldAcs.length)} acceptance criterion/criteria added`);
  else if (newAcs.length < oldAcs.length && !addedAcs.length) violations.push(`${Math.max(removedAcs.length, oldAcs.length - newAcs.length)} acceptance criterion/criteria removed`);
  else if (removedAcs.length || addedAcs.length) violations.push(`${Math.max(removedAcs.length, addedAcs.length)} acceptance criterion/criteria reworded`);

  if (before.title.trim() !== after.title.trim()) violations.push('the title changed; it names the deliverable the ACs are written against');
  if (before.id !== after.id) violations.push('id changed');
  const depSig = (t: ReadinessTicket) => t.typedDeps.map((d) => `${d.id}:${d.kind}`).join('|');
  if (depSig(before) !== depSig(after)) violations.push('dependencies changed');

  const beforeProse = proseWordCounts(before.body), afterProse = proseWordCounts(after.body);
  const lostWords = [];
  let lostTotal = 0;
  for (const [word, count] of beforeProse.entries()) {
    const diff = count - (afterProse.get(word) || 0);
    if (diff > 0) { lostWords.push(word); lostTotal += diff; }
  }
  if (lostTotal > 0) violations.push(`${lostTotal} description word(s) removed (${lostWords.sort().slice(0, 5).join(', ')})`);

  return { ok: violations.length === 0, kind: (violations.length === 0 ? 'additive' : 'scope_change') as 'additive' | 'scope_change', violations };
}

export function isDirtyWorktree(worktree: ReadinessWorktree | null | undefined): boolean {
  return Boolean(worktree && (worktree.dirty || Number(worktree.dirtyCount || 0) > 0));
}

export function hasWorktreeHeadway(worktree: ReadinessWorktree | null | undefined): boolean {
  return Boolean(worktree && (isDirtyWorktree(worktree) || Number(worktree.aheadCount || 0) > 0));
}

/** Identifies owning worktrees with uncommitted changes or unmerged commits without session coupling. */
export function evaluateWorktreeCollisions<TWorktree extends ReadinessWorktree>(
  worktrees: readonly TWorktree[] = [],
): WorktreeCollisionResult<TWorktree> {
  const collidingWorktrees = worktrees.filter((w) => isOwningWorktree(w) && hasWorktreeHeadway(w));
  return { hasCollision: collidingWorktrees.length > 0, collidingWorktrees };
}
