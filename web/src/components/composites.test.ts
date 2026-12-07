import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createElement as h, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClickablePill,
  EditableAcRow,
  FilterControls,
  InlineCodeText,
  JsonFileTrigger,
  TreeList,
  WorkspaceHeader,
} from './index';

function ConfirmedRow() {
  const [checked, setChecked] = useState(false);
  return h(EditableAcRow, { label: 'Tests passed', checked, onToggle: async (next) => setChecked(next) });
}

describe.each(['light', 'dark'])('%s theme composites', (theme) => {
  beforeEach(() => {
    document.documentElement.dataset.theme = theme;
  });

  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
  });

  it('keeps lineage visible when nested rows reach the indentation cap', () => {
    render(
      h(TreeList, {
        label: 'Lineage',
        items: [
          {
            id: 'root',
            label: 'Root',
            children: [
              {
                id: 'child',
                label: 'Child',
                children: [
                  {
                    id: 'grandchild',
                    label: 'Grandchild',
                    children: [{ id: 'deep', label: 'Deep descendant' }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const tree = screen.getByRole('list', { name: 'Lineage' });
    const leaf = within(tree).getByText('Deep descendant').closest('li');
    expect(leaf?.parentElement?.getAttribute('data-capped')).toBe('true');
    expect(leaf?.parentElement?.parentElement?.textContent).toContain('Grandchild');
    expect(within(tree).getAllByRole('listitem')).toHaveLength(4);
  });

  it('shows the optimistic checked state and rolls back with an accessible error', async () => {
    let rejectSave!: (reason: unknown) => void;
    const result = new Promise<void>((_resolve, reject) => {
      rejectSave = reject;
    });
    const onToggle = vi.fn(() => result);
    render(h(EditableAcRow, { label: 'Tests passed', checked: false, onToggle }));

    const checkbox = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Tests passed' });
    checkbox.focus();
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(checkbox.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(checkbox);
    fireEvent.click(checkbox);
    expect(onToggle).toHaveBeenCalledExactlyOnceWith(true);

    await act(async () => rejectSave(new Error('Task revision changed')));
    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(false);
    expect(checkbox.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Task revision changed')).toBeTruthy();
  });

  it('keeps a confirmed value when the caller updates its authoritative row', async () => {
    render(h(ConfirmedRow));

    const checkbox = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Tests passed' });
    await act(async () => fireEvent.click(checkbox));
    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(false);
  });

  it('keeps the workspace heading, controls, and actions reachable by role', () => {
    const onPill = vi.fn();
    render(
      h(
        WorkspaceHeader,
        { title: 'Waveboard', actions: h(ClickablePill, { onClick: onPill }, 'Open task') },
        h(FilterControls, { label: 'Work filters' }, h('button', { type: 'button' }, 'Ready')),
      ),
    );

    expect(screen.getByRole('heading', { level: 1, name: 'Waveboard' })).toBeTruthy();
    const controls = within(screen.getByRole('group', { name: 'Work filters' }));
    expect(controls.getByRole('button', { name: 'Ready' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open task' }));
    expect(onPill).toHaveBeenCalledTimes(1);
  });

  it('keeps file picking and inline code accessible', () => {
    const onFile = vi.fn();
    const { container } = render(
      h('div', null, h(JsonFileTrigger, { onFile }, 'Restore backup'), h(InlineCodeText, null, 'CAT-101')),
    );
    const input = container.querySelector<HTMLInputElement>('input[type=file]');
    if (!input) throw new Error('Missing file picker');
    const pick = vi.spyOn(input, 'click');
    fireEvent.click(screen.getByRole('button', { name: 'Restore backup' }));
    expect(pick).toHaveBeenCalledTimes(1);
    const file = new File(['{}'], 'backup.json', { type: 'application/json' });
    fireEvent.change(input, { target: { files: [file] } });
    fireEvent.change(input, { target: { files: [file] } });
    expect(onFile.mock.calls).toEqual([[file], [file]]);

    expect(screen.getByText('CAT-101').tagName).toBe('CODE');
  });

  it('keeps literal code inline even when it contains a newline', () => {
    const { container } = render(h(InlineCodeText, null, 'first\nsecond'));
    expect(container.querySelector('code')?.textContent).toBe('first\nsecond');
    expect(container.querySelector('pre')).toBeNull();
  });
});
