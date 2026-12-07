import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { createBoardClient } from '../../api';
import { ProjectPicker } from './ProjectPicker';

afterEach(() => {
  cleanup();
  try {
    sessionStorage.clear();
  } catch {}
});

test('ProjectPicker fetches active projects without archived=1 and keeps prior list visible while refreshing', async () => {
  let resolveSecond!: (response: Response) => void;
  let calls = 0;
  const payload = {
    projects: [
      {
        slug: 'waveboard',
        project: 'Waveboard',
        presets: [{ id: 'native', name: 'Native' }],
        liveUrl: 'http://127.0.0.1:4324',
        liveStatus: 'live',
        archived: false,
      },
      {
        slug: 'lantern-catalog',
        project: 'Lantern Catalog',
        presets: [{ id: 'main', name: 'Main' }],
        liveUrl: 'http://127.0.0.1:4317',
        liveStatus: 'live',
        archived: false,
      },
    ],
  };
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
    calls += 1;
    if (calls === 1) return new Response(JSON.stringify(payload));
    return new Promise<Response>((resolve) => {
      resolveSecond = resolve;
    });
  });
  const api = createBoardClient({ fetcher });

  render(createElement(ProjectPicker, { api, project: 'Waveboard', slug: 'waveboard' }));

  const trigger = screen.getByRole('button', { name: 'Switch project: Waveboard' });
  fireEvent.click(trigger);

  expect(await screen.findByRole('link', { name: 'Lantern Catalog' })).toBeTruthy();
  const firstUrl = new URL(String(fetcher.mock.calls[0]?.[0]));
  expect(firstUrl.pathname).toBe('/api/projects');
  expect(firstUrl.searchParams.has('archived')).toBe(false);

  // Close and reopen: previous project list must stay visible while the background refresh is in flight.
  fireEvent.click(trigger);
  fireEvent.click(trigger);

  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('link', { name: 'Lantern Catalog' })).toBeTruthy();
  expect(screen.queryByText('Checking projects…')).toBeNull();

  resolveSecond(new Response(JSON.stringify(payload)));
  await waitFor(() => expect(screen.getByRole('link', { name: 'Lantern Catalog' })).toBeTruthy());
});

test('ProjectPicker prefetches on hover so first open renders projects immediately without Checking projects flash', async () => {
  const payload = {
    projects: [
      {
        slug: 'waveboard',
        project: 'Waveboard',
        presets: [{ id: 'native', name: 'Native' }],
        liveUrl: 'http://127.0.0.1:4324',
        liveStatus: 'live',
        archived: false,
      },
      {
        slug: 'lantern-catalog',
        project: 'Lantern Catalog',
        presets: [{ id: 'main', name: 'Main' }],
        liveUrl: 'http://127.0.0.1:4317',
        liveStatus: 'live',
        archived: false,
      },
    ],
  };
  let calls = 0;
  let resolveOnOpen!: (response: Response) => void;
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
    calls += 1;
    if (calls === 1) return new Response(JSON.stringify(payload));
    return new Promise<Response>((resolve) => {
      resolveOnOpen = resolve;
    });
  });
  const api = createBoardClient({ fetcher });
  render(createElement(ProjectPicker, { api, project: 'Waveboard', slug: 'waveboard' }));

  const trigger = screen.getByRole('button', { name: 'Switch project: Waveboard' });
  fireEvent.mouseEnter(trigger);
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 0));

  fireEvent.click(trigger);
  expect(screen.getByRole('link', { name: 'Lantern Catalog' })).toBeTruthy();
  expect(screen.queryByText('Checking projects…')).toBeNull();
  resolveOnOpen(new Response(JSON.stringify(payload)));
});
