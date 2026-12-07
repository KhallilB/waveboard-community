import type { DependencyInput, DependencyKind, TypedDependency } from '../tasks/task.js';

export interface WorktreeMatchProvenance {
  matchSource?: string;
}

interface TracePullRequest {
  isDraft?: boolean;
}

export interface DependencyTraceTask {
  id: string;
  status?: unknown;
  deps?: readonly DependencyInput[] | null;
  typedDeps?: readonly DependencyInput[] | null;
  prs?: readonly TracePullRequest[];
  sessions?: readonly unknown[];
  mergeState?: string;
  worktrees?: readonly WorktreeMatchProvenance[];
  ops?: unknown;
}

type DependencyCue<Pr> =
  | { kind: 'done'; text: string }
  | { kind: 'review'; text: string; pr: Pr }
  | { kind: 'active'; text: string; sessions?: true }
  | { kind: 'ready'; text: string }
  | { kind: 'waiting'; text: string; pending: string[] };

type TaskPullRequest<T extends DependencyTraceTask> = NonNullable<T['prs']>[number];

export function isRepoDone(task: { status?: unknown }) {
  return String(task.status || '').trim().toLowerCase() === 'done';
}

export function isOwningWorktree(worktree: WorktreeMatchProvenance | null | undefined): boolean {
  return Boolean(worktree && worktree.matchSource !== 'files');
}

export function createDependencyTrace<T extends DependencyTraceTask>(
  byId: ReadonlyMap<string, T>,
  waveById?: Readonly<Record<string, number>> | null,
  localChecked: Readonly<Record<string, unknown>> = {},
) {
  function typedDepsOf(task: T | undefined): TypedDependency[] {
    const raw: readonly DependencyInput[] = Array.isArray(task?.typedDeps) && task.typedDeps.length
      ? task.typedDeps
      : (Array.isArray(task?.deps) ? task.deps : []);
    const rank = { contract: 3, requires: 2, verifies: 1, soft: 0 };
    const seen = new Map<string, TypedDependency>();
    for (const item of raw) {
      const id = typeof item === 'string' ? item : item?.id;
      if (!id) continue;
      const kind = typeof item === 'object' && item?.kind && Object.prototype.hasOwnProperty.call(rank, item.kind)
        ? item.kind as DependencyKind
        : 'requires';
      const prev = seen.get(id);
      if (!prev || rank[kind] > rank[prev.kind]) seen.set(id, { id, kind });
    }
    return [...seen.values()];
  }

  function pendingDetailed(task: T, assumedDone?: ReadonlySet<string>) {
    return typedDepsOf(task).filter(({ id, kind }) =>
      (kind === 'requires' || kind === 'contract')
      && !assumedDone?.has(id)
      && (!byId.has(id) || !isRepoDone(byId.get(id)!))
    );
  }

  function pending(task: T, assumedDone?: ReadonlySet<string>) {
    return pendingDetailed(task, assumedDone).map(d => d.id);
  }

  function cue(task: T, assumedDone?: ReadonlySet<string>): DependencyCue<TaskPullRequest<T>> {
    if (assumedDone?.has(task.id)) return { kind: 'done', text: 'Finished in preview' };
    if (isRepoDone(task)) return { kind: 'done', text: 'Done' };
    if (localChecked[task.id]) return { kind: 'done', text: 'Checked locally' };
    if (task.prs?.length) {
      const pr = (task.prs.find(item => !item.isDraft) || task.prs[0]) as TaskPullRequest<T>;
      return { kind: 'review', text: pr.isDraft ? 'Draft PR' : 'Open PR', pr };
    }
    if (task.sessions?.length) return { kind: 'active', text: 'Session linked', sessions: true };
    if (task.mergeState === 'merged_awaiting_close') return { kind: 'active', text: 'Merged · ready to check' };
    const status = String(task.status).trim().toLowerCase();
    const hasOwner = task.worktrees?.some(isOwningWorktree);
    if (status === 'in progress' || hasOwner) {
      return { kind: 'active', text: hasOwner ? 'Worktree linked' : 'In progress' };
    }
    const blockers = pending(task, assumedDone);
    const count = blockers.length;
    const hardDeps = typedDepsOf(task).filter(d => d.kind === 'requires' || d.kind === 'contract');
    const waveOne = waveById?.[task.id] === 1 || hardDeps.some(d => assumedDone?.has(d.id));
    if (status === 'to do' && !task.ops && !count && waveOne) return { kind: 'ready', text: 'Ready to pick up' };
    return { kind: 'waiting', text: count ? `Waits for ${count} ${count === 1 ? 'task' : 'tasks'}` : 'Check prerequisites', pending: blockers };
  }

  function findPrerequisitePath(task: T, matches: (task: T) => boolean, excluded: string[] = []) {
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

  function pickupPath(taskId: string, selectedId = taskId, readyId?: string) {
    const task = byId.get(taskId);
    const selected = byId.get(selectedId);
    if (!task || !selected) return null;
    const lead = selectedId === taskId ? [] : findPrerequisitePath(task, item => item.id === selectedId);
    if (!lead) return null;
    const ready = (item: T) => (!readyId || item.id === readyId) && cue(item).kind === 'ready';
    if (lead.length && ready(selected)) return lead.reverse().concat(task);
    const tail = findPrerequisitePath(selected, ready, [taskId, ...lead.map(item => item.id)]);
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
      blockersAfter: detailedAfter.map(d => d.id),
      hardContractBlockers: detailedAfter.filter(d => d.kind === 'contract').map(d => d.id),
      becomesReady: before.kind !== 'ready' && after.kind === 'ready',
    };
  }

  return { pending, pendingDetailed, cue, pickupPath, completionOutcome };
}
