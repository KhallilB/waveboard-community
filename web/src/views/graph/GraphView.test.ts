import { existsSync, readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { type ComponentType, createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type BoardShell, MockBoardShellProvider } from '../../shell/BoardShellContext';
import { GraphView } from './GraphView';

const fit = vi.hoisted(() => ({
  fitView: vi.fn(),
  getNodesBounds: () => ({ x: 0, y: 0, width: 50, height: 50 }),
  getViewport: () => ({ x: 10, y: 10, zoom: 1 }),
  setViewport: vi.fn(),
  setCenter: vi.fn(),
}));

vi.mock('@xyflow/react', () => ({
  ReactFlowProvider: ({ children }: { children: ReactNode }) => children,
  ReactFlow: ({
    nodes,
    edges,
    nodeTypes,
    edgeTypes,
    children,
  }: {
    nodes: { id: string; data: object }[];
    edges: { id: string; ariaLabel: string; data?: object; markerEnd?: unknown; style?: object }[];
    nodeTypes: { task: ComponentType<{ data: object }> };
    edgeTypes?: { routed?: ComponentType<{ data?: object; markerEnd?: unknown; style?: object }> };
    children: ReactNode;
  }) =>
    h(
      'div',
      { className: 'react-flow' },
      ...nodes.map((node) => h(nodeTypes.task, { key: node.id, data: node.data })),
      ...edges.map((edge) =>
        h(
          'span',
          { key: edge.id, 'aria-label': edge.ariaLabel },
          edgeTypes?.routed
            ? h('svg', undefined, h(edgeTypes.routed, { data: edge.data, markerEnd: edge.markerEnd, style: edge.style }))
            : null,
        ),
      ),
      children,
    ),
  Background: ({ variant, className }: { variant?: string; className?: string }) =>
    h('div', { className: className ?? 'react-flow__background', 'data-bg-variant': variant }),
  BackgroundVariant: { Dots: 'dots', Lines: 'lines', Cross: 'cross' },
  Handle: () => null,
  BaseEdge: () => null,
  Controls: () => h('button', { type: 'button', onClick: () => fit.fitView() }, 'Fit graph'),
  Position: { Top: 'top', Bottom: 'bottom', Left: 'left', Right: 'right' },
  MarkerType: { ArrowClosed: 'arrow' },
  useReactFlow: () => fit,
  useNodesInitialized: () => true,
}));

type Snapshot = NonNullable<BoardShell['snapshot']>;
const task = (id: string, title: string, deps: string[] = []) => ({ id, title, deps, status: 'To Do' });
const snapshot = {
  project: 'Graph fixture',
  activePreset: 'main',
  tasks: [
    task('ROOT', 'Root task', ['A', 'B']),
    task('A', 'Branch A', ['X']),
    task('B', 'Branch B', ['X']),
    task('X', 'Shared work'),
    task('OTHER', 'Other prerequisite'),
    task('NEXT', 'Dependent task', ['ROOT', 'OTHER']),
  ],
  plan: { waveById: { ROOT: 3, A: 2, B: 2, X: 1, OTHER: 1, NEXT: 4 } },
} as unknown as Snapshot;

beforeEach(() => {
  fit.fitView.mockClear();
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
});

function mount(props: Partial<Parameters<typeof GraphView>[0]> = {}) {
  const onOpenTask = vi.fn();
  const onBack = vi.fn();
  const navigate = vi.fn();
  render(
    h(
      MockBoardShellProvider,
      { value: { snapshot, navigate } },
      h(GraphView, { taskId: 'ROOT', onOpenTask, onBack, ...props }),
    ),
  );
  return { onOpenTask, onBack, navigate };
}

function button(name: string | RegExp) {
  return screen.getByRole('button', { name });
}

function choose(direction: 'Blockers' | 'Dependents') {
  fireEvent.click(screen.getByRole('radio', { name: new RegExp(`^${direction}`) }));
}

test('only focuses the dependency heading in the phone sheet when the companion was explicitly opened', () => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: true })),
  );
  mount({ companion: true, focusCompanion: false });
  expect(document.activeElement).not.toBe(screen.getByRole('heading', { name: 'Dependencies' }));
  cleanup();
  mount({ companion: true, focusCompanion: true });
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Dependencies' }));
});

test('switches the same root between blockers and dependents and retains expanded blockers', () => {
  mount();
  expect(screen.getByRole('radio', { name: 'Blockers 2' })).toBeTruthy();
  expect(screen.getByRole('radio', { name: 'Dependents 1' })).toBeTruthy();
  expect(screen.getByLabelText('Root task needs Branch A')).toBeTruthy();
  fireEvent.click(button('Show 1 blocker for Branch A'));
  expect(button(/Shared work/)).toBeTruthy();
  choose('Dependents');
  expect(button(/Dependent task.*Waits for/)).toBeTruthy();
  expect(screen.getByLabelText('Root task blocks Dependent task')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Hide 1 blocker for Branch A' })).toBeNull();
  choose('Blockers');
  expect(button('Hide 1 blocker for Branch A')).toBeTruthy();
  expect(button(/Shared work/)).toBeTruthy();
});

test('renders a shared blocker once, focuses shared links, and fits the selected route or whole graph', () => {
  const { onOpenTask } = mount();
  fireEvent.click(button('Show 1 blocker for Branch A'));
  fireEvent.click(button('Show 1 blocker for Branch B'));
  const shared = button(/Shared blocker.*Shared work/);
  fireEvent.click(shared);
  expect(onOpenTask).toHaveBeenCalledWith('X', shared);
  expect(shared.getAttribute('aria-pressed')).toBe('true');
  const sharedCard = shared.closest('.waveboard-flow-node') as HTMLElement;
  fireEvent.click(within(sharedCard).getByRole('button', { name: 'Select linked task Branch B' }));
  expect(document.activeElement).toBe(button(/Branch B.*Waits for/));
  fireEvent.click(button('Fit path'));
  expect(fit.fitView).toHaveBeenLastCalledWith(
    expect.objectContaining({ nodes: expect.arrayContaining([{ id: 'B' }, { id: 'ROOT' }]) }),
  );
  fireEvent.click(button('Fit graph'));
  expect(fit.fitView).toHaveBeenLastCalledWith();
  fireEvent.click(button(/Shared blocker.*Shared work/));
  fireEvent.click(button('Hide 1 blocker for Branch A'));
  expect(button(/Shared work/).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(button('Hide 1 blocker for Branch B'));
  expect(screen.queryByRole('button', { name: /Shared work/ })).toBeNull();
  expect(button(/Branch B.*Waits for/).getAttribute('aria-pressed')).toBe('true');
});

test('checks prerequisite assumptions against only the directly affected dependents', () => {
  const { navigate } = mount();
  choose('Dependents');
  const preview = screen.getByRole('button', { name: 'Preview finish', pressed: false });
  fireEvent.click(preview);
  expect(screen.getByRole('button', { name: 'Preview finish', pressed: true })).toBe(preview);
  const source = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Preview finishing this task' });
  expect(source.checked).toBe(true);
  expect(screen.getByText(/0 tasks become ready/)).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Other prerequisite' }));
  expect(screen.getByText(/1 task becomes ready/)).toBeTruthy();
  const prerequisites = screen.getByRole('region', { name: 'Task prerequisites' });
  const outcome = within(prerequisites).getByText('Ready to pick up in this preview');
  const checkbox = within(prerequisites).getByRole('checkbox', { name: 'Other prerequisite' });
  expect(outcome.compareDocumentPosition(checkbox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(source);
  expect(screen.getByText(/0 tasks become ready/)).toBeTruthy();
  fireEvent.click(preview);
  expect(screen.getByRole('button', { name: 'Preview finish', pressed: false })).toBe(preview);
  expect(navigate).not.toHaveBeenCalled();
});

test('Pickup Path stays on the selected branch and Escape restores the graph before returning to Work', () => {
  const { onBack, onOpenTask } = mount();
  fireEvent.click(button(/Branch B.*Waits for/));
  fireEvent.click(button('Pickup path'));
  expect(screen.getByRole('heading', { name: 'Pickup path' })).toBeTruthy();
  expect(button(/Branch B.*Ready if this finishes/)).toBeTruthy();
  expect(button(/Root task.*Still waits on 2/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Branch A/ })).toBeNull();
  const brief = button('Open brief');
  fireEvent.click(brief);
  expect(onOpenTask).toHaveBeenCalledWith('X', brief);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(button(/Branch B.*Waits for/).getAttribute('aria-pressed')).toBe('true');
  expect(onBack).not.toHaveBeenCalled();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onBack).toHaveBeenCalledTimes(1);
});

test('companion lets the owner handle Escape and offers a matching explicit back action', () => {
  const { onBack } = mount({ companion: true, initialView: 'pickup' });
  expect(screen.getByRole('heading', { name: 'Pickup path' })).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onBack).not.toHaveBeenCalled();
  fireEvent.click(button('Back to dependencies'));
  fireEvent.click(button('Hide dependencies'));
  expect(onBack).toHaveBeenCalledTimes(1);
});

test('uses the shared React Flow token mappings and no fixed route colors', () => {
  const src = existsSync('web/src') ? 'web/src' : 'src';
  const tokens = readFileSync(`${src}/styles/waveboard.css`, 'utf8');
  const graphStyles = readFileSync(`${src}/views/graph/graph.css`, 'utf8');
  expect(tokens).toMatch(/--xy-edge-stroke-selected:\s*var\(--kb-viz-path\)/);
  expect(tokens).toMatch(/--xy-node-boxshadow-selected:\s*0 0 0 2px var\(--kb-viz-current\)/);
  expect(graphStyles).toMatch(/stroke:\s*var\(--xy-edge-stroke-selected\)/);
  expect(graphStyles).toMatch(/background:\s*var\(--xy-node-background-color\)/);
  expect(graphStyles).not.toMatch(/#[\da-f]{3,8}\b/i);
});

test('reserves the bottom-right corner and preserves zoom when hidden and shown across companion switches', () => {
  const resizeListeners: ((entries: { contentRect: { width: number; height: number } }[]) => void)[] = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: (entries: { contentRect: { width: number; height: number } }[]) => void) {
        resizeListeners.push(callback);
      }
      observe() {
        resizeListeners.at(-1)?.([{ contentRect: { width: 760, height: 550 } }]);
      }
      disconnect() {}
    },
  );
  const { container } = render(
    h(
      MockBoardShellProvider,
      { value: { snapshot, navigate: vi.fn() } },
      h(GraphView, { taskId: 'ROOT', companion: true, reserveCorner: true, onOpenTask: vi.fn(), onBack: vi.fn() }),
    ),
  );

  expect(container.querySelector('.wb-dependency-graph')?.getAttribute('data-corner-reserved')).toBe('true');
  expect(container.querySelector('.waveboard-flow-viewport')?.getAttribute('data-corner-reserved')).toBe('true');

  fireEvent.click(button('Show 1 blocker for Branch A'));
  fireEvent.click(button(/Shared work/));
  fit.fitView.mockClear();
  fit.setViewport.mockClear();

  // Simulating display:none hiding and unhiding must not reset viewport zoom.
  resizeListeners.at(-1)?.([{ contentRect: { width: 0, height: 0 } }]);
  resizeListeners.at(-1)?.([{ contentRect: { width: 760, height: 550 } }]);

  expect(fit.fitView).not.toHaveBeenCalled();
  expect(fit.setViewport).not.toHaveBeenCalled();
  expect(button('Hide 1 blocker for Branch A')).toBeTruthy();
  expect(button(/Shared work/).getAttribute('aria-pressed')).toBe('true');
});

test('renders dotted canvas background, directional animated flow edges, and reduced-motion-safe selection borders', () => {
  const { container } = render(
    h(
      MockBoardShellProvider,
      { value: { snapshot, navigate: vi.fn() } },
      h(GraphView, { taskId: 'ROOT', onOpenTask: vi.fn(), onBack: vi.fn() }),
    ),
  );

  const bg = container.querySelector('.waveboard-flow-bg');
  expect(bg?.getAttribute('data-bg-variant')).toBe('dots');

  const flowPaths = container.querySelectorAll('.waveboard-flow-edge-flow');
  expect(flowPaths.length).toBeGreaterThan(0);

  fireEvent.click(button(/^Branch A/));
  expect(container.querySelector('.waveboard-flow-edge-flow[data-highlighted="true"]')).toBeTruthy();
  expect(container.querySelector('.waveboard-flow-meta .waveboard-flow-id')?.textContent).toBeTruthy();
  expect(container.querySelector('.waveboard-flow-status[data-appearance="plain"]')).toBeTruthy();

  const src = existsSync('web/src') ? 'web/src' : 'src';
  const graphStyles = readFileSync(`${src}/views/graph/graph.css`, 'utf8');
  expect(graphStyles).toContain('wb-flow-dash');
  expect(graphStyles).toContain('wb-flow-node-pulse');
  expect(graphStyles).toContain('prefers-reduced-motion: reduce');
});
