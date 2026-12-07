// Pure domain traceability validator, derived status ladder, and index renderer.
import { parseFrontmatter } from '../domain/frontmatter.mjs';
import type { FrontmatterData } from '../domain/frontmatter.mjs';
import { formatLegacyFieldsDeprecationWarning, type LegacyTraceabilityField } from '../domain/capability-map.js';
import { DEFAULT_DOCS_SOURCE_ID, parseDocAnchor, type DocsSourceDecl } from '../domain/docs-sources.js';
import { computeWavePlan } from '../tasks/graph.js';
import type { GraphTask, WavePlan } from '../tasks/graph.js';
import { DOC_KINDS, AREALESS_KINDS, DEFAULT_ID_PREFIXES, DEFAULT_REQUIRED_HEADINGS } from './templates.js';
import type { DocKind } from './templates.js';

type TraceabilityAxis = 'area' | 'vertical' | 'slice' | 'journey' | 'release' | 'horizon' | 'kind';
type AxisValue = string | readonly unknown[];

type TraceabilityTask = GraphTask & Partial<Record<TraceabilityAxis, AxisValue>> & {
  parent?: string;
  docs?: readonly string[];
  filePath?: string;
  guide?: { f?: string };
  evidence?: readonly { target: unknown }[];
  extra?: Record<string, unknown>;
};

interface DocParseOptions {
  ticketIdPrefix?: string;
  idPrefixes?: Partial<Record<DocKind, string>>;
  adrsDir?: string;
}

type ParsedDoc = ReturnType<typeof parseDocMarkdown>;

interface RawDoc {
  sections?: undefined;
  rawText?: string;
  content?: string;
  relPath?: string;
  filePath?: string;
}

interface TraceabilityManifest {
  project?: string;
  tickets?: { idPrefix?: string; sliceKindRequiresSlice?: boolean };
  docs?: {
    idPrefixes?: Partial<Record<DocKind, string>>;
    requiredHeadings?: Partial<Record<DocKind, readonly string[]>>;
    arealessKinds?: readonly string[];
    minWhyLength?: number;
  };
  idPrefixes?: Partial<Record<DocKind, string>>;
  requiredHeadings?: Partial<Record<DocKind, readonly string[]>>;
  vocabularies?: { slicelessKinds?: readonly string[]; verticals?: readonly string[]; release?: { shape?: string } };
  paths?: { docs?: string; tasks?: string };
  layout?: { verticals?: string; adrs?: string };
  docsSources?: readonly DocsSourceDecl[];
}

export type ExternalDocResolver = (
  raw: string,
) => { ok: true } | { ok: false; reason: 'optional_source_unavailable' | 'source_unavailable' | 'not_found' };

export interface TestIndex {
  files?: ReadonlySet<string> | readonly string[];
  functions?: ReadonlySet<string> | readonly string[];
  commands?: ReadonlySet<string> | readonly string[];
  caseInsensitivePrefixes?: ReadonlySet<string> | readonly string[];
  docFiles?: ReadonlySet<string> | readonly string[];
  unenforcedFiles?: ReadonlySet<string> | readonly string[];
  unenforcedFunctions?: ReadonlySet<string> | readonly string[];
}

export type JourneyExecutionStatus = 'Walkable' | 'Unenforced' | 'Missing test';
export interface JourneyScopeProgress {
  done: number;
  total: number;
  label: string;
}

interface TraceabilityInput {
  docs?: readonly (ParsedDoc | RawDoc)[];
  tasks?: readonly TraceabilityTask[];
  manifest?: TraceabilityManifest;
  wavePlan?: Pick<WavePlan, 'waveById'> | null;
  testIndex?: TestIndex | null;
  resolveExternalDoc?: ExternalDocResolver | null;
}

export interface TraceabilityFinding {
  rule: string;
  file: string;
  id: string;
  message: string;
}

interface TraceabilityDerived {
  slices: Record<string, ReturnType<typeof deriveSliceStatus>>;
  journeys: Record<string, ReturnType<typeof deriveJourneyStatus>>;
  journeyExecution: Record<string, JourneyExecutionStatus>;
  journeyScope: Record<string, JourneyScopeProgress>;
  verticals: Record<string, string>;
}

interface TraceabilityIndexInput extends Pick<TraceabilityInput, 'docs' | 'tasks' | 'manifest'> {
  derived?: TraceabilityDerived | null;
  findings?: readonly TraceabilityFinding[] | null;
}

const normPath = (p: unknown) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
const escRe = (s: unknown) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const bounded = (p: string) => `${/^\w/.test(p) ? '\\b' : '(?<![A-Za-z0-9_])'}${escRe(p)}`;
const uniq = <T,>(arr: readonly T[]) => [...new Set(arr.filter(Boolean))];
const toSet = (v?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> => (v instanceof Set ? v : new Set(Array.isArray(v) ? v : []));
const isDone = (t: Pick<GraphTask, 'status'> | null | undefined) => String(t?.status || '').toLowerCase() === 'done';
const isAcceptedAdr = (d: Pick<ParsedDoc, 'kind' | 'status'>) => d.kind === 'adr' && String(d.status || '').toLowerCase() === 'accepted';
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const matchIds = (text: unknown, re: RegExp) => uniq([...String(text || '').matchAll(re)].map((m) => m[0]));
const ticketReFor = (prefix: string) => new RegExp(`${bounded(prefix)}-\\d+(?:\\.\\d+)*\\b`, 'g');
const slugReFor = (prefix: string) => new RegExp(`${bounded(prefix)}[a-z0-9-]+\\b`, 'g');

function slugOfPath(filePath: unknown) {
  const parts = normPath(filePath).split('/').filter(Boolean);
  if (!parts.length) return '';
  const base = parts[parts.length - 1];
  return /^(?:readme|spec)\.md$/i.test(base) && parts.length > 1 ? parts[parts.length - 2] : base.replace(/\.md$/i, '');
}

function extractSections(body: unknown) {
  const headings: string[] = [];
  const sections: Record<string, string[]> = {};
  let cur: string | null = null;
  let fence: string | null = null;
  let title = '', statusLine = -1;
  for (const [index, line] of String(body || '').replace(/\r\n?/g, '\n').split('\n').entries()) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = null;
      if (cur) sections[cur].push(line);
      continue;
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      if (cur) sections[cur].push(line);
      continue;
    }
    if (!title) { const tm = line.match(/^#\s+(.+?)\s*$/); if (tm) { title = tm[1].trim(); continue; } }
    const hm = line.match(/^##\s+(.+?)\s*$/);
    if (hm) { cur = hm[1].trim(); headings.push(cur); sections[cur] ||= []; continue; }
    if (cur === 'Status' && statusLine === -1 && line.trim()) statusLine = index;
    if (cur) sections[cur].push(line);
  }
  return { title, headings, statusLine, sections: Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, v.join('\n').trim()])) };
}

export function replaceDerivedStatus(raw: string, previous: string, next: string) {
  const { body } = parseFrontmatter(raw, { requireFrontmatter: false });
  const { statusLine, sections } = extractSections(body);
  if (statusLine < 0 || !sections.Status?.startsWith(previous)) return raw;
  const lines = raw.split(/(\r\n|\r|\n)/);
  const bodyOffset = (lines.length + 1) / 2 - body.split('\n').length;
  const lineIndex = 2 * (bodyOffset + statusLine);
  const line = lines[lineIndex];
  const trimmed = line.trimStart();
  lines[lineIndex] = line.slice(0, line.length - trimmed.length) + next + trimmed.slice(previous.length);
  return lines.join('');
}

export function parseDocMarkdown(rawText: unknown, relPath = '', opts: DocParseOptions = {}) {
  const filePath = normPath(relPath);
  let data: FrontmatterData = {};
  let body = String(rawText ?? '');
  let frontmatterError: string | null = null;
  const hasFrontmatter = /^---\s*(?:\r?\n|$)/.test(body);
  try { ({ data, body } = parseFrontmatter(body, { requireFrontmatter: false })); } catch (err) { frontmatterError = (err as Error).message; }
  const tPrefix = opts.ticketIdPrefix || 'TASK', prefixes = { ...DEFAULT_ID_PREFIXES, ...(opts.idPrefixes || {}) };
  let id = str(data.id), kind = str(data.kind);
  if (!id && !kind && filePath.split('/').includes(opts.adrsDir || 'adrs')) {
    const m = slugOfPath(filePath).match(new RegExp(`^(${escRe(prefixes.adr)}\\d+)`));
    if (m) { id = m[1]; kind = 'adr'; }
  }
  const { title, headings, sections } = extractSections(body);
  const related = Array.isArray(data.related) ? data.related.map(String) : (str(data.related) ? [str(data.related)] : []);
  return {
    id, kind, status: str(data.status), area: str(data.area), vertical: str(data.vertical), journey: str(data.journey),
    release: str(data.release), source: str(data.source), resolver: str(data.resolver),
    signalTest: str(data.signal_test ?? data.signalTest), related, filePath, title: title || id, body, headings, sections,
    owningTickets: matchIds(sections['Owning Tickets'], ticketReFor(tPrefix)),
    slices: matchIds(sections.Slices, slugReFor(prefixes.slice)),
    journeys: matchIds(sections.Journeys, slugReFor(prefixes.journey)),
    statusText: sections.Status || '', evidenceText: sections.Evidence || '', whyText: sections.Why || '',
    hasFrontmatter, frontmatterError,
  };
}

const normTestIndex = (idx: TestIndex | null) => (idx ? {
  files: new Set([...toSet(idx.files)].map(normPath)), functions: toSet(idx.functions),
  commands: toSet(idx.commands), caseInsensitivePrefixes: toSet(idx.caseInsensitivePrefixes), docFiles: new Set([...toSet(idx.docFiles)].map(normPath)),
  unenforcedFiles: new Set([...toSet(idx.unenforcedFiles)].map(normPath)), unenforcedFunctions: toSet(idx.unenforcedFunctions),
} : null);
const commandKey = (idx: NonNullable<ReturnType<typeof normTestIndex>>, t: string) => {
  const split = t.indexOf(':');
  return split > 0 && idx.caseInsensitivePrefixes.has(t.slice(0, split)) ? `${t.slice(0, split)}:${t.slice(split + 1).toLowerCase()}` : t;
};
const resolvesToProof = (idx: ReturnType<typeof normTestIndex>, t: string) => Boolean(idx && t && (idx.functions.has(t) || idx.files.has(normPath(t)) || idx.commands.has(commandKey(idx, t))));
const isUnenforcedProof = (idx: ReturnType<typeof normTestIndex>, t: string) => {
  if (!idx || !t || idx.commands.has(commandKey(idx, t))) return false;
  const norm = normPath(t);
  if (idx.files.has(norm)) return idx.unenforcedFiles.has(norm);
  if (idx.functions.has(t)) return idx.unenforcedFunctions.has(t);
  return false;
};

export function resolvesInTestIndex(testIndex: TestIndex | null, target: string) {
  return resolvesToProof(normTestIndex(testIndex), str(target));
}

function taskAxisValues(task: TraceabilityTask, field: TraceabilityAxis, axis: TraceabilityAxis) {
  const out = [];
  const value = task?.[field] ?? task?.extra?.[field];
  if (typeof value === 'string' && value.trim()) out.push(value.trim());
  else if (Array.isArray(value)) for (const v of value as unknown[]) if (String(v).trim()) out.push(String(v).trim());
  for (const lbl of task?.labels || []) if (typeof lbl === 'string' && lbl.startsWith(`${axis}:`)) out.push(lbl.slice(axis.length + 1).trim());
  return uniq(out);
}

function taskEvidenceTargets(task: Pick<TraceabilityTask, 'evidence' | 'labels'>) {
  const out = [];
  for (const ev of task?.evidence || []) if (str(ev?.target)) out.push(str(ev.target));
  for (const lbl of task?.labels || []) { const m = typeof lbl === 'string' ? lbl.match(/^evidence:[a-z]+@(.+)$/) : null; if (m?.[1]?.trim()) out.push(m[1].trim()); }
  return uniq(out);
}

export function deriveSliceStatus(owners: readonly Pick<TraceabilityTask, 'evidence' | 'labels' | 'status'>[], testIndex: TestIndex | null = null) {
  if (!owners?.length) return 'Not yet demonstrable';
  const done = owners.filter(isDone).length;
  if (done === 0) return 'Not yet demonstrable';
  if (done < owners.length) return 'Partially demonstrable';
  const idx = normTestIndex(testIndex);
  return owners.every((t) => {
    const targets = taskEvidenceTargets(t);
    return targets.length > 0 && (!idx || targets.some((target) => resolvesToProof(idx, target)));
  }) ? 'Demonstrable' : 'Built but unproven';
}

export function deriveJourneyExecutionStatus(signalTest = '', testIndex: TestIndex | null = null): JourneyExecutionStatus {
  const target = str(signalTest);
  if (!target) return 'Missing test';
  const idx = normTestIndex(testIndex);
  if (!idx) return 'Walkable';
  if (!resolvesToProof(idx, target)) return 'Missing test';
  return isUnenforcedProof(idx, target) ? 'Unenforced' : 'Walkable';
}

export function deriveJourneyScopeProgress(tasks: readonly Pick<GraphTask, 'status'>[] = []): JourneyScopeProgress {
  const total = tasks.length;
  const done = tasks.filter(isDone).length;
  return { done, total, label: `${done} of ${total} tasks done` };
}

export function deriveJourneyStatus(sliceStatuses: readonly ReturnType<typeof deriveSliceStatus>[], signalTest = '', testIndex: TestIndex | null = null) {
  const idx = normTestIndex(testIndex);
  if (signalTest && idx && isUnenforcedProof(idx, signalTest)) return 'Unenforced';
  if (!sliceStatuses?.length) return 'Not yet walkable';
  const demonstrable = sliceStatuses.filter((s) => s === 'Demonstrable').length;
  const landed = sliceStatuses.filter((s) => s === 'Demonstrable' || s === 'Built but unproven').length;
  const partial = sliceStatuses.filter((s) => s === 'Partially demonstrable').length;
  if (landed === 0 && partial === 0) return 'Not yet walkable';
  if (landed < sliceStatuses.length) return 'Partially walkable';
  if (demonstrable < sliceStatuses.length) return 'Built but unproven';
  return (signalTest && idx && !resolvesToProof(idx, signalTest)) ? 'Built but unproven' : 'Walkable';
}

export const deriveVerticalStatus = (journeyStatuses: readonly ReturnType<typeof deriveJourneyStatus>[] = []) =>
  `${journeyStatuses.filter((s) => s === 'Walkable').length} of ${journeyStatuses.length} journeys walkable`;

export function validateTraceability({ docs = [], tasks = [], manifest = {}, wavePlan = null, testIndex = null, resolveExternalDoc = null }: TraceabilityInput = {}) {
  const tPrefix = manifest?.tickets?.idPrefix || 'TASK';
  const prefixes = { ...DEFAULT_ID_PREFIXES, ...(manifest?.docs?.idPrefixes || manifest?.idPrefixes || {}) };
  const reqHeadings = { ...DEFAULT_REQUIRED_HEADINGS, ...(manifest?.docs?.requiredHeadings || manifest?.requiredHeadings || {}) };
  const arealess = new Set(manifest?.docs?.arealessKinds || AREALESS_KINDS);
  const sliceless = new Set(manifest?.vocabularies?.slicelessKinds || ['spike', 'chore', 'parent']);
  const sliceKindRequiresSlice = manifest?.tickets?.sliceKindRequiresSlice !== false;
  const vocabVerticals = new Set(manifest?.vocabularies?.verticals || []);
  const docsRoot = normPath(manifest?.paths?.docs || 'docs'), tasksRoot = normPath(manifest?.paths?.tasks || '.waveboard/tasks');
  const layout = { verticals: 'verticals', adrs: 'adrs', ...(manifest?.layout || {}) };
  const minWhyLen = manifest?.docs?.minWhyLength ?? 80, idx = normTestIndex(testIndex), plan = wavePlan || computeWavePlan(tasks);

  const parsedDocs = docs.map((d) => (d?.sections ? d : parseDocMarkdown(d?.rawText ?? d?.content ?? '', d?.relPath ?? d?.filePath ?? '', { ticketIdPrefix: tPrefix, idPrefixes: prefixes, adrsDir: layout.adrs })));
  const findings: TraceabilityFinding[] = [];
  const warnings: TraceabilityFinding[] = [];
  const fail = (rule: string, file: string, id: string, message: string) => findings.push({ rule, file: normPath(file), id: id || '', message });
  const docById = new Map<string, ParsedDoc>(), knownDocPaths = new Set([...(idx?.docFiles || []), ...(idx?.files || [])]);
  for (const d of parsedDocs) {
    if (d.filePath) knownDocPaths.add(d.filePath);
    if (!d.id) fail('doc-frontmatter-complete', d.filePath, '', d.frontmatterError || 'Frontmatter requires id, kind, and status');
    else if (docById.has(d.id)) fail('doc-id-unique', d.filePath, d.id, `Duplicate doc id "${d.id}"`);
    else docById.set(d.id, d);
  }
  const sortedDocs = [...docById.values()].sort((a, b) => cmp(a.id, b.id));
  const declaredAreas = new Set(sortedDocs.filter((d) => d.kind === 'charter' && d.area).map((d) => d.area));

  for (const d of sortedDocs) {
    if (isAcceptedAdr(d)) continue;
    if (d.frontmatterError || !d.kind || !d.status || !DOC_KINDS.includes(d.kind as DocKind)) {
      fail('doc-frontmatter-complete', d.filePath, d.id, d.frontmatterError || `Incomplete or invalid frontmatter for "${d.id}"`);
      continue;
    }
    const kind = d.kind as DocKind;
    const prefix = prefixes[kind], slug = slugOfPath(d.filePath);
    if (prefix && !d.id.startsWith(prefix)) fail('doc-id-prefix', d.filePath, d.id, `Kind "${d.kind}" requires id prefix "${prefix}"`);
    if (slug && prefix && d.id.startsWith(prefix) && slug !== d.id && slug !== d.id.slice(prefix.length) && !(d.kind === 'adr' && slug.startsWith(`${d.id}-`))) {
      fail('doc-id-matches-path', d.filePath, d.id, `Doc id "${d.id}" does not match path slug "${slug}"`);
    }
    if (!arealess.has(d.kind) && (!d.area || !declaredAreas.has(d.area))) fail('doc-area-declared', d.filePath, d.id, `Area "${d.area || '(none)'}" has no charter`);
    for (const rel of d.related) if (!docById.has(rel)) fail('doc-related-resolves', d.filePath, d.id, `Related doc "${rel}" does not exist`);
    for (const h of reqHeadings[kind] || []) if (!d.headings.includes(h)) fail('doc-required-headings', d.filePath, d.id, `Missing required heading "## ${h}"`);
    if (d.kind === 'contract' && !d.source) fail('doc-source-present', d.filePath, d.id, 'Contract requires frontmatter source provenance');
  }

  const taskById = new Map(tasks.map((t) => [t.id, t])), sortedTasks = [...tasks].sort((a, b) => cmp(a.id, b.id));
  const ticketIdRe = new RegExp(`^${escRe(tPrefix)}-\\d+(?:\\.\\d+)*$`), ticketRe = ticketReFor(tPrefix);
  const sliceRe = slugReFor(prefixes.slice), journeyRe = slugReFor(prefixes.journey);
  const claimedBySlice = new Map<string, TraceabilityTask[]>();
  const claimedByJourney = new Map<string, TraceabilityTask[]>();
  const taskSlicesMap = new Map<string, string[]>();
  const taskJourneysMap = new Map<string, string[]>();

  for (const t of sortedTasks) {
    const file = normPath(t.filePath || t.guide?.f || `${tasksRoot}/${t.id}.md`);
    if (!ticketIdRe.test(t.id)) fail('ticket-id-prefix', file, t.id, `Ticket id "${t.id}" must match "${tPrefix}-<digits>"`);
    const areas = taskAxisValues(t, 'area', 'area');
    if (areas.length !== 1) fail('ticket-area-single', file, t.id, `Expected 1 area, found ${areas.length}`);
    else if (!declaredAreas.has(areas[0])) fail('ticket-area-declared', file, t.id, `Area "${areas[0]}" has no charter`);
    const verticals = taskAxisValues(t, 'vertical', 'vertical');
    if (verticals.length !== 1) fail('ticket-vertical-single', file, t.id, `Expected 1 vertical, found ${verticals.length}`);

    const slices = taskAxisValues(t, 'slice', 'slice').map((s) => (s.startsWith(prefixes.slice) ? s : `${prefixes.slice}${s}`));
    const directJourneys = taskAxisValues(t, 'journey', 'journey').map((j) => (j.startsWith(prefixes.journey) ? j : `${prefixes.journey}${j}`));
    const legacyFields: LegacyTraceabilityField[] = [
      ...(verticals.length > 0 ? ['vertical' as const] : []),
      ...(directJourneys.length > 0 ? ['journey' as const] : []),
      ...(slices.length > 0 ? ['slice' as const] : []),
    ];
    const legacyWarning = formatLegacyFieldsDeprecationWarning(legacyFields);
    if (legacyWarning) warnings.push({ rule: 'ticket-legacy-axes-deprecated', file, id: t.id, message: legacyWarning });
    taskSlicesMap.set(t.id, slices);
    taskJourneysMap.set(t.id, directJourneys);
    for (const sid of slices) (claimedBySlice.get(sid) || (claimedBySlice.set(sid, []), claimedBySlice.get(sid)!)).push(t);
    for (const jid of directJourneys) (claimedByJourney.get(jid) || (claimedByJourney.set(jid, []), claimedByJourney.get(jid)!)).push(t);
    const servedVerticals = new Set(slices.map((sid) => docById.get(sid)?.vertical).filter(Boolean));
    if (verticals.length === 1 && servedVerticals.size > 0 && !servedVerticals.has(verticals[0])) {
      fail('ticket-vertical-matches-slice', file, t.id, `Vertical "${verticals[0]}" does not match slice verticals: ${[...servedVerticals].join(', ')}`);
    }
    const releases = taskAxisValues(t, 'release', 'release'), horizons = taskAxisValues(t, 'horizon', 'horizon');
    if (releases.length > 0 && horizons.length === 0) fail('ticket-horizon-present', file, t.id, 'Ticket with release requires horizon');
    if (horizons.includes('now') && !isDone(t) && plan.waveById[t.id] !== 1) {
      fail('ticket-horizon-now-startable', file, t.id, `horizon:now requires Wave 1 (computed wave ${plan.waveById[t.id] ?? 'unknown'})`);
    }
    if (idx) for (const target of taskEvidenceTargets(t)) if (!resolvesToProof(idx, target)) fail('ticket-evidence-target-resolves', file, t.id, `Evidence target "${target}" not found in test index`);
    for (const docPath of t.docs || []) {
      let parsed: ReturnType<typeof parseDocAnchor> | null = null;
      try {
        parsed = parseDocAnchor(docPath);
      } catch {
        parsed = null;
      }
      if (parsed && parsed.sourceId !== DEFAULT_DOCS_SOURCE_ID) {
        if (resolveExternalDoc) {
          const ext = resolveExternalDoc(docPath);
          if (ext.ok || ext.reason === 'optional_source_unavailable') continue;
          fail('ticket-documentation-exists', file, t.id, `Documentation path "${docPath}" does not exist (${ext.reason})`);
          continue;
        }
        const decl = manifest?.docsSources?.find((source) => source.id === parsed.sourceId);
        if (decl?.required === false) continue;
        fail('ticket-documentation-exists', file, t.id, `Documentation path "${docPath}" does not exist`);
        continue;
      }
      if (!knownDocPaths.has(normPath(docPath.split('#')[0]))) {
        fail('ticket-documentation-exists', file, t.id, `Documentation path "${docPath}" does not exist`);
      }
    }
    for (const depId of uniq((t.typedDeps?.length ? t.typedDeps : (t.deps || [])).map((d) => (typeof d === 'string' ? d : d?.id)))) {
      if (!taskById.has(depId)) fail('ticket-dependencies-resolve', file, t.id, `Dependency "${depId}" does not exist`);
    }
    if (t.parent && !taskById.has(t.parent)) fail('ticket-parent-resolves', file, t.id, `Parent "${t.parent}" does not exist`);
    const kind = taskAxisValues(t, 'kind', 'kind')[0] || '';
    if (!slices.length && !directJourneys.length && !sliceless.has(kind) && (releases.length > 0 || (sliceKindRequiresSlice && kind === 'slice'))) fail('ticket-slice-present', file, t.id, 'Non-exempt ticket must reference a slice or journey');
    for (const sid of slices) {
      const sDoc = docById.get(sid);
      if (!sDoc || sDoc.kind !== 'slice') fail('ticket-slice-resolves', file, t.id, `Slice "${sid}" does not exist`);
      else if (!matchIds(sDoc.sections['Owning Tickets'], ticketRe).includes(t.id)) fail('slice-citation-bidirectional', file, t.id, `"${t.id}" claims "${sid}" without back-link under Owning Tickets`);
    }
    for (const jid of directJourneys) {
      const jDoc = docById.get(jid);
      if (!jDoc || jDoc.kind !== 'journey') fail('ticket-journey-resolves', file, t.id, `Journey "${jid}" does not exist`);
    }
  }

  const citeRe = new RegExp([/\[[^\]]+\]\([^)]+\)/.source, `${bounded(tPrefix)}-\\d`, `(?:${Object.values(prefixes).map(bounded).join('|')})`, /`[^`]*[/_][^`]*`/.source, /`[^`]+\.[a-z0-9]+`/.source, /`Test[A-Za-z0-9_]+`/.source].join('|'));
  const derivedSlices: TraceabilityDerived['slices'] = {};
  const derivedJourneys: TraceabilityDerived['journeys'] = {};
  const derivedJourneyExecution: TraceabilityDerived['journeyExecution'] = {};
  const derivedJourneyScope: TraceabilityDerived['journeyScope'] = {};
  const derivedVerticals: TraceabilityDerived['verticals'] = {};
  const releaseShapeStr = manifest?.vocabularies?.release?.shape;
  const releaseShape = releaseShapeStr ? (() => { try { return new RegExp(releaseShapeStr); } catch { return null; } })() : null;
  const sliceDocs = sortedDocs.filter((d) => d.kind === 'slice'), journeyDocs = sortedDocs.filter((d) => d.kind === 'journey'), verticalDocs = sortedDocs.filter((d) => d.kind === 'vertical');

  for (const s of sliceDocs) {
    const expected = deriveSliceStatus(claimedBySlice.get(s.id) || [], idx);
    derivedSlices[s.id] = expected;
    if (!s.statusText.startsWith(expected)) fail('slice-status-derived', s.filePath, s.id, `Status must start with "${expected}"`);
    if (!/^[ \t]*-[ \t]+\S/m.test(s.evidenceText) || !citeRe.test(s.evidenceText)) fail('slice-evidence-cites-a-proof', s.filePath, s.id, 'Evidence section must cite a test, harness, ticket, or doc proof');
    if (s.whyText.length < minWhyLen) fail('slice-why-states-an-outcome', s.filePath, s.id, `Why section must state an outcome (>= ${minWhyLen} chars)`);
    if (!s.vertical || (vocabVerticals.size > 0 && !vocabVerticals.has(s.vertical))) fail('slice-vertical-declared', s.filePath, s.id, `Slice vertical "${s.vertical || '(none)'}" is not declared`);
    if (!s.journey) fail('slice-journey-declared', s.filePath, s.id, 'Slice must declare a journey');
    else {
      const jDoc = docById.get(s.journey);
      if (!jDoc || jDoc.kind !== 'journey') fail('slice-journey-resolves', s.filePath, s.id, `Journey "${s.journey}" does not exist`);
      else if (!matchIds(jDoc.sections.Slices, sliceRe).includes(s.id)) fail('journey-citation-bidirectional', s.filePath, s.id, `"${s.id}" claims "${s.journey}" without back-link under Slices`);
    }
    for (const tid of matchIds(s.sections['Owning Tickets'], ticketRe)) {
      if (!taskById.has(tid)) fail('slice-owning-tickets-exist', s.filePath, s.id, `Owning ticket "${tid}" does not exist`);
      else if (!(taskSlicesMap.get(tid) || []).includes(s.id)) fail('slice-citation-bidirectional', s.filePath, s.id, `"${s.id}" lists "${tid}" but "${tid}" does not claim "${s.id}"`);
    }
  }

  for (const j of journeyDocs) {
    const ownedSlices = sliceDocs.filter((s) => s.journey === j.id);
    const expected = deriveJourneyStatus(ownedSlices.map((s) => derivedSlices[s.id]), j.signalTest, idx);
    derivedJourneys[j.id] = expected;
    derivedJourneyExecution[j.id] = deriveJourneyExecutionStatus(j.signalTest, idx);
    const scopeTasks = new Map<string, TraceabilityTask>();
    for (const s of ownedSlices) for (const t of claimedBySlice.get(s.id) || []) scopeTasks.set(t.id, t);
    for (const t of claimedByJourney.get(j.id) || []) scopeTasks.set(t.id, t);
    derivedJourneyScope[j.id] = deriveJourneyScopeProgress([...scopeTasks.values()]);
    if (!j.vertical || (vocabVerticals.size > 0 && !vocabVerticals.has(j.vertical))) fail('journey-vertical-declared', j.filePath, j.id, `Journey vertical "${j.vertical || '(none)'}" is not declared`);
    if (j.release && releaseShape && !releaseShape.test(j.release)) fail('journey-release-valid', j.filePath, j.id, `Journey release "${j.release}" does not match "${releaseShapeStr}"`);
    const listed = matchIds(j.sections.Slices, sliceRe);
    if (!listed.length && !(claimedByJourney.get(j.id)?.length)) fail('journey-owns-a-slice', j.filePath, j.id, 'Journey must list at least one slice');
    for (const sid of listed) {
      const sDoc = docById.get(sid);
      if (!sDoc || sDoc.kind !== 'slice') fail('journey-slices-exist', j.filePath, j.id, `Slice "${sid}" does not exist`);
      else if (sDoc.journey !== j.id) fail('journey-citation-bidirectional', j.filePath, j.id, `"${j.id}" lists "${sid}" whose journey is "${sDoc.journey || '(none)'}"`);
    }
    if (j.statusText && !j.statusText.startsWith(expected)) fail('journey-status-derived', j.filePath, j.id, `Status must start with "${expected}"`);
  }

  const seenVerticals = new Set();
  for (const v of verticalDocs) {
    const vJourneys = journeyDocs.filter((j) => j.vertical === v.vertical);
    const expected = deriveVerticalStatus(vJourneys.map((j) => derivedJourneys[j.id]));
    derivedVerticals[v.id] = expected;
    if (!v.vertical || (vocabVerticals.size > 0 && !vocabVerticals.has(v.vertical))) {
      fail('vertical-slug-declared', v.filePath, v.id, `Vertical slug "${v.vertical || '(none)'}" is not declared`);
      continue;
    }
    seenVerticals.add(v.vertical);
    const listed = matchIds(v.sections.Journeys, journeyRe);
    for (const jid of listed) {
      const jDoc = docById.get(jid);
      if (!jDoc || jDoc.kind !== 'journey') fail('vertical-journeys-exist', v.filePath, v.id, `Journey "${jid}" does not exist`);
      else if (jDoc.vertical !== v.vertical) fail('vertical-citation-bidirectional', v.filePath, v.id, `"${v.id}" lists "${jid}" serving vertical "${jDoc.vertical || '(none)'}"`);
    }
    for (const j of vJourneys) if (!listed.includes(j.id)) fail('vertical-citation-bidirectional', v.filePath, v.id, `"${j.id}" serves "${v.vertical}" but is not listed under Journeys`);
    if (!v.statusText.startsWith(expected)) fail('vertical-status-derived', v.filePath, v.id, `Status must start with "${expected}"`);
  }
  for (const slug of vocabVerticals) if (!seenVerticals.has(slug)) fail('vertical-doc-exists', `${docsRoot}/${layout.verticals}`, `${prefixes.vertical}${slug}`, `Vertical "${slug}" has no vertical doc`);

  const byRule: Record<string, number> = {};
  for (const f of findings) byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  const nodes = [
    ...sortedDocs.map((d) => ({ id: d.id, type: 'doc', kind: d.kind, status: d.status, area: d.area, vertical: d.vertical, filePath: d.filePath, ...(derivedSlices[d.id] || derivedJourneys[d.id] || derivedVerticals[d.id] ? { derivedStatus: derivedSlices[d.id] || derivedJourneys[d.id] || derivedVerticals[d.id] } : {}) })),
    ...sortedTasks.map((t) => ({ id: t.id, type: 'ticket', kind: t.kind || '', status: t.status || '', area: t.area || '', vertical: t.vertical || '', slice: t.slice || '', journey: taskAxisValues(t, 'journey', 'journey')[0] || '', horizon: t.horizon || '', wave: plan.waveById[t.id] ?? 0, filePath: normPath(t.filePath || t.guide?.f || `${tasksRoot}/${t.id}.md`) })),
  ];
  const edges = [];
  for (const d of sortedDocs) {
    for (const rel of d.related) edges.push({ from: d.id, to: rel, kind: 'related' });
    if (d.kind === 'slice' && d.journey) edges.push({ from: d.id, to: d.journey, kind: 'serves_journey' });
    if (d.kind === 'journey' && d.vertical) { const vDoc = verticalDocs.find((v) => v.vertical === d.vertical); if (vDoc) edges.push({ from: d.id, to: vDoc.id, kind: 'serves_vertical' }); }
  }
  for (const t of sortedTasks) {
    for (const sid of taskSlicesMap.get(t.id) || []) edges.push({ from: t.id, to: sid, kind: 'delivers_slice' });
    for (const jid of taskJourneysMap.get(t.id) || []) edges.push({ from: t.id, to: jid, kind: 'delivers_journey' });
    for (const d of (t.typedDeps?.length ? t.typedDeps : (t.deps || []))) { const id = typeof d === 'string' ? d : d?.id; if (id) edges.push({ from: t.id, to: id, kind: 'depends_on' }); }
    if (t.parent) edges.push({ from: t.id, to: t.parent, kind: 'parent' });
  }
  return {
    ok: findings.length === 0,
    findings,
    warnings,
    byRule,
    derived: { slices: derivedSlices, journeys: derivedJourneys, journeyExecution: derivedJourneyExecution, journeyScope: derivedJourneyScope, verticals: derivedVerticals },
    graph: { nodes, edges },
  };
}

const mdTable = (headers: readonly string[], rows: readonly string[][]) => [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');

export function renderTraceabilityIndex({ docs = [], tasks = [], manifest = {}, derived = null, findings = null }: TraceabilityIndexInput = {}) {
  const tPrefix = manifest?.tickets?.idPrefix || 'TASK', ticketRe = ticketReFor(tPrefix);
  const checked = (!derived || !findings) ? validateTraceability({ docs, tasks, manifest }) : null;
  const der = derived || checked!.derived, list = findings || checked!.findings;
  const sorted = docs.map((d) => (d?.sections ? d : parseDocMarkdown(d?.rawText ?? d?.content ?? '', d?.relPath ?? d?.filePath ?? '', { ticketIdPrefix: tPrefix }))).filter((d) => d.id).sort((a, b) => cmp(a.id, b.id));
  const vOrder = manifest?.vocabularies?.verticals || [];
  const verticals = sorted.filter((d) => d.kind === 'vertical').sort((a, b) => {
    const ia = vOrder.indexOf(a.vertical), ib = vOrder.indexOf(b.vertical);
    return ia !== -1 && ib !== -1 ? ia - ib : ia !== -1 ? -1 : ib !== -1 ? 1 : cmp(a.id, b.id);
  });
  const journeys = sorted.filter((d) => d.kind === 'journey'), slices = sorted.filter((d) => d.kind === 'slice');
  const areas = uniq(sorted.filter((d) => d.kind === 'charter' && d.area).map((d) => d.area)).sort(cmp);
  const byRule: Record<string, number> = {};
  for (const f of list) byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  return [
    '<!-- generated by waveboard docs sync -->', `# Traceability Index${manifest?.project ? ` — ${manifest.project}` : ''}`, '',
    '## Verticals', '', mdTable(['Vertical', 'ID', 'Journeys', 'Status'], verticals.map((v) => [v.vertical || '-', v.id, journeys.filter((j) => j.vertical === v.vertical).map((j) => j.id).join(', ') || '-', der.verticals[v.id] || v.statusText || '-'])), '',
    '## Journeys', '', mdTable(['Journey', 'Vertical', 'Slices', 'Execution', 'Scope', 'Status'], journeys.map((j) => [j.id, j.vertical || '-', slices.filter((s) => s.journey === j.id).map((s) => s.id).join(', ') || '-', der.journeyExecution?.[j.id] || 'Missing test', der.journeyScope?.[j.id]?.label || '0 of 0 tasks done', der.journeys[j.id] || j.statusText || '-'])), '',
    '## Slices', '', mdTable(['Slice', 'Area', 'Vertical', 'Journey', 'Owning Tickets', 'Status'], slices.map((s) => [s.id, s.area || '-', s.vertical || '-', s.journey || '-', matchIds(s.sections?.['Owning Tickets'], ticketRe).join(', ') || '-', der.slices[s.id] || s.statusText || '-'])), '',
    '## Areas', '', mdTable(['Area', 'Charter', 'Contracts', 'Specs', 'Slices'], areas.map((area) => [area, sorted.find((d) => d.kind === 'charter' && d.area === area)?.id || '-', String(sorted.filter((d) => d.kind === 'contract' && d.area === area).length), String(sorted.filter((d) => d.kind === 'spec' && d.area === area).length), String(slices.filter((d) => d.area === area).length)])), '',
    '## Audit Summary', '', list.length === 0 ? 'Clean (0 findings)' : `${list.length} finding(s):\n\n${mdTable(['Rule', 'Count'], Object.keys(byRule).sort(cmp).map((r) => [r, String(byRule[r])]))}`, '',
  ].join('\n');
}
