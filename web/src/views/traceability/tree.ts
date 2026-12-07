import type { Routes } from '../../api-contract';
import type { BoardShell } from '../../shell/BoardShellContext';

export type Audit = Routes['GET /api/docs/check'][1];
type Node = Audit['graph']['nodes'][number];
type Task = NonNullable<BoardShell['snapshot']>['tasks'][number];
type TaskPill = { id: string; title?: string; status?: string };
type Branch = { id: string; node: Node; status: string; children: Row[]; scopeProgress?: string; scopeComplete?: boolean; directTasks?: TaskPill[] };
type Slice = { id: string; node: Node; status: string; tasks: TaskPill[]; evidence: string[] };
export type Row = Branch | Slice | { id: string; children: Row[] };

const defaultStatus = {
  verticals: '0 of 0 journeys walkable',
  journeys: 'Not yet walkable',
  slices: 'Not yet demonstrable',
};

export function statusTone(status: string) {
  if (status === 'Demonstrable' || status === 'Walkable' || /^([1-9]\d*) of \1 journeys walkable$/.test(status))
    return 'success';
  return status === 'Built but unproven' ||
    status === 'Unenforced' ||
    status.startsWith('Partially') ||
    /^[1-9]\d* of \d+ journeys walkable$/.test(status)
    ? 'warning'
    : 'neutral';
}

function evidenceTargets(task?: Task) {
  return [
    ...(task?.evidence ?? []).map((proof) => proof.target),
    ...(task?.labels ?? []).flatMap((label) => label.match(/^evidence:[a-z]+@(.+)$/)?.[1] ?? []),
  ];
}

export function traceabilityRows(audit: Audit, tasks: readonly Task[], search: string): Row[] {
  const docs = audit.graph.nodes.filter((node) => node.type === 'doc');
  const verticals = docs.filter((node) => node.kind === 'vertical');
  const journeys = docs.filter((node) => node.kind === 'journey');
  const slices = docs.filter((node) => node.kind === 'slice');
  const liveTasks = new Map(tasks.map((task) => [task.id, task]));
  const tickets = new Map(audit.graph.nodes.filter((node) => node.type === 'ticket').map((node) => [node.id, node]));
  const parents = (kind: string) =>
    new Map(audit.graph.edges.filter((edge) => edge.kind === kind).map((edge) => [edge.from, edge.to]));
  const verticalOf = parents('serves_vertical');
  const journeyOf = parents('serves_journey');
  const owners = new Map<string, string[]>();
  const directJourneyTasks = new Map<string, string[]>();
  for (const edge of audit.graph.edges) {
    if (edge.kind === 'delivers_slice') {
      const owned = owners.get(edge.to) ?? [];
      owned.push(edge.from);
      owners.set(edge.to, owned);
    } else if (edge.kind === 'delivers_journey') {
      const linked = directJourneyTasks.get(edge.to) ?? [];
      linked.push(edge.from);
      directJourneyTasks.set(edge.to, linked);
    }
  }
  const query = search.trim().toLowerCase();
  const matches = (...values: unknown[]) => values.join(' ').toLowerCase().includes(query);
  const statusFor = (kind: keyof typeof defaultStatus, node: Node) =>
    audit.derived[kind][node.id] || ('derivedStatus' in node && node.derivedStatus) || defaultStatus[kind];

  function sliceRow(node: Node): Slice[] {
    const status = statusFor('slices', node);
    const ids = owners.get(node.id) ?? [];
    const evidence = [...new Set(ids.flatMap((id) => evidenceTargets(liveTasks.get(id))))];
    const linked = ids.map((id) => {
      const task = liveTasks.get(id);
      return { id, title: task?.title, status: task?.status || tickets.get(id)?.status };
    });
    if (!matches(node.id, node.area, node.filePath, status, ...ids, ...evidence, ...linked.map((task) => task.title)))
      return [];
    return [{ id: node.id, node, status, tasks: linked, evidence }];
  }

  const assignedSlices = new Set<string>();
  function journeyRow(node: Node): Branch[] {
    const executionStatus = audit.derived.journeyExecution?.[node.id] ?? statusFor('journeys', node);
    const scope = audit.derived.journeyScope?.[node.id];
    const scopeProgress = scope?.label;
    const scopeComplete = Boolean(scope && scope.total > 0 && scope.done === scope.total);
    const directIds = directJourneyTasks.get(node.id) ?? [];
    const directTasks = directIds.map((id) => {
      const task = liveTasks.get(id);
      return { id, title: task?.title, status: task?.status || tickets.get(id)?.status };
    });
    const children = slices
      .filter((slice) => journeyOf.get(slice.id) === node.id)
      .flatMap((slice) => {
        assignedSlices.add(slice.id);
        return sliceRow(slice);
      });
    if (
      !children.length &&
      !matches(node.id, node.vertical, node.filePath, executionStatus, scopeProgress, ...directIds, ...directTasks.map((t) => t.title))
    )
      return [];
    return [{ id: node.id, node, status: executionStatus, scopeProgress, scopeComplete, directTasks, children }];
  }

  const assignedJourneys = new Set<string>();
  const rows: Row[] = verticals.flatMap((node) => {
    const status = statusFor('verticals', node);
    const children = journeys
      .filter(
        (journey) => verticalOf.get(journey.id) === node.id || (node.vertical && journey.vertical === node.vertical),
      )
      .flatMap((journey) => {
        assignedJourneys.add(journey.id);
        return journeyRow(journey);
      });
    if (!children.length && !matches(node.id, node.vertical, node.filePath, status)) return [];
    return [{ id: node.id, node, status, children }];
  });
  const unassigned = [
    ...journeys.filter((journey) => !assignedJourneys.has(journey.id)).flatMap(journeyRow),
    ...slices.filter((slice) => !assignedSlices.has(slice.id)).flatMap(sliceRow),
  ];
  if (unassigned.length) rows.push({ id: 'unassigned', children: unassigned });
  return rows;
}
