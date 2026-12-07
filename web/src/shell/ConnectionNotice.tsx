import { useToastManager } from '@kb.ui/react';
import { useEffect, useRef } from 'react';
import { useBoardShell } from './BoardShellContext';

const grace = 2000;

// Short stream drops recover silently; only an outage past the grace period earns a toast.
export function ConnectionNotice() {
  const { connection } = useBoardShell();
  const manager = useToastManager();
  const toasts = useRef(manager);
  toasts.current = manager;
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (connection === 'reconnecting') {
      const timer = setTimeout(() => {
        shown.current ??= toasts.current.add({
          title: 'Reconnecting live updates…',
          type: 'warning',
          timeout: 0,
          priority: 'high',
        });
      }, grace);
      return () => clearTimeout(timer);
    }
    if (connection === 'live' && shown.current) {
      toasts.current.close(shown.current);
      shown.current = null;
      toasts.current.add({ title: 'Live updates restored', type: 'success', timeout: 4000 });
    }
  }, [connection]);
  return null;
}
