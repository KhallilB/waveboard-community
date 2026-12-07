import type { ReactNode } from 'react';
import './composites.css';

type AppBarProps = {
  brand?: ReactNode;
  scope?: ReactNode;
  label: string;
  children: ReactNode;
  end?: ReactNode;
  hidden?: boolean;
};

export function AppBar({ brand, scope, label, children, end, hidden }: AppBarProps) {
  return (
    <header className="wb-appbar" hidden={hidden}>
      <div className="wb-appbar-inner">
        <div className="wb-appbar-start">
          {brand}
          {scope}
        </div>
        <nav className="wb-appbar-nav" aria-label={label}>
          {children}
        </nav>
        {end && <div className="wb-appbar-end">{end}</div>}
      </div>
    </header>
  );
}
