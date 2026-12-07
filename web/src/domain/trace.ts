import type { BoardLane, BoardTask, DependencyInput, DependencyKind, TypedDependency, WavePlan } from '../api-contract';

export interface DependencyTraceTask {
  readonly id: string;
  readonly status?: unknown;
  readonly deps?: readonly DependencyInput[] | null;
  readonly typedDeps?: readonly DependencyInput[] | null;
  readonly ops?: unknown;
}

export type DependencyCue =
  | { readonly kind: 'done'; readonly text: string }
  | { readonly kind: 'active'; readonly text: string }
  | { readonly kind: 'ready'; readonly text: string }
  | { readonly kind: 'waiting'; readonly text: string; readonly pending: string[] };

const DEP_RANK: Record<DependencyKind, number> = { contract: 3, requires: 2, verifies: 1, soft: 0 };
const HARD_DEP_KINDS = new Set<DependencyKind>(['requires', 'contract']);

export function isRepoDone(task: { status?: unknown }): boolean {
  return String(task.status ?? '').trim().toLowerCase() === 'done';
}

export function normalizeTypedDeps(task?: Pick<DependencyTraceTask, 'typedDeps' | 'deps'>): TypedDependency[] {
  const raw: readonly DependencyInput[] =
    Array.isArray(task?.typedDeps) && task.typedDeps.length
      ? task.typedDeps
      : Array.isArray(task?.deps)
        ? task.deps
        : [];
  const seen = new Map<string, TypedDependency>();
  for (const item of raw) {
    const id = typeof item === 'string' ? item.trim() : String(item?.id ?? '').trim();
    if (!id) continue;
    const rawKind = typeof item === 'object' && item?.kind ? item.kind : 'requires';
    const kind: DependencyKind = Object.hasOwn(DEP_RANK, rawKind) ? (rawKind as DependencyKind) : 'requires';
    const prev = seen.get(id);
    if (!prev || DEP_RANK[kind] > DEP_RANK[prev.kind]) seen.set(id, { id, kind });
  }
  return [...seen.values()];
}

export function formatWaveLabel(wave: number | null | undefined): string {
  if (wave === null || wave === undefined || !Number.isFinite(wave) || wave < 0) return '';
  const depth = Math.trunc(wave);
  if (depth === 0) return 'Completed';
  if (depth === 1) return 'Ready now';
  if (depth === 2) return 'Next up';
  return `${depth - 1} steps out`;
}

export function hasScopeLabel(task: Pick<BoardTask, 'labels' | 'release'>, label: string): boolean {
  if ((task.labels ?? []).includes(label)) return true;
  return label.startsWith('release:') && Boolean(task.release) && task.release === label.slice('release:'.length);
}

function recommendationHorizon(task: Pick<BoardTask, 'horizon' | 'labels'>): string | undefined {
  return (
    task.horizon?.trim().toLowerCase() ||
    task.labels?.find((label) => label.startsWith('horizon:'))?.slice('horizon:'.length)
  );
}

export function isInDefaultRecommendationScope(
  task: Pick<BoardTask, 'horizon' | 'labels' | 'release'>,
  release?: string,
): boolean {
  return (
    recommendationHorizon(task) !== 'later' &&
    (!release?.trim() || hasScopeLabel(task, `release:${release.trim()}`))
  );
}

export function computeWavePlan(
  tasks: readonly Pick<BoardTask, 'id' | 'status' | 'deps' | 'typedDeps' | 'lane' | 'seam' | 'labels'>[],
  options: { target?: string | null; lanes?: readonly BoardLane[] } = {},
): WavePlan {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const waveById: Record<string, number> = {};
  const pathById: Record<string, string[]> = {};
  const cycles: string[] = [];
  const visiting = new Set<string>();

  const hardDeps = (task: Pick<DependencyTraceTask, 'typedDeps' | 'deps'>) =>
    normalizeTypedDeps(task)
      .filter((dep) => HARD_DEP_KINDS.has(dep.kind))
      .map((dep) => dep.id);

  function solve(id: string): { w: number; path: string[] } {
    if (Object.hasOwn(waveById, id)) return { w: waveById[id], path: pathById[id] };
    const task = byId.get(id);
    if (!task || isRepoDone(task)) {
      waveById[id] = 0;
      pathById[id] = [];
      return { w: 0, path: [] };
    }
    if (visiting.has(id)) {
      cycles.push(id);
      return { w: 1, path: [id] };
    }
    visiting.add(id);
    let bestW = 0;
    let bestPath: string[] = [];
    for (const depId of hardDeps(task)) {
      const dep = byId.get(depId);
      if (!dep || isRepoDone(dep)) continue;
      const res = solve(depId);
      if (res.w > bestW) {
        bestW = res.w;
        bestPath = res.path;
      }
    }
    visiting.delete(id);
    waveById[id] = bestW + 1;
    pathById[id] = [...bestPath, id];
    return { w: waveById[id], path: pathById[id] };
  }

  for (const task of tasks) solve(task.id);

  const waveLabelById: Record<string, string> = {};
  for (const [id, wave] of Object.entries(waveById)) waveLabelById[id] = formatWaveLabel(wave);

  const directUnblocks: Record<string, string[]> = {};
  const contractBlockersById: Record<string, string[]> = {};
  const verifiesById: Record<string, string[]> = {};
  const verifiedBy: Record<string, string[]> = {};
  for (const task of tasks) directUnblocks[task.id] = [];

  for (const task of tasks) {
    for (const { id: depId, kind } of normalizeTypedDeps(task)) {
      if (kind === 'verifies') {
        (verifiesById[task.id] ??= []).push(depId);
        (verifiedBy[depId] ??= []).push(task.id);
      }
      if (isRepoDone(task)) continue;
      if (HARD_DEP_KINDS.has(kind) && directUnblocks[depId]) directUnblocks[depId].push(task.id);
      if (kind === 'contract') {
        const dep = byId.get(depId);
        if (!dep || !isRepoDone(dep)) (contractBlockersById[task.id] ??= []).push(depId);
      }
    }
  }

  const transitiveUnlockCount: Record<string, number> = {};
  for (const task of tasks) {
    const seen = new Set<string>();
    const stack = [...(directUnblocks[task.id] ?? [])];
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || seen.has(cur)) continue;
      seen.add(cur);
      for (const nxt of directUnblocks[cur] ?? []) {
        if (!seen.has(nxt)) stack.push(nxt);
      }
    }
    transitiveUnlockCount[task.id] = seen.size;
  }

  let criticalPath: string[] = [];
  if (options.target && pathById[options.target]) {
    criticalPath = pathById[options.target];
  } else {
    for (const task of tasks) {
      const candidate = pathById[task.id] ?? [];
      if (candidate.length > criticalPath.length) criticalPath = candidate;
    }
  }

  const laneById: Record<string, string> = {};
  const seamById: Record<string, string> = {};
  const discoveredLanes = new Map<string, BoardLane>((options.lanes ?? []).map((lane) => [lane.id, lane]));

  for (const task of tasks) {
    const areaLabel = (task.labels ?? []).find((label) => label.startsWith('area:'));
    const laneId = task.lane || (areaLabel ? `area_${areaLabel.slice(5)}` : 'general');
    laneById[task.id] = laneId;
    if (!discoveredLanes.has(laneId)) {
      const cleanName = laneId.replace(/^area_/, '').replace(/[-_]/g, ' ');
      const title = cleanName.charAt(0).toUpperCase() + cleanName.slice(1);
      discoveredLanes.set(laneId, { id: laneId, code: title, name: title, note: 'Auto-grouped lane.' });
    }
    if (task.seam) seamById[task.id] = task.seam;
  }

  return {
    waveById,
    waveLabelById,
    directUnblocks,
    transitiveUnlockCount,
    criticalPath,
    cycles: [...new Set(cycles)],
    laneById,
    seamById,
    lanes: [...discoveredLanes.values()],
    contractBlockersById,
    verifiesById,
    verifiedBy,
  };
}

export function createDependencyTrace<T extends DependencyTraceTask>(
  byId: ReadonlyMap<string, T>,
  waveById?: Readonly<Record<string, number>> | null,
  localChecked: Readonly<Record<string, unknown>> = {},
) {
  function pendingDetailed(task: T, assumedDone?: ReadonlySet<string>) {
    return normalizeTypedDeps(task).filter(({ id, kind }) => {
      if (!HARD_DEP_KINDS.has(kind) || assumedDone?.has(id)) return false;
      const dep = byId.get(id);
      return !dep || !isRepoDone(dep);
    });
  }

  function pending(task: T, assumedDone?: ReadonlySet<string>): string[] {
    return pendingDetailed(task, assumedDone).map((dep) => dep.id);
  }

  function cue(task: T, assumedDone?: ReadonlySet<string>): DependencyCue {
    if (assumedDone?.has(task.id)) return { kind: 'done', text: 'Finished in preview' };
    if (isRepoDone(task)) return { kind: 'done', text: 'Done' };
    if (localChecked[task.id]) return { kind: 'done', text: 'Checked locally' };
    const status = String(task.status ?? '').trim().toLowerCase();
    if (status === 'in progress' || status === 'in_progress' || status === 'in-progress' || status === 'in review') {
      return { kind: 'active', text: status === 'in review' ? 'In review' : 'In progress' };
    }
    const blockers = pending(task, assumedDone);
    const count = blockers.length;
    const hardDeps = normalizeTypedDeps(task).filter((dep) => HARD_DEP_KINDS.has(dep.kind));
    const waveOne = waveById?.[task.id] === 1 || hardDeps.some((dep) => assumedDone?.has(dep.id));
    if (status === 'to do' && !task.ops && !count && waveOne) return { kind: 'ready', text: 'Ready to pick up' };
    return {
      kind: 'waiting',
      text: count ? `Waits for ${count} ${count === 1 ? 'task' : 'tasks'}` : status === 'draft' ? 'Draft' : 'Check prerequisites',
      pending: blockers,
    };
  }

  function findPrerequisitePath(task: T, matches: (item: T) => boolean, excluded: string[] = []): T[] | null {
    const seen = new Set([task.id, ...excluded]);
    const queue: { task: T; path: T[] }[] = [{ task, path: [] }];
    for (const current of queue) {
      for (const id of pending(current.task)) {
        const prerequisite = byId.get(id);
        if (!prerequisite || seen.has(id)) continue;
        seen.add(id);
        const path = [...current.path, prerequisite];
        if (matches(prerequisite)) return path;
        queue.push({ task: prerequisite, path });
      }
    }
    return null;
  }

  function pickupPath(taskId: string, selectedId = taskId, readyId?: string): T[] | null {
    const task = byId.get(taskId);
    const selected = byId.get(selectedId);
    if (!task || !selected) return null;
    const lead = selectedId === taskId ? [] : findPrerequisitePath(task, (item) => item.id === selectedId);
    if (!lead) return null;
    const ready = (item: T) => (!readyId || item.id === readyId) && cue(item).kind === 'ready';
    if (lead.length && ready(selected)) return lead.reverse().concat(task);
    const tail = findPrerequisitePath(selected, ready, [taskId, ...lead.map((item) => item.id)]);
    return tail ? lead.concat(tail).reverse().concat(task) : null;
  }

  function completionOutcome(task: T, assumedDone?: ReadonlySet<string>) {
    const before = cue(task);
    const after = cue(task, assumedDone);
    const detailedAfter = pendingDetailed(task, assumedDone);
    return {
      task,
      before,
      after,
      blockersBefore: pending(task),
      blockersAfter: detailedAfter.map((dep) => dep.id),
      hardContractBlockers: detailedAfter.filter((dep) => dep.kind === 'contract').map((dep) => dep.id),
      becomesReady: before.kind !== 'ready' && after.kind === 'ready',
    };
  }

  return { pending, pendingDetailed, cue, pickupPath, completionOutcome };
}
