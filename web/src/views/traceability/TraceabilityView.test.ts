import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { createBoardClient } from '../../api';
import { type BoardShell, MockBoardShellProvider } from '../../shell/BoardShellContext';
import { TraceabilityView } from '.';
import type { Audit } from './tree';

function audit(): Audit {
  function doc(id: string, kind: string, vertical = 'board', area = 'surface') {
    return { id, type: 'doc', kind, vertical, area, status: '', filePath: `docs/${id}.md` };
  }
  return {
    ok: false,
    indexUpToDate: false,
    byRule: { 'slice-journey-exists': 1 },
    findings: [
      { rule: 'slice-journey-exists', id: 'SLICE-orphan', file: 'docs/orphan.md', message: 'Journey is missing' },
    ],
    derived: {
      verticals: { 'VERT-board': '1 of 1 journeys walkable' },
      journeys: { 'JOURNEY-work': 'Walkable' },
      journeyExecution: { 'JOURNEY-work': 'Walkable' },
      journeyScope: { 'JOURNEY-work': { done: 1, total: 1, label: '1 of 1 tasks done' } },
      slices: { 'SLICE-work': 'Demonstrable' },
    },
    graph: {
      nodes: [
        doc('VERT-board', 'vertical'),
        doc('JOURNEY-work', 'journey'),
        doc('SLICE-work', 'slice'),
        doc('SLICE-reviews', 'slice'),
        doc('SLICE-orphan', 'slice'),
        {
          id: 'CAT-1',
          type: 'ticket',
          status: 'Done',
          kind: '',
          area: '',
          vertical: '',
          slice: '',
          horizon: '',
          wave: 0,
          filePath: '',
        },
      ],
      edges: [
        { kind: 'serves_journey', from: 'SLICE-work', to: 'JOURNEY-work' },
        { kind: 'serves_journey', from: 'SLICE-reviews', to: 'JOURNEY-work' },
        { kind: 'delivers_slice', from: 'CAT-1', to: 'SLICE-work' },
      ],
    },
  };
}

function emptyAudit(): Audit {
  return { ...audit(), ok: true, indexUpToDate: true, byRule: {}, findings: [], graph: { nodes: [], edges: [] } };
}

const snapshot = {
  projectSlug: 'lantern-catalog',
  activePreset: 'main',
  tasks: [
    {
      id: 'CAT-1',
      title: 'Ship the catalog board',
      status: 'Done',
      evidence: [{ class: 'unit', target: 'test/graph-evidence.test.ts' }],
      labels: ['evidence:integration@test/old-proof.test.ts'],
    },
  ],
} as unknown as NonNullable<BoardShell['snapshot']>;

function respond(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status });
}

function setup(auditResponse = audit(), patch: Partial<BoardShell> = {}) {
  let currentAudit = auditResponse;
  const write = vi
    .fn<(path: string, body: Record<string, unknown>) => Response | Promise<Response>>()
    .mockImplementation((path, body) => {
      if (body.apply) currentAudit = audit();
      if (path.endsWith('/sync')) {
        return respond({
          ok: true,
          applied: body.apply,
          indexPath: 'docs/traceability.md',
          graphPath: '.waveboard/graph.json',
          indexChanged: true,
          findings: [],
          byRule: {},
        });
      }
      throw new Error('Unexpected docs mutation');
    });
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input.toString());
    if (url.pathname === '/api/docs/check' && init?.method === 'GET') return Promise.resolve(respond(currentAudit));
    if (init?.method === 'POST') return Promise.resolve(write(url.pathname, JSON.parse(String(init.body))));
    throw new Error(`Unexpected docs request: ${init?.method} ${url.pathname}`);
  });
  const stream = { onmessage: null as EventSource['onmessage'], onopen: null as EventSource['onopen'], close: vi.fn() };
  const createEventSource = vi.fn((_url: string) => stream as unknown as EventSource);
  const navigate = vi.fn<BoardShell['navigate']>();
  const api = createBoardClient({ fetcher, createEventSource });
  const value: Partial<BoardShell> = {
    mode: 'live',
    navigation: { preset: 'main' },
    snapshot,
    api,
    navigate,
    ...patch,
  };
  const view = (shell = value) =>
    createElement(MockBoardShellProvider, { value: shell }, createElement(TraceabilityView));
  const mounted = render(view());
  return {
    ...mounted,
    value,
    stream,
    navigate,
    write,
    fetcher,
    createEventSource,
    rerenderWith: (next: Partial<BoardShell>) => mounted.rerender(view({ ...value, ...next })),
  };
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
afterEach(cleanup);

test('preserves the hierarchy, orphans, task navigation, and search pruning through evidence', async () => {
  const { navigate } = setup();
  const root = await screen.findByRole('list', { name: 'Traceability hierarchy' });
  const vertical = within(root).getByText('VERT-board').closest('li');
  if (!vertical) throw new Error('Vertical is outside the hierarchy');
  const journey = within(vertical).getByText('JOURNEY-work').closest('li');
  if (!journey) throw new Error('Journey is outside the vertical');
  expect(within(journey).getByText('SLICE-work')).toBeTruthy();
  expect(within(journey).getByText('SLICE-reviews')).toBeTruthy();
  expect(within(root).getByText('Unassigned docs')).toBeTruthy();
  expect(within(root).getByText('SLICE-orphan')).toBeTruthy();
  expect(within(root).getByText('Demonstrable')).toBeTruthy();
  click(/CAT-1/);
  expect(navigate).toHaveBeenLastCalledWith({ task: 'CAT-1' });
  const search = screen.getByRole('searchbox', { name: 'Search traceability' });
  for (const value of [' Ship the catalog board ', 'graph-evidence', 'old-proof']) {
    fireEvent.change(search, { target: { value } });
    expect(within(root).getByText('VERT-board')).toBeTruthy();
    expect(within(root).getByText('JOURNEY-work')).toBeTruthy();
    expect(within(root).getByText('SLICE-work')).toBeTruthy();
    expect(within(root).queryByText('SLICE-reviews')).toBeNull();
    expect(within(root).queryByText('Unassigned docs')).toBeNull();
  }
});

test('discloses rule, source path, and violation details with index drift', async () => {
  setup();
  await screen.findByText('Index out of date');
  click(/Violation details/);
  expect(screen.getAllByText(/slice-journey-exists/).length).toBeGreaterThan(0);
  expect(screen.getByText('docs/orphan.md')).toBeTruthy();
  expect(screen.getByText('Journey is missing')).toBeTruthy();
});

test('runs an explicit dry-run before applying sync and then refreshes the check', async () => {
  const { fetcher, write } = setup();
  await screen.findByRole('list', { name: 'Traceability hierarchy' });
  expect(write).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Apply sync' })).toBeNull();
  click('Sync traceability');
  const apply = await screen.findByRole('button', { name: 'Apply sync' });
  expect(screen.getByText('docs/traceability.md')).toBeTruthy();
  expect(screen.getByText('.waveboard/graph.json')).toBeTruthy();
  expect(write.mock.calls).toEqual([['/api/docs/sync', { apply: false }]]);
  fireEvent.click(apply);
  await screen.findByText('Traceability synced.');
  expect(write.mock.calls).toEqual([
    ['/api/docs/sync', { apply: false }],
    ['/api/docs/sync', { apply: true }],
  ]);
  await waitFor(() => expect(fetcher.mock.calls).toHaveLength(4));
  for (const [url] of fetcher.mock.calls) {
    expect(url.toString()).toContain('projectSlug=lantern-catalog&preset=main');
  }
});

test('shows CLI guidance when no traceability docs exist yet', async () => {
  setup(emptyAudit());
  await screen.findByText('No traceability docs yet');
  expect(screen.getByText(/waveboard docs scaffold/i)).toBeTruthy();
});

test('an unsuccessful or old-preset preview cannot authorize an apply', async () => {
  const { fetcher, write, rerenderWith } = setup();
  await screen.findByRole('list', { name: 'Traceability hierarchy' });
  write.mockReturnValueOnce(respond({ error: 'Preview blocked' }, 409));
  click('Sync traceability');
  await screen.findByText('Preview blocked');
  expect(screen.queryByRole('button', { name: 'Apply sync' })).toBeNull();
  let release: (response: Response) => void = () => {
    throw new Error('Preview did not start');
  };
  write.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  click('Sync traceability');
  const staleRequest = fetcher.mock.calls.at(-1)?.[1];
  rerenderWith({ navigation: { preset: 'other' } });
  expect(staleRequest?.signal?.aborted).toBe(true);
  expect(screen.getByText('Waiting for the live board…')).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(3);
  rerenderWith({ navigation: { preset: 'other' }, snapshot: { ...snapshot, activePreset: 'other' } });
  await act(async () => release(respond({ applied: false, indexPath: 'old.md', findings: [] })));
  await screen.findByRole('list', { name: 'Traceability hierarchy' });
  expect(screen.queryByRole('button', { name: 'Apply sync' })).toBeNull();
  expect(write.mock.calls.map(([, body]) => body.apply)).toEqual([false, false]);
});

test('refreshes only for docs SSE events and closes its stream on unmount', async () => {
  const { fetcher, stream, createEventSource, unmount } = setup();
  await screen.findByRole('list', { name: 'Traceability hierarchy' });
  const url = new URL(createEventSource.mock.calls[0][0]);
  expect(url.pathname).toBe('/api/events');
  expect(Object.fromEntries(url.searchParams)).toEqual({ projectSlug: 'lantern-catalog', preset: 'main' });
  act(() =>
    stream.onmessage?.call(
      stream as unknown as EventSource,
      new MessageEvent('message', { data: '{"reason":"tasks"}' }),
    ),
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
  act(() =>
    stream.onmessage?.call(
      stream as unknown as EventSource,
      new MessageEvent('message', { data: '{"reason":"docs"}' }),
    ),
  );
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  unmount();
  expect(stream.close).toHaveBeenCalledOnce();
});

test('shows a live-server notice in static mode without reading, subscribing, or writing', () => {
  const { fetcher, createEventSource, write } = setup(audit(), { mode: 'static' });
  expect(screen.getByText(/require a running Waveboard server/i)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /sync/i })).toBeNull();
  expect(createEventSource).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test('renders decoupled execution status and scope progress on journey rows', async () => {
  const base = audit();
  const dualAudit: Audit = {
    ...base,
    derived: {
      ...base.derived,
      journeys: { 'JOURNEY-work': 'Walkable', 'JOURNEY-skipped': 'Unenforced', 'JOURNEY-empty': 'Not yet walkable' },
      journeyExecution: {
        'JOURNEY-work': 'Walkable',
        'JOURNEY-skipped': 'Unenforced',
        'JOURNEY-empty': 'Missing test',
      },
      journeyScope: {
        'JOURNEY-work': { done: 1, total: 2, label: '1 of 2 tasks done' },
        'JOURNEY-skipped': { done: 3, total: 3, label: '3 of 3 tasks done' },
        'JOURNEY-empty': { done: 0, total: 1, label: '0 of 1 tasks done' },
      },
    },
    graph: {
      ...base.graph,
      nodes: [
        ...base.graph.nodes,
        {
          id: 'JOURNEY-skipped',
          type: 'doc',
          kind: 'journey',
          vertical: 'board',
          area: 'surface',
          status: '',
          filePath: 'docs/JOURNEY-skipped.md',
        },
        {
          id: 'JOURNEY-empty',
          type: 'doc',
          kind: 'journey',
          vertical: 'board',
          area: 'surface',
          status: '',
          filePath: 'docs/JOURNEY-empty.md',
        },
      ],
    },
  };
  setup(dualAudit);
  const root = await screen.findByRole('list', { name: 'Traceability hierarchy' });
  const workJourney = within(root).getByText('JOURNEY-work').closest('li') as HTMLElement;
  expect(within(workJourney).getByText('Walkable')).toBeTruthy();
  expect(within(workJourney).getByText('1 of 2 tasks done')).toBeTruthy();

  const skippedJourney = within(root).getByText('JOURNEY-skipped').closest('li') as HTMLElement;
  expect(within(skippedJourney).getByText('Unenforced')).toBeTruthy();
  expect(within(skippedJourney).getByText('3 of 3 tasks done')).toBeTruthy();

  const emptyJourney = within(root).getByText('JOURNEY-empty').closest('li') as HTMLElement;
  expect(within(emptyJourney).getByText('Missing test')).toBeTruthy();
  expect(within(emptyJourney).getByText('0 of 1 tasks done')).toBeTruthy();
});

const capabilityMapFixture = {
  capabilities: [
    {
      id: 'cap-catalog',
      title: 'Catalog indexing',
      filePath: 'docs/slices/SLICE-catalog.md',
      status: 'proven' as const,
      counts: { total: 1, done: 1, active: 0, open: 0 },
      acCoverage: { total: 2, done: 2, verified: 2, ratio: 1 },
      tasks: [
        {
          id: 'CAT-1',
          title: 'Build catalog index',
          status: 'Done',
          done: true,
          active: false,
          proven: true,
          acTotal: 2,
          acDone: 2,
          evidenceCount: 1,
        },
      ],
      unprovenTaskIds: [],
    },
    {
      id: 'cap-search',
      title: 'Instant search',
      filePath: 'docs/slices/SLICE-search.md',
      status: 'in_progress' as const,
      counts: { total: 1, done: 0, active: 1, open: 1 },
      acCoverage: { total: 1, done: 0, verified: 0, ratio: 0 },
      tasks: [
        {
          id: 'CAT-2',
          title: 'Add prefix search',
          status: 'In Progress',
          done: false,
          active: true,
          proven: false,
          acTotal: 1,
          acDone: 0,
          evidenceCount: 0,
        },
      ],
      unprovenTaskIds: ['CAT-2'],
    },
    {
      id: 'cap-sync',
      title: 'Docs sync',
      filePath: 'docs/slices/SLICE-sync.md',
      status: 'needs_proof' as const,
      counts: { total: 1, done: 1, active: 0, open: 0 },
      acCoverage: { total: 1, done: 1, verified: 0, ratio: 0 },
      tasks: [
        {
          id: 'CAT-3',
          title: 'Sync traceability docs',
          status: 'Done',
          done: true,
          active: false,
          proven: false,
          acTotal: 1,
          acDone: 1,
          evidenceCount: 0,
        },
      ],
      unprovenTaskIds: ['CAT-3'],
    },
  ],
  unlinkedTasks: [
    {
      id: 'CAT-9',
      title: 'Orphan cleanup',
      status: 'To Do',
      done: false,
      active: false,
      proven: false,
      acTotal: 0,
      acDone: 0,
      evidenceCount: 0,
    },
  ],
  summary: {
    totalCapabilities: 3,
    proven: 1,
    in_progress: 1,
    needs_proof: 1,
    unlinkedTasks: 1,
  },
};

test('renders the 3-state capability map with live counts, filters, AC proof coverage, and task navigation', async () => {
  const { navigate } = setup(audit(), {
    snapshot: { ...snapshot, capabilityMap: capabilityMapFixture } as unknown as NonNullable<BoardShell['snapshot']>,
  });

  const filters = screen.getByRole('group', { name: 'Capability status filters' });
  expect(within(filters).getByRole('button', { name: /All\s*3/i }).getAttribute('aria-pressed')).toBe('true');
  expect(within(filters).getByRole('button', { name: /Proven\s*1/i })).toBeTruthy();
  expect(within(filters).getByRole('button', { name: /In progress\s*1/i })).toBeTruthy();
  expect(within(filters).getByRole('button', { name: /Needs proof\s*1/i })).toBeTruthy();

  const list = screen.getByRole('list', { name: 'Capability map' });
  expect(within(list).getByText('Catalog indexing')).toBeTruthy();
  expect(within(list).getByText('2 of 2 checks proven')).toBeTruthy();
  expect(within(list).getByText('Instant search')).toBeTruthy();
  expect(within(list).getByText('Docs sync')).toBeTruthy();

  const taskBtn = within(list).getByRole('button', { name: /CAT-1/ });
  expect(taskBtn.querySelector('.wb-cap-task-id')?.textContent).toBe('CAT-1');
  expect(taskBtn.querySelector('.wb-cap-task-status')).toBeTruthy();
  fireEvent.click(taskBtn);
  expect(navigate).toHaveBeenLastCalledWith({ task: 'CAT-1' });

  fireEvent.click(within(filters).getByRole('button', { name: /Proven\s*1/i }));
  expect(within(list).getByText('Catalog indexing')).toBeTruthy();
  expect(within(list).queryByText('Instant search')).toBeNull();
  expect(within(list).queryByText('Docs sync')).toBeNull();

  fireEvent.click(within(filters).getByRole('button', { name: /Needs proof\s*1/i }));
  expect(within(list).getByText('Docs sync')).toBeTruthy();
  expect(within(list).queryByText('Catalog indexing')).toBeNull();

  fireEvent.click(within(filters).getByRole('button', { name: /All\s*3/i }));
  expect(within(list).getByText('Instant search')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: /1 unlinked task/i }));
  fireEvent.click(screen.getByRole('button', { name: /CAT-9/ }));
  expect(navigate).toHaveBeenLastCalledWith({ task: 'CAT-9' });

  await screen.findByRole('button', { name: /More map details/i });
  fireEvent.click(screen.getByRole('button', { name: /More map details/i }));
  expect(screen.getByRole('list', { name: 'Traceability hierarchy' })).toBeTruthy();
});
