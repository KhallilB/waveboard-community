import { discoverProjects, resolveProjectRoots } from '../../board/projects.js';
import { isOwningWorktree } from '../../domain/dependency-trace.mjs';
import { deriveTaskMergeState, validateStageOrdering } from '../../tasks/graph.js';
import { loadContextBudgets } from '../../tasks/manifest.js';
import type { ToolContext } from '../context.js';
import { compactDocAudit, compactListBudget, formatBoardMarkdown, withReadRevision } from '../format.js';
import type { Snapshot, SnapshotTask, ToolArguments } from '../types.js';

function countPrs(tasks: readonly SnapshotTask[]) {
  const open = new Set<number>();
  const merged = new Set<number>();
  for (const t of tasks) {
    for (const pr of t.prs || []) open.add(pr.number);
    for (const pr of t.mergedPrs || []) merged.add(pr.number);
  }
  return { openPrCount: open.size, mergedPrCount: merged.size };
}

function taskMergeState(task: SnapshotTask) {
  return deriveTaskMergeState(task, task.mergedPrs || [], { landedCommits: task.landedCommits || [] });
}

function snapshotStageAudit(snapshot: Snapshot) {
  return validateStageOrdering(snapshot.tasks, snapshot.checkpoints || []);
}

export function createBoardTools(
  context: Pick<
    ToolContext,
    | 'defaultHttpBaseUrl'
    | 'httpTimeoutMs'
    | 'loadMcpProjects'
    | 'resolveProject'
    | 'getNotesStoreFor'
    | 'callTaskApi'
    | 'callDocsApi'
    | 'hasDocsCorpus'
    | 'fetchSnapshot'
  >,
) {
  const {
    defaultHttpBaseUrl,
    httpTimeoutMs,
    loadMcpProjects,
    resolveProject,
    getNotesStoreFor,
    callTaskApi,
    callDocsApi,
    hasDocsCorpus,
    fetchSnapshot,
  } = context;

  return {
    async list_projects() {
      const entries = loadMcpProjects().filter((entry) => !entry.config.archived);
      const discovery = await discoverProjects(entries, { defaultUrl: defaultHttpBaseUrl, timeoutMs: httpTimeoutMs });
      return {
        ...discovery,
        projects: discovery.projects.map((row, index) => ({
          ...row,
          repo: entries[index].config.repo || '',
          configPath: entries[index].filePath,
          stageCount: (entries[index].config.checkpoints || []).length,
        })),
      };
    },

    async get_board_summary(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const { snapshot, via } = await fetchSnapshot(proj, args.preset, false);
      const isDone = (t: SnapshotTask) => String(t.status || '').toLowerCase() === 'done';
      const openTasks = snapshot.tasks.filter((t) => !isDone(t));
      const wave1 = openTasks.filter((t) => snapshot.plan.waveById[t.id] === 1);
      const preset = proj.config.presets?.find((entry) => entry.id === snapshot.activePreset);
      const { boardRoot } = resolveProjectRoots(preset, proj.config);
      const { openPrCount, mergedPrCount } = countPrs(snapshot.tasks);
      const stageAudit = snapshotStageAudit(snapshot);
      const summary = {
        [compactListBudget]: loadContextBudgets(boardRoot).listChars,
        via,
        project: snapshot.project,
        activePreset: snapshot.activePreset,
        sourceRef: snapshot.sourceRef,
        updatedAt: snapshot.generatedAt,
        totalTasks: snapshot.tasks.length,
        doneTasks: snapshot.tasks.length - openTasks.length,
        openTasks: openTasks.length,
        wave1ReadyCount: wave1.length,
        openPrCount,
        mergedPrCount,
        cycles: snapshot.plan.cycles,
        criticalPathLength: snapshot.plan.criticalPath.length,
        criticalPathHead: snapshot.plan.criticalPath.slice(0, 6),
        stageAudit,
      };
      if (args.view === 'minimal') return withReadRevision(summary, args.sinceRevision);
      const inFlight = openTasks
        .map((t) => ({
          id: t.id,
          title: t.title,
          worktrees: t.worktrees?.filter(isOwningWorktree),
          prs: t.prs,
          mergeState: taskMergeState(t),
        }))
        .filter((t) => t.worktrees?.length || t.prs?.length);
      return withReadRevision(
        {
          ...summary,
          stages: (snapshot.checkpoints || []).map((c) => ({
            id: c.id,
            code: c.code,
            name: c.name,
            waves: c.waves,
            done: c.done,
            total: c.total,
            readyNow: c.readyIds.length,
            lanes: c.lanes,
            active: c.active,
            goal: c.goal,
          })),
          inFlight,
        },
        args.sinceRevision,
      );
    },

    async refresh_board(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const { snapshot, via } = await fetchSnapshot(proj, args.preset, true);
      const { openPrCount, mergedPrCount } = countPrs(snapshot.tasks);
      return {
        ok: true,
        via,
        project: snapshot.project,
        activePreset: snapshot.activePreset,
        sourceRef: snapshot.sourceRef,
        updatedAt: snapshot.generatedAt,
        openTasks: snapshot.tasks.filter((t) => String(t.status || '').toLowerCase() !== 'done').length,
        openPrCount,
        mergedPrCount,
      };
    },

    async audit_graph(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const { snapshot } = await fetchSnapshot(proj, args.preset, false);
      const open = snapshot.tasks.filter((t) => String(t.status || '').toLowerCase() !== 'done');
      const awaitingClose = open
        .filter((t) => taskMergeState(t) === 'merged_awaiting_close')
        .map((t) => ({ id: t.id, title: t.title, mergedPrs: t.mergedPrs || [], landedCommits: t.landedCommits || [] }));
      const seamWriters: Record<string, { id: string; branches: (string | undefined)[] }[]> = {};
      for (const t of open) {
        if (!t.seam) continue;
        const worktrees = t.worktrees?.filter(isOwningWorktree);
        if (!worktrees?.length) continue;
        seamWriters[t.seam] = seamWriters[t.seam] || [];
        seamWriters[t.seam].push({ id: t.id, branches: worktrees.map((w) => w.branch) });
      }
      const activeSeamCollisions = Object.entries(seamWriters)
        .filter(([, list]) => list.length > 1)
        .map(([seam, writers]) => ({ seam, writers }));

      const staleInProgressIds = open
        .filter(
          (t) =>
            String(t.status || '').trim().toLowerCase() === 'in progress'
            && !t.worktrees?.some(isOwningWorktree)
            && !t.prs?.length,
        )
        .map((t) => t.id);

      const verifiesById = snapshot.plan.verifiesById || {};
      const verifiedBy = snapshot.plan.verifiedBy || {};
      const harnessCount = Object.keys(verifiesById).length;
      const unverifiedProducers = harnessCount
        ? open
            .filter((t) => !verifiesById[t.id]?.length && !verifiedBy[t.id]?.length && t.kind !== 'chore' && t.kind !== 'parent')
            .map((t) => t.id)
        : [];

      let docAudit: ReturnType<typeof compactDocAudit> | undefined;
      if (hasDocsCorpus(proj, snapshot.activePreset)) {
        try {
          const qs = snapshot.activePreset ? `?preset=${encodeURIComponent(snapshot.activePreset)}` : '';
          docAudit = compactDocAudit(
            await callDocsApi(proj, snapshot.activePreset, 'GET', `/api/docs/audit${qs}`, undefined, (ds) => ds.auditDocs()),
          );
        } catch {}
      }

      const sa = snapshotStageAudit(snapshot);
      let readinessAudit: { readinessBlocked: number; readinessNeedsPass: number } | null = null;
      if (snapshot.sourceType === 'waveboard') {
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
        readinessAudit = {
          readinessBlocked: r.counts?.blocked || 0,
          readinessNeedsPass: r.counts?.['needs-pass'] || 0,
        };
      }

      const healthy =
        snapshot.plan.cycles.length === 0
        && sa.backwards.length === 0
        && sa.unassignedIds.length === 0
        && sa.duplicateIds.length === 0
        && awaitingClose.length === 0
        && activeSeamCollisions.length === 0
        && (!docAudit || docAudit.ok);

      const migrationHint = snapshot.sourceType === 'backlog'
        ? 'Legacy backlog source detected. Run "waveboard migrate backlog --dry-run" to preview migrating to native .waveboard/tasks/.'
        : null;

      return {
        project: snapshot.project,
        preset: snapshot.activePreset,
        healthy,
        cycles: snapshot.plan.cycles,
        stageAudit: sa,
        awaitingClose,
        activeSeamCollisions,
        staleInProgress: staleInProgressIds.length,
        staleInProgressIds,
        ...(readinessAudit || {}),
        ...(docAudit ? { docAudit } : {}),
        ...(migrationHint ? { migrationHint } : {}),
        ...(harnessCount
          ? {
              unverifiedProducers,
              verifies: {
                harnessCount,
                verifiedProducerCount: Object.keys(verifiedBy).length,
                unverifiedProducers,
                verifiedBy,
                verifiesById,
              },
            }
          : {}),
      };
    },

    async export_board_markdown(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const { snapshot } = await fetchSnapshot(proj, args.preset, false);
      const notes = getNotesStoreFor(proj).read();
      const groupBy = args.group_by || 'stage';
      return {
        project: snapshot.project,
        preset: snapshot.activePreset,
        groupBy,
        markdown: formatBoardMarkdown(snapshot, { groupBy, notes: notes as Record<string, string> }),
      };
    },
  };
}
