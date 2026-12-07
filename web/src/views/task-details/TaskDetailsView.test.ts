import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement as h } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { createBoardClient } from '../../api';
import type { BoardSnapshot } from '../../api-contract';
import { computeWavePlan } from '../../domain/trace';
import { type BoardShell, MockBoardShellProvider } from '../../shell/BoardShellContext';
import { TaskDetailsView } from './index';

const tasks = [
  {
    id: 'CAT-1',
    title: 'Define catalog schema',
    status: 'To Do',
    seam: 'schema',
    deps: [],
    docs: ['docs/slices/SLICE-catalog.md'],
    sections: { goal: 'Freeze the **catalog** JSON schema.' },
    ac: [{ id: 'AC-001', text: 'Schema validates catalog items', done: false }],
    evidence: [{ class: 'unit', target: 'test/schema.test.ts' }],
    revision: 'rev-1',
  },
  {
    id: 'CAT-2',
    title: 'Build catalog API',
    status: 'To Do',
    seam: 'api',
    capability: 'cap-catalog',
    slice: 'SLICE-catalog',
    deps: ['CAT-1'],
    docs: ['docs/slices/SLICE-catalog.md', 'docs/api.md'],
    sections: {
      goal: 'Serve **indexed** catalog records over HTTP.',
      boundary: 'Read-only endpoints only.',
    },
    ac: [
      { id: 'AC-001', text: 'GET /items returns sorted catalog records', done: false },
      { id: 'AC-002', text: 'Unknown IDs return 404 JSON', done: true },
    ],
    evidence: [{ class: 'integration', target: 'test/catalog-api.test.ts' }],
    revision: 'rev-2',
  },
  {
    id: 'CAT-3',
    title: 'Render catalog table',
    status: 'To Do',
    deps: ['CAT-2'],
    sections: { goal: 'Display catalog rows in the UI.' },
    ac: [],
    evidence: [],
    revision: 'rev-3',
  },
];

const snapshot: BoardSnapshot = {
  project: 'Lantern Catalog',
  projectSlug: 'lantern-catalog',
  activePreset: 'main',
  sourceType: 'waveboard',
  writable: true,
  presets: [{ id: 'main', name: 'Main' }],
  tasks,
  plan: computeWavePlan(tasks),
  notes: { 'CAT-2': 'Check pagination edge case.' },
  seams: { api: { label: 'Catalog API' } },
  checkpoints: [],
};

afterEach(cleanup);

function mount(
  taskId: string | null = 'CAT-2',
  overrides: Partial<BoardShell> = {},
  callbacks: { onClose?: () => void; onEdit?: (id: string) => void; onViewInGraph?: (id: string) => void; onSelectTask?: (id: string) => void } = {},
) {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (init?.method === 'POST' && url.pathname === '/api/tasks/CAT-2/ac/AC-001') {
      return new Response(
        JSON.stringify({
          ok: true,
          revision: 'rev-2b',
          task: {
            ...tasks[1],
            revision: 'rev-2b',
            ac: tasks[1].ac.map((item) => (item.id === 'AC-001' ? { ...item, done: body.done } : item)),
          },
        }),
      );
    }
    if (init?.method === 'PUT' && url.pathname === '/api/notes/CAT-2') {
      return new Response(JSON.stringify({ note: body.note, notes: { 'CAT-2': body.note } }));
    }
    throw new Error(`Unexpected request: ${init?.method} ${url.pathname}`);
  });
  const api = createBoardClient({ fetcher });
  const refresh = vi.fn();
  const navigate = vi.fn();
  const onClose = callbacks.onClose ?? vi.fn();
  const onEdit = callbacks.onEdit ?? vi.fn();
  const onViewInGraph = callbacks.onViewInGraph ?? vi.fn();
  const onSelectTask = callbacks.onSelectTask ?? vi.fn();

  render(
    h(
      MockBoardShellProvider,
      { value: { mode: 'live', snapshot, api, refresh, navigate, ...overrides } },
      h(TaskDetailsView, { taskId, onClose, onEdit, onViewInGraph, onSelectTask }),
    ),
  );
  return { fetcher, refresh, navigate, onClose, onEdit, onViewInGraph, onSelectTask };
}

test('renders header identity, goal markdown, seam badge, dependencies, impact, and linked docs', () => {
  const { onEdit, onViewInGraph, onSelectTask, onClose } = mount('CAT-2');

  expect(screen.getByRole('button', { name: 'Copy CAT-2' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Build catalog API' })).toBeTruthy();
  expect(screen.getByText('Wave 2')).toBeTruthy();
  expect(screen.getByText('Catalog API')).toBeTruthy();
  expect(screen.getByText('indexed').tagName).toBe('STRONG');
  expect(screen.getByText('test/catalog-api.test.ts')).toBeTruthy();
  expect(screen.getByText('docs/slices/SLICE-catalog.md')).toBeTruthy();
  expect(screen.getByText('docs/api.md')).toBeTruthy();
  expect(screen.getByText('cap-catalog')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'CAT-1 · Define catalog schema' }));
  expect(onSelectTask).toHaveBeenCalledWith('CAT-1');

  fireEvent.click(screen.getByRole('button', { name: 'CAT-3 · Render catalog table' }));
  expect(onSelectTask).toHaveBeenCalledWith('CAT-3');

  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  expect(onEdit).toHaveBeenCalledWith('CAT-2');

  fireEvent.click(screen.getByRole('button', { name: 'View in Graph' }));
  expect(onViewInGraph).toHaveBeenCalledWith('CAT-2');

  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(onClose).toHaveBeenCalledOnce();
});

test('toggles acceptance criteria via POST /api/tasks/:id/ac/:acId and refreshes', async () => {
  const { fetcher, refresh } = mount('CAT-2');

  const ac = screen.getByRole<HTMLInputElement>('checkbox', {
    name: 'GET /items returns sorted catalog records',
  });
  expect(ac.checked).toBe(false);
  fireEvent.click(ac);

  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  const [url, init] = fetcher.mock.calls[0];
  expect(new URL(String(url)).pathname).toBe('/api/tasks/CAT-2/ac/AC-001');
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toEqual({ done: true, expectedRevision: 'rev-2' });
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
});

test('saves task note via PUT /api/notes/:id', async () => {
  const { fetcher, refresh } = mount('CAT-2');

  const textarea = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Task note' });
  expect(textarea.value).toBe('Check pagination edge case.');
  fireEvent.change(textarea, { target: { value: 'Verified empty-page behavior.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }));

  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  const [url, init] = fetcher.mock.calls[0];
  expect(new URL(String(url)).pathname).toBe('/api/notes/CAT-2');
  expect(init?.method).toBe('PUT');
  expect(JSON.parse(String(init?.body))).toEqual({ note: 'Verified empty-page behavior.' });
  await waitFor(() => expect(screen.getByText('Note saved.')).toBeTruthy());
  expect(refresh).toHaveBeenCalledOnce();
});
