import { Checkbox } from '@kb.ui/react';
import { useOptimistic, useState, useTransition } from 'react';

type EditableAcRowProps = {
  label: string;
  checked: boolean;
  disabled?: boolean;
  // Update checked from the authoritative row when the save succeeds.
  onToggle: (checked: boolean) => Promise<void>;
};

export function EditableAcRow({ label, checked, disabled, onToggle }: EditableAcRowProps) {
  const [error, setError] = useState<string>();
  const [pending, startTransition] = useTransition();
  const [optimistic, setOptimistic] = useOptimistic(checked);

  function toggle(next: boolean) {
    if (disabled || pending) return;
    setError(undefined);
    startTransition(async () => {
      setOptimistic(next);
      try {
        await onToggle(next);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : 'Could not save this check.');
      }
    });
  }

  return (
    <div aria-live="polite">
      <Checkbox
        label={label}
        checked={optimistic}
        disabled={disabled}
        onCheckedChange={toggle}
        error={error}
        aria-busy={pending}
        aria-disabled={pending || undefined}
      />
    </div>
  );
}
