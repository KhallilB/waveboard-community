import type { AutoWavePlan, WaveTask } from '../../api-contract';
import {
  computeWavePlan,
  createDependencyTrace,
  formatWaveLabel,
  hasScopeLabel,
  isInDefaultRecommendationScope,
  isRepoDone,
} from '../../domain/trace';
import type { BoardShell } from '../../shell/BoardShellContext';

export type Snapshot = NonNullable<BoardShell['snapshot']>;
export type Task = Snapshot['tasks'][number];

export const views = {
  work: 'Work list',
  now: 'Ready by stage',
  stages: 'By stage',
  waves: 'By wave',
  lanes: 'By lane',
} as const;
export type View = keyof typeof views;

export function readView(view: string | undefined): View {
  return view && Object.hasOwn(views, view) ? (view as View) : 'work';
}

function indexAutoWaves(autoWaves: AutoWavePlan | undefined) {
  const byId = new Map<string, WaveTask>();
  for (const wave of autoWaves?.waves ?? []) {
    for (const item of wave.tasks) byId.set(item.id, item);
  }
  return byId;
}

export function planWork(snapshot: Snapshot, local: BoardShell['local']) {
  const checked = local.localChecked ?? {};
  const tasks = snapshot.tasks;
  const target = snapshot.plan.criticalPath.at(-1);
  const plan = tasks.some((task) => checked[task.id] && !isRepoDone(task))
    ? computeWavePlan(
        tasks.map((task) => (checked[task.id] ? { ...task, status: 'Done' } : task)),
        { target: target && !checked[target] ? target : undefined },
      )
    : snapshot.plan;
  const critical = new Set(plan.criticalPath);
  const lanes = new Map(snapshot.plan.lanes.map((lane) => [lane.id, lane]));
  const trace = createDependencyTrace(new Map(tasks.map((task) => [task.id, task])), plan.waveById, checked);
  const autoById = indexAutoWaves(snapshot.autoWaves);

  const activeBySeam = new Map<string, string[]>();
  for (const task of tasks) {
    if (!task.seam || isRepoDone(task)) continue;
    if (trace.cue(task).kind === 'active') {
      const list = activeBySeam.get(task.seam) ?? [];
      list.push(task.id);
      activeBySeam.set(task.seam, list);
    }
  }

  return {
    criticalPath: [...plan.criticalPath],
    rows: tasks.map((task) => {
      const lane = lanes.get(task.lane ?? plan.laneById[task.id] ?? '');
      const cue = trace.cue(task);
      const wave = plan.waveById[task.id] ?? 0;
      const autoTask = autoById.get(task.id);
      const rawAutoWave = autoTask?.wave ?? snapshot.autoWaves?.waveById?.[task.id] ?? (wave >= 1 ? wave : undefined);
      const autoWave = !task.ops && cue.kind !== 'done' && rawAutoWave && rawAutoWave >= 1 ? rawAutoWave : undefined;
      const isReady =
        !task.ops &&
        wave === 1 &&
        (cue.kind === 'ready' || (cue.kind === 'waiting' && cue.pending.length === 0));
      const activeHolder = task.seam ? activeBySeam.get(task.seam)?.find((id) => id !== task.id) : undefined;
      const seamHolderId =
        autoTask?.serializedReason?.holderId ??
        (autoTask?.serializedReason && autoTask.serializedReason.recommendedFirstId !== task.id
          ? autoTask.serializedReason.recommendedFirstId
          : activeHolder);
      const parallelSafe = isReady && (autoTask ? autoTask.parallelSafe && !activeHolder : !activeHolder);
      const note = snapshot.notes?.[task.id] ?? local.notes?.[task.id];
      const haystack = [
        task.id,
        task.title,
        task.release,
        task.seam,
        task.area,
        lane?.code,
        lane?.name,
        note,
        task.sections?.goal,
        task.guide?.g,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return {
        task,
        cue,
        haystack,
        isCritical: critical.has(task.id),
        wave,
        autoWave,
        isReady,
        parallelSafe,
        seamHolderId,
      };
    }),
  };
}

export function summarizeAutoWave(
  autoWaves: Snapshot['autoWaves'] | undefined,
  scopedIds?: ReadonlySet<string>,
): { wave: number; parallelSafe: number; total: number } | null {
  const waves = autoWaves?.waves;
  if (!waves?.length) return null;
  for (const w of waves) {
    const tasks = scopedIds ? w.tasks.filter((t) => scopedIds.has(t.id)) : w.tasks;
    if (tasks.length > 0) {
      return {
        wave: w.wave,
        parallelSafe: tasks.filter((t) => t.parallelSafe).length,
        total: tasks.length,
      };
    }
  }
  return null;
}

export const allTasksScope = 'all';
const releasePrefix = 'release:';
const semverReleaseRe =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export type ReleaseScopeState = 'active' | 'ready_to_cut' | 'released' | 'completed';
export type ReleaseScopeContext = {
  releasedTags?: readonly string[];
  beingCut?: string;
};

function taskReleaseScopes(task: Task): string[] {
  const scopes = new Set<string>();
  const rel = task.release?.trim();
  if (rel) scopes.add(releasePrefix + rel);
  for (const label of task.labels ?? []) {
    if (label.startsWith(releasePrefix)) {
      const name = label.slice(releasePrefix.length).trim();
      if (name) scopes.add(releasePrefix + name);
    }
  }
  return [...scopes];
}

function classifyReleaseScope(
  name: string,
  total: number,
  open: number,
  releasedTags: ReadonlySet<string>,
  beingCut: string,
): { state: ReleaseScopeState; retired: boolean } {
  if (open > 0) return { state: 'active', retired: false };
  if (releasedTags.has(name)) return { state: 'released', retired: true };
  if (total > 0 && (semverReleaseRe.test(name) || (beingCut !== '' && name === beingCut))) {
    return { state: 'ready_to_cut', retired: false };
  }
  return { state: total > 0 ? 'completed' : 'active', retired: total > 0 };
}

export function workScopeOptions(
  tasks: readonly Task[],
  selected: string,
  showCompleted: boolean,
  context: ReleaseScopeContext = {},
) {
  const releasedTags = new Set(context.releasedTags ?? []);
  const beingCut = context.beingCut?.trim() ?? '';
  const stats = new Map<string, { total: number; open: number }>();
  for (const task of tasks) {
    if (task.ops) continue;
    const isOpen = !isRepoDone(task);
    for (const scope of taskReleaseScopes(task)) {
      const entry = stats.get(scope) ?? { total: 0, open: 0 };
      entry.total += 1;
      if (isOpen) entry.open += 1;
      stats.set(scope, entry);
    }
  }
  const releases = new Map<string, ReleaseScopeState>();
  for (const [scope, { total, open }] of stats) {
    const name = scope.slice(releasePrefix.length);
    const { state, retired } = classifyReleaseScope(name, total, open, releasedTags, beingCut);
    if (!retired || showCompleted || scope === selected) releases.set(scope, state);
  }
  if (selected !== allTasksScope && !releases.has(selected)) {
    const name = selected.slice(releasePrefix.length);
    releases.set(selected, classifyReleaseScope(name, 0, 0, releasedTags, beingCut).state);
  }
  return [
    { value: allTasksScope, label: 'All Tasks' },
    ...[...releases.entries()]
      .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
      .map(([value, state]) => {
        const name = value.slice(releasePrefix.length);
        return { value, label: state === 'ready_to_cut' ? `${name} · Ready to cut` : name };
      }),
  ];
}

export function defaultWorkScope(snapshot: Snapshot): string {
  const options = workScopeOptions(snapshot.tasks, allTasksScope, false, {
    releasedTags: snapshot.releasedTags,
    beingCut: snapshot.releaseVocab?.beingCut,
  }).filter((opt) => opt.value !== allTasksScope);
  if (options.length === 0) return allTasksScope;
  const beingCut = snapshot.releaseVocab?.beingCut?.trim();
  if (beingCut) {
    const target = `${releasePrefix}${beingCut}`;
    if (options.some((opt) => opt.value === target)) return target;
  }
  return options[0].value;
}

export function releaseWork(snapshot: Snapshot, scope: string) {
  const members = snapshot.tasks.filter((task) => !task.ops && hasScopeLabel(task, scope));
  const memberIds = new Set(members.map((task) => task.id));
  const openIds = new Set(members.filter((task) => !isRepoDone(task)).map((task) => task.id));
  const openCount = openIds.size;
  const completed = memberIds.size - openCount;
  const byId = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const { pending } = createDependencyTrace(byId);
  const blockerIds = new Set<string>();
  for (const id of openIds) {
    const task = byId.get(id);
    if (!task) continue;
    for (const dependency of pending(task)) {
      blockerIds.add(dependency);
      openIds.add(dependency);
    }
  }
  const waves = snapshot.plan.waveById;
  const blockers = [...blockerIds]
    .sort((a, b) => (waves[a] ?? 0) - (waves[b] ?? 0) || a.localeCompare(b, 'en', { numeric: true }))
    .map((id) => ({ id, task: byId.get(id), outsideRelease: !memberIds.has(id) }));
  const name = scope.slice(releasePrefix.length);
  const releasedTags = new Set(snapshot.releasedTags ?? []);
  const beingCut = snapshot.releaseVocab?.beingCut?.trim() ?? '';
  const { state, retired } = classifyReleaseScope(name, memberIds.size, openCount, releasedTags, beingCut);
  return { name, memberIds, completed, blockers, state, retired };
}

export type Row = ReturnType<typeof planWork>['rows'][number];
export type Filters = {
  search: string;
  status: Row['cue']['kind'] | '';
  stage: string;
  lane: string;
  completed: boolean;
  criticalOnly: boolean;
  parallelSafeOnly: boolean;
};

export const initialFilters: Filters = {
  search: '',
  status: '',
  stage: '',
  lane: '',
  completed: false,
  criticalOnly: false,
  parallelSafeOnly: false,
};

const cueOrder = { active: 0, ready: 1, waiting: 2, done: 3 } as const;
const workGroups = [
  ['active', 'In progress'],
  ['ready', 'Ready now'],
  ['blocked', 'Blocked'],
  ['upcoming', 'Upcoming'],
  ['done', 'Completed'],
] as const;

function workGroup({ task, cue, wave, isReady }: Row, beingCut: string | undefined, explicitScope: boolean) {
  if (cue.kind === 'done') return 'done';
  if (cue.kind === 'active') return 'active';
  if (isReady && (explicitScope || isInDefaultRecommendationScope(task, beingCut))) return 'ready';
  if (cue.kind === 'waiting' && cue.pending.length > 0) return 'blocked';
  if (wave === 1 && cue.kind === 'ready') return 'ready';
  return 'upcoming';
}

export function selectWork(snapshot: Snapshot, rows: Row[], filters: Filters, view: View) {
  const stage = snapshot.checkpoints.find((checkpoint) => checkpoint.id === filters.stage);
  const search = filters.search.trim().toLowerCase();
  return rows
    .filter(
      ({ task, cue, isCritical, parallelSafe, haystack }) =>
        (filters.completed || cue.kind !== 'done') &&
        (!filters.criticalOnly || isCritical || task.ops) &&
        (!filters.parallelSafeOnly || parallelSafe) &&
        (!filters.lane || (task.lane ?? snapshot.plan.laneById[task.id]) === filters.lane) &&
        (!stage || stage.gateIds.includes(task.id)) &&
        (!search || haystack.includes(search)) &&
        (!filters.status || cue.kind === filters.status),
    )
    .sort(
      (a, b) =>
        (view === 'work' ? cueOrder[a.cue.kind] - cueOrder[b.cue.kind] : 0) ||
        Number(b.parallelSafe) - Number(a.parallelSafe) ||
        Number(b.isCritical) - Number(a.isCritical) ||
        (snapshot.plan.directUnblocks[b.task.id]?.length ?? 0) - (snapshot.plan.directUnblocks[a.task.id]?.length ?? 0),
    );
}

export function groupWork(snapshot: Snapshot, rows: Row[], view: View, explicitScope: boolean) {
  const group = (key: string, label: string, items: Row[]) => ({ key, label, items });
  if (view === 'work') {
    return workGroups.map(([key, label]) =>
      group(
        key,
        label,
        rows.filter((row) => workGroup(row, snapshot.releaseVocab?.beingCut, explicitScope) === key),
      ),
    );
  }
  if (view === 'lanes') {
    return snapshot.plan.lanes.map((lane) =>
      group(
        lane.id,
        lane.name,
        rows.filter((row) => (row.task.lane ?? snapshot.plan.laneById[row.task.id]) === lane.id),
      ),
    );
  }
  const ops = group(
    'ops',
    'Operations',
    rows.filter((row) => row.task.ops && row.cue.kind !== 'done'),
  );
  if (view === 'waves') {
    const open = rows.filter((row) => !row.task.ops && row.cue.kind !== 'done');
    const waves = [...new Set(open.map((row) => row.wave))].sort((a, b) => a - b);
    return [
      ops,
      ...waves.map((wave) =>
        group(
          `wave-${wave}`,
          formatWaveLabel(wave),
          open.filter((row) => row.wave === wave),
        ),
      ),
      group(
        'done',
        'Completed',
        rows.filter((row) => row.cue.kind === 'done'),
      ),
    ];
  }
  const candidates =
    view === 'now' ? rows.filter((row) => !row.task.ops && row.wave === 1 && row.cue.kind !== 'done') : rows;
  const stages = snapshot.checkpoints.map((stage) =>
    group(
      stage.id,
      stage.name,
      candidates.filter((row) => stage.gateIds.includes(row.task.id)),
    ),
  );
  const assigned = new Set(stages.flatMap((stage) => stage.items.map((row) => row.task.id)));
  return [
    ...(view === 'now' ? [ops] : []),
    ...stages,
    group(
      'unassigned',
      view === 'now' ? 'Ready outside a stage' : 'Unassigned',
      candidates.filter((row) => !assigned.has(row.task.id)),
    ),
  ];
}
