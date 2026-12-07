// Application service for Open Core task CRUD, graph planning, readiness checks, and board summaries.
import { execFileSync } from 'node:child_process';
import type { ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeCheckpointProgress,
  computeStackPlan,
  computeWavePlan,
  recommendNextTasks,
  selectMilestoneScope,
  simulateGraphChange,
  validateStageOrdering,
  type Checkpoint,
} from './graph.js';
import { createDependencyTrace } from '../domain/dependency-trace.mjs';
import {
  classifyTaskChange as classifyTaskMarkdownChange,
  evaluateTaskReadiness,
  type TaskReadinessFinding,
} from './ready.js';
import {
  TaskValidationError,
  allocateChildId,
  applyTaskPatch,
  normalizeAc,
  normalizeDeps,
  normalizeEvidence,
  validateTask,
  validateTaskId,
  type DependencyInput,
  type Task,
  type TaskEvidence,
  type TaskPatch,
  type TaskSections,
  type TypedDependency,
} from './task.js';
import { DEFAULT_MANIFEST, loadProjectManifest, type CommandSource, type RequireAnchors } from './manifest.js';
import { resolvesInTestIndex } from '../docs/check.js';
import { DEFAULT_ID_PREFIXES } from '../docs/templates.js';
import { readDocsTree, safeResolveRepoPath, scanTestIndex } from '../docs/store.js';
import { UNSUPPORTED_MUTATION, resolveTaskSource } from '../app/task-source.mjs';
import type { TaskSource, TaskSourceConfig, TaskSourceOptions, TaskSourcePreset, TaskSourceTask } from '../app/task-source.mjs';
import { allocateTopLevelId, assertNoClaimedIdConflict, assertRepoWorktreePath, collectClaimedTaskIds, type OpenPrClaimSource, type TaskMutationResult } from './store.js';

type GraphOptions = NonNullable<Parameters<typeof computeWavePlan>[1]>;
type PlanOptions = NonNullable<Parameters<typeof computeStackPlan>[2]>;
type RecommendOptions = NonNullable<Parameters<typeof recommendNextTasks>[1]>;
type TaskPolicy = NonNullable<Parameters<typeof applyTaskPatch>[2]>;
type ValidationManifest = NonNullable<Parameters<typeof validateTask>[1]>;
type TaskInput = Omit<NonNullable<Parameters<typeof validateTask>[0]>, 'id'> & { id?: string | null };

export interface TaskServicePreset extends TaskSourcePreset, Omit<GraphOptions, 'target'> {
  id: string;
  scope?: Parameters<typeof selectMilestoneScope>[1];
  checkpoints?: readonly Checkpoint[];
}

export interface TaskServiceManifest extends ValidationManifest {
  paths?: { tasks?: string; docs?: string; index?: string };
  docs?: { idPrefixes?: Record<string, string> };
  layout?: { adrs?: string };
  readiness?: { requireAnchors?: RequireAnchors };
  vocabularies?: NonNullable<ValidationManifest['vocabularies']> & {
    release?: { shape?: string; beingCut?: string; cutNext?: string };
  };
  tickets?: TaskPolicy & NonNullable<ValidationManifest['tickets']> & {
    reviewSizeCeilingLines?: number;
    allowManualIds?: boolean;
    sliceKindRequiresSlice?: boolean;
  };
  board?: Omit<GraphOptions, 'target'> & { checkpoints?: readonly Checkpoint[]; defaultRef?: string; worktreePrefix?: string };
  tests?: { files?: readonly string[]; unwalked?: readonly string[]; commands?: readonly CommandSource[] };
}

export interface TaskServiceConfig extends TaskSourceConfig, Omit<GraphOptions, 'target'> {
  project?: string;
  presets?: readonly TaskServicePreset[];
  manifest?: TaskServiceManifest;
  checkpoints?: readonly Checkpoint[];
  observePrs?: boolean;
}

interface ServiceTask extends TaskSourceTask, Partial<Pick<Task, 'ac' | 'parent' | 'kind' | 'slice' | 'priority'>> {
  revision?: string;
  guide?: { f?: string };
}

export interface TaskServiceOptions {
  config?: TaskServiceConfig;
  presets?: readonly TaskServicePreset[];
  resolveSource?: (preset: TaskServicePreset) => TaskSource;
  onMutate?: (reason: string) => unknown;
  listOpenPrs?: (repoDir: string) => readonly OpenPrClaimSource[] | null;
}

interface WriteOptions {
  worktreePath?: string;
  expectedRevision?: string | null;
  now?: string;
  worktreePrefix?: string;
  verifyCmd?: string;
}

export interface ServiceOptions extends WriteOptions {
  presetId?: string;
  apply?: boolean;
  reviewSizeCeilingLines?: number;
  cutoff?: string;
  gateOverride?: boolean | null;
  observePrs?: boolean;
  openPrs?: readonly OpenPrClaimSource[] | null;
  forceId?: boolean;
}

export interface ListTasksOptions extends ServiceOptions {
  status?: string;
  wave?: number;
  lane?: string;
  seam?: string;
  area?: string;
  vertical?: string;
  slice?: string;
  horizon?: string;
  kind?: string;
  readyOnly?: boolean;
  criticalPathOnly?: boolean;
  search?: string;
  limit?: number;
}

interface SyncTaskSource extends TaskSource {
  listTasks(opts?: TaskSourceOptions): ServiceTask[];
  getTask(id: string, opts?: TaskSourceOptions): ServiceTask | null;
}

interface MutableTaskSource extends SyncTaskSource {
  listTasks(opts?: TaskSourceOptions): Task[];
  createTask(input: TaskInput, opts?: TaskSourceOptions): TaskMutationResult;
  updateTask(id: string, patch: TaskPatch, opts?: TaskSourceOptions): TaskMutationResult;
  toggleAc(id: string, acId: string, done: boolean, proof?: TaskEvidence | null, opts?: TaskSourceOptions): TaskMutationResult;
}

interface RevisionCheck {
  taskId: string;
  expectedRevision?: string | null;
}

export interface RelinkChange extends RevisionCheck {
  set?: readonly DependencyInput[] | null;
  add?: readonly DependencyInput[] | null;
  remove?: readonly DependencyInput[] | null;
}

interface RelinkedTask extends RevisionCheck {
  beforeDeps: TypedDependency[];
  afterDeps: TypedDependency[];
}

type SliceInput = TaskInput & { dependsOnSlices?: readonly number[]; goal?: string; sections?: Partial<TaskSections> };
export type AcceptanceCheckChange = { acId: string; done: boolean; proof?: TaskEvidence | null };

export interface SplitSpec {
  slices?: SliceInput[];
  chain?: boolean;
  rewireDependents?: readonly (RevisionCheck & { targetSliceIndexes?: number[] })[];
}

export type SingleReadinessResult = TaskReadinessFinding & {
  ok: true;
  presetId: string;
  taskId: string;
  readiness: TaskReadinessFinding;
};

export type BatchReadinessResult = {
  ok: true;
  presetId: string;
  tasks: TaskReadinessFinding[];
  counts: { ready: number; 'needs-pass': number; blocked: number };
  skippedDone: number;
  allowedBlockedDrafts?: string[];
};

const STR_FIELDS = ['parent', 'kind', 'area', 'vertical', 'slice', 'milestone', 'release', 'horizon', 'maturity', 'priority', 'lane', 'seam'] as const;
const SPLIT_FIELDS = STR_FIELDS.slice(1);
const SPLIT_SECTION_KEYS = ['goal', 'boundary', 'precision', 'contract', 'mechanism', 'validation', 'drift'] as const;
type SplitSectionKey = typeof SPLIT_SECTION_KEYS[number];
const SPLIT_SECTION_KEY_SET: ReadonlySet<string> = new Set(SPLIT_SECTION_KEYS);
const WRITE_OPT_KEYS = ['worktreePath', 'expectedRevision', 'now', 'worktreePrefix', 'verifyCmd'] as const;
const GIT_ENV_STRIP = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'];

const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { status, code, ...extra });
const mapDomainError = (err: unknown) => (!(err instanceof TaskValidationError) ? err
  : fail(err.code === 'AC_NOT_FOUND' ? 404 : err.code === 'AC_FROZEN' ? 409 : 400, err.code, err.message, err.details ? { details: err.details } : {}));
const runDomain = <T,>(fn: () => T): T => { try { return fn(); } catch (err) { throw mapDomainError(err); } };
const isDone = (task: Pick<ServiceTask, 'status'>) => String(task.status || '').trim().toLowerCase() === 'done';

function cleanGitEnv() {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const k of GIT_ENV_STRIP) delete env[k];
  return env;
}

function assertValidTaskId(id: unknown, prefix?: string) {
  const r = validateTaskId(id, prefix);
  if (!r.ok) throw fail(400, r.code, r.error);
  return r.id;
}
function assertValidTask(task: Parameters<typeof validateTask>[0], manifest: TaskServiceManifest) {
  const r = validateTask(task, manifest);
  if (!r.ok) throw fail(400, r.errors[0]?.code || 'INVALID_TASK', r.errors.map((e) => `${e.field}: ${e.message}`).join('; '), { errors: r.errors });
}
function assertNoDanglingDeps(tasksToCheck: readonly Pick<Task, 'typedDeps'>[], knownIds: ReadonlySet<string>) {
  const missing = new Set<string>();
  for (const t of tasksToCheck) for (const d of t.typedDeps || []) if (!knownIds.has(d.id)) missing.add(d.id);
  if (missing.size) throw fail(400, 'DANGLING_DEPENDENCY', `Unknown dependency ID(s): ${[...missing].join(', ')}`, { missingDeps: [...missing] });
}
function assertNoNewCycles(sim: ReturnType<typeof simulateGraphChange>) {
  if (sim.newCycles.length) throw fail(409, 'DEPENDENCY_CYCLE', `Dependency cycle introduced: ${sim.newCycles.join(', ')}`, { cycles: sim.newCycles });
}
function assertHorizonValid(task: Pick<TaskInput, 'id' | 'horizon'>, wave: number) {
  if (task.horizon === 'now' && wave > 1) throw fail(409, 'HORIZON_BLOCKED', `Task "${task.id}" cannot use horizon "now" while blocked in Wave ${wave}`, { taskId: task.id, wave });
}
function assertRevisions(checks: readonly RevisionCheck[], byId: ReadonlyMap<string, ServiceTask>) {
  for (const { taskId, expectedRevision } of checks) {
    if (expectedRevision == null) continue;
    const cur = byId.get(taskId)!;
    if (expectedRevision !== cur.revision) throw fail(409, 'REVISION_CONFLICT', `Revision conflict on "${taskId}"`, { taskId, currentRevision: cur.revision, task: cur });
  }
}

function buildCandidateTask(id: string, input: TaskInput, manifest: TaskServiceManifest, opts: WriteOptions = {}) {
  const now = opts.now || new Date().toISOString();
  const statuses = manifest.tickets?.statuses || ['Draft', 'To Do', 'In Progress', 'Done'];
  return runDomain(() => {
    const typedDeps = normalizeDeps(input.typedDeps ?? input.deps);
    const candidate: Omit<TaskInput, 'id' | 'typedDeps'> & Pick<Task, 'id' | 'typedDeps'> = {
      id, title: input.title, status: input.status ?? (statuses.includes('Draft') ? 'Draft' : statuses[0]), ordinal: input.ordinal ?? null,
      deps: typedDeps.map((d) => d.id), typedDeps, docs: Array.isArray(input.docs) ? [...input.docs] : [],
      evidence: normalizeEvidence(input.evidence), ac: normalizeAc(input.ac), readiness: input.readiness ? { ...input.readiness } : null,
      labels: Array.isArray(input.labels) ? [...input.labels] : [], aliases: Array.isArray(input.aliases) ? [...input.aliases] : [],
      externalRef: input.externalRef ? { ...input.externalRef } : null, createdAt: input.createdAt || now, updatedAt: input.updatedAt || now,
      sections: input.sections ? { ...input.sections } : {}, extra: input.extra ? { ...input.extra } : {},
    };
    for (const k of STR_FIELDS) candidate[k] = typeof input[k] === 'string' ? input[k] : '';
    return candidate;
  });
}

function computeNextDeps(current: Pick<Task, 'typedDeps' | 'deps'>, change: RelinkChange) {
  return runDomain(() => {
    const base = change.set !== undefined ? normalizeDeps(change.set) : normalizeDeps(current.typedDeps ?? current.deps);
    const rem = new Set((change.remove || []).map((d) => (typeof d === 'string' ? d : d?.id)).filter(Boolean));
    const byId = new Map<string, TypedDependency>();
    for (const d of base) if (!rem.has(d.id)) byId.set(d.id, d);
    // Overwrite by ID so relinkDeps can retype edges both upward (requires->contract) and downward (requires->soft).
    for (const d of normalizeDeps(change.add)) byId.set(d.id, d);
    return [...byId.values()];
  });
}

function sourceWriteOpts(opts: WriteOptions = {}) {
  const out: Record<string, unknown> = {};
  for (const k of WRITE_OPT_KEYS) if (opts[k] !== undefined) out[k] = opts[k];
  return out;
}

function collectCreateTraceabilityWarnings(
  candidate: Pick<Task, 'id'> & Partial<Pick<Task, 'kind' | 'slice' | 'labels'>>,
  manifest: TaskServiceManifest,
  docsRootDir: string,
): string[] {
  const kind = String(candidate.kind || '').trim().toLowerCase()
    || (candidate.labels || []).find((l) => l.startsWith('kind:'))?.slice('kind:'.length).trim().toLowerCase()
    || '';
  if (kind !== 'slice') return [];

  const warnings: string[] = [];
  const slicePrefix = manifest.docs?.idPrefixes?.slice || DEFAULT_ID_PREFIXES.slice;
  const rawSlices = [
    ...(typeof candidate.slice === 'string' && candidate.slice.trim() ? [candidate.slice.trim()] : []),
    ...(candidate.labels || []).filter((l) => l.startsWith('slice:')).map((l) => l.slice('slice:'.length).trim()).filter(Boolean),
  ];
  const slices = [...new Set(rawSlices.map((s) => (s.startsWith(slicePrefix) ? s : `${slicePrefix}${s}`)))];

  if (!slices.length) {
    if (manifest.tickets?.sliceKindRequiresSlice !== false) {
      warnings.push(`Ticket "${candidate.id}" has kind "slice" without a slice ID; set "slice" (for example "${slicePrefix}<slug>") so docs check passes.`);
    }
    return warnings;
  }

  if (!docsRootDir) return warnings;
  let docs: ReturnType<typeof readDocsTree>['docs'];
  try {
    docs = readDocsTree(docsRootDir, manifest).docs;
  } catch {
    return warnings;
  }
  const docsRel = manifest.paths?.docs || DEFAULT_MANIFEST.paths.docs;
  const docById = new Map(docs.filter((d) => d.id).map((d) => [d.id, d]));

  for (const sliceId of slices) {
    const sDoc = docById.get(sliceId);
    if (!sDoc || sDoc.kind !== 'slice') {
      warnings.push(`Slice doc "${sliceId}" was not found under "${docsRel}"; create it and list "${candidate.id}" under ## Owning Tickets.`);
    } else if (!sDoc.owningTickets.includes(candidate.id)) {
      warnings.push(`Slice doc "${sDoc.filePath}" (${sliceId}) does not list "${candidate.id}" under ## Owning Tickets; add a backlink row and run waveboard docs sync --apply.`);
    }
  }
  return warnings;
}

export function readinessAnchorOptions(repoDir: string, requireAnchors?: RequireAnchors, ref?: string) {
  let treePaths: Set<string> | undefined;
  const readTree = () => {
    try {
      const tree = execFileSync('git', ['-C', repoDir, 'ls-tree', '-r', '-t', '-z', '--full-tree', '--end-of-options', ref!],
        { encoding: 'utf8', env: cleanGitEnv(), timeout: 1000, maxBuffer: 8_000_000, stdio: ['ignore', 'pipe', 'pipe'] });
      return new Set(tree.split('\0').filter((row) => /^(?:100[67][0-7]{2} blob |040000 tree )/.test(row))
        .map((row) => row.slice(row.indexOf('\t') + 1)));
    } catch { return new Set<string>(); }
  };
  return {
    requireAnchors,
    anchorExists(candidate: string) {
      if (ref) return (treePaths ??= readTree()).has(candidate.replace(/^\.\//, ''));
      try {
        const { stat } = safeResolveRepoPath(repoDir, candidate);
        return Boolean(stat?.isFile() || stat?.isDirectory());
      } catch { return false; }
    },
  };
}

function resolveSliceSections(slice: SliceInput, sliceIndex: number): Partial<Record<SplitSectionKey, string>> | undefined {
  if (slice.goal !== undefined && typeof slice.goal !== 'string') {
    throw fail(400, 'INVALID_SPLIT', `Slice ${sliceIndex} goal must be a string`);
  }
  if (slice.sections === undefined) return undefined;
  if (!slice.sections || typeof slice.sections !== 'object' || Array.isArray(slice.sections)) {
    throw fail(400, 'INVALID_SPLIT', `Slice ${sliceIndex} sections must be an object`);
  }
  const out: Partial<Record<SplitSectionKey, string>> = {};
  for (const [k, v] of Object.entries(slice.sections as Record<string, unknown>)) {
    if (!SPLIT_SECTION_KEY_SET.has(k)) {
      throw fail(400, 'INVALID_SPLIT', `Unsupported section "${k}" in slice ${sliceIndex}`);
    }
    if (v !== undefined) {
      if (typeof v !== 'string') throw fail(400, 'INVALID_SPLIT', `Section "${k}" in slice ${sliceIndex} must be a string`);
      out[k as SplitSectionKey] = v;
    }
  }
  if (slice.goal !== undefined && out.goal !== undefined && slice.goal.trim() !== out.goal.trim()) {
    throw fail(400, 'INVALID_SPLIT', `Conflicting goal and sections.goal in slice ${sliceIndex}`);
  }
  return out;
}

function buildReadinessEvalOptions(
  preset: TaskServicePreset,
  manifest: TaskServiceManifest,
  repoDir: string,
  opts: ServiceOptions = {},
) {
  const ceiling = opts.reviewSizeCeilingLines ?? manifest.tickets?.reviewSizeCeilingLines ?? 400;
  return {
    ...(preset.source?.type === 'waveboard' && (opts.worktreePath || repoDir)
      ? readinessAnchorOptions(opts.worktreePath || repoDir, manifest.readiness?.requireAnchors, opts.worktreePath ? undefined : preset.source.ref) : {}),
    reviewSizeCeilingLines: ceiling,
    ...(opts.cutoff ? { cutoff: opts.cutoff } : {}),
    ...(opts.gateOverride !== undefined ? { gateOverride: opts.gateOverride } : {}),
  };
}

export function createTaskService({ config = {}, presets = config.presets || [], resolveSource, onMutate, listOpenPrs }: TaskServiceOptions = {}) {
  const resolveSrc = resolveSource || ((preset) => resolveTaskSource(preset, config));
  const notifyMutate = typeof onMutate === 'function' ? onMutate : () => {};
  const readTasks = <T extends ServiceTask,>(source: { listTasks(opts?: TaskSourceOptions): T[] }, opts: WriteOptions = {}) =>
    source.listTasks(opts.worktreePath ? { worktreePath: opts.worktreePath } : {});
  const patchPolicy = (manifest: TaskServiceManifest, opts: WriteOptions): TaskPolicy => ({ ...manifest.tickets, ...(opts.now ? { now: opts.now } : {}) });
  const patchAndValidate = (task: Task, patch: TaskPatch, policy: TaskPolicy, manifest: TaskServiceManifest) => {
    const next = runDomain(() => applyTaskPatch(task, patch, policy));
    assertValidTask(next, manifest);
    return next;
  };
  const collectClaims = (preset: TaskServicePreset, manifest: TaskServiceManifest, repoDir: string, opts: ServiceOptions, prefix: string) =>
    collectClaimedTaskIds({
      repoDir,
      worktreePath: opts.worktreePath,
      excludeTargetWorktree: Boolean(opts.worktreePath || !preset.source?.ref),
      subdir: preset.source?.tasksSubdir || manifest.paths?.tasks || '.waveboard/tasks',
      prefix,
      refs: [preset.source?.ref, manifest.board?.defaultRef].filter((r): r is string => Boolean(r)),
      observePrs: opts.observePrs ?? config.observePrs,
      openPrs: opts.openPrs,
      listOpenPrs,
    });

  function resolveContext(opts: ServiceOptions = {}) {
    const preset = opts.presetId ? presets.find((p) => p.id === opts.presetId) : presets[0];
    if (!preset) throw opts.presetId ? fail(404, 'PRESET_NOT_FOUND', `Preset "${opts.presetId}" not found`) : fail(400, 'NO_PRESET', 'No milestone presets configured');
    const source = resolveSrc(preset) as SyncTaskSource;
    const repoDir = preset.gitRepo || preset.source?.repo || preset.source?.root || config.repo || '';
    const worktreePath = opts.worktreePath !== undefined ? assertRepoWorktreePath(opts.worktreePath, repoDir) : undefined;
    const manifest = ((worktreePath && loadProjectManifest(worktreePath))
      || (repoDir && loadProjectManifest(repoDir)) || config.manifest || DEFAULT_MANIFEST) as TaskServiceManifest;
    const checkpoints = preset.checkpoints || config.checkpoints || manifest.board?.checkpoints || [];
    const graphOpts = {
      lanes: preset.lanes || config.lanes || manifest.board?.lanes || [],
      seams: preset.seams || config.seams || manifest.board?.seams || [],
      checkpoints, stages: checkpoints, target: preset.scope?.target || null,
      reviewSizeCeilingLines: manifest.tickets?.reviewSizeCeilingLines ?? 400,
    };
    return { preset, source, manifest, graphOpts, checkpoints, repoDir };
  }

  function assertWritable(source: SyncTaskSource, opts: WriteOptions, action: string, willWrite: boolean): asserts source is MutableTaskSource {
    if (!source.capabilities?.write && !(source.capabilities?.docs && source.capabilities?.gitRef)) {
      throw UNSUPPORTED_MUTATION(action, source.type);
    }
    if (!source.capabilities?.write && !opts.worktreePath) {
      if (source.capabilities?.gitRef) {
        if (willWrite) throw fail(409, 'READ_ONLY_REF', 'Preset is pinned to a read-only git ref; pass worktreePath to mutate tasks.');
        return;
      }
      throw UNSUPPORTED_MUTATION(action, source.type);
    }
  }

  function getTask(taskId: string, opts: ServiceOptions = {}) {
    const { preset, source } = resolveContext(opts);
    const task = source.getTask(taskId, opts.worktreePath ? { worktreePath: opts.worktreePath } : {});
    if (!task) throw fail(404, 'TASK_NOT_FOUND', `Task "${taskId}" not found`);
    return { task, revision: task.revision || null, presetId: preset.id };
  }

  function listTasks(opts: ListTasksOptions = {}) {
    const { preset, source, graphOpts } = resolveContext(opts);
    const allTasks = readTasks(source, opts);
    const scoped = preset.scope ? selectMilestoneScope(allTasks, preset.scope) : allTasks;
    const plan = computeWavePlan(scoped, graphOpts);
    const cpSet = new Set(plan.criticalPath);
    const search = opts.search?.trim().toLowerCase() || '';
    const matchStr = (actual: string | undefined, expected: string | undefined) =>
      !expected || String(actual || '').trim().toLowerCase() === expected.trim().toLowerCase();

    let tasks = scoped.filter((t) => {
      if (!matchStr(t.status, opts.status)) return false;
      if (opts.wave !== undefined && plan.waveById[t.id] !== opts.wave) return false;
      if (!matchStr(plan.laneById[t.id] || t.lane, opts.lane)) return false;
      if (!matchStr(plan.seamById[t.id] || t.seam, opts.seam)) return false;
      if (!matchStr(t.area, opts.area)) return false;
      if (!matchStr(t.vertical, opts.vertical)) return false;
      if (!matchStr(t.slice, opts.slice)) return false;
      if (!matchStr(t.horizon, opts.horizon)) return false;
      if (!matchStr(t.kind, opts.kind)) return false;
      if (opts.readyOnly && (isDone(t) || plan.waveById[t.id] !== 1)) return false;
      if (opts.criticalPathOnly && !cpSet.has(t.id)) return false;
      if (search && !`${t.id} ${t.title || ''} ${(t.labels || []).join(' ')}`.toLowerCase().includes(search)) return false;
      return true;
    });
    const total = tasks.length;
    if (opts.limit !== undefined && opts.limit >= 0) tasks = tasks.slice(0, Math.trunc(opts.limit));
    return { ok: true as const, presetId: preset.id, tasks, total, plan };
  }

  function createTask(input: TaskInput = {}, opts: ServiceOptions = {}) {
    const apply = opts.apply !== false;
    const { preset, source, manifest, graphOpts, repoDir } = resolveContext(opts);
    if (source.type === 'json') {
      const board = preset.name || config.project || preset.id;
      throw fail(405, 'UNSUPPORTED_MUTATION', `Board "${board}" uses a read-only JSON plan. Run "waveboard migrate json --input <plan> --repo <repo> --apply", then switch the board preset to source.type="waveboard" with source.repo set to that repo.`);
    }
    assertWritable(source, opts, 'createTask', apply);
    const beforeTasks = readTasks(source, opts), existingIds = beforeTasks.map((t) => t.id), prefix = manifest.tickets?.idPrefix || 'TASK';
    const claimed = source.type === 'waveboard' ? collectClaims(preset, manifest, repoDir, opts, prefix) : { ids: [], claims: [] };
    const reservedIds = [...existingIds, ...claimed.ids];
    let id: string;
    if (input.id !== undefined && input.id !== null && input.id !== '') {
      if (manifest.tickets?.allowManualIds !== true) {
        throw fail(400, 'MANUAL_TASK_IDS_DISABLED', 'Omit the task ID to allocate it automatically, or set tickets.allowManualIds to true in waveboard.json.');
      }
      id = assertValidTaskId(input.id, prefix);
      if (existingIds.includes(id)) throw fail(409, 'TASK_EXISTS', `Task "${id}" already exists`);
      if (!opts.forceId) assertNoClaimedIdConflict(id, prefix, claimed.claims);
    } else if (input.parent) {
      assertValidTaskId(input.parent, prefix);
      id = allocateChildId(input.parent, reservedIds);
    } else {
      id = allocateTopLevelId(prefix, reservedIds);
    }
    const candidate = buildCandidateTask(id, input, manifest, opts);
    assertValidTask(candidate, manifest);
    assertNoDanglingDeps([candidate], new Set(existingIds));
    const afterTasks = [...beforeTasks, candidate];
    const simulation = simulateGraphChange(beforeTasks, afterTasks, graphOpts);
    assertNoNewCycles(simulation);
    const wave = computeWavePlan(afterTasks, graphOpts).waveById[candidate.id] ?? 0;
    assertHorizonValid(candidate, wave);
    const traceabilityWarnings = collectCreateTraceabilityWarnings(candidate, manifest, opts.worktreePath || repoDir);
    if (!apply) return { ok: true as const, applied: false as const, task: candidate, wave, criticalPathDelta: simulation.criticalPathDelta, simulation, traceabilityWarnings };
    const writeOpts = source.type === 'waveboard' ? { ...sourceWriteOpts(opts), skipIdReservation: true } : sourceWriteOpts(opts);
    const written = source.createTask({ ...input, id: candidate.id }, writeOpts);
    notifyMutate('tasks');
    return { ok: true as const, applied: true as const, ...written, wave, criticalPathDelta: simulation.criticalPathDelta, simulation, traceabilityWarnings };
  }

  function updateTask(taskId: string, patch: TaskPatch = {}, opts: ServiceOptions = {}) {
    const apply = opts.apply !== false;
    const { source, manifest, graphOpts } = resolveContext(opts);
    assertWritable(source, opts, 'updateTask', apply);
    assertValidTaskId(taskId, manifest.tickets?.idPrefix);
    const beforeTasks = readTasks(source, opts), existing = beforeTasks.find((t) => t.id === taskId);
    if (!existing) throw fail(404, 'TASK_NOT_FOUND', `Task "${taskId}" not found`);
    assertRevisions([{ taskId, expectedRevision: opts.expectedRevision }], new Map([[taskId, existing]]));
    const candidate = patchAndValidate(existing, patch, patchPolicy(manifest, opts), manifest);
    assertNoDanglingDeps([candidate], new Set(beforeTasks.map((t) => t.id)));
    const afterTasks = beforeTasks.map((t) => (t.id === taskId ? candidate : t));
    const simulation = simulateGraphChange(beforeTasks, afterTasks, graphOpts);
    assertNoNewCycles(simulation);
    assertHorizonValid(candidate, computeWavePlan(afterTasks, graphOpts).waveById[taskId] ?? 0);
    if (!apply) return { ok: true as const, applied: false as const, task: candidate, previousRevision: existing.revision, simulation };
    const written = source.updateTask(taskId, patch, sourceWriteOpts(opts));
    notifyMutate('tasks');
    return { ok: true as const, applied: true as const, ...written, simulation };
  }

  function relinkDeps(changes: RelinkChange[] = [], opts: ServiceOptions = {}) {
    const apply = opts.apply === true;
    const { source, manifest, graphOpts } = resolveContext(opts);
    assertWritable(source, opts, 'relinkDeps', apply);
    if (!Array.isArray(changes) || !changes.length) throw fail(400, 'INVALID_CHANGES', 'changes must be a non-empty array');
    const beforeTasks = readTasks(source, opts), beforeById = new Map(beforeTasks.map((t) => [t.id, t])), afterById = new Map(beforeById);
    const touched = new Map<string, RelinkedTask>(), revChecks: RevisionCheck[] = [], policy = patchPolicy(manifest, opts);
    for (const change of changes) {
      const taskId = change?.taskId;
      if (!taskId || !beforeById.has(taskId)) throw fail(404, 'TASK_NOT_FOUND', `Task "${taskId || ''}" not found`);
      if (change.expectedRevision != null) revChecks.push({ taskId, expectedRevision: change.expectedRevision });
      const current = afterById.get(taskId)!, nextDeps = computeNextDeps(current, change);
      if (nextDeps.some((d) => d.id === taskId)) throw fail(400, 'SELF_DEP', `Task "${taskId}" cannot depend on itself`);
      const candidate = patchAndValidate(current, { deps: nextDeps }, policy, manifest);
      afterById.set(taskId, candidate);
      const prev = touched.get(taskId);
      touched.set(taskId, {
        taskId, beforeDeps: prev ? prev.beforeDeps : beforeById.get(taskId)!.typedDeps,
        afterDeps: candidate.typedDeps, expectedRevision: change.expectedRevision ?? prev?.expectedRevision ?? null,
      });
    }
    assertNoDanglingDeps([...touched.keys()].map((id) => afterById.get(id)!), new Set(beforeById.keys()));
    const simulation = simulateGraphChange(beforeTasks, beforeTasks.map((t) => afterById.get(t.id)!), graphOpts);
    assertNoNewCycles(simulation);
    const summary = [...touched.values()].map(({ taskId, beforeDeps, afterDeps }) => ({ taskId, beforeDeps, afterDeps }));
    if (!apply) return { ok: true as const, applied: false as const, changes: summary, simulation };
    // Verify all expectedRevisions before writing so a later conflict cannot leave partial disk edits.
    assertRevisions(revChecks, beforeById);
    const baseOpts = sourceWriteOpts(opts);
    const updated = [...touched.values()].map((e) => {
      const wOpts = e.expectedRevision != null ? { ...baseOpts, expectedRevision: e.expectedRevision } : baseOpts;
      return { taskId: e.taskId, ...source.updateTask(e.taskId, { deps: e.afterDeps }, wOpts) };
    });
    notifyMutate('tasks');
    return { ok: true as const, applied: true as const, updated, simulation };
  }

  function splitTask(taskId: string, spec: SplitSpec = {}, opts: ServiceOptions = {}) {
    const apply = opts.apply === true;
    const { preset, source, manifest, graphOpts, repoDir } = resolveContext(opts);
    assertWritable(source, opts, 'splitTask', apply);
    if (!Array.isArray(spec?.slices) || spec.slices.length < 2) throw fail(400, 'INVALID_SPLIT', 'splitTask requires at least 2 slices');
    const beforeTasks = readTasks(source, opts), beforeById = new Map(beforeTasks.map((t) => [t.id, t])), existing = beforeById.get(taskId);
    if (!existing) throw fail(404, 'TASK_NOT_FOUND', `Task "${taskId}" not found`);
    const claimed = source.type === 'waveboard' ? collectClaims(preset, manifest, repoDir, opts, manifest.tickets?.idPrefix || 'TASK') : { ids: [], claims: [] };
    const parentId = existing.parent || taskId, usedIds = new Set(beforeById.keys()), allocIds = new Set([...usedIds, ...claimed.ids]), sliceIds = [taskId];
    for (let i = 1; i < spec.slices.length; i += 1) { const id = allocateChildId(parentId, [...allocIds]); allocIds.add(id); usedIds.add(id); sliceIds.push(id); }

    const resolveIntraDeps = (slice: SliceInput, idx: number): TypedDependency[] => {
      if (slice.dependsOnSlices === undefined) return spec.chain !== false && idx > 0 ? [{ id: sliceIds[idx - 1], kind: 'requires' }] : [];
      if (!Array.isArray(slice.dependsOnSlices)) throw fail(400, 'INVALID_SLICE_INDEX', 'dependsOnSlices must be an array');
      return slice.dependsOnSlices.map((refIdx: number) => {
        if (!Number.isInteger(refIdx) || refIdx < 0 || refIdx >= sliceIds.length || refIdx === idx) throw fail(400, 'INVALID_SLICE_INDEX', `Invalid slice index "${refIdx}"`);
        return { id: sliceIds[refIdx], kind: 'requires' };
      });
    };

    const policy = patchPolicy(manifest, opts), s0 = spec.slices[0] || {};
    if (typeof s0.title !== 'string' || !s0.title.trim()) throw fail(400, 'INVALID_SPLIT', 'Each slice requires a non-empty title');
    const s0Sections = resolveSliceSections(s0, 0);
    const s0Deps = runDomain(() => normalizeDeps([
      ...(s0.deps !== undefined ? normalizeDeps(s0.deps) : normalizeDeps(existing.typedDeps ?? existing.deps)), ...resolveIntraDeps(s0, 0),
    ]));
    const foundationalPatch: TaskPatch = { title: s0.title, deps: s0Deps, allowScopeChange: true };
    if (s0.ac !== undefined) foundationalPatch.ac = s0.ac;
    if (s0.docs !== undefined) foundationalPatch.docs = s0.docs;
    if (s0Sections !== undefined) {
      // Replace semantics clear stale parent sections so preview evaluates only s0's sections.
      const replaced: Partial<TaskSections> = Object.fromEntries(SPLIT_SECTION_KEYS.map((k) => [k, '']));
      Object.assign(replaced, s0Sections);
      if (s0.goal !== undefined && s0Sections.goal === undefined) replaced.goal = s0.goal;
      foundationalPatch.sections = replaced;
    } else if (s0.goal !== undefined) {
      foundationalPatch.sections = { ...existing.sections, goal: s0.goal };
    }
    for (const k of SPLIT_FIELDS) if (s0[k] !== undefined) foundationalPatch[k] = s0[k];
    const foundationalCandidate = patchAndValidate(existing, foundationalPatch, policy, manifest);

    const siblingInputs: TaskInput[] = [], siblingCandidates: ReturnType<typeof buildCandidateTask>[] = [], siblingStatus = existing.status === 'In Progress' ? 'To Do' : existing.status;
    for (let i = 1; i < spec.slices.length; i += 1) {
      const s = spec.slices[i] || {};
      if (typeof s.title !== 'string' || !s.title.trim()) throw fail(400, 'INVALID_SPLIT', 'Each slice requires a non-empty title');
      const sSections = resolveSliceSections(s, i);
      const siblingSections: Partial<TaskSections> = sSections !== undefined
        ? { ...sSections, ...(s.goal !== undefined && sSections.goal === undefined ? { goal: s.goal } : {}) }
        : (s.goal !== undefined ? { goal: s.goal } : {});
      const deps = runDomain(() => normalizeDeps([...normalizeDeps(s.deps), ...resolveIntraDeps(s, i)]));
      const input: TaskInput = {
        id: sliceIds[i], parent: parentId, title: s.title, status: s.status ?? siblingStatus, deps,
        docs: s.docs !== undefined ? [...s.docs] : [...(existing.docs || [])], ac: s.ac ?? [], sections: siblingSections,
      };
      for (const k of SPLIT_FIELDS) input[k] = k === 'horizon' ? (s.horizon ?? '') : (s[k] ?? existing[k] ?? '');
      const cand = buildCandidateTask(sliceIds[i], input, manifest, opts);
      assertValidTask(cand, manifest);
      siblingInputs.push(input); siblingCandidates.push(cand);
    }

    const rewirePlan: (RevisionCheck & { deps: TypedDependency[]; candidate: Task })[] = [], rewiredById = new Map<string, Task>();
    for (const rw of spec.rewireDependents || []) {
      const depTask = beforeById.get(rw?.taskId);
      if (!depTask) throw fail(404, 'TASK_NOT_FOUND', `Dependent task "${rw?.taskId || ''}" not found`);
      if (depTask.id === taskId) throw fail(400, 'INVALID_REWIRE', 'Cannot rewire split task onto itself');
      if (!Array.isArray(rw.targetSliceIndexes) || !rw.targetSliceIndexes.length) throw fail(400, 'INVALID_SLICE_INDEX', 'rewireDependents requires non-empty targetSliceIndexes');
      const existingDeps = normalizeDeps(depTask.typedDeps ?? depTask.deps);
      const prevKind = existingDeps.find((d) => d.id === taskId)?.kind || 'requires';
      const replacement = rw.targetSliceIndexes.map((idx: number) => {
        if (!Number.isInteger(idx) || idx < 0 || idx >= sliceIds.length) throw fail(400, 'INVALID_SLICE_INDEX', `Invalid targetSliceIndex "${idx}"`);
        return { id: sliceIds[idx], kind: prevKind };
      });
      const nextDeps = normalizeDeps([...existingDeps.filter((d) => d.id !== taskId), ...replacement]);
      const rewiredCand = patchAndValidate(depTask, { deps: nextDeps }, policy, manifest);
      rewiredById.set(depTask.id, rewiredCand);
      rewirePlan.push({ taskId: depTask.id, deps: nextDeps, expectedRevision: rw.expectedRevision ?? null, candidate: rewiredCand });
    }

    assertNoDanglingDeps([foundationalCandidate, ...siblingCandidates, ...rewiredById.values()], usedIds);
    const afterTasks = [...beforeTasks.map((t) => (t.id === taskId ? foundationalCandidate : (rewiredById.get(t.id) || t))), ...siblingCandidates];
    const simulation = simulateGraphChange(beforeTasks, afterTasks, graphOpts);
    assertNoNewCycles(simulation);
    if (!apply) {
      const evalOpts = buildReadinessEvalOptions(preset, manifest, repoDir, opts);
      const readinessBySlice = Object.fromEntries(
        [foundationalCandidate, ...siblingCandidates].map((cand) => [cand.id, evaluateTaskReadiness(cand, afterTasks, evalOpts)]),
      );
      return { ok: true as const, applied: false as const, foundational: foundationalCandidate, created: siblingCandidates, rewired: rewirePlan.map((r) => r.candidate), readinessBySlice, simulation };
    }

    assertRevisions([{ taskId, expectedRevision: opts.expectedRevision }, ...rewirePlan], beforeById);
    const baseOpts = sourceWriteOpts(opts), siblingWriteOpts = { ...baseOpts };
    delete siblingWriteOpts.expectedRevision;
    const createSiblingOpts = source.type === 'waveboard' ? { ...siblingWriteOpts, skipIdReservation: true } : siblingWriteOpts;
    const writtenFoundational = source.updateTask(taskId, foundationalPatch, baseOpts);
    const created = siblingInputs.map((inp) => source.createTask(inp, createSiblingOpts).task);
    const rewired = rewirePlan.map((rw) => {
      const wOpts = rw.expectedRevision != null ? { ...siblingWriteOpts, expectedRevision: rw.expectedRevision } : siblingWriteOpts;
      return source.updateTask(rw.taskId, { deps: rw.deps }, wOpts).task;
    });
    notifyMutate('tasks');
    return { ok: true as const, applied: true as const, foundational: writtenFoundational.task, created, rewired, simulation };
  }

  function validateProofTarget(
    proof: TaskEvidence | null | undefined,
    manifest: TaskServiceManifest,
    indexRoot: string,
    getTestIndex?: () => ReturnType<typeof scanTestIndex>,
  ) {
    if (proof === null || proof === undefined) return;
    const [normalized] = runDomain(() => normalizeEvidence([proof]));
    const cls = normalized.class;
    const target = normalized.target;
    const allowedClasses = manifest.vocabularies?.evidenceClasses;
    if (allowedClasses?.length && !allowedClasses.includes(cls)) {
      throw fail(400, 'INVALID_EVIDENCE_CLASS', `evidence: Unknown evidence class "${cls}"`);
    }
    if (cls.toLowerCase() === 'manual') return;
    let isDir = false;
    try { isDir = Boolean(indexRoot) && fs.statSync(indexRoot).isDirectory(); } catch { isDir = false; }
    if (!isDir) return;
    const testIndex = getTestIndex ? getTestIndex() : scanTestIndex(indexRoot, { tests: manifest.tests, board: manifest.board });
    if (!resolvesInTestIndex(testIndex, target)) {
      const patterns = manifest.tests?.files?.length
        ? manifest.tests.files
        : [...DEFAULT_MANIFEST.tests.files, '**/test_*.py', '**/*_test.py'];
      const commandHint = manifest.tests?.commands?.length
        ? `, or a declared tests.commands entry (${manifest.tests.commands.map((c) => `${c.prefix}:<name>`).join(', ')})`
        : '';
      throw fail(
        400,
        'INVALID_EVIDENCE_TARGET',
        `Evidence target "${target}" for class "${cls}" was not found in the project test index. Pass a repo-relative test file path matching ${patterns.join(', ')} (for example "test/example.test.mts" or "web/src/App.test.tsx"), an indexed test name${commandHint}; do not pass shell commands. Use class "manual" for non-automated evidence.`,
        { details: { class: cls, target, patterns } },
      );
    }
  }

  function toggleCheck(taskId: string, acId: string, done: boolean, proof: TaskEvidence | null = null, opts: ServiceOptions = {}) {
    const { source, manifest, repoDir } = resolveContext(opts);
    assertWritable(source, opts, 'toggleCheck', true);
    assertValidTaskId(taskId, manifest.tickets?.idPrefix);
    validateProofTarget(proof, manifest, opts.worktreePath || repoDir);
    const { task, file, revision } = source.toggleAc(taskId, acId, done, proof, sourceWriteOpts(opts));
    notifyMutate('tasks');
    return { ok: true as const, task, file, revision };
  }

  function toggleAcs(taskId: string, checks: readonly AcceptanceCheckChange[], opts: ServiceOptions = {}) {
    const { source, manifest, repoDir } = resolveContext(opts);
    assertWritable(source, opts, 'toggleCheck', true);
    assertValidTaskId(taskId, manifest.tickets?.idPrefix);
    if (!Array.isArray(checks) || !checks.length) {
      throw fail(400, 'INVALID_ARGUMENTS', 'checks must be a non-empty array.');
    }
    const normalized: { acId: string; done: boolean; proof: TaskEvidence | null }[] = [];
    const seen = new Set<string>();
    for (const item of checks) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw fail(400, 'INVALID_ARGUMENTS', 'Each check must be an object with acId and done.');
      }
      const acId = typeof item.acId === 'string' ? item.acId.trim() : '';
      if (!acId) throw fail(400, 'INVALID_ARGUMENTS', 'Each check requires a non-empty string acId.');
      if (typeof item.done !== 'boolean') throw fail(400, 'INVALID_ARGUMENTS', `Check for "${acId}" requires a boolean done value.`);
      if (seen.has(acId)) throw fail(400, 'INVALID_ARGUMENTS', `Duplicate acId "${acId}" in checks.`);
      seen.add(acId);
      const proof = item.proof ?? null;
      if (proof !== null && (typeof proof !== 'object' || Array.isArray(proof))) {
        throw fail(400, 'INVALID_EVIDENCE', 'Evidence requires class and target');
      }
      normalized.push({ acId, done: item.done, proof });
    }
    const existing = source.getTask(taskId, opts.worktreePath ? { worktreePath: opts.worktreePath } : {});
    if (!existing) throw fail(404, 'TASK_NOT_FOUND', `Task "${taskId}" not found`);
    assertRevisions([{ taskId, expectedRevision: opts.expectedRevision }], new Map([[taskId, existing]]));
    const existingAcIds = new Set((existing.ac || []).map((a) => a.id));
    for (const item of normalized) {
      if (!existingAcIds.has(item.acId)) throw fail(404, 'AC_NOT_FOUND', `Unknown AC "${item.acId}"`);
    }
    const indexRoot = opts.worktreePath || repoDir;
    let cachedIndex: ReturnType<typeof scanTestIndex> | undefined;
    const getIndex = () => (cachedIndex ??= scanTestIndex(indexRoot, { tests: manifest.tests, board: manifest.board }));
    const proofs: TaskEvidence[] = [];
    for (const item of normalized) {
      if (item.proof !== null) {
        validateProofTarget(item.proof, manifest, indexRoot, getIndex);
        proofs.push(item.proof);
      }
    }
    const patch: TaskPatch = {
      toggleAc: normalized.map((c) => ({ id: c.acId, done: c.done })),
      ...(proofs.length ? { addEvidence: proofs } : {}),
    };
    const { task, file, revision } = source.updateTask(taskId, patch, sourceWriteOpts(opts));
    notifyMutate('tasks');
    return { ok: true as const, task, file, revision };
  }

  function planStack(target: Parameters<typeof computeStackPlan>[1], opts: ServiceOptions = {}) {
    const { preset, source, graphOpts } = resolveContext(opts);
    const planOpts: PlanOptions = opts.reviewSizeCeilingLines != null ? { ...graphOpts, reviewSizeCeilingLines: opts.reviewSizeCeilingLines } : graphOpts;
    return { ok: true as const, plan: computeStackPlan(readTasks(source, opts), target ?? preset.scope?.target ?? null, planOpts) };
  }

  function traceDependencies(taskId: string, opts: ServiceOptions = {}) {
    const { preset, source, graphOpts } = resolveContext(opts);
    const allTasks = readTasks(source, opts);
    const byId = new Map(allTasks.map((t) => [t.id, t]));
    const task = byId.get(taskId);
    if (!task) throw fail(404, 'TASK_NOT_FOUND', `Task "${taskId}" not found`);
    const plan = computeWavePlan(allTasks, graphOpts);
    const trace = createDependencyTrace(byId, plan.waveById);
    return {
      ok: true as const,
      presetId: preset.id,
      taskId: task.id,
      wave: plan.waveById[task.id] ?? 0,
      onCriticalPath: plan.criticalPath.includes(task.id),
      pendingDeps: trace.pending(task),
      pendingDetailed: trace.pendingDetailed(task),
      directUnblocks: plan.directUnblocks[task.id] || [],
      transitiveUnlockCount: plan.transitiveUnlockCount[task.id] || 0,
      contractBlockers: plan.contractBlockersById[task.id] || [],
      verifies: plan.verifiesById[task.id] || [],
      verifiedBy: plan.verifiedBy[task.id] || [],
      cue: trace.cue(task),
    };
  }

  function recommendNext(opts: ServiceOptions & RecommendOptions = {}) {
    const { preset, source, manifest, graphOpts, checkpoints } = resolveContext(opts);
    const allTasks = readTasks(source, opts);
    const scoped = preset.scope ? selectMilestoneScope(allTasks, preset.scope) : allTasks;
    const plan = computeWavePlan(scoped, graphOpts);
    const progress = computeCheckpointProgress(scoped, checkpoints, plan.waveById);
    const rec = recommendNextTasks(
      { tasks: scoped, plan, checkpoints: progress, releaseVocab: manifest.vocabularies?.release },
      opts,
    );
    return { ok: true as const, presetId: preset.id, ...rec };
  }

  function auditGraph(opts: ServiceOptions = {}) {
    const { preset, source, graphOpts, checkpoints } = resolveContext(opts);
    const allTasks = readTasks(source, opts);
    const byId = new Map(allTasks.map((t) => [t.id, t]));
    const plan = computeWavePlan(allTasks, graphOpts);
    const stageOrdering = validateStageOrdering(allTasks, checkpoints);
    const danglingDeps: { taskId: string; depId: string }[] = [];
    for (const task of allTasks) {
      const deps = task.typedDeps?.length ? task.typedDeps : (task.deps || []);
      for (const dep of deps) {
        const depId = typeof dep === 'string' ? dep : dep?.id;
        if (depId && !byId.has(depId)) danglingDeps.push({ taskId: task.id, depId });
      }
    }
    const ok = plan.cycles.length === 0 && danglingDeps.length === 0 && stageOrdering.backwards.length === 0;
    return {
      ok,
      presetId: preset.id,
      cycles: plan.cycles,
      danglingDeps,
      stageOrdering,
      criticalPath: plan.criticalPath,
      taskCount: allTasks.length,
    };
  }

  function checkReadiness(input: { taskId: string; all?: false; allowBlockedDrafts?: boolean }, opts?: ServiceOptions): SingleReadinessResult;
  function checkReadiness(input?: { taskId?: undefined; all?: boolean; allowBlockedDrafts?: boolean }, opts?: ServiceOptions): BatchReadinessResult;
  function checkReadiness(
    input?: { taskId?: string; all?: boolean; allowBlockedDrafts?: boolean },
    opts?: ServiceOptions,
  ): SingleReadinessResult | BatchReadinessResult;
  function checkReadiness(
    { taskId, all = false, allowBlockedDrafts = false }: { taskId?: string; all?: boolean; allowBlockedDrafts?: boolean } = {},
    opts: ServiceOptions = {},
  ): SingleReadinessResult | BatchReadinessResult {
    const { preset, source, manifest, repoDir } = resolveContext(opts);
    const allTasks = readTasks(source, opts);
    const evalOpts = buildReadinessEvalOptions(preset, manifest, repoDir, opts);
    if (taskId && !all) {
      const task = allTasks.find((t) => t.id === taskId);
      if (!task) throw fail(404, 'TASK_NOT_FOUND', `Task "${taskId}" not found`);
      const evaluation = evaluateTaskReadiness(task, allTasks, evalOpts);
      return { ok: true, presetId: preset.id, taskId: task.id, ...evaluation, readiness: evaluation };
    }
    const openTasks = allTasks.filter((t) => !isDone(t));
    if (allowBlockedDrafts) {
      const { cycles } = computeWavePlan(openTasks);
      if (cycles.length) throw fail(409, 'DEPENDENCY_CYCLE', `Dependency cycle detected involving: ${cycles.join(', ')}`);
    }
    const allowedBlockedDrafts: string[] = [];
    const tasks = openTasks.map((t) => {
      const { allowedBlockedDraft, ...finding } = evaluateTaskReadiness(t, allTasks, { ...evalOpts, allowBlockedDrafts });
      if (allowedBlockedDraft) allowedBlockedDrafts.push(finding.id);
      return finding;
    });
    const counts = { ready: 0, 'needs-pass': 0, blocked: 0 };
    for (const r of tasks) counts[r.verdict] = (counts[r.verdict] || 0) + 1;
    return {
      ok: true,
      presetId: preset.id,
      tasks,
      counts,
      skippedDone: allTasks.length - openTasks.length,
      ...(allowBlockedDrafts ? { allowedBlockedDrafts } : {}),
    };
  }

  function classifyTaskChange(taskId: string, { against = 'HEAD', presetId, worktreePath }: Pick<ServiceOptions, 'presetId' | 'worktreePath'> & { against?: string } = {}) {
    if (typeof against !== 'string' || !against || against.startsWith('-') || /[\s\u0000]/.test(against)) {
      throw fail(400, 'INVALID_REF', `Invalid git ref "${String(against)}"`);
    }
    const { source, repoDir } = resolveContext({ presetId, worktreePath });
    const task = source.getTask(taskId, worktreePath ? { worktreePath } : {});
    if (!task) throw fail(404, 'TASK_NOT_FOUND', `Task "${taskId}" not found`);
    if (!task.guide?.f) throw fail(400, 'NO_TASK_FILE', `Task "${task.id}" has no backing file path.`);
    const targetDir = worktreePath ? path.resolve(worktreePath) : (repoDir ? path.resolve(repoDir) : '');
    if (!targetDir || !fs.existsSync(targetDir)) throw fail(400, 'INVALID_REPO', 'Repository directory not found.');
    const realTarget = fs.realpathSync(targetDir);
    const absFile = path.resolve(realTarget, task.guide.f);
    if (!absFile.startsWith(realTarget + path.sep)) {
      throw fail(400, 'INVALID_PATH', `Task file path escapes repository: "${task.guide.f}"`);
    }
    if (!fs.existsSync(absFile)) throw fail(404, 'TASK_FILE_NOT_FOUND', `Task file not found: "${task.guide.f}"`);
    const realFile = fs.realpathSync(absFile);
    if (!realFile.startsWith(realTarget + path.sep)) {
      throw fail(400, 'INVALID_PATH', `Task file path escapes repository: "${task.guide.f}"`);
    }
    const gitOpts: ExecFileSyncOptionsWithStringEncoding = { encoding: 'utf8', env: cleanGitEnv(), stdio: ['ignore', 'pipe', 'pipe'] };
    let topLevel: string;
    try {
      topLevel = execFileSync('git', ['-C', realTarget, 'rev-parse', '--show-toplevel'], gitOpts).trim();
    } catch {
      throw fail(400, 'NOT_A_GIT_REPO', `Directory "${realTarget}" is not a git repository.`);
    }
    const gitRelPath = path.relative(fs.realpathSync(topLevel), realFile).replace(/\\/g, '/');
    if (!gitRelPath || gitRelPath === '..' || gitRelPath.startsWith('../') || path.isAbsolute(gitRelPath)) {
      throw fail(400, 'INVALID_PATH', `Task file path escapes git repository: "${task.guide.f}"`);
    }
    let baseText: string;
    try {
      baseText = execFileSync('git', ['-C', realTarget, 'show', `${against}:${gitRelPath}`], gitOpts);
    } catch {
      throw fail(404, 'BASE_TASK_NOT_FOUND', `Task "${task.id}" not found at "${against}" (${gitRelPath}).`, { taskId: task.id });
    }
    const result = classifyTaskMarkdownChange(baseText, fs.readFileSync(realFile, 'utf8'));
    return { taskId: task.id, against, ok: result.ok, kind: result.kind, violations: result.violations };
  }

  function getBoardSummary(opts: ServiceOptions = {}) {
    const { preset, source, graphOpts, checkpoints } = resolveContext(opts);
    const allTasks = readTasks(source, opts);
    const scoped = preset.scope ? selectMilestoneScope(allTasks, preset.scope) : allTasks;
    const plan = computeWavePlan(scoped, graphOpts);
    const progress = computeCheckpointProgress(scoped, checkpoints, plan.waveById);
    const waves: Record<number, string[]> = {};
    let done = 0;
    let inProgress = 0;
    let ready = 0;
    let blocked = 0;
    for (const task of scoped) {
      if (isDone(task)) { done += 1; continue; }
      const statusLower = String(task.status || '').trim().toLowerCase();
      if (statusLower === 'in progress') inProgress += 1;
      const wave = plan.waveById[task.id] ?? 0;
      (waves[wave] ??= []).push(task.id);
      if (wave === 1) ready += 1;
      else if (wave > 1) blocked += 1;
    }
    return {
      ok: true as const,
      presetId: preset.id,
      project: config.project || preset.name || preset.id,
      counts: { total: scoped.length, open: scoped.length - done, done, inProgress, ready, blocked },
      criticalPath: plan.criticalPath,
      cycles: plan.cycles,
      waves,
      checkpoints: progress,
    };
  }

  return {
    getTask,
    listTasks,
    createTask,
    updateTask,
    relinkDeps,
    splitTask,
    toggleCheck,
    toggleAc: toggleCheck,
    toggleAcs,
    planStack,
    traceDependencies,
    recommendNext,
    auditGraph,
    checkReadiness,
    classifyTaskChange,
    getBoardSummary,
  };
}
