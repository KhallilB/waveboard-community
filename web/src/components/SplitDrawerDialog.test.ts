import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement as h, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SplitDrawerDialog } from './SplitDrawerDialog';

function Drawer() {
  const [open, setOpen] = useState(false);
  const [split, setSplit] = useState(true);
  return h(
    SplitDrawerDialog,
    {
      title: 'Task details',
      open,
      onOpenChange: setOpen,
      trigger: h('button', { type: 'button' }, 'Show task'),
      split: split ? { content: h('p', null, 'Dependencies'), onCollapse: () => setSplit(false) } : undefined,
    },
    h('p', null, 'Task summary'),
  );
}

function PhoneDrawer({ onCollapse, onDismiss }: { onCollapse: () => void; onDismiss: () => void }) {
  const [split, setSplit] = useState(true);
  return h(
    SplitDrawerDialog,
    {
      title: 'Task details',
      open: true,
      onOpenChange: () => {},
      split: split
        ? {
            content: h('p', null, 'Session chat'),
            label: 'Sessions',
            onCollapse,
            onDismiss: () => {
              onDismiss();
              setSplit(false);
            },
          }
        : undefined,
    },
    h('p', null, 'Task summary'),
  );
}

function PhoneBoard({ showTask }: { showTask: boolean }) {
  const [open, setOpen] = useState(false);
  const [split, setSplit] = useState(false);
  return h(
    'div',
    null,
    h('button', { type: 'button', onClick: () => setOpen(true) }, 'Open task'),
    showTask &&
      h(
        SplitDrawerDialog,
        {
          title: 'Task details',
          open,
          onOpenChange: setOpen,
          split: split
            ? { content: h('p', null, 'Session chat'), label: 'Sessions', onCollapse: () => setSplit(false) }
            : undefined,
        },
        h('button', { type: 'button', onClick: () => setSplit(true) }, 'claude session'),
      ),
  );
}

describe.each(['light', 'dark'])('%s split drawer', (theme) => {
  beforeEach(() => {
    document.documentElement.dataset.theme = theme;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete document.documentElement.dataset.theme;
  });

  it('opens the companion after the resizable task drawer', async () => {
    render(h(Drawer));
    fireEvent.click(screen.getByRole('button', { name: 'Show task' }));
    const drawer = await screen.findByRole('dialog', { name: 'Task details' });
    const side = within(drawer).getByRole('complementary', { name: 'Dependency map' });
    const summary = within(drawer).getByText('Task summary');
    expect(within(side).getByText('Dependencies')).toBeTruthy();
    expect(side.contains(summary)).toBe(false);
    expect(summary.compareDocumentPosition(side) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const resize = within(drawer).getByRole('separator', { name: 'Resize Task Details and companion' });
    fireEvent.keyDown(resize, { key: 'End' });
    expect(resize.getAttribute('aria-valuenow')).toBe('65');
    expect(drawer.style.getPropertyValue('--wb-companion-size')).toBe('65%');
    fireEvent.keyDown(resize, { key: 'Home' });
    expect(resize.getAttribute('aria-valuenow')).toBe('35');
    expect(drawer.style.getPropertyValue('--wb-companion-size')).toBe('35%');

    const close = within(drawer).getByRole('button', { name: 'Close' });
    const main = drawer.querySelector('.wb-split-main');
    expect(main?.contains(close)).toBe(false);
    expect(side.contains(close)).toBe(false);
  });

  it('collapses the split on the first Escape and restores focus when the second closes', async () => {
    render(h(Drawer));
    const trigger = screen.getByRole('button', { name: 'Show task' });
    trigger.focus();
    fireEvent.click(trigger);
    const drawer = await screen.findByRole('dialog', { name: 'Task details' });
    expect(within(drawer).getByText('Dependencies')).toBeTruthy();

    fireEvent.keyDown(drawer, { key: 'Escape' });
    expect(within(drawer).queryByText('Dependencies')).toBeNull();
    expect(within(drawer).getByText('Task summary')).toBeTruthy();
    const close = within(drawer).getByRole('button', { name: 'Close' });
    expect(document.activeElement).toBe(close);

    fireEvent.keyDown(close, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('marks the drawer as resizing during single-pane drag so width transitions pause', async () => {
    render(h(Drawer));
    fireEvent.click(screen.getByRole('button', { name: 'Show task' }));
    const drawer = await screen.findByRole('dialog', { name: 'Task details' });
    fireEvent.keyDown(drawer, { key: 'Escape' });
    const handle = within(drawer).getByRole('separator', { name: 'Resize task details' });
    handle.setPointerCapture = vi.fn();
    handle.hasPointerCapture = vi.fn(() => true);

    expect(drawer.hasAttribute('data-resizing')).toBe(false);
    fireEvent.pointerDown(handle, { isPrimary: true, button: 0, clientX: 400, pointerId: 1 });
    expect(drawer.hasAttribute('data-resizing')).toBe(true);
    fireEvent.lostPointerCapture(handle, { pointerId: 1 });
    expect(drawer.hasAttribute('data-resizing')).toBe(false);
  });
});

describe('phone companion sheet', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('790px'),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('steps back with Escape, leaves with Back to task, and returns focus to the task drawer', async () => {
    const onCollapse = vi.fn();
    const onDismiss = vi.fn();
    render(h(PhoneDrawer, { onCollapse, onDismiss }));
    const sheet = await screen.findByRole('dialog', { name: 'Sessions' });
    // The open sheet marks the task drawer aria-hidden and inert, so find it by its class.
    const drawer = document.querySelector('.wb-split-drawer') as HTMLElement;
    expect(drawer.getAttribute('aria-hidden')).toBe('true');
    expect(drawer.contains(sheet)).toBe(false);
    expect(within(sheet).getByRole('complementary', { name: 'Sessions' }).textContent).toBe('Session chat');
    expect(drawer.getAttribute('data-split')).toBe('false');
    expect(drawer.querySelector('.kb-panel-handle')).toBeNull();
    const back = within(sheet).getByRole('button', { name: 'Back to task' });
    await waitFor(() => expect(document.activeElement).toBe(back));

    fireEvent.keyDown(back, { key: 'Escape' });
    expect(onCollapse).toHaveBeenCalledOnce();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Sessions' })).toBe(sheet);

    fireEvent.click(back);
    expect(onDismiss).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sessions' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Task details' })).toBe(drawer);
    expect(within(drawer).getByText('Task summary')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(drawer).getByRole('button', { name: 'Close' })));
  });

  it('returns focus to the control that opened the sheet when only the sheet closes', async () => {
    render(h(PhoneBoard, { showTask: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Open task' }));
    const row = await screen.findByRole('button', { name: 'claude session' });
    row.focus();
    fireEvent.click(row);
    const sheet = await screen.findByRole('dialog', { name: 'Sessions' });
    await waitFor(() => expect(sheet.contains(document.activeElement)).toBe(true));

    fireEvent.keyDown(document.activeElement ?? sheet, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sessions' })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(row));
  });

  // Guards the drawer's own focus return, which the sheet must not override when both go away together.
  it('leaves focus to the board when the whole task drawer goes away with the sheet open', async () => {
    const { rerender } = render(h(PhoneBoard, { showTask: true }));
    const trigger = screen.getByRole('button', { name: 'Open task' });
    trigger.focus();
    fireEvent.click(trigger);
    const row = await screen.findByRole('button', { name: 'claude session' });
    row.focus();
    fireEvent.click(row);
    await screen.findByRole('dialog', { name: 'Sessions' });

    rerender(h(PhoneBoard, { showTask: false }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
