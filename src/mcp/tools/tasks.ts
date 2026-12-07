import type { createNotesStore } from '../../board/notes.js';
import { resolveProjectRoots } from '../../board/projects.js';
import { createDependencyTrace, isRepoDone, type DependencyTraceTask } from '../../domain/dependency-trace.mjs';
import { deriveTaskMergeState, formatWaveLabel, recommendNextTasks } from '../../tasks/graph.js';
import { loadContextBudgets } from '../../tasks/manifest.js';
import type { AcceptanceCheckChange } from '../../tasks/service.js';
import type { TaskPatch } from '../../tasks/task.js';
import type { ToolContext } from '../context.js';
import { compactListBudget, withReadRevision } from '../format.js';
import type { Snapshot, SnapshotTask, TaskService, ToolArguments } from '../types.js';

function completionPreview<T extends DependencyTraceTask & { title?: string }>(
  trace: ReturnType<typeof createDependencyTrace<T>>,
  tasks: T[],
  assumedFinishedTaskId: string | null,
) {
  const assumed = new Set(assumedFinishedTaskId ? [assumedFinishedTaskId] : []);
  const outcomes = tasks.map((task) => {
    const outcome = trace.completionOutcome(task, assumed);
    return {
      taskId: task.id,
      title: task.title,
      before: outcome.before.kind,
      after: outcome.after.kind,
      blockersBefore: outcome.blockersBefore,
      blockersAfter: outcome.blockersAfter,
      hardContractBlockers: outcome.hardContractBlockers || [],
      becomesReady: outcome.becomesReady,
    };
  });
  return {
    assumedFinishedTaskId,
    outcomes,
    becomesReady: outcomes.filter((item) => item.becomesReady).map((item) => item.taskId),
    stillBlocked: outcomes.filter((item) => item.blockersAfter.length).map((item) => item.taskId),
  };
}

function stageIndexFor(snapshot: Snapshot) {
  const byTask = new Map<string, NonNullable<Snapshot['checkpoints']>[number]>();
  for (const c of snapshot.checkpoints || []) {
    for (const id of c.gateIds || []) byTask.set(id, c);
  }
  return byTask;
}

export function createTaskTools(
  context: Pick<
    ToolContext,
    | 'httpTimeoutMs'
    | 'resolveProject'
    | 'getNotesStoreFor'
    | 'liveBaseUrl'
    | 'tryHttp'
    | 'callTaskApi'
    | 'fetchSnapshot'
  >,
) {
  const { httpTimeoutMs, resolveProject, getNotesStoreFor, liveBaseUrl, tryHttp, callTaskApi, fetchSnapshot } = context;

  return {
    async list_tasks(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const { snapshot } = await fetchSnapshot(proj, args.preset, false);
      const preset = proj.config.presets?.find((entry) => entry.id === snapshot.activePreset);
      const { boardRoot } = resolveProjectRoots(preset, proj.config);
      const notes = getNotesStoreFor(proj).read();
      const stageByTask = stageIndexFor(snapshot);
      const laneMap = Object.fromEntries((snapshot.plan.lanes || []).map((l) => [l.id, l]));
      const cpSet = new Set(snapshot.plan.criticalPath || []);
      const statusFilter = args.status || 'open';
      const stageQ = args.stage ? String(args.stage).toLowerCase() : '';
      const laneQ = args.lane ? String(args.lane).toLowerCase() : '';
      const axisFilters = (['vertical', 'slice', 'horizon', 'area', 'kind', 'seam'] as const)
        .filter((k) => args[k])
        .map((k) => [k, String(args[k]).toLowerCase()] as const);
      const readinessQ = args.readiness ? String(args.readiness).toLowerCase() : '';
      const verdictById = new Map<string, string>();
      if (readinessQ || snapshot.sourceType === 'waveboard') {
        const qs = new URLSearchParams({ all: 'true' });
        if (args.preset) qs.set('preset', args.preset);
        const r = await callTaskApi(
          proj,
          args.preset,
          'GET',
          `/api/tasks/readiness?${qs}`,
          undefined,
          (ts) => ts.checkReadiness({ all: true }, { presetId: args.preset }),
        );
        for (const item of r.tasks || []) verdictById.set(item.id, item.verdict);
      }
      const searchQ = args.search ? String(args.search).toLowerCase() : '';
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 40));

      let rows = snapshot.tasks.filter((t) => {
        const done = String(t.status || '').toLowerCase() === 'done';
        if (statusFilter === 'open' && done) return false;
        if (statusFilter === 'done' && !done) return false;
        const w = snapshot.plan.waveById[t.id] || 0;
        if (args.ready_only && (done || w !== 1)) return false;
        if (args.wave !== undefined && w !== Number(args.wave)) return false;
        if (args.critical_path_only && !cpSet.has(t.id)) return false;
        const mergeState = deriveTaskMergeState(t, t.mergedPrs || [], { landedCommits: t.landedCommits || [] });
        if (args.merge_state && mergeState !== args.merge_state) return false;
        if (readinessQ && verdictById.get(t.id) !== readinessQ) return false;
        for (const [k, q] of axisFilters) {
          const val = k === 'seam' ? (t.seam || 'parallel-safe') : (t[k] || '');
          if (String(val).toLowerCase() !== q) return false;
        }
        if (stageQ) {
          const st = stageByTask.get(t.id);
          if (!st || (st.id.toLowerCase() !== stageQ && st.code.toLowerCase() !== stageQ)) return false;
        }
        if (laneQ) {
          const l = t.lane ? laneMap[t.lane] : undefined;
          const ok =
            String(t.lane || '').toLowerCase() === laneQ
            || String(l?.code || '').toLowerCase() === laneQ
            || String(l?.name || '').toLowerCase() === laneQ;
          if (!ok) return false;
        }
        if (searchQ) {
          const hay = `${t.id} ${t.title} ${notes[t.id] || ''}`.toLowerCase();
          if (!hay.includes(searchQ)) return false;
        }
        return true;
      });

      rows.sort((a, b) => {
        const wa = snapshot.plan.waveById[a.id] || 0;
        const wb = snapshot.plan.waveById[b.id] || 0;
        if (wa !== wb) return wa - wb;
        const ca = cpSet.has(a.id) ? 0 : 1;
        const cb = cpSet.has(b.id) ? 0 : 1;
        if (ca !== cb) return ca - cb;
        return (snapshot.plan.transitiveUnlockCount[b.id] || 0) - (snapshot.plan.transitiveUnlockCount[a.id] || 0);
      });

      const totalMatched = rows.length;
      rows = rows.slice(0, limit);
      return withReadRevision(
        {
          [compactListBudget]: loadContextBudgets(boardRoot).listChars,
          project: snapshot.project,
          preset: snapshot.activePreset,
          totalMatched,
          returned: rows.length,
          tasks: rows.map((t) =>
            args.view === 'minimal'
              ? { id: t.id, title: t.title, status: t.status, revision: t.revision || null }
              : {
                  id: t.id,
                  title: t.title,
                  status: t.status,
                  revision: t.revision || null,
                  wave: snapshot.plan.waveById[t.id] || 0,
                  waveLabel: formatWaveLabel(snapshot.plan.waveById[t.id] || 0),
                  stage: stageByTask.get(t.id)?.code || '',
                  lane: (t.lane ? laneMap[t.lane]?.code : undefined) || t.lane || '',
                  seam: t.seam || 'parallel-safe',
                  ...(t.vertical ? { vertical: t.vertical } : {}),
                  ...(t.slice ? { slice: t.slice } : {}),
                  ...(t.horizon ? { horizon: t.horizon } : {}),
                  ...(t.area ? { area: t.area } : {}),
                  ...(t.kind ? { kind: t.kind } : {}),
                  ...(verdictById.has(t.id) ? { readiness: verdictById.get(t.id) } : {}),
                  criticalPath: cpSet.has(t.id),
                  unlocks: snapshot.plan.transitiveUnlockCount[t.id] || 0,
                  deps: t.deps,
                  worktrees: t.worktrees,
                  prs: t.prs,
                  mergedPrs: t.mergedPrs,
                  mergeState: deriveTaskMergeState(t, t.mergedPrs || [], { landedCommits: t.landedCommits || [] }),
                  note: notes[t.id] || '',
                },
          ),
        },
        args.sinceRevision,
      );
    },

    async trace_dependencies(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const { snapshot, via } = await fetchSnapshot(proj, args.preset, false);
      const byId = new Map(snapshot.tasks.map((task) => [task.id, task]));
      const task = args.taskId ? byId.get(args.taskId) : undefined;
      if (!task) throw new Error(`Task ${args.taskId || '(missing ID)'} is not in preset ${snapshot.activePreset}`);
      const selectedTaskId = args.selectedTaskId ?? task.id;
      if (!byId.has(selectedTaskId)) throw new Error(`Task ${selectedTaskId} is not in preset ${snapshot.activePreset}`);
      const trace = createDependencyTrace(byId, snapshot.plan.waveById);
      const dependents = (snapshot.plan.directUnblocks[task.id] || [])
        .map((id) => byId.get(id))
        .filter((item): item is SnapshotTask => Boolean(item && !isRepoDone(item)));
      const pendingDetailed = trace.pendingDetailed(task).map((d) => ({ id: d.id, depKind: d.kind }));
      const hardContractBlockers = pendingDetailed.filter((d) => d.depKind === 'contract').map((d) => d.id);
      const pickup = trace.pickupPath(task.id, selectedTaskId);
      return {
        project: snapshot.project,
        preset: snapshot.activePreset,
        via,
        taskId: task.id,
        title: task.title,
        selectedTaskId,
        blockerIds: pendingDetailed.map((d) => d.id),
        pendingDetailed,
        hardContractBlockers,
        dependentIds: dependents.map((item) => item.id),
        pickupPath: pickup
          ? {
              readyTaskId: pickup[0].id,
              taskIds: pickup.map((item) => item.id),
              ...completionPreview(trace, pickup.slice(1), pickup[0].id),
            }
          : null,
        finishPreview: completionPreview(trace, dependents, isRepoDone(task) ? null : task.id),
      };
    },

    async recommend_next(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const { snapshot } = await fetchSnapshot(proj, args.preset, false);
      return {
        project: snapshot.project,
        ...recommendNextTasks(snapshot, {
          slots: args.slots,
          stage: args.stage,
          release: args.release,
          horizon: args.horizon,
          excludeSeams: args.exclude_seams,
        }),
      };
    },

    async set_task_note(args: ToolArguments) {
      const proj = resolveProject(args.project);
      if (liveBaseUrl(proj)) {
        const live = await tryHttp<ReturnType<ReturnType<typeof createNotesStore>['setNote']>>(
          proj,
          'PUT',
          '/api/board/notes',
          { taskId: args.taskId, note: args.note, append: !!args.append },
          httpTimeoutMs,
        );
        if (live?.taskId) {
          return { transport: 'http', taskId: live.taskId, note: live.note };
        }
      }
      const store = getNotesStoreFor(proj);
      return { transport: 'file', ...store.setNote(args.taskId, args.note, { append: !!args.append }), filePath: store.filePath };
    },

    async create_task(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const { project: _p, format: _f, preset, worktreePath, apply, ...input } = args;
      return callTaskApi(
        proj,
        preset,
        'POST',
        '/api/tasks',
        { ...input, preset, worktreePath, apply },
        (ts) => ts.createTask(input as Parameters<TaskService['createTask']>[0], { presetId: preset, worktreePath, apply }),
      );
    },

    async update_task(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const { project: _p, format: _f, preset, taskId, worktreePath, apply, expectedRevision, ...patch } =
        args as ToolArguments & TaskPatch & { taskId: string };
      return callTaskApi(
        proj,
        preset,
        'PATCH',
        `/api/tasks/${encodeURIComponent(taskId)}`,
        { preset, worktreePath, apply, expectedRevision, patch },
        (ts) => ts.updateTask(taskId, patch, { presetId: preset, worktreePath, apply, expectedRevision }),
      );
    },

    async relink_deps(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const apply = args.apply === true;
      return callTaskApi(
        proj,
        args.preset,
        'POST',
        '/api/tasks/relink',
        { changes: args.changes, apply, preset: args.preset, worktreePath: args.worktreePath },
        (ts) => ts.relinkDeps(args.changes, { presetId: args.preset, worktreePath: args.worktreePath, apply }),
      );
    },

    async split_task(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const apply = args.apply === true;
      const spec = { slices: args.slices, chain: args.chain, rewireDependents: args.rewireDependents };
      return callTaskApi(
        proj,
        args.preset,
        'POST',
        '/api/tasks/split',
        {
          taskId: args.taskId,
          ...spec,
          apply,
          preset: args.preset,
          worktreePath: args.worktreePath,
          expectedRevision: args.expectedRevision,
        },
        (ts) =>
          ts.splitTask(args.taskId || '', spec, {
            presetId: args.preset,
            worktreePath: args.worktreePath,
            expectedRevision: args.expectedRevision,
            apply,
          }),
      );
    },

    async toggle_check(args: ToolArguments) {
      const hasChecks = args.checks !== undefined;
      const hasSingle = args.acId !== undefined || args.done !== undefined || args.proof !== undefined;
      if (hasChecks && hasSingle) {
        throw Object.assign(new Error('Pass either checks or acId/done, not both.'), { status: 400, code: 'INVALID_ARGUMENTS' });
      }
      const proj = resolveProject(args.project);
      const taskId = args.taskId || '';
      if (hasChecks) {
        const checks = args.checks as AcceptanceCheckChange[];
        const res = await callTaskApi(
          proj,
          args.preset,
          'POST',
          `/api/tasks/${encodeURIComponent(taskId)}/ac`,
          { checks, preset: args.preset, worktreePath: args.worktreePath, expectedRevision: args.expectedRevision },
          (ts) => ts.toggleAcs(taskId, checks, { presetId: args.preset, worktreePath: args.worktreePath, expectedRevision: args.expectedRevision }),
        );
        return { ...res, acIds: checks.map((c) => String(c.acId).trim()) };
      }
      if (typeof args.acId !== 'string' || !args.acId.trim() || typeof args.done !== 'boolean') {
        throw Object.assign(new Error('Pass checks (non-empty array) or both acId (string) and done (boolean).'), {
          status: 400,
          code: 'INVALID_ARGUMENTS',
        });
      }
      const acId = args.acId;
      const done = args.done;
      const res = await callTaskApi(
        proj,
        args.preset,
        'POST',
        `/api/tasks/${encodeURIComponent(taskId)}/ac`,
        { acId, done, proof: args.proof, preset: args.preset, worktreePath: args.worktreePath, expectedRevision: args.expectedRevision },
        (ts) => ts.toggleCheck(taskId, acId, done, args.proof ?? null, { presetId: args.preset, worktreePath: args.worktreePath, expectedRevision: args.expectedRevision }),
      );
      return { ...res, acId };
    },
  };
}
