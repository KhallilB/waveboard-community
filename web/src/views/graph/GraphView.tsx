import { Button, Callout, Checkbox, Heading, RadioGroup, Status, ToggleButton } from '@kb.ui/react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { isRepoDone } from '../../domain/trace';
import { COMPANION_SHEET_QUERY } from '../../components/SplitDrawerDialog';
import { type BoardShell, useBoardShell } from '../../shell/BoardShellContext';
import { type Direction, FlowCanvas, type FlowModel } from './FlowCanvas';
import { dependencyFlowModel, directIds, type FlowStep, makeLiveGraph } from './model';

type GraphTask = NonNullable<BoardShell['snapshot']>['tasks'][number];
type Graph = ReturnType<typeof makeLiveGraph<GraphTask>>;
type Props = {
  taskId: string;
  companion?: boolean;
  focusCompanion?: boolean;
  reserveCorner?: boolean;
  headerAction?: ReactNode;
  initialView?: 'dependencies' | 'pickup';
  onBack?: () => void;
  onOpenTask?: (id: string, opener?: HTMLElement) => void;
  openTaskId?: string;
};
type Pickup = { anchorId: string; readyId?: string };
const emptyChecks: Record<string, boolean> = {};

function pickupModel(taskId: string, graph: Graph, chain: GraphTask[], selected: string | null) {
  const [pickup] = chain;
  const assumed = new Set([pickup.id]);
  const flow: FlowModel = {
    key: `${taskId}:pickup:${pickup.id}`,
    direction: 'later',
    view: 'pickup',
    tasks: chain.map((item, index) => {
      const outcome = index ? graph.trace.completionOutcome(item, assumed) : null;
      const remaining = outcome?.blockersAfter.length ?? 0;
      const status = !outcome
        ? 'Ready to pick up'
        : outcome.becomesReady
          ? 'Ready if this finishes'
          : outcome.blockersBefore.length === remaining
            ? `Still waits on ${remaining}`
            : `${remaining} blockers left`;
      return {
        id: item.id,
        title: item.title ?? item.id,
        root: index === 0,
        selected: item.id === (selected ?? pickup.id),
        status,
        kind: outcome?.after.kind ?? 'ready',
        expanded: false,
        blockerCount: 0,
        missing: false,
      };
    }),
    dependencies: chain.slice(1).map((item, index) => ({
      source: chain[index].id,
      target: item.id,
      highlighted: true,
      finished: false,
    })),
  };
  return flow;
}

function GraphContent({
  root,
  graph,
  companion,
  focusCompanion = true,
  reserveCorner = false,
  headerAction,
  initialView,
  onBack,
  onOpenTask,
  openTaskId,
}: Omit<Props, 'taskId'> & {
  root: GraphTask;
  graph: Graph;
  onBack: () => void;
  onOpenTask: NonNullable<Props['onOpenTask']>;
}) {
  const [step, setStep] = useState<FlowStep>(() => ({
    direction: 'earlier',
    selectedId: root.id,
    downstreamSelectedId: root.id,
    expanded: new Set(),
  }));
  const [finished, setFinished] = useState(false);
  const [showAll, setShowAll] = useState<Partial<Record<Direction, boolean>>>({});
  const [assumptions, setAssumptions] = useState<Set<string> | null>(null);
  const [pickup, setPickup] = useState<Pickup | null>(() =>
    initialView === 'pickup' ? { anchorId: root.id, readyId: graph.trace.pickupPath(root.id)?.[0]?.id } : null,
  );
  const [pickupSelected, selectPickup] = useState<string | null>(null);
  const [focusTask, setFocusTask] = useState<string | undefined>();
  const heading = useRef<HTMLHeadingElement>(null);
  const wasPickup = useRef(false);
  const pickupControl = useRef<HTMLButtonElement>(null);
  const inPickup = pickup !== null;

  useEffect(() => {
    const inSheet = companion && focusCompanion && window.matchMedia?.(COMPANION_SHEET_QUERY).matches;
    if (inPickup || !companion || inSheet) {
      const target = (!inPickup && wasPickup.current ? pickupControl.current : heading.current) ?? heading.current;
      target?.focus({ preventScroll: true });
    }
    wasPickup.current = inPickup;
  }, [inPickup, companion, focusCompanion]);

  useEffect(() => {
    if (companion) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      if (inPickup) setPickup(null);
      else onBack();
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [companion, inPickup, onBack]);

  const later = step.direction === 'later';
  const related = later ? (graph.unblocks.get(root.id) ?? []) : directIds(root);
  const isFinished = (id: string) => isRepoDone(graph.byId.get(id) ?? {});
  const blockerCount = directIds(root).filter((id) => !isFinished(id)).length;
  const dependentCount = graph.unblocks.get(root.id)?.length ?? 0;
  const finishedCount = later ? 0 : related.filter(isFinished).length;
  const visible = later || finished ? related : related.filter((id) => !isFinished(id));
  const cards = showAll[step.direction] ? [...visible] : visible.slice(0, 5);
  const assumed = new Set([...(assumptions ?? [])].filter((id) => graph.byId.has(id) && !isFinished(id)));
  const outcomes =
    assumptions === null
      ? null
      : new Map(
          related.flatMap((id) => {
            const task = graph.byId.get(id);
            return task ? [[id, graph.trace.completionOutcome(task, assumed)] as const] : [];
          }),
        );
  const selected = outcomes?.get(step.downstreamSelectedId) ?? outcomes?.values().next().value;
  const preview = outcomes ? { assumed, outcomes, selected } : null;
  if (selected && !cards.includes(selected.task.id) && cards.length) cards[cards.length - 1] = selected.task.id;
  const ready = outcomes ? [...outcomes.values()].filter((outcome) => outcome.becomesReady).length : 0;
  const route = pickup?.readyId ? graph.trace.pickupPath(root.id, pickup.anchorId, pickup.readyId) : null;
  const candidate = !later && !inPickup ? graph.trace.pickupPath(root.id, step.selectedId) : null;
  const flow = inPickup
    ? route && pickupModel(root.id, graph, route, pickupSelected)
    : dependencyFlowModel(root, graph, step, cards, preview);
  if (flow && reserveCorner) flow.reserveCorner = true;

  function switchDirection(direction: string) {
    if (direction !== 'earlier' && direction !== 'later') return;
    setStep((current) => ({ ...current, direction }));
    setAssumptions(null);
    setFocusTask(undefined);
  }

  function chooseTask(id: string, opener?: HTMLElement) {
    if (inPickup) selectPickup(id);
    else setStep((current) => (later ? { ...current, downstreamSelectedId: id } : { ...current, selectedId: id }));
    setFocusTask(opener ? undefined : id);
    if (opener) onOpenTask(id, opener);
  }

  function expand(id: string) {
    const expanded = new Set(step.expanded);
    const collapsed = expanded.delete(id);
    if (!collapsed) expanded.add(id);
    const next = { ...step, expanded };
    if (collapsed && !dependencyFlowModel(root, graph, next, cards, null).tasks.some((item) => item.selected)) {
      next.selectedId = id;
      setFocusTask(id);
    }
    setStep(next);
  }

  function assume(id: string, checked: boolean) {
    const next = new Set(assumed);
    if (checked) next.add(id);
    else next.delete(id);
    setAssumptions(next);
  }

  const exit = inPickup ? () => setPickup(null) : onBack;
  return (
    <section
      className="wb-dependency-graph"
      aria-label={inPickup ? 'Pickup path graph' : 'Dependency graph'}
      data-corner-reserved={reserveCorner || undefined}
    >
      <header className="wb-dependency-header">
        <div className="wb-dependency-heading">
          {companion && <span className="wb-pane-eyebrow">{root.id}</span>}
          <Heading level={2} ref={heading} tabIndex={-1}>
            {inPickup ? 'Pickup path' : 'Dependencies'}
          </Heading>
          {!companion && <p>{root.title ?? root.id}</p>}
        </div>
        <div className="wb-dependency-header-controls">
          {headerAction}
          <Button variant={companion ? 'ghost' : 'secondary'} size="sm" onClick={exit}>
            {inPickup ? 'Back to dependencies' : companion ? 'Hide dependencies' : 'Back to Work'}
          </Button>
        </div>
      </header>
      <div className="wb-dependency-body">
        {inPickup ? (
          route ? (
            <div className="wb-dependency-actions">
              <Status tone="success">{route[0].title}</Status>
              <p>Preview assumes only this ready task finishes.</p>
              <Button onClick={(event) => onOpenTask(route[0].id, event.currentTarget)}>Open brief</Button>
            </div>
          ) : (
            <Callout tone="warning" live>
              No ready task on this path.
            </Callout>
          )
        ) : (
          <>
            <div className="wb-dependency-actions">
              <RadioGroup
                label="Dependency direction"
                visuallyHidden
                appearance="segmented"
                value={step.direction}
                onValueChange={switchDirection}
              >
                <RadioGroup.Item value="earlier">
                  Blockers <span className="wb-direction-count">{blockerCount}</span>
                </RadioGroup.Item>
                <RadioGroup.Item value="later">
                  Dependents <span className="wb-direction-count">{dependentCount}</span>
                </RadioGroup.Item>
              </RadioGroup>
              {!later && (
                <Button
                  ref={pickupControl}
                  disabled={!candidate}
                  onClick={() => {
                    if (!candidate) return;
                    selectPickup(null);
                    setFocusTask(undefined);
                    setPickup({ anchorId: step.selectedId, readyId: candidate[0].id });
                  }}
                >
                  Pickup path
                </Button>
              )}
              {later && related.length > 0 && (
                <ToggleButton
                  pressed={assumptions !== null}
                  onPressedChange={() =>
                    setAssumptions(assumptions ? null : new Set(isFinished(root.id) ? [] : [root.id]))
                  }
                >
                  Preview finish
                </ToggleButton>
              )}
              {!later && step.expanded.size > 0 && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setStep((current) => ({ ...current, selectedId: root.id, expanded: new Set() }));
                    setFocusTask(root.id);
                  }}
                >
                  Collapse all
                </Button>
              )}
              {finishedCount > 0 && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setFinished(!finished);
                    setShowAll((current) => ({ ...current, earlier: false }));
                  }}
                >
                  {finished ? 'Hide finished' : `Show ${finishedCount} finished`}
                </Button>
              )}
              {visible.length > 5 && (
                <Button
                  variant="secondary"
                  onClick={() =>
                    setShowAll((current) => ({
                      ...current,
                      [step.direction]: !current[step.direction],
                    }))
                  }
                >
                  {showAll[step.direction] ? 'Show fewer' : `Show ${visible.length - 5} more`}
                </Button>
              )}
            </div>
            {preview && (
              <div className="wb-dependency-actions">
                <Status live>
                  {ready} {ready === 1 ? 'task becomes' : 'tasks become'} ready · {assumed.size} assumed finished
                </Status>
                {!isFinished(root.id) && (
                  <Checkbox
                    label="Preview finishing this task"
                    checked={assumed.has(root.id)}
                    onCheckedChange={(value) => assume(root.id, value)}
                  />
                )}
                {assumed.size > 0 && (
                  <Button variant="secondary" onClick={() => setAssumptions(new Set())}>
                    Clear assumptions
                  </Button>
                )}
              </div>
            )}
          </>
        )}
        {flow && (
          <FlowCanvas model={{ ...flow, focusTaskId: focusTask, openTaskId }} onSelect={chooseTask} onExpand={expand} />
        )}
        {!inPickup && cards.length === 0 && (
          <p>{later ? 'No tasks in this preset depend on it.' : 'No unfinished prerequisites.'}</p>
        )}
        {selected && (
          <section className="wb-dependency-inspector" aria-label="Task prerequisites">
            <header className="wb-dependency-inspector-summary">
              <Heading level={3}>{selected.task.title}</Heading>
              <Status appearance="chip" tone={selected.becomesReady ? 'success' : 'neutral'} live>
                {selected.becomesReady ? 'Ready to pick up in this preview' : selected.after.text}
              </Status>
            </header>
            {selected.blockersBefore.map((id) => {
              const prerequisite = graph.byId.get(id);
              return prerequisite ? (
                <Checkbox
                  key={id}
                  label={prerequisite.title ?? id}
                  checked={assumed.has(id)}
                  onCheckedChange={(value) => assume(id, value)}
                />
              ) : (
                <p key={id}>{id} is outside this preset.</p>
              );
            })}
          </section>
        )}
      </div>
    </section>
  );
}

export function GraphView({ taskId, ...props }: Props) {
  const { snapshot, local, navigate } = useBoardShell();
  const checked = local.localChecked ?? emptyChecks;
  const graph = useMemo(() => (snapshot ? makeLiveGraph(snapshot, checked) : null), [snapshot, checked]);
  const root = graph?.byId.get(taskId);
  const back = props.onBack ?? (() => navigate({ blockers: undefined }));
  if (!graph || !root)
    return (
      <Callout
        tone="warning"
        actions={
          <Button variant="secondary" size="sm" onClick={back}>
            {props.companion ? 'Hide dependencies' : 'Back to Work'}
          </Button>
        }
      >
        This task is not in the current preset.
      </Callout>
    );
  const graphKey = JSON.stringify([
    snapshot?.projectSlug ?? snapshot?.project,
    snapshot?.activePreset,
    taskId,
    props.initialView,
  ]);
  return (
    <GraphContent
      key={graphKey}
      root={root}
      graph={graph}
      {...props}
      onBack={back}
      onOpenTask={props.onOpenTask ?? ((id) => navigate({ task: id }))}
    />
  );
}
