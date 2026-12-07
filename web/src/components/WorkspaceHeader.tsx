import { Heading } from '@kb.ui/react';
import type { ReactNode } from 'react';
import './composites.css';

type WorkspaceHeaderProps = { title: string; actions?: ReactNode; children?: ReactNode };

export function WorkspaceHeader({ title, actions, children }: WorkspaceHeaderProps) {
  return (
    <header className="wb-workspace-header">
      <div className="wb-workspace-heading">
        <Heading level={1}>{title}</Heading>
        {actions && <div className="wb-workspace-actions">{actions}</div>}
      </div>
      {children}
    </header>
  );
}
