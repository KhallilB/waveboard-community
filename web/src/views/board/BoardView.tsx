import {
  Badge,
  Button,
  CollectionList,
  CollectionRow,
  Disclosure,
  EmptyState,
  Heading,
  Input,
  Progress,
  Select,
  Status,
  SupportingPane,
  Tabs,
} from '@kb.ui/react';
import { type ReactNode, type RefObject, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { WorkspaceHeader } from '../../components';
import { IconAction } from '../../components/IconAction';
import { useBoardShell } from '../../shell/BoardShellContext';
import { ActiveFilters, clearedBy, FilterMenu } from './WorkFilters';
import {
  allTasksScope,
  defaultWorkScope,
  type Filters,
  groupWork,
  initialFilters,
  planWork,
  type Row,
  readView,
  releaseWork,
  type Snapshot,
  selectWork,
  summarizeAutoWave,
  workScopeOptions,
} from './work';

import './board-view.css';

const tones = { ready: 'info', active: 'running', waiting: 'blocked', done: 'success' } as const;
const pageSize = 12;

type WorkGroup = ReturnType<typeof groupWork>[number];
type RowActions = {
  focusId: string;
  highlight: boolean;
  focusRef: RefObject<HTMLButtonElement | null>;
  onOpen: (id: string, opener?: HTMLElement) => void;
  onDependencies: (id: string, opener: HTMLElement) => void;
};

function CueLabel({ cue }: Pick<Row, 'cue'>) {
  return (
    <Status compact tone={tones[cue.kind]}>
      {cue.text}
    </Status>
  );
}

function DependencyIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="3.5" cy="4" r="1.75" />
      <circle cx="3.5" cy="12" r="1.75" />
      <circle cx="12.5" cy="8" r="1.75" />
      <path d="M5.25 4h2a2 2 0 0 1 2 2v0a2 2 0 0 0 1.5 2M5.25 12h2a2 2 0 0 0 2-2v0a2 2 0 0 1 1.5-2" />
    </svg>
  );
}

function TaskRows({ group, actions, showWave = true }: { group: WorkGroup; actions: RowActions; showWave?: boolean }) {
  return (
    <CollectionList density="dense" aria-label={group.label}>
      {group.items.map(({ task, cue, autoWave, isCritical, isReady, parallelSafe, seamHolderId }) => {
        const focused = actions.focusId === task.id;
        const selected = focused && actions.highlight;
        const goal = task.sections?.goal?.trim() || task.guide?.g;
        return (
          <CollectionRow
            key={task.id}
            selected={selected}
            data-jump-target={selected || undefined}
            classNames={{ content: 'wb-work-row-content' }}
            title={
              <Button
                size="sm"
                variant="ghost"
                className="wb-work-title"
                ref={focused ? actions.focusRef : undefined}
                onClick={(event) => actions.onOpen(task.id, event.currentTarget)}
              >
                <Badge mono>{task.id}</Badge> <span>{task.title}</span>
              </Button>
            }
            description={
              <>
                {goal && cue.kind !== 'done' && goal !== task.title && (
                  <span className="wb-work-next" data-state={isReady ? 'ready' : cue.kind === 'active' ? 'working' : 'neutral'}>
                    {goal}
                  </span>
                )}
                <span className="wb-row-meta">
                  <CueLabel cue={cue} />
                  {showWave && autoWave && (
                    <Badge appearance="plain" className="wb-wave-badge">
                      {`Wave ${autoWave}`}
                    </Badge>
                  )}
                  {task.seam && cue.kind !== 'done' && (
                    <Badge mono appearance="plain" className="wb-seam-badge">
                      {task.seam}
                    </Badge>
                  )}
                  {isReady &&
                    (parallelSafe ? (
                      <Badge tone="success">Parallel-safe</Badge>
                    ) : seamHolderId ? (
                      <Badge tone="warning">{`Seam conflict with ${seamHolderId}`}</Badge>
                    ) : null)}
                  {isCritical && <Badge>Critical path</Badge>}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="wb-row-deps"
                    aria-label={`Dependencies for ${task.id}`}
                    onClick={(event) => actions.onDependencies(task.id, event.currentTarget)}
                  >
                    <DependencyIcon />
                    Dependencies
                  </Button>
                </span>
              </>
            }
          />
        );
      })}
    </CollectionList>
  );
}

function TaskGroup({
  group,
  actions,
  clearJump,
  defaultOpen = true,
  showWave = true,
}: {
  group: WorkGroup;
  actions: RowActions;
  clearJump: () => void;
  defaultOpen?: boolean;
  showWave?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultOpen);
  const containsJump = group.items.some((row) => row.task.id === actions.focusId);
  return (
    <Disclosure
      open={expanded || containsJump}
      onOpenChange={(next) => {
        setExpanded(next);
        if (!next && containsJump) clearJump();
      }}
    >
      <Disclosure.Trigger className="wb-group-trigger">
        <span className="wb-group-heading">
          {group.label}{' '}
          <span className="wb-group-count">
            {group.items.length} {group.items.length === 1 ? 'task' : 'tasks'}
          </span>
        </span>
      </Disclosure.Trigger>
      <Disclosure.Panel>
        <TaskRows group={group} actions={actions} showWave={showWave} />
      </Disclosure.Panel>
    </Disclosure>
  );
}

function MilestoneContext({
  snapshot,
  rows,
  criticalPath,
  jump,
}: {
  snapshot: Snapshot;
  rows: Row[];
  criticalPath: string[];
  jump: (taskId: string) => void;
}) {
  const done = rows.filter((row) => row.cue.kind === 'done').length;
  const stage = snapshot.checkpoints.find((checkpoint) => checkpoint.active);
  return (
    <div className="wb-milestone-context">
      <Progress
        label="Milestone"
        value={rows.length ? Math.round((100 * done) / rows.length) : 0}
        valueText={`${done} of ${rows.length} tasks complete`}
      />
      {stage && <p>{stage.name}</p>}
      <Disclosure defaultOpen={criticalPath.length > 0}>
        <Disclosure.Trigger>Critical path</Disclosure.Trigger>
        <Disclosure.Panel>
          {criticalPath.length ? (
            <ol className="wb-critical-path" aria-label="Critical path">
              {criticalPath.map((id) => {
                const row = rows.find((item) => item.task.id === id);
                return (
                  <li key={id}>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="wb-path-step"
                      aria-label={`Jump to ${id}`}
                      onClick={() => jump(id)}
                    >
                      <Badge mono>{id}</Badge> <span>{row?.task.title}</span>
                    </Button>
                    {row && <CueLabel cue={row.cue} />}
                  </li>
                );
              })}
            </ol>
          ) : (
            <p>No open critical path.</p>
          )}
        </Disclosure.Panel>
      </Disclosure>
      {snapshot.checkpoints.length > 0 && (
        <Disclosure>
          <Disclosure.Trigger>Milestone stages</Disclosure.Trigger>
          <Disclosure.Panel>
            <ul>
              {snapshot.checkpoints.map((checkpoint) => (
                <li key={checkpoint.id}>
                  {checkpoint.name}{' '}
                  <Badge>
                    {
                      checkpoint.gateIds.filter((id) =>
                        rows.some((row) => row.task.id === id && row.cue.kind === 'done'),
                      ).length
                    }
                    /{checkpoint.total}
                  </Badge>
                </li>
              ))}
            </ul>
          </Disclosure.Panel>
        </Disclosure>
      )}
    </div>
  );
}

function ReleaseContext({
  release,
  onOpenTask,
}: {
  release: ReturnType<typeof releaseWork>;
  onOpenTask: RowActions['onOpen'];
}) {
  const { name, memberIds, completed, blockers, state } = release;
  const total = memberIds.size;
  const progressText = `${completed} of ${total} release tasks complete`;
  const statusNote =
    state === 'ready_to_cut'
      ? `All release tasks are Done. Cut git tag ${name} to retire this scope.`
      : state === 'released'
        ? `Git tag ${name} is cut. This release is retired under Show completed.`
        : total
          ? 'No open task dependencies in this source.'
          : 'No tasks assigned to this release.';
  return (
    <div className="wb-milestone-context">
      <Progress
        label={`${name} progress`}
        value={total ? Math.round((100 * completed) / total) : 0}
        valueText={progressText}
      />
      {state === 'ready_to_cut' && (
        <Status compact tone="success">
          Ready to cut
        </Status>
      )}
      {state === 'released' && <Badge tone="neutral">Released</Badge>}
      {blockers.length ? (
        <Disclosure defaultOpen>
          <Disclosure.Trigger>Blocking this release ({blockers.length})</Disclosure.Trigger>
          <Disclosure.Panel>
            <ul className="wb-release-blockers" aria-label="Release blockers">
              {blockers.map(({ id, task, outsideRelease }) => (
                <li key={id}>
                  {task ? (
                    <Button size="sm" variant="ghost" className="wb-work-title" onClick={() => onOpenTask(id)}>
                      <Badge mono>{id}</Badge> <span>{task.title}</span>
                    </Button>
                  ) : (
                    <span>{id} · Task unavailable</span>
                  )}
                  {task && outsideRelease && <small>Outside release</small>}
                </li>
              ))}
            </ul>
          </Disclosure.Panel>
        </Disclosure>
      ) : (
        <p>{statusNote}</p>
      )}
    </div>
  );
}

export type BoardViewProps = {
  actions?: ReactNode;
  onOpenTask?: (id: string, opener?: HTMLElement) => void;
  onOpenDependencies?: (id: string, opener: HTMLElement) => void;
};

function Work({ snapshot, actions, onOpenTask, onOpenDependencies }: BoardViewProps & { snapshot: Snapshot }) {
  const shell = useBoardShell();
  const view = readView(shell.navigation.view);
  const [scope, setScope] = useState(() => defaultWorkScope(snapshot));
  const [filters, setFilters] = useState(initialFilters);
  const [refreshing, setRefreshing] = useState(false);
  const [limit, setLimit] = useState(pageSize);
  const [focusTarget, setFocusTarget] = useState<{ id: string; highlight: boolean } | null>(null);
  const focusId = focusTarget?.id ?? '';
  const focusRef = useRef<HTMLButtonElement>(null);
  const { rows, criticalPath } = useMemo(() => planWork(snapshot, shell.local), [snapshot, shell.local]);
  const scopes = useMemo(
    () =>
      workScopeOptions(snapshot.tasks, scope, filters.completed, {
        releasedTags: snapshot.releasedTags,
        beingCut: snapshot.releaseVocab?.beingCut,
      }),
    [snapshot.tasks, snapshot.releasedTags, snapshot.releaseVocab?.beingCut, scope, filters.completed],
  );
  const release = useMemo(() => (scope === allTasksScope ? null : releaseWork(snapshot, scope)), [snapshot, scope]);
  const readyWaveSummary = useMemo(
    () => summarizeAutoWave(snapshot.autoWaves, release?.memberIds),
    [snapshot.autoWaves, release?.memberIds],
  );
  const scopedRows = release ? rows.filter((row) => release.memberIds.has(row.task.id)) : rows;
  const visible = selectWork(snapshot, scopedRows, filters, view);
  const explicitScope = Boolean(release) || snapshot.checkpoints.some((checkpoint) => checkpoint.id === filters.stage);
  const workGroups = groupWork(snapshot, visible, view, explicitScope).filter((group) => group.items.length > 0);
  const shown = Math.max(
    limit,
    ...workGroups.map(({ items }) => items.findIndex((row) => row.task.id === focusId) + 1),
  );
  const nextRow = workGroups.find(({ key, items }) => key !== 'ready' && items.length > shown)?.items[shown];
  const count = new Set(workGroups.flatMap((group) => group.items.map((row) => row.task.id))).size;
  const staticMode = shell.mode === 'static';

  useLayoutEffect(() => {
    if (!focusTarget) return;
    focusRef.current?.focus({ preventScroll: true });
    focusRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focusTarget]);

  function change(patch: Partial<Filters>) {
    if (patch.completed === false && release?.retired) setScope(allTasksScope);
    setFilters((current) => ({ ...current, ...patch }));
    setLimit(pageSize);
    setFocusTarget(null);
  }

  function jump(id: string) {
    const row = rows.find((item) => item.task.id === id);
    if (!row) {
      rowActions.onOpen(id);
      return;
    }
    setFilters({ ...initialFilters, completed: filters.completed || row.cue.kind === 'done' });
    setFocusTarget({ id, highlight: true });
    shell.navigate({ ...(view === 'now' && row.wave > 1 ? { view: 'waves' } : {}), task: id });
  }

  const rowActions: RowActions = {
    focusId,
    focusRef,
    highlight: focusTarget?.highlight ?? false,
    onOpen: onOpenTask ?? ((id) => shell.navigate({ task: id })),
    onDependencies: onOpenDependencies ?? ((id) => shell.navigate({ page: 'graph', blockers: id })),
  };

  async function forceRefresh() {
    setRefreshing(true);
    try {
      await shell.api.request('POST /api/board/refresh', {
        scope: { projectSlug: snapshot.projectSlug, preset: snapshot.activePreset },
      });
    } finally {
      setRefreshing(false);
      shell.refresh();
    }
  }

  return (
    <div className="wb-work-view">
      <WorkspaceHeader
        title="Board"
        actions={staticMode ? <Status>Offline export</Status> : actions}
      >
        <div className="wb-work-controls wb-work-fields">
          <Tabs
            variant="pill"
            size="sm"
            className="wb-work-view-tabs"
            value={view === 'waves' ? 'waves' : 'work'}
            onValueChange={(value) => {
              if (value !== 'work' && value !== 'waves') return;
              if (value === view) return;
              change(clearedBy(value));
              shell.navigate({ view: value });
            }}
          >
            <Tabs.List aria-label="Board view">
              <Tabs.Tab value="work">Tasks</Tabs.Tab>
              <Tabs.Tab value="waves">Waves</Tabs.Tab>
            </Tabs.List>
          </Tabs>
          <Input
            type="search"
            label="Search tasks"
            visuallyHidden
            className="wb-work-search"
            placeholder="Search tasks"
            value={filters.search}
            onChange={(event) => change({ search: event.currentTarget.value })}
          />
          {scopes.length > 1 && (
            <Select
              label="Scope"
              classNames={{ label: 'kb-sr-only' }}
              value={scope}
              options={scopes}
              onValueChange={(value) => {
                if (!value || value === scope) return;
                setScope(value);
                setLimit(pageSize);
                setFocusTarget(null);
              }}
            />
          )}
          <FilterMenu snapshot={snapshot} filters={filters} change={change} view={view} />
          {!staticMode && (
            <IconAction
              icon="refresh"
              label={refreshing ? 'Refreshing…' : 'Refresh board'}
              loading={refreshing}
              onClick={() => void forceRefresh()}
            />
          )}
        </div>
      </WorkspaceHeader>
      <SupportingPane
        className="wb-work-pane"
        classNames={{ main: 'wb-work-main' }}
        asideLabel={release ? 'Release context' : 'Milestone context'}
        aside={
          release ? (
            <ReleaseContext release={release} onOpenTask={rowActions.onOpen} />
          ) : (
            <MilestoneContext snapshot={snapshot} rows={rows} criticalPath={criticalPath} jump={jump} />
          )
        }
      >
        <ActiveFilters snapshot={snapshot} filters={filters} change={change} />
        <p className="wb-work-count" aria-live="polite">
          {count} {count === 1 ? 'task' : 'tasks'}
        </p>
        {!workGroups.length &&
          (release?.state === 'ready_to_cut' &&
          !filters.completed &&
          !filters.search &&
          !filters.status &&
          !filters.stage &&
          !filters.lane &&
          !filters.criticalOnly &&
          !filters.parallelSafeOnly ? (
            <EmptyState
              title={`${release.name} is ready to cut`}
              description="All release tasks are Done. Turn on Show completed to review them, or cut the git tag to retire this scope."
            />
          ) : (
            <EmptyState title="No tasks match these filters." />
          ))}
        {view === 'work' ? (
          <section aria-label="Task list" className="wb-work-inbox">
            {workGroups.map((group) => (
              <div key={group.key}>
                <div className="wb-work-group-header">
                  <Heading level={2} size="sm" className="wb-work-group-heading">
                    {group.label}
                  </Heading>
                  {group.key === 'ready' && readyWaveSummary && (
                    <Badge
                      tone={readyWaveSummary.parallelSafe > 0 ? 'success' : 'neutral'}
                      className="wb-wave-summary-pill"
                    >
                      {`Wave ${readyWaveSummary.wave} · ${readyWaveSummary.parallelSafe} parallel-safe`}
                    </Badge>
                  )}
                </div>
                <TaskRows
                  group={group.key === 'ready' ? group : { ...group, items: group.items.slice(0, shown) }}
                  actions={rowActions}
                />
              </div>
            ))}
            {nextRow && (
              <Button
                variant="secondary"
                onClick={() => {
                  setFocusTarget({ id: nextRow.task.id, highlight: false });
                  setLimit(shown + pageSize);
                }}
              >
                Show more tasks
              </Button>
            )}
          </section>
        ) : (
          workGroups.map((group) => (
            <TaskGroup
              key={`${view}:${group.key}`}
              group={group}
              actions={rowActions}
              clearJump={() => setFocusTarget(null)}
              showWave={false}
            />
          ))
        )}
      </SupportingPane>
    </div>
  );
}

export function BoardView(props: BoardViewProps) {
  const { snapshot, error, mode, refresh } = useBoardShell();
  if (!snapshot) {
    return (
      <WorkspaceHeader
        title="Board"
        actions={mode === 'live' && error ? <Button onClick={refresh}>Retry</Button> : undefined}
      >
        <Status live tone={error ? 'warning' : 'neutral'}>
          {error?.message ?? 'Loading board…'}
        </Status>
      </WorkspaceHeader>
    );
  }
  return (
    <Work key={`${snapshot.projectSlug ?? snapshot.project}:${snapshot.activePreset}`} snapshot={snapshot} {...props} />
  );
}
