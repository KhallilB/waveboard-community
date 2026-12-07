import { Toast } from '@kb.ui/react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { type Connection, MockBoardShellProvider } from './BoardShellContext';
import { ConnectionNotice } from './ConnectionNotice';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const title = (text: string) => screen.queryByText(text, { selector: '.kb-toast-title' });

function tree(connection: Connection) {
  return createElement(
    MockBoardShellProvider,
    { value: { mode: 'live', connection } },
    createElement(Toast.Provider, undefined, createElement(ConnectionNotice), createElement(Toast.Viewport)),
  );
}

test('announces a lasting reconnect as a toast and confirms when live updates return', () => {
  vi.useFakeTimers();
  const view = render(tree('live'));
  view.rerender(tree('reconnecting'));
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  view.rerender(tree('live'));
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(document.querySelector('.kb-toast')).toBeNull();
  view.rerender(tree('reconnecting'));
  act(() => {
    vi.advanceTimersByTime(2500);
  });
  expect(title('Reconnecting live updates…')).toBeTruthy();
  view.rerender(tree('live'));
  act(() => {
    vi.advanceTimersByTime(10);
  });
  expect(title('Reconnecting live updates…')).toBeNull();
  expect(title('Live updates restored')).toBeTruthy();
});
