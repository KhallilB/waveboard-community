import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { type ComponentType, createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createBoardClient } from './api';
import type { BoardSnapshot } from './api-contract';
import { App } from './App';
import { computeWavePlan } from './domain/trace';

vi.mock('@xyflow/react', () => ({
  ReactFlowProvider: ({ children }: { children: ReactNode }) => children,
  ReactFlow: ({
    nodes,
    nodeTypes,
    children,
  }: {
    nodes: { id: string; data: object }[];
    nodeTypes: { task: ComponentType<{ data: object }> };
    children: ReactNode;
  }) => h('div', { className: 'react-flow' }, ...nodes.map((node) => h(nodeTypes.task, { key: node.id, data: node.data })), children),
  Background: () => null,
  BackgroundVariant: { Dots: 'dots' },
  Handle: () => null,
  BaseEdge: () => null,
  Controls: () => null,
  Position: { Top: 'top', Bottom: 'bottom', Left: 'left', Right: 'right' },
  MarkerType: { ArrowClosed: 'arrow' },
  useReactFlow: () => ({
    fitView: vi.fn(),
    getNodesBounds: () => ({ x: 0, y: 0, width: 50, height: 50 }),
    getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    setViewport: vi.fn(),
    setCenter: vi.fn(),
  }),
  useNodesInitialized: () => true,
}));

const demoTasks = [
  {
    id: 'CAT-1',
    title: 'Define catalog schema',
    status: 'To Do',
    seam: 'schema',
    deps: [],
    docs: ['docs/slices/SLICE-catalog.md'],
    sections: { goal: 'Freeze the catalog schema.' },
    ac: [{ id: 'AC-001', text: 'Schema validates records', done: false }],
    evidence: [],
    revision: 'rev-1',
  },
  {
    id: 'CAT-2',
    title: 'Build catalog API',
    status: 'To Do',
    deps: ['CAT-1'],
    docs: ['docs/slices/SLICE-catalog.md'],
    sections: { goal: 'Expose read endpoints.' },
    ac: [{ id: 'AC-001', text: 'Returns sorted items', done: false }],
    evidence: [],
    revision: 'rev-2',
  },
];

const demoSnapshot: BoardSnapshot = {
  project: 'Lantern Catalog',
  projectSlug: 'lantern-catalog',
  repo: '/repos/lantern-catalog',
  revision: 'abc1234',
  sourceType: 'waveboard',
  writable: true,
  activePreset: 'main',
  presets: [{ id: 'main', name: 'Main' }],
  tasks: demoTasks,
  plan: computeWavePlan(demoTasks),
  notes: {},
  seams: { schema: { label: 'Catalog Schema' } },
  checkpoints: [],
};

function makeClient() {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/snapshot') return new Response(JSON.stringify(demoSnapshot));
    if (url.pathname === '/api/docs/check') {
      return new Response(
        JSON.stringify({
          ok: true,
          indexUpToDate: true,
          findings: [],
          byRule: {},
          derived: { slices: {}, journeys: {}, verticals: {} },
          graph: { nodes: [], edges: [] },
        }),
      );
    }
    if (url.pathname === '/api/projects') {
      return new Response(
        JSON.stringify({
          projects: [
            {
              slug: 'lantern-catalog',
              project: 'Lantern Catalog',
              presets: [{ id: 'main', name: 'Main' }],
              liveUrl: 'http://127.0.0.1:4317',
              liveStatus: 'live',
            },
          ],
        }),
      );
    }
    if (url.pathname === '/api/tasks' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          ok: true,
          applied: true,
          task: { id: 'CAT-3', title: body.title, status: body.status ?? 'To Do', deps: [], ac: [], revision: 'rev-3' },
        }),
        { status: 201 },
      );
    }
    throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`);
  });
  const stream = { onmessage: null, onopen: null, onerror: null, close: vi.fn() };
  const createEventSource = vi.fn(() => stream as unknown as EventSource);
  return { client: createBoardClient({ fetcher, createEventSource }), fetcher, createEventSource };
}

beforeEach(() => {
  history.replaceState(null, '', '/');
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: (entries: { contentRect: { width: number; height: number } }[]) => void) {}
      observe() {
        this.callback([{ contentRect: { width: 760, height: 550 } }]);
      }
      disconnect() {}
    },
  );
  vi.stubGlobal('CSS', { escape: (value: string) => value });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

test('navigates across Board, Graph, Capabilities, Settings, Task Details, and New Task drawer', async () => {
  const { client } = makeClient();
  render(h(App, { client }));

  const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
  expect(within(nav).getByRole('button', { name: 'Board' })).toBeTruthy();
  expect(within(nav).getByRole('button', { name: 'Graph' })).toBeTruthy();
  expect(within(nav).getByRole('button', { name: 'Capabilities' })).toBeTruthy();
  expect(within(nav).getByRole('button', { name: 'Settings' })).toBeTruthy();

  await screen.findByRole('button', { name: /^CAT-1 Define catalog schema$/ });
  expect(screen.getByRole('button', { name: '+ New task' })).toBeTruthy();

  // Open Task Details (?task=CAT-1)
  fireEvent.click(screen.getByRole('button', { name: /^CAT-1 Define catalog schema$/ }));
  await screen.findByRole('heading', { name: 'Define catalog schema' });
  expect(new URLSearchParams(location.search).get('task')).toBe('CAT-1');

  // Switch to Graph (#/graph) from Task Details
  fireEvent.click(screen.getByRole('button', { name: 'View in Graph' }));
  expect(location.hash).toBe('#/graph');
  expect(await screen.findByRole('heading', { name: 'Dependencies' })).toBeTruthy();

  // Switch to Capabilities (#/traceability)
  fireEvent.click(within(nav).getByRole('button', { name: 'Capabilities' }));
  expect(location.hash).toBe('#/traceability');
  expect(await screen.findByRole('heading', { name: 'Capabilities' })).toBeTruthy();

  // Switch to Settings (#/settings)
  fireEvent.click(within(nav).getByRole('button', { name: 'Settings' }));
  expect(location.hash).toBe('#/settings');
  expect(await screen.findByRole('heading', { name: 'Settings' })).toBeTruthy();

  // Return to Board and open + New task drawer
  fireEvent.click(screen.getByRole('button', { name: 'Back to board' }));
  expect(location.hash).toBe('');
  fireEvent.click(screen.getByRole('button', { name: '+ New task' }));
  expect(await screen.findByRole('heading', { name: 'New task' })).toBeTruthy();
});

test('honors ?task= deep link on initial load and creates a task through POST /api/tasks', async () => {
  history.replaceState(null, '', '/?task=CAT-2');
  const { client, fetcher } = makeClient();
  render(h(App, { client }));

  expect(await screen.findByRole('heading', { name: 'Build catalog API' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(new URLSearchParams(location.search).get('task')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: '+ New task' }));
  const titleInput = await screen.findByRole('textbox', { name: 'Title' });
  fireEvent.change(titleInput, { target: { value: 'Add facet filters' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create task' }));

  await waitFor(() =>
    expect(fetcher.mock.calls.some(([url, init]) => new URL(String(url)).pathname === '/api/tasks' && init?.method === 'POST')).toBe(true),
  );
});
