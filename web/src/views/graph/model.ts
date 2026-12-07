import { createDependencyTrace, type DependencyTraceTask, isRepoDone } from '../../domain/trace';
import type { FlowModel } from './FlowCanvas';

export interface LiveGraphTask extends DependencyTraceTask {
  title?: string;
}

export function directIds(task: LiveGraphTask) {
  const edges = task.typedDeps?.length ? task.typedDeps : task.deps;
  return [...new Set((edges ?? []).map((dep) => (typeof dep === 'string' ? dep : dep.id)).filter(Boolean))];
}

export interface FlowStep {
  direction: FlowModel['direction'];
  selectedId: string;
  downstreamSelectedId: string;
  expanded: ReadonlySet<string>;
}

export interface FlowPreview<T extends LiveGraphTask> {
  assumed: ReadonlySet<string>;
  outcomes: ReadonlyMap<string, ReturnType<ReturnType<typeof createDependencyTrace<T>>['completionOutcome']>>;
  selected?: { task: T } | null;
}

export function makeLiveGraph<T extends LiveGraphTask>(
  snap: { tasks: readonly T[]; plan: { waveById: Record<string, number> } },
  localChecked: Readonly<Record<string, boolean>>,
) {
  const byId = new Map(snap.tasks.map((task) => [task.id, task]));
  const unblocks = new Map(snap.tasks.map((task) => [task.id, [] as string[]]));
  for (const task of snap.tasks) {
    if (isRepoDone(task) || localChecked[task.id]) continue;
    for (const dependency of directIds(task)) unblocks.get(dependency)?.push(task.id);
  }
  const trace = createDependencyTrace(byId, snap.plan.waveById, localChecked);
  return { byId, unblocks, trace };
}

export function dependencyFlowModel<T extends LiveGraphTask>(
  task: T,
  graph: ReturnType<typeof makeLiveGraph<T>>,
  step: FlowStep,
  cards: string[],
  preview: FlowPreview<T> | null,
): FlowModel {
  const later = step.direction === 'later';
  const selected = later ? preview?.selected?.task.id || step.downstreamSelectedId : step.selectedId;
  const tasks: FlowModel['tasks'] = [];
  const dependencies = new Map<string, FlowModel['dependencies'][number]>();
  const seen = new Set([task.id]);
  const parents = new Map<string, { id: string; key: string }>();
  const queue = [{ id: task.id, neighbors: cards }];
  for (const { id, neighbors } of queue) {
    const item = graph.byId.get(id);
    const outcome = preview?.outcomes.get(id);
    const cue = outcome?.after || (item && graph.trace.cue(item, preview?.assumed));
    const status =
      outcome && cue?.kind === 'waiting' && outcome.before.text !== cue.text
        ? `Still ${cue.text.toLowerCase()}`
        : cue?.text;
    const blockerCount = !later && item && id !== task.id && !isRepoDone(item) ? graph.trace.pending(item).length : 0;
    tasks.push({
      id,
      title: item?.title || id,
      status: status || 'Outside this preset',
      kind: cue?.kind || 'waiting',
      selected: id === selected,
      root: id === task.id,
      missing: !item,
      expanded: step.expanded.has(id),
      blockerCount,
    });

    for (const next of neighbors) {
      const source = later ? id : next;
      const target = later ? next : id;
      const key = `${source}>${target}`;
      if (dependencies.has(key)) continue;
      const sourceTask = graph.byId.get(source);
      dependencies.set(key, {
        source,
        target,
        highlighted: false,
        finished: Boolean(sourceTask && (isRepoDone(sourceTask) || preview?.assumed.has(source))),
      });
      if (seen.has(next)) continue;
      seen.add(next);
      parents.set(next, { id, key });
      const linked = graph.byId.get(next);
      const upstream =
        !later && linked && step.expanded.has(next) && !isRepoDone(linked) ? graph.trace.pending(linked) : [];
      queue.push({ id: next, neighbors: upstream });
    }
  }
  const route = new Set<string>();
  for (let parent = parents.get(selected); parent; parent = parents.get(parent.id)) route.add(parent.key);
  for (const [key, link] of dependencies) link.highlighted = route.has(key);
  return {
    key: `${task.id}:${step.direction}`,
    direction: step.direction,
    tasks,
    dependencies: [...dependencies.values()],
  };
}
