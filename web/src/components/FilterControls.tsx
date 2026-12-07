import { Button, type ButtonProps, Fieldset } from '@kb.ui/react';
import type { ReactNode } from 'react';
import './composites.css';

type CompactButtonProps = Omit<ButtonProps, 'size'>;

export function FilterControls({ label, children }: { label: string; children?: ReactNode }) {
  return (
    <Fieldset legend={label} visuallyHidden classNames={{ fields: 'wb-filter-controls' }}>
      {children}
    </Fieldset>
  );
}

export function ClickablePill({ className, variant = 'ghost', ...button }: CompactButtonProps) {
  return (
    <Button type="button" {...button} className={`wb-filter-chip ${className ?? ''}`} size="sm" variant={variant} />
  );
}
