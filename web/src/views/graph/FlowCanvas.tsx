import { Badge, Button, Status, type StatusTone } from '@kb.ui/react';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  type Edge,
  type EdgeProps,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  type OnNodesChange,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
} from '@xyflow/react';
import { type FocusEvent, type MouseEvent, type RefObject, useEffect, useRef, useState } from 'react';
import { layOutBranches, layOutDirectBranches } from './layout';
import '@xyflow/react/dist/style.css';
import './graph.css';

export type Direction = 'earlier' | 'later';
type Task = {
  id: string;
  title: string;
  status: string;
  kind: string;
  selected: boolean;
  root: boolean;
  expanded: boolean;
  blockerCount: number;
  missing: boolean;
};

type Dependency = {
  source: string;
  target: string;
  highlighted: boolean;
  finished: boolean;
};

export type FlowModel = {
  key: string;
  direction: Direction;
  view?: 'pickup';
  focusTaskId?: string;
  openTaskId?: string;
  reserveCorner?: boolean;
  tasks: Task[];
  dependencies: Dependency[];
};

type FlowActions = { onSelect: (id: string, opener?: HTMLElement) => void; onExpand: (id: string) => void };
const tones: Record<string, StatusTone> = {
  ready: 'success',
  done: 'success',
  active: 'running',
  review: 'info',
  waiting: 'warning',
};
type Connection = { id: string; title: string; finished: boolean };
type TaskNode = Node<
  Task &
    FlowActions & {
      connections: Connection[];
      onRoute: boolean;
      open: boolean;
      cardWidth: number;
      incoming: Position;
      outgoing: Position;
      pickup: boolean;
      reserveCorner?: boolean;
    },
  'task'
>;
type RoutedEdge = Edge<{ path: string; highlighted: boolean; finished: boolean }, 'routed'>;

function FlowTask({ data: task }: NodeProps<TaskNode>) {
  const { getNodesBounds, getViewport, setCenter } = useReactFlow();
  const select = (event: MouseEvent<HTMLButtonElement>) => task.onSelect(task.id, event.currentTarget);
  const action = `${task.expanded ? 'Hide' : 'Show'} ${task.blockerCount} ${task.blockerCount === 1 ? 'blocker' : 'blockers'}`;
  function keepFocusVisible({ currentTarget }: FocusEvent<HTMLButtonElement>) {
    if (!currentTarget.matches(':focus-visible')) return;
    const frame = currentTarget.closest('.waveboard-flow-viewport')?.getBoundingClientRect();
    const button = currentTarget.getBoundingClientRect();
    if (!frame) return;
    const inView =
      button.left >= frame.left &&
      button.right <= frame.right &&
      button.top >= frame.top &&
      button.bottom <= frame.bottom - (task.reserveCorner ? 56 : 0);
    if (inView) return;
    const { x, y, width, height } = getNodesBounds([task.id]);
    void setCenter(x + width / 2, y + height / 2, { zoom: getViewport().zoom });
  }
  return (
    <div
      className="waveboard-flow-node"
      data-selected={task.selected}
      data-root={task.root}
      data-on-route={task.onRoute}
      data-open={task.open}
      style={{ width: task.cardWidth }}
    >
      <Handle type="target" position={task.incoming} isConnectable={false} />
      <button
        type="button"
        className="waveboard-flow-task nodrag nopan"
        data-flow-task={task.id}
        data-dependency-task={task.id}
        aria-pressed={task.selected}
        aria-current={task.open || undefined}
        aria-haspopup="dialog"
        onFocus={keepFocusVisible}
        onClick={select}
        disabled={task.missing}
      >
        {task.connections.length > 1 && (
          <Badge className="waveboard-flow-shared" tone="info">
            {task.connections[0].finished ? 'Shared prerequisite' : 'Shared blocker'} · {task.connections.length} tasks
          </Badge>
        )}
        <strong className="waveboard-flow-title">{task.title}</strong>
        <span className="waveboard-flow-meta">
          <span className="waveboard-flow-id">{task.id}</span>
          {task.open ? (
            <span className="waveboard-flow-open">In details</span>
          ) : (
            task.root && !task.pickup && <span className="waveboard-flow-root-label">Starting task</span>
          )}
        </span>
        <Status className="waveboard-flow-status" tone={tones[task.kind]} compact>
          {task.status}
        </Status>
      </button>
      {!task.pickup && task.selected && task.connections.length > 0 && (
        <div className="waveboard-flow-connections">
          <span className="waveboard-flow-relation">{task.connections[0].finished ? 'Required by' : 'Blocks'}</span>
          <ul>
            {task.connections.map((connection) => (
              <li key={connection.id}>
                <button
                  type="button"
                  className="waveboard-flow-target nodrag nopan"
                  data-dependency-target={connection.id}
                  aria-label={`Select linked task ${connection.title}`}
                  onFocus={keepFocusVisible}
                  onClick={() => task.onSelect(connection.id)}
                >
                  {connection.title}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {task.blockerCount > 0 && (
        <button
          type="button"
          className="waveboard-flow-branch nodrag nopan"
          data-dependency-branch={task.id}
          aria-label={`${action} for ${task.title}`}
          aria-expanded={task.expanded}
          onFocus={keepFocusVisible}
          onClick={() => task.onExpand(task.id)}
        >
          <span className="waveboard-flow-chevron" aria-hidden="true" />
          {action}
        </button>
      )}
      <Handle type="source" position={task.outgoing} isConnectable={false} />
    </div>
  );
}

const nodeTypes = { task: FlowTask };
const edgeTypes = { routed: BranchEdge };
const fitOptions = { padding: 0.12, maxZoom: 1 };
const ariaLabels = { 'controls.fitView.ariaLabel': 'Fit graph' };

function BranchEdge({ data, markerEnd, style }: EdgeProps<RoutedEdge>) {
  if (!data) return null;
  return (
    <>
      {data.highlighted && <path d={data.path} className="waveboard-flow-edge-halo" />}
      <BaseEdge path={data.path} markerEnd={markerEnd} style={style} interactionWidth={0} />
      {!data.finished && (
        <path
          d={data.path}
          className="waveboard-flow-edge-flow"
          data-highlighted={data.highlighted ? 'true' : undefined}
        />
      )}
    </>
  );
}

function FitVisibleGraph({
  layout,
  route,
  width,
  height,
  overview,
  narrowStart,
  host,
  focusTaskId,
}: {
  layout: string;
  route: string;
  width: number;
  height: number;
  overview: boolean;
  narrowStart?: string;
  host: RefObject<HTMLDivElement | null>;
  focusTaskId?: string;
}) {
  const initialized = useNodesInitialized();
  const { fitView, getNodesBounds, getViewport, setViewport } = useReactFlow();
  const positioned = useRef(false);
  const lastLayout = useRef('');
  useEffect(() => {
    if (!initialized || !width || !height || !layout) return;
    const layoutChanged = lastLayout.current !== layout;
    lastLayout.current = layout;
    if (overview && !positioned.current) {
      positioned.current = true;
      void setViewport({ x: 0, y: 0, zoom: 1 });
      return;
    }
    if (!route) {
      if (!narrowStart && (!positioned.current || layoutChanged)) void fitView(fitOptions);
      else if (narrowStart && !positioned.current) {
        const start = getNodesBounds([narrowStart]);
        const zoom = Math.min(0.9, (width - 24) / start.width);
        void setViewport({ x: (width - start.width * zoom) / 2 - start.x * zoom, y: 14 - start.y * zoom, zoom });
      }
      positioned.current = true;
      return;
    }
    positioned.current = true;
    const ids: string[] = JSON.parse(route);
    const bounds = getNodesBounds(ids);
    const { x, y, zoom } = getViewport();
    if (
      bounds.x * zoom + x < 6 ||
      bounds.y * zoom + y < 6 ||
      (bounds.x + bounds.width) * zoom + x > width - 6 ||
      (bounds.y + bounds.height) * zoom + y > height - 6
    ) {
      void fitView({ ...fitOptions, nodes: ids.map((id) => ({ id })) });
    }
  }, [
    fitView,
    getNodesBounds,
    getViewport,
    height,
    initialized,
    layout,
    narrowStart,
    overview,
    route,
    setViewport,
    width,
  ]);
  useEffect(() => {
    if (initialized && focusTaskId) {
      host.current?.querySelector<HTMLButtonElement>(`[data-flow-task="${CSS.escape(focusTaskId)}"]`)?.focus();
    }
  }, [focusTaskId, host, initialized]);
  return null;
}

function FitSelectedPath({ path }: { path: Set<string> }) {
  const { fitView } = useReactFlow();
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={() => void fitView({ ...fitOptions, nodes: [...path].map((id) => ({ id })) })}
    >
      Fit path
    </Button>
  );
}

function DependencyFlow({ model, onSelect, onExpand }: { model: FlowModel } & FlowActions) {
  const host = useRef<HTMLDivElement>(null);
  const [{ width, height }, setViewportSize] = useState({ width: 0, height: 0 });
  const [sizes, setSizes] = useState(new Map<string, { width: number; height: number }>());
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry.contentRect.width || !entry.contentRect.height) return;
      setViewportSize({
        width: Math.floor(entry.contentRect.width),
        height: Math.floor(entry.contentRect.height),
      });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const measureNodes: OnNodesChange<TaskNode> = (changes) => {
    const measurements = changes
      .toArray()
      .flatMap((change) =>
        change.type === 'dimensions' && change.dimensions?.height ? [[change.id, change.dimensions] as const] : [],
      );
    if (measurements.length) setSizes((previous) => new Map([...previous, ...measurements]));
  };

  const compact = width > 0 && width < 500;
  const pickup = model.view === 'pickup';
  const nodeWidth = compact ? Math.min(184, Math.max(136, width - 24)) : 252;
  const tasksById = new Map(model.tasks.map((task) => [task.id, task]));
  const connections = new Map<string, Connection[]>();
  const onRoute = new Set<string>();
  const edges: Omit<RoutedEdge, 'data'>[] = [];
  const highlighted = new Set<string>();
  const finished = new Set<string>();
  const upstream = model.direction === 'earlier';
  const hasSelection = model.tasks.some((task) => task.selected && !task.root);
  for (const link of model.dependencies) {
    const source = tasksById.get(link.source);
    const target = tasksById.get(link.target);
    if (!source || !target) continue;
    const links = connections.get(source.id) ?? [];
    links.push({ id: target.id, title: target.title, finished: link.finished });
    connections.set(source.id, links);
    const [parent, child] = upstream ? [target, source] : [source, target];
    const id = `${source.id}>${target.id}`;
    const active = link.highlighted;
    const shared = upstream && source.selected && !active;
    if (link.finished) finished.add(id);
    if (active) {
      highlighted.add(id);
      onRoute.add(parent.id);
      onRoute.add(child.id);
    }
    edges.push({
      source: parent.id,
      target: child.id,
      id,
      type: 'routed',
      ariaLabel: upstream
        ? `${target.title} needs ${source.title}`
        : `${source.title} ${link.finished ? 'is required by' : 'blocks'} ${target.title}`,
      className: active
        ? 'waveboard-flow-edge-highlighted'
        : shared
          ? 'waveboard-flow-edge-shared'
          : hasSelection
            ? 'waveboard-flow-edge-muted'
            : undefined,
      style: { strokeDasharray: link.finished || shared ? '4 4' : undefined },
      markerEnd: {
        type: MarkerType.ArrowClosed,
        color: active || shared ? 'var(--xy-edge-stroke-selected)' : 'var(--xy-edge-stroke)',
      },
      zIndex: active ? 1 : 0,
    });
  }

  const rootId = model.tasks.find((task) => task.root)?.id;
  const directBranches = edges.length > 1 && edges.every((edge) => edge.source === rootId);
  const overview = compact && directBranches;
  const overviewCardWidth = Math.floor((width - 48) / 2);
  const overviewRootWidth = Math.min(width - 16, 204);
  const cards = model.tasks.map((task) => ({
    id: task.id,
    width: !overview ? nodeWidth : task.root ? overviewRootWidth : overviewCardWidth,
    height: sizes.get(task.id)?.height ?? 120,
  }));
  const root = cards.find((card) => card.id === rootId);
  const branchLayout =
    overview && root ? layOutDirectBranches(cards, edges, root, width) : layOutBranches(cards, edges, compact);
  const nodes: TaskNode[] = cards.map((card, index) => {
    const task = model.tasks[index];
    const position = branchLayout.positions.get(card.id) ?? { x: 0, y: 0 };
    const center = position.x + card.width / 2;
    let incoming = compact ? Position.Top : Position.Left;
    if (overview && center < width / 2 - 1) incoming = Position.Right;
    if (overview && center > width / 2 + 1) incoming = Position.Left;
    return {
      id: card.id,
      type: 'task',
      position,
      measured: sizes.get(card.id),
      data: {
        ...task,
        connections: connections.get(card.id) ?? [],
        onRoute: onRoute.has(card.id),
        open: card.id === model.openTaskId,
        cardWidth: card.width,
        incoming,
        outgoing: compact ? Position.Bottom : Position.Right,
        pickup,
        reserveCorner: model.reserveCorner,
        onSelect,
        onExpand,
      },
    };
  });
  const routedEdges = edges.map((edge) => ({
    ...edge,
    data: {
      path: branchLayout.paths.get(edge.id) ?? '',
      highlighted: highlighted.has(edge.id),
      finished: finished.has(edge.id),
    },
  }));
  const layout = nodes
    .map((node) => `${node.id}:${node.position.x}:${node.position.y}:${node.measured?.height}`)
    .join(',');
  const route = hasSelection && onRoute.size > 1 ? JSON.stringify([...onRoute]) : '';
  const viewportHeight = compact ? 520 : 950;
  const frameHeight = Math.max(
    300,
    overview || (pickup && compact) ? branchLayout.height : Math.min(viewportHeight, branchLayout.height),
  );
  const maxHeight = directBranches && !compact ? 'max(340px, calc(100dvh - 224px))' : undefined;
  return (
    <>
      {!pickup && width > 0 && (
        <div className="waveboard-flow-tools">
          <p>
            {upstream ? 'Arrows point to blockers' : 'Arrows show what needs each task'}
            {compact && !overview && ' · Drag to explore'}
          </p>
          {hasSelection && onRoute.size > 1 && <FitSelectedPath path={onRoute} />}
        </div>
      )}
      <div
        className="waveboard-flow-viewport"
        data-compact={compact}
        data-view={model.view}
        data-corner-reserved={model.reserveCorner || undefined}
        ref={host}
        style={{ height: frameHeight, maxHeight }}
      >
        <ReactFlow
          nodes={nodes}
          edges={routedEdges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={measureNodes}
          nodesDraggable={false}
          nodesConnectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={false}
          zoomOnScroll={false}
          zoomOnDoubleClick={false}
          zoomOnPinch
          panOnDrag
          preventScrolling={false}
          minZoom={compact ? 0.12 : 0.28}
          maxZoom={1.7}
          ariaLabelConfig={ariaLabels}
        >
          <Background
            className="waveboard-flow-bg"
            variant={BackgroundVariant.Dots}
            gap={20}
            size={1.45}
            color="color-mix(in srgb, var(--kb-color-muted) 28%, transparent)"
          />
          <Controls
            showInteractive={false}
            fitViewOptions={fitOptions}
            orientation={compact ? 'horizontal' : 'vertical'}
            position={compact && !model.reserveCorner ? 'bottom-center' : 'bottom-left'}
          />
          <FitVisibleGraph
            key={overview ? 'overview' : compact ? 'vertical' : 'horizontal'}
            layout={layout}
            route={route}
            width={width}
            height={height}
            overview={overview}
            narrowStart={compact ? rootId : undefined}
            host={host}
            focusTaskId={model.focusTaskId}
          />
        </ReactFlow>
      </div>
    </>
  );
}

export function FlowCanvas({ model, ...actions }: { model: FlowModel } & FlowActions) {
  return (
    <ReactFlowProvider key={model.key}>
      <DependencyFlow model={model} {...actions} />
    </ReactFlowProvider>
  );
}
