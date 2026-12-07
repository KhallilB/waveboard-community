import { type EdgeLabel, Graph, type GraphLabel, layout, type NodeLabel, type Point } from '@dagrejs/dagre';

type Card = { id: string; width: number; height: number };
type Link = { id: string; source: string; target: string };
const rankGap = 66;

export function layOutDirectBranches(cards: Card[], links: Link[], root: Card, width: number) {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const center = width / 2;
  const rootBottom = 10 + root.height;
  const positions = new Map<string, Point>([[root.id, { x: center - root.width / 2, y: 10 }]]);
  const paths = new Map<string, string>();
  let y = rootBottom + 32;
  for (let index = 0; index < links.length; index += 2) {
    const pair = links.slice(index, index + 2);
    let rowHeight = 0;
    for (const [column, link] of pair.entries()) {
      const card = byId.get(link.target);
      if (!card) continue;
      const single = pair.length === 1;
      const x = single ? center - card.width / 2 : column === 0 ? 8 : width - card.width - 8;
      positions.set(card.id, { x, y });
      const start = `M ${center} ${rootBottom}`;
      paths.set(
        link.id,
        single ? `${start} V ${y}` : `${start} V ${y + card.height / 2} H ${column === 0 ? x + card.width : x}`,
      );
      rowHeight = Math.max(rowHeight, card.height);
    }
    y += rowHeight + 12;
  }
  return { positions, paths, height: y };
}

export function layOutBranches(cards: Card[], links: Link[], vertical: boolean) {
  const graph = new Graph<GraphLabel, NodeLabel, EdgeLabel>();
  graph.setGraph({
    rankdir: 'LR',
    ranker: 'longest-path',
    align: 'DL',
    nodesep: 22,
    ranksep: rankGap,
    edgesep: 14,
    marginx: 8,
    marginy: 8,
  });
  for (const { id, width, height } of cards) {
    graph.setNode(id, vertical ? { width: height, height: width } : { width, height });
  }
  for (const { source, target } of [...links].reverse()) graph.setEdge(source, target, {});
  layout(graph);

  const orient = ({ x, y }: Point): Point => (vertical ? { x: y, y: x } : { x, y });
  const point = (x: number, y: number) => (vertical ? `${y} ${x}` : `${x} ${y}`);
  const positions = new Map<string, Point>();
  for (const card of cards) {
    const node = graph.node(card.id);
    positions.set(card.id, orient({ x: (node.x ?? 0) - node.width / 2, y: (node.y ?? 0) - node.height / 2 }));
  }
  const paths = new Map<string, string>();
  for (const { id, source, target } of links) {
    const from = graph.node(source);
    const to = graph.node(target);
    const start = { x: (from.x ?? 0) + from.width / 2, y: from.y ?? 0 };
    const end = { x: (to.x ?? 0) - to.width / 2, y: to.y ?? 0 };
    const bends = end.x - start.x > rankGap ? (graph.edge(source, target).points?.slice(1, -1) ?? []) : [];
    let path = `M ${point(start.x, start.y)}`;
    let previous = start;
    for (const next of [...bends, end]) {
      const midX = (previous.x + next.x) / 2;
      path += ` C ${point(midX, previous.y)} ${point(midX, next.y)} ${point(next.x, next.y)}`;
      previous = next;
    }
    paths.set(id, path);
  }
  return { positions, paths, height: (vertical ? graph.graph().width : graph.graph().height) ?? 0 };
}
