import { DEFAULT_DOCS_SOURCE_ID, parseDocAnchor } from './docs-sources.js';
import { isOpenTaskStatus } from './waves.js';

export type CapabilityStatus = 'proven' | 'in_progress' | 'needs_proof';
// Journeys and slices stay the release grouping (Waveboard ADR-0009); only vertical is deprecated.
export const LEGACY_TRACEABILITY_FIELDS = ['vertical'] as const;
export type LegacyTraceabilityField = (typeof LEGACY_TRACEABILITY_FIELDS)[number];

/** Format the non-fatal deprecation warning for the deprecated axes among a ticket's traceability fields. */
export function formatLegacyFieldsDeprecationWarning(fields: readonly string[]): string | null {
  const present = LEGACY_TRACEABILITY_FIELDS.filter((field) => fields.includes(field));
  if (present.length === 0) return null;
  return `Legacy field(s) ${present.join(', ')} are deprecated in favor of capability / spec and targeted for removal in v0.8.0.`;
}

export interface CapabilityDocInput {
  readonly id: string;
  readonly title?: string;
  readonly anchor?: string;
  readonly filePath?: string;
  readonly aliases?: readonly string[];
  readonly hasPassingProof?: boolean;
}

export interface CapabilityTaskAcInput {
  readonly id?: string;
  readonly text?: string;
  readonly done?: boolean;
  readonly test?: string;
}

export type CapabilityTaskEvidenceInput =
  | string
  | { readonly class?: string; readonly target: string; readonly verified?: boolean };

export interface CapabilityTaskInput {
  readonly id: string;
  readonly title?: string;
  readonly status: string;
  readonly capability?: string | readonly string[] | null;
  readonly docs?: readonly string[] | null;
  readonly labels?: readonly string[] | null;
  readonly ac?: readonly CapabilityTaskAcInput[] | null;
  readonly evidence?: readonly CapabilityTaskEvidenceInput[] | null;
  readonly proofVerified?: boolean;
}

export interface CapabilityMapInput {
  readonly capabilities?: readonly CapabilityDocInput[];
  readonly tasks?: readonly CapabilityTaskInput[];
  readonly isProofVerified?: (target: string) => boolean;
}

export interface CapabilityTaskRollup {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly done: boolean;
  readonly active: boolean;
  readonly proven: boolean;
  readonly acTotal: number;
  readonly acDone: number;
  readonly evidenceCount: number;
}

export interface CapabilityAcCoverage {
  readonly total: number;
  readonly done: number;
  readonly verified: number;
  readonly ratio: number;
}

export interface CapabilityCounts {
  readonly total: number;
  readonly done: number;
  readonly active: number;
  readonly open: number;
}

export interface CapabilityEntry {
  readonly id: string;
  readonly title: string;
  readonly anchor?: string;
  readonly filePath?: string;
  readonly status: CapabilityStatus;
  readonly counts: CapabilityCounts;
  readonly acCoverage: CapabilityAcCoverage;
  readonly tasks: readonly CapabilityTaskRollup[];
  readonly unprovenTaskIds: readonly string[];
}

export interface CapabilityMapSummary {
  readonly totalCapabilities: number;
  readonly proven: number;
  readonly in_progress: number;
  readonly needs_proof: number;
  readonly unlinkedTasks: number;
}

export interface CapabilityMap {
  readonly capabilities: readonly CapabilityEntry[];
  readonly unlinkedTasks: readonly CapabilityTaskRollup[];
  readonly summary: CapabilityMapSummary;
}

const ACTIVE_STATUSES = new Set([
  'in progress', 'in_progress', 'in-progress', 'active', 'in review', 'in_review', 'in-review', 'review',
]);
const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const normKey = (value: string): string => value.trim().toLowerCase();

function anchorKeys(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const keys = new Set<string>([normKey(trimmed)]);
  try {
    const parsed = parseDocAnchor(trimmed);
    const suffix = parsed.heading ? `#${parsed.heading}` : '';
    keys.add(normKey(`${parsed.sourceId}:${parsed.relPath}${suffix}`));
    if (parsed.sourceId === DEFAULT_DOCS_SOURCE_ID) keys.add(normKey(`${parsed.relPath}${suffix}`));
  } catch {
    // Ignore malformed anchors so bad task links never crash the rollup.
  }
  return [...keys];
}

function evaluateTaskProof(
  task: CapabilityTaskInput,
  isProofVerified?: (target: string) => boolean,
): { rollup: CapabilityTaskRollup; acVerified: number } {
  const done = !isOpenTaskStatus(task.status);
  const active = !done && ACTIVE_STATUSES.has(normKey(task.status));
  const acs = task.ac ?? [];
  let evidenceCount = 0;
  let hasVerifiedEvidence = false;

  for (const item of task.evidence ?? []) {
    const target = typeof item === 'string' ? item.trim() : String(item?.target ?? '').trim();
    if (!target) continue;
    evidenceCount += 1;
    const explicitFalse = typeof item !== 'string' && item.verified === false;
    if (!explicitFalse && (!isProofVerified || isProofVerified(target))) hasVerifiedEvidence = true;
  }

  let acDone = 0;
  let hasVerifiedAcTest = false;
  let allAcTestsVerified = true;
  for (const ac of acs) {
    if (ac.done) acDone += 1;
    const testTarget = String(ac.test ?? '').trim();
    if (!testTarget) continue;
    if (!isProofVerified || isProofVerified(testTarget)) hasVerifiedAcTest = true;
    else allAcTestsVerified = false;
  }

  const hasVerifiedProof =
    task.proofVerified === false ? false : task.proofVerified === true || hasVerifiedEvidence || hasVerifiedAcTest;
  const proven = done && acDone === acs.length && allAcTestsVerified && hasVerifiedProof;
  const acVerified = acs.reduce((count, ac) => {
    if (!ac.done) return count;
    const testTarget = String(ac.test ?? '').trim();
    if (testTarget) return count + (task.proofVerified !== false && (!isProofVerified || isProofVerified(testTarget)) ? 1 : 0);
    return count + (hasVerifiedProof ? 1 : 0);
  }, 0);

  return {
    rollup: {
      id: task.id,
      title: String(task.title ?? '').trim() || task.id,
      status: task.status,
      done,
      active,
      proven,
      acTotal: acs.length,
      acDone,
      evidenceCount,
    },
    acVerified,
  };
}

function taskReferenceKeys(task: CapabilityTaskInput): string[] {
  const keys = new Set<string>();
  const addRef = (raw: string) => {
    for (const k of anchorKeys(raw)) keys.add(k);
  };
  const caps = Array.isArray(task.capability) ? task.capability : task.capability ? [task.capability] : [];
  for (const cap of caps) if (typeof cap === 'string') addRef(cap);
  for (const doc of task.docs ?? []) if (typeof doc === 'string') addRef(doc);
  for (const label of task.labels ?? []) {
    if (typeof label === 'string' && normKey(label).startsWith('capability:')) addRef(label.slice('capability:'.length));
  }
  return [...keys];
}

function deriveCapabilityStatus(counts: CapabilityCounts, allTasksProven: boolean, hasPassingProof: boolean): CapabilityStatus {
  if (counts.total === 0) return hasPassingProof ? 'proven' : 'needs_proof';
  if (counts.open === 0) return allTasksProven ? 'proven' : 'needs_proof';
  return counts.active > 0 || counts.done > 0 ? 'in_progress' : 'needs_proof';
}

/** Build a deterministic 3-state capability rollup from capability docs and tasks. */
export function buildCapabilityMap({ capabilities = [], tasks = [], isProofVerified }: CapabilityMapInput = {}): CapabilityMap {
  const uniqueCaps: CapabilityDocInput[] = [];
  const seenCapIds = new Set<string>();
  const keyToCapIds = new Map<string, Set<string>>();
  const registerKey = (key: string, capId: string) => {
    if (!key) return;
    const set = keyToCapIds.get(key) ?? new Set<string>();
    set.add(capId);
    keyToCapIds.set(key, set);
  };

  for (const cap of capabilities) {
    const id = cap.id.trim();
    if (!id || seenCapIds.has(id)) continue;
    seenCapIds.add(id);
    uniqueCaps.push({ ...cap, id });
    registerKey(normKey(id), id);
    for (const ref of [cap.anchor, cap.filePath, ...(cap.aliases ?? [])]) {
      if (ref) for (const k of anchorKeys(ref)) registerKey(k, id);
    }
  }

  const linkedByCap = new Map(uniqueCaps.map((cap) => [cap.id, new Map<string, { rollup: CapabilityTaskRollup; acVerified: number }>()]));
  const unlinkedTasks: CapabilityTaskRollup[] = [];
  for (const task of [...tasks].sort((a, b) => compareIds(a.id, b.id))) {
    const evaluated = evaluateTaskProof(task, isProofVerified);
    const matchedCapIds = new Set<string>();
    for (const key of taskReferenceKeys(task)) {
      for (const capId of keyToCapIds.get(key) ?? []) matchedCapIds.add(capId);
    }
    if (matchedCapIds.size === 0) unlinkedTasks.push(evaluated.rollup);
    else for (const capId of matchedCapIds) linkedByCap.get(capId)?.set(task.id, evaluated);
  }

  const summary = { totalCapabilities: uniqueCaps.length, proven: 0, in_progress: 0, needs_proof: 0, unlinkedTasks: unlinkedTasks.length };
  const entries: CapabilityEntry[] = uniqueCaps.map((cap) => {
    const linked = [...(linkedByCap.get(cap.id)?.values() ?? [])].sort((a, b) => compareIds(a.rollup.id, b.rollup.id));
    const taskRollups = linked.map((item) => item.rollup);
    const done = taskRollups.filter((t) => t.done).length;
    const active = taskRollups.filter((t) => t.active).length;
    const counts: CapabilityCounts = { total: taskRollups.length, done, active, open: taskRollups.length - done };
    const acTotal = taskRollups.reduce((sum, t) => sum + t.acTotal, 0);
    const acDone = taskRollups.reduce((sum, t) => sum + t.acDone, 0);
    const acVerified = linked.reduce((sum, item) => sum + item.acVerified, 0);
    const unprovenTaskIds = taskRollups.filter((t) => !t.proven).map((t) => t.id);
    const status = deriveCapabilityStatus(counts, unprovenTaskIds.length === 0, Boolean(cap.hasPassingProof));
    summary[status] += 1;
    return {
      id: cap.id,
      title: String(cap.title ?? '').trim() || cap.id,
      ...(cap.anchor ? { anchor: cap.anchor } : {}),
      ...(cap.filePath ? { filePath: cap.filePath } : {}),
      status,
      counts,
      acCoverage: { total: acTotal, done: acDone, verified: acVerified, ratio: acTotal === 0 ? 0 : acVerified / acTotal },
      tasks: taskRollups,
      unprovenTaskIds,
    };
  });

  return { capabilities: entries, unlinkedTasks, summary };
}
