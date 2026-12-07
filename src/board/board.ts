// Open Core board service assembling snapshots, auto-waves, capability rollups, traceability, and live file watches.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSourceLocation, resolveTaskSource, type TaskSource, type TaskSourceTask } from '../app/task-source.mjs';
import { createDocsService } from '../docs/service.js';
import { readDocsTree } from '../docs/store.js';
import { buildCapabilityMap, type CapabilityDocInput, type CapabilityMap, type CapabilityTaskInput } from '../domain/capability-map.js';
import { isOwningWorktree } from '../domain/dependency-trace.mjs';
import { buildTaskStatus, type TaskStatus } from '../domain/task-status.js';
import { computeAutoWaves, isOpenTaskStatus, type AutoWave, type AutoWavePlan } from '../domain/waves.js';
import { computeCheckpointProgress, computeWavePlan, selectMilestoneScope, type Checkpoint, type WavePlan } from '../tasks/graph.js';
import { DEFAULT_MANIFEST, loadProjectManifest } from '../tasks/manifest.js';
import { createTaskService, type TaskServiceConfig, type TaskServiceManifest, type TaskServicePreset } from '../tasks/service.js';
import { assertRepoWorktreePath } from '../tasks/store.js';
import type { AcceptanceCriterion, TaskEvidence, TaskSections, TypedDependency } from '../tasks/task.js';
import { createBoardGit, type BoardGitObservers, type LandedCommitObservation, type LinkedWorktree, type TaskPullRequest } from './git.js';
import { createNotesStore } from './notes.js';
import { getBoardTaskVocabulary, resolveProjectRoots, stateSlug } from './projects.js';

export type BoardPreset = { id: string; name?: string; description?: string };
export type BoardSeamInfo = { id: string; label?: string; detail?: string };
export type BoardSeamConfig = BoardSeamInfo & { matchIds?: readonly string[]; matchPrefixes?: readonly string[]; matchLabels?: readonly string[] };
export type BoardTraceability = ReturnType<ReturnType<typeof createDocsService>['auditDocs']>;
export type BoardCheckpointProgress = ReturnType<typeof computeCheckpointProgress>[number];
export type BoardTaskVocab = ReturnType<typeof getBoardTaskVocabulary>;
export type BoardChangeEvent = { type: 'change'; reason: string; at: string };

type BoardManifest = TaskServiceManifest & { board?: TaskServiceManifest['board'] & { northStars?: readonly unknown[] } };

export interface BoardConfig extends TaskServiceConfig {
  project?: string;
  projectSlug?: string;
  description?: string;
  repo?: string;
  livePort?: number;
  presets?: readonly TaskServicePreset[];
  notesFile?: string;
  watch?: boolean;
  fetchRemote?: boolean;
  observePrs?: boolean;
  pollPrsMs?: number;
  northStars?: readonly unknown[];
  releasedTags?: readonly string[];
}

export interface BoardTask extends Omit<TaskSourceTask, 'deps' | 'typedDeps'> {
  id: string;
  title: string;
  status: string;
  parent?: string;
  kind?: string;
  area?: string;
  vertical?: string;
  slice?: string;
  capability?: string | readonly string[];
  milestone?: string;
  release?: string;
  horizon?: string;
  priority?: string;
  lane?: string;
  seam?: string;
  ops?: boolean;
  deps?: readonly string[];
  typedDeps?: readonly TypedDependency[];
  docs?: readonly string[];
  evidence?: readonly TaskEvidence[];
  ac?: readonly AcceptanceCriterion[];
  labels?: readonly string[];
  aliases?: readonly string[];
  sections?: TaskSections;
  revision?: string;
  createdAt?: string;
  updatedAt?: string;
  worktrees: LinkedWorktree[];
  prs: TaskPullRequest[];
  mergedPrs?: TaskPullRequest[];
  landedCommits?: LandedCommitObservation[];
  taskStatus: TaskStatus;
}

export interface BoardSnapshot {
  project: string;
  projectSlug: string;
  repo?: string;
  revision?: string;
  activePreset: string;
  presets: BoardPreset[];
  sourceType: string;
  sourceRef?: string;
  writable: boolean;
  tasks: BoardTask[];
  plan: WavePlan;
  autoWaves: AutoWavePlan;
  waves: readonly AutoWave[];
  capabilityMap: CapabilityMap;
  traceability?: BoardTraceability;
  notes: Record<string, string>;
  seams: Record<string, BoardSeamInfo>;
  checkpoints: BoardCheckpointProgress[];
  lanes: WavePlan['lanes'];
  northStars: readonly unknown[];
  taskVocab: BoardTaskVocab;
  releaseVocab?: { shape?: string; beingCut?: string; cutNext?: string };
  releasedTags?: readonly string[];
  generatedAt: string;
}

export interface BoardObservers extends BoardGitObservers {
  notesReader?: { read(): Record<string, unknown> };
  notesStore?: ReturnType<typeof createNotesStore>;
  resolveSource?: (preset: TaskServicePreset) => TaskSource;
}

const CAPABILITY_DOC_KINDS = new Set(['capability', 'spec', 'slice']);
const ACTIVE_TASK_STATUSES = new Set(['in progress', 'in_progress', 'in-progress', 'active', 'in review', 'in_review']);
const WATCH_DEBOUNCE_MS = 80;
const fail = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });

function loadManifestSafe(dir: string | undefined): BoardManifest | null {
  if (!dir) return null;
  try {
    return loadProjectManifest(dir) as BoardManifest | null;
  } catch {
    return null;
  }
}

function defaultPresets(config: BoardConfig): TaskServicePreset[] {
  if (config.presets?.length) return [...config.presets];
  if (!config.repo) return [];
  const repo = path.resolve(config.repo);
  const hasWaveboard = Boolean(loadManifestSafe(repo)) || fs.existsSync(path.join(repo, '.waveboard', 'tasks'));
  return [{
    id: 'default',
    name: config.project || path.basename(repo),
    source: hasWaveboard ? { type: 'waveboard', repo } : { type: 'backlog', root: repo },
  }];
}

function normalizeTaskDeps(task: Pick<TaskSourceTask, 'deps' | 'typedDeps'>): { deps: string[]; typedDeps: TypedDependency[] } {
  const raw = Array.isArray(task.typedDeps) && task.typedDeps.length ? task.typedDeps : (task.deps || []);
  const typedDeps: TypedDependency[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const id = typeof item === 'string' ? item.trim() : String(item?.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const kind = typeof item === 'object' && item?.kind && ['requires', 'contract', 'verifies', 'soft'].includes(item.kind)
      ? (item.kind as TypedDependency['kind'])
      : 'requires';
    typedDeps.push({ id, kind });
  }
  return { deps: typedDeps.map((d) => d.id), typedDeps };
}

function hardDepIds(task: Pick<TaskSourceTask, 'deps' | 'typedDeps'>): string[] {
  return normalizeTaskDeps(task).typedDeps.filter((d) => d.kind === 'requires' || d.kind === 'contract').map((d) => d.id);
}

function normalizeNotes(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw || {})) if (typeof v === 'string' && v.trim()) out[k] = v;
  return out;
}

function normalizeSeamsMap(seams: readonly BoardSeamConfig[] | undefined): Record<string, BoardSeamInfo> {
  const out: Record<string, BoardSeamInfo> = {};
  for (const seam of seams || []) {
    if (!seam?.id) continue;
    out[seam.id] = { id: seam.id, ...(seam.label ? { label: seam.label } : {}), ...(seam.detail ? { detail: seam.detail } : {}) };
  }
  return out;
}

function mergeCapabilities(cap: string | readonly string[] | undefined, slice: string | undefined): string[] | undefined {
  const list: string[] = [];
  if (Array.isArray(cap)) list.push(...cap.filter((c): c is string => typeof c === 'string' && Boolean(c.trim())));
  else if (typeof cap === 'string' && cap.trim()) list.push(cap.trim());
  if (typeof slice === 'string' && slice.trim() && !list.includes(slice.trim())) list.push(slice.trim());
  return list.length ? list : undefined;
}

function collectCapabilityDocs(boardRoot: string | undefined, manifest: TaskServiceManifest): CapabilityDocInput[] {
  if (!boardRoot || !fs.existsSync(boardRoot)) return [];
  try {
    return readDocsTree(boardRoot, manifest).docs
      .filter((doc) => doc.id && CAPABILITY_DOC_KINDS.has(doc.kind))
      .map((doc) => ({ id: doc.id, title: doc.title || doc.id, filePath: doc.filePath, anchor: doc.filePath }));
  } catch {
    return [];
  }
}

function resolveNotesPath(config: BoardConfig, projectName: string): string {
  if (config.notesFile) {
    return path.isAbsolute(config.notesFile) || !config.repo ? path.resolve(config.notesFile) : path.resolve(config.repo, config.notesFile);
  }
  return path.join(os.homedir(), '.local/share/waveboard/notes', `${stateSlug(projectName)}-notes.json`);
}

function safeWatchDir(dir: string, onEvent: () => void): fs.FSWatcher | null {
  if (!dir || !fs.existsSync(dir)) return null;
  for (const opts of [{ recursive: true }, undefined]) {
    try {
      const watcher = opts ? fs.watch(dir, opts, onEvent) : fs.watch(dir, onEvent);
      watcher.unref?.();
      return watcher;
    } catch {}
  }
  return null;
}

export function createBoardService(config: BoardConfig = {}, observers: BoardObservers = {}) {
  const presets = defaultPresets(config);
  const projectName = config.project || presets[0]?.name || (config.repo ? path.basename(path.resolve(config.repo)) : 'Waveboard');
  const projectSlug = config.projectSlug || stateSlug(projectName);
  const git = createBoardGit(config, observers);
  const notesStore = observers.notesStore || createNotesStore(resolveNotesPath(config, projectName));
  const notesReader = observers.notesReader || notesStore;

  const listeners = new Set<(event: BoardChangeEvent) => void>();
  const watchers: fs.FSWatcher[] = [];
  const watchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let watching = false;

  const resolveSource = (preset: TaskServicePreset): TaskSource =>
    observers.resolveSource ? observers.resolveSource(preset) : resolveTaskSource(preset, config, { fetchGitRef: observers.fetchGitRef });

  function resolvePreset(presetId?: string): TaskServicePreset {
    if (!presets.length) throw fail(400, 'NO_PRESET', 'No milestone presets configured');
    if (!presetId) return presets[0];
    const found = presets.find((p) => p.id === presetId);
    if (!found) throw fail(404, 'PRESET_NOT_FOUND', `Preset "${presetId}" not found`);
    return found;
  }

  function notify(reason = 'change') {
    const event: BoardChangeEvent = { type: 'change', reason, at: new Date().toISOString() };
    for (const listener of listeners) {
      try { listener(event); } catch {}
    }
  }

  function subscribe(fn: (event: BoardChangeEvent) => void) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }

  const taskService = createTaskService({
    config: { ...config, project: projectName, presets },
    presets,
    resolveSource,
    onMutate: (reason) => notify(reason),
  });

  function getDocsService(presetId?: unknown, opts?: { worktreePath?: unknown }) {
    const preset = resolvePreset(typeof presetId === 'string' && presetId ? presetId : undefined);
    const { boardRoot } = resolveProjectRoots(preset, config);
    const baseRepo = boardRoot || config.repo || '';
    const worktreePath = opts?.worktreePath !== undefined ? assertRepoWorktreePath(opts.worktreePath, baseRepo) : undefined;
    const repoDir = worktreePath || baseRepo || process.cwd();
    const source = resolveSource(preset);
    const loadTasks = () => {
      const tasks = source.listTasks(worktreePath ? { worktreePath } : {}) as TaskSourceTask[];
      return Array.isArray(tasks) ? tasks : [];
    };
    return createDocsService({ repoDir, loadTasks, onMutate: (reason) => notify(reason) });
  }

  async function getSnapshot(presetId?: string, forceRefresh = false): Promise<BoardSnapshot> {
    const preset = resolvePreset(presetId);
    const loc = resolveSourceLocation(preset, config);
    const { boardRoot } = resolveProjectRoots(preset, config);
    const manifest = (loadManifestSafe(boardRoot) || config.manifest || DEFAULT_MANIFEST) as BoardManifest;
    const source = resolveSource(preset);

    if (forceRefresh || config.fetchRemote !== false) await git.maybeFetchRemote(preset, forceRefresh);

    const rawTasks = await source.listTasks();
    const allTasks = Array.isArray(rawTasks) ? rawTasks : [];
    const scopedTasks = preset.scope ? selectMilestoneScope(allTasks, preset.scope) : allTasks;
    const lanes = preset.lanes || config.lanes || manifest.board?.lanes || [];
    const seamRules = (preset.seams || config.seams || manifest.board?.seams || []) as readonly BoardSeamConfig[];
    const checkpoints = (preset.checkpoints || config.checkpoints || manifest.board?.checkpoints || []) as readonly Checkpoint[];

    const plan = computeWavePlan(scopedTasks, { lanes, seams: seamRules, target: preset.scope?.target || null });
    const checkpointProgress = computeCheckpointProgress(scopedTasks, checkpoints, plan.waveById);
    const baseRef = loc.ref || manifest.board?.defaultRef || 'origin/main';
    const knownIds = scopedTasks.map((t) => t.id);

    const emptyWorktrees = (): { byId: Record<string, LinkedWorktree[]>; raw: readonly unknown[]; linked?: LinkedWorktree[] } => ({ byId: {}, raw: [], linked: [] });
    const [revision, wtObs, prObs] = await Promise.all([
      boardRoot ? git.resolveGitCommit(boardRoot, loc.ref || 'HEAD').catch(() => null) : Promise.resolve(null),
      boardRoot ? git.observeWorktrees(boardRoot, scopedTasks, baseRef).catch(emptyWorktrees) : Promise.resolve(emptyWorktrees()),
      Promise.resolve(git.observePullRequests(boardRoot, knownIds, forceRefresh)),
    ]);

    const notes = normalizeNotes(notesReader.read());
    const byId = new Map(scopedTasks.map((t) => [t.id, t]));
    const activeSeamHolders = new Map<string, string>();

    const tasks: BoardTask[] = scopedTasks.map((task) => {
      const taskWorktrees = wtObs.byId[task.id] || [];
      const openPrs = prObs.open.byId[task.id] || [];
      const mergedPrs = prObs.merged.byId[task.id] || [];
      const { deps, typedDeps } = normalizeTaskDeps(task);
      const openDependencies = hardDepIds(task).filter((depId) => {
        const dep = byId.get(depId);
        return !dep || isOpenTaskStatus(dep.status || '');
      });
      const ac = (task as Partial<BoardTask>).ac || [];
      const lane = plan.laneById[task.id] || task.lane;
      const seam = plan.seamById[task.id] || task.seam;
      const status = String(task.status || 'To Do');
      const taskStatus = buildTaskStatus({
        taskId: task.id,
        status,
        pullRequests: [...openPrs, ...mergedPrs],
        worktrees: taskWorktrees,
        openDependencies,
        uncheckedCriteria: ac.filter((item) => !item.done).length,
        taskNote: notes[task.id],
        asOf: { ...(prObs.open.asOf ? { pullRequests: prObs.open.asOf } : {}) },
      });

      const isActive = isOpenTaskStatus(status) && (
        ACTIVE_TASK_STATUSES.has(status.trim().toLowerCase()) || taskWorktrees.some(isOwningWorktree) || openPrs.length > 0
      );
      if (seam && isActive && !activeSeamHolders.has(seam)) activeSeamHolders.set(seam, task.id);

      return {
        ...task,
        id: task.id,
        title: String(task.title || task.id),
        status,
        deps,
        typedDeps,
        ...(lane ? { lane } : {}),
        ...(seam ? { seam } : {}),
        worktrees: taskWorktrees,
        prs: openPrs,
        ...(mergedPrs.length ? { mergedPrs } : {}),
        taskStatus,
      };
    });

    const autoWaves = computeAutoWaves(
      tasks.map((task) => ({ id: task.id, status: task.status, deps: hardDepIds(task), seam: task.seam })),
      { activeSeamHolders },
    );

    const capabilityInputs: CapabilityTaskInput[] = tasks.map((task) => ({
      id: task.id, title: task.title, status: task.status, capability: mergeCapabilities(task.capability, task.slice),
      docs: task.docs, labels: task.labels, ac: task.ac, evidence: task.evidence,
    }));
    const capabilityMap = buildCapabilityMap({ capabilities: collectCapabilityDocs(boardRoot, manifest), tasks: capabilityInputs });

    let traceability: BoardTraceability | undefined;
    if (boardRoot && fs.existsSync(boardRoot)) {
      try { traceability = getDocsService(preset.id).auditDocs({ manifest, tasks: scopedTasks, wavePlan: plan }); }
      catch { traceability = undefined; }
    }

    return {
      project: projectName,
      projectSlug,
      ...(boardRoot ? { repo: boardRoot } : {}),
      ...(revision ? { revision } : {}),
      activePreset: preset.id,
      presets: presets.map((p) => ({ id: p.id, ...(p.name ? { name: p.name } : {}) })),
      sourceType: loc.type,
      ...(loc.ref ? { sourceRef: loc.ref } : {}),
      writable: Boolean(source.capabilities.write),
      tasks,
      plan,
      autoWaves,
      waves: autoWaves.waves,
      capabilityMap,
      ...(traceability ? { traceability } : {}),
      notes,
      seams: normalizeSeamsMap(seamRules),
      checkpoints: checkpointProgress,
      lanes: plan.lanes,
      northStars: config.northStars ?? manifest.board?.northStars ?? [],
      taskVocab: getBoardTaskVocabulary(boardRoot, manifest),
      ...(manifest.vocabularies?.release ? { releaseVocab: manifest.vocabularies.release } : {}),
      ...(config.releasedTags ? { releasedTags: config.releasedTags } : {}),
      generatedAt: new Date().toISOString(),
    };
  }

  async function refresh(presetId?: string): Promise<BoardSnapshot> {
    git.clearCaches();
    const snapshot = await getSnapshot(presetId, true);
    notify('refresh');
    return snapshot;
  }

  function scheduleNotify(reason: string) {
    const prev = watchTimers.get(reason);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => { watchTimers.delete(reason); notify(reason); }, WATCH_DEBOUNCE_MS);
    timer.unref?.();
    watchTimers.set(reason, timer);
  }

  function startWatching() {
    if (watching || config.watch === false) return;
    watching = true;
    const seen = new Set<string>();
    for (const preset of presets) {
      const { boardRoot } = resolveProjectRoots(preset, config);
      if (!boardRoot || !fs.existsSync(boardRoot)) continue;
      const manifest = (loadManifestSafe(boardRoot) || config.manifest || DEFAULT_MANIFEST) as BoardManifest;
      const tasksDir = path.resolve(boardRoot, preset.source?.tasksSubdir || manifest.paths?.tasks || '.waveboard/tasks');
      const docsDir = path.resolve(boardRoot, manifest.paths?.docs || 'docs');
      for (const [dir, reason] of [[tasksDir, 'tasks'], [docsDir, 'docs']] as const) {
        if (seen.has(dir)) continue;
        seen.add(dir);
        const watcher = safeWatchDir(dir, () => scheduleNotify(reason));
        if (watcher) watchers.push(watcher);
      }
    }
  }

  function stop() {
    watching = false;
    for (const timer of watchTimers.values()) clearTimeout(timer);
    watchTimers.clear();
    while (watchers.length) {
      try { watchers.pop()?.close(); } catch {}
    }
    listeners.clear();
  }

  if (config.watch !== false) startWatching();

  return {
    config: { ...config, project: projectName, projectSlug, presets },
    taskService, notesStore, getDocsService, getSnapshot, refresh, subscribe, notify, startWatching, stop,
  };
}

export type BoardService = ReturnType<typeof createBoardService>;
