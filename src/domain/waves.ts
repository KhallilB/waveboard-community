export interface WaveTaskInput {
  readonly id: string;
  readonly status: string;
  readonly deps?: readonly string[] | null;
  readonly seam?: string | null;
}

export interface SerializedReason {
  readonly seam: string;
  readonly holderId?: string;
  readonly recommendedFirstId: string;
}

export interface WaveTask {
  readonly id: string;
  readonly wave: number;
  readonly seam?: string;
  readonly openDepIds: readonly string[];
  readonly unlockCount: number;
  readonly downstreamDepth: number;
  readonly parallelSafe: boolean;
  readonly serializedReason?: SerializedReason;
}

export interface AutoWave {
  readonly wave: number;
  readonly tasks: readonly WaveTask[];
}

export interface InvalidWaveTask {
  readonly taskId: string;
  readonly reason: 'cycle' | 'missing_dependency';
  readonly missingIds?: readonly string[];
  readonly cycleIds?: readonly string[];
}

export interface AutoWaveOptions {
  readonly activeSeamHolders?: ReadonlyMap<string, string>;
}

export interface AutoWavePlan {
  readonly waves: readonly AutoWave[];
  readonly waveById: Readonly<Record<string, number>>;
  readonly invalid: readonly InvalidWaveTask[];
}

type MetricNode = Omit<WaveTask, 'parallelSafe' | 'serializedReason'>;

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const comparePriority = (a: MetricNode, b: MetricNode): number =>
  b.downstreamDepth - a.downstreamDepth || b.unlockCount - a.unlockCount || compareIds(a.id, b.id);

function normalizeDeps(deps?: readonly string[] | null): string[] {
  if (!deps?.length) return [];
  const unique = new Set<string>();
  for (const dep of deps) {
    const trimmed = dep.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique].sort(compareIds);
}

/** Return true for every status except Done (case-insensitive); In review still blocks downstream tasks. */
export function isOpenTaskStatus(status: string): boolean {
  return String(status ?? '').trim().toLowerCase() !== 'done';
}

function findCycleIds(
  startId: string,
  cyclicSet: ReadonlySet<string>,
  openDepsById: ReadonlyMap<string, readonly string[]>,
): string[] {
  const stack: string[] = [];
  const indexInStack = new Map<string, number>();
  let current: string | undefined = startId;
  while (current !== undefined) {
    const hit = indexInStack.get(current);
    if (hit !== undefined) return stack.slice(hit).sort(compareIds);
    indexInStack.set(current, stack.length);
    stack.push(current);
    const deps: readonly string[] = openDepsById.get(current) ?? [];
    current = deps.find((depId) => cyclicSet.has(depId));
  }
  return [startId];
}

function annotateWave(nodes: readonly MetricNode[], activeSeamHolders?: ReadonlyMap<string, string>): WaveTask[] {
  const bySeam = new Map<string, MetricNode[]>();
  for (const node of nodes) {
    if (!node.seam) continue;
    const group = bySeam.get(node.seam) ?? [];
    group.push(node);
    bySeam.set(node.seam, group);
  }

  const reasons = new Map<string, SerializedReason>();
  for (const [seam, group] of bySeam) {
    group.sort(comparePriority);
    const holderId = activeSeamHolders?.get(seam)?.trim() || undefined;
    const recommendedFirstId = holderId && group.some((n) => n.id === holderId) ? holderId : group[0].id;
    for (const node of group) {
      if (holderId) {
        if (node.id !== holderId) reasons.set(node.id, { seam, holderId, recommendedFirstId });
      } else if (group.length > 1 && node.id !== recommendedFirstId) {
        reasons.set(node.id, { seam, recommendedFirstId });
      }
    }
  }

  return [...nodes].sort(comparePriority).map((node) => {
    const serializedReason = reasons.get(node.id);
    return {
      ...node,
      parallelSafe: serializedReason === undefined,
      ...(serializedReason ? { serializedReason } : {}),
    };
  });
}

/** Partition open tasks into deterministic topological waves and annotate per-wave seam parallel safety. */
export function computeAutoWaves(tasks: readonly WaveTaskInput[], options?: AutoWaveOptions): AutoWavePlan {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const openTasks = [...byId.values()].filter((task) => isOpenTaskStatus(task.status));
  if (openTasks.length === 0) return { waves: [], waveById: {}, invalid: [] };

  const openDepsById = new Map<string, string[]>();
  const openDependents = new Map<string, string[]>(openTasks.map((t) => [t.id, []]));
  const missingById = new Map<string, Set<string>>();

  for (const task of openTasks) {
    const openDeps: string[] = [];
    for (const depId of normalizeDeps(task.deps)) {
      const depTask = byId.get(depId);
      if (!depTask) {
        const set = missingById.get(task.id) ?? new Set<string>();
        set.add(depId);
        missingById.set(task.id, set);
      } else if (isOpenTaskStatus(depTask.status)) {
        openDeps.push(depId);
        openDependents.get(depId)?.push(task.id);
      }
    }
    openDepsById.set(task.id, openDeps);
  }

  // Propagate missing_dependency to downstream tasks so none silently disappear.
  const missingQueue = [...missingById.keys()];
  for (let head = 0; head < missingQueue.length; head++) {
    const upstream = missingById.get(missingQueue[head]);
    if (!upstream) continue;
    for (const depId of openDependents.get(missingQueue[head]) ?? []) {
      const target = missingById.get(depId) ?? new Set<string>();
      const prevSize = target.size;
      for (const m of upstream) target.add(m);
      if (!missingById.has(depId) || target.size > prevSize) {
        missingById.set(depId, target);
        missingQueue.push(depId);
      }
    }
  }

  const remaining = openTasks.filter((task) => !missingById.has(task.id));
  const inDegree = new Map<string, number>();
  const waveNum = new Map<string, number>();
  const topoOrder: string[] = [];
  for (const task of remaining) {
    const count = (openDepsById.get(task.id) ?? []).length;
    inDegree.set(task.id, count);
    if (count === 0) {
      waveNum.set(task.id, 1);
      topoOrder.push(task.id);
    }
  }
  topoOrder.sort(compareIds);

  for (let head = 0; head < topoOrder.length; head++) {
    const id = topoOrder[head];
    const nextWave = (waveNum.get(id) ?? 1) + 1;
    for (const depId of openDependents.get(id) ?? []) {
      const degree = inDegree.get(depId);
      if (degree === undefined) continue;
      waveNum.set(depId, Math.max(waveNum.get(depId) ?? 1, nextWave));
      inDegree.set(depId, degree - 1);
      if (degree - 1 === 0) topoOrder.push(depId);
    }
  }

  const invalid: InvalidWaveTask[] = [...missingById.entries()].map(([taskId, ids]) => ({
    taskId,
    reason: 'missing_dependency',
    missingIds: [...ids].sort(compareIds),
  }));
  const cyclicSet = new Set(remaining.filter((t) => !waveNum.has(t.id)).map((t) => t.id));
  for (const taskId of cyclicSet) {
    invalid.push({ taskId, reason: 'cycle', cycleIds: findCycleIds(taskId, cyclicSet, openDepsById) });
  }
  invalid.sort((a, b) => compareIds(a.taskId, b.taskId));

  // Reverse topological sweep computes exact transitive unlockCount and downstreamDepth.
  const depthById = new Map<string, number>();
  const reachableById = new Map<string, Set<string>>();
  for (let i = topoOrder.length - 1; i >= 0; i--) {
    const id = topoOrder[i];
    let maxChildDepth = -1;
    const reachable = new Set<string>();
    for (const childId of openDependents.get(id) ?? []) {
      if (!waveNum.has(childId)) continue;
      maxChildDepth = Math.max(maxChildDepth, depthById.get(childId) ?? 0);
      reachable.add(childId);
      for (const desc of reachableById.get(childId) ?? []) reachable.add(desc);
    }
    depthById.set(id, maxChildDepth + 1);
    reachableById.set(id, reachable);
  }

  const groupedByWave = new Map<number, MetricNode[]>();
  const waveById: Record<string, number> = {};
  for (const id of [...topoOrder].sort(compareIds)) {
    const wave = waveNum.get(id);
    if (wave === undefined) continue;
    waveById[id] = wave;
    const seam = byId.get(id)?.seam?.trim();
    const list = groupedByWave.get(wave) ?? [];
    list.push({
      id,
      wave,
      ...(seam ? { seam } : {}),
      openDepIds: openDepsById.get(id) ?? [],
      unlockCount: reachableById.get(id)?.size ?? 0,
      downstreamDepth: depthById.get(id) ?? 0,
    });
    groupedByWave.set(wave, list);
  }

  return {
    waves: [...groupedByWave.entries()]
      .sort(([a], [b]) => a - b)
      .map(([wave, nodes]) => ({ wave, tasks: annotateWave(nodes, options?.activeSeamHolders) })),
    waveById,
    invalid,
  };
}
