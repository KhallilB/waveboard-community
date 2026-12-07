import { useEffect, useState } from 'react';
import { IconAction, type ActionIconName } from './IconAction';

export type CopyCommand = { value: string; label: string; icon: ActionIconName; onCopy?: () => void };

export async function copyText({ value, onCopy }: Pick<CopyCommand, 'value' | 'onCopy'>) {
  await navigator.clipboard.writeText(value);
  onCopy?.();
}

export function CopyAction({ value, label, icon, onCopy }: CopyCommand) {
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (status !== 'copied') return;
    const reset = window.setTimeout(() => setStatus('idle'), 2000);
    return () => window.clearTimeout(reset);
  }, [status]);

  async function copy() {
    setStatus('copying');
    try {
      await copyText({ value, onCopy });
    } catch {
      setStatus('failed');
      return;
    }
    setStatus('copied');
  }

  const feedback =
    status === 'copied' ? 'Copied to clipboard' : status === 'failed' ? 'Could not copy to clipboard' : '';
  return (
    <span>
      <IconAction
        label={label}
        icon={status === 'copied' ? 'check' : status === 'failed' ? 'error' : icon}
        onClick={() => void copy()}
        loading={status === 'copying'}
        feedback={feedback || undefined}
      />
      <span className="kb-sr-only" role="status">
        {feedback}
      </span>
    </span>
  );
}
