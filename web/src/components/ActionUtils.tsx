import { Button, Code } from '@kb.ui/react';
import { type ChangeEvent, type ReactNode, useRef } from 'react';

type JsonFileTriggerProps = { children?: ReactNode; onFile: (file: File) => void; disabled?: boolean };

export function JsonFileTrigger({ children = 'Choose JSON file', onFile, disabled }: JsonFileTriggerProps) {
  const input = useRef<HTMLInputElement>(null);
  function choose() {
    input.current?.click();
  }
  function select(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (file) onFile(file);
  }

  return (
    <>
      <Button type="button" variant="secondary" disabled={disabled} onClick={choose}>
        {children}
      </Button>
      <input hidden ref={input} type="file" accept=".json,application/json" onChange={select} disabled={disabled} />
    </>
  );
}

export function InlineCodeText({ children }: { children: ReactNode }) {
  return <Code block={false}>{children}</Code>;
}
