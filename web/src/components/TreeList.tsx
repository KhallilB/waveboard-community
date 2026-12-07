import type { ReactNode } from 'react';
import './composites.css';

export type TreeListItem = {
  id: string;
  label: ReactNode;
  children?: readonly TreeListItem[];
};

type BranchProps = {
  label?: string;
  items: readonly TreeListItem[];
  depth: number;
};

function Branch({ label, items, depth }: BranchProps) {
  return (
    <ul aria-label={label} className="wb-tree-list" data-capped={depth > 2 || undefined}>
      {items.map((item) => (
        <li key={item.id}>
          {item.label}
          {!!item.children?.length && <Branch items={item.children} depth={depth + 1} />}
        </li>
      ))}
    </ul>
  );
}

export function TreeList({ label, items }: Omit<BranchProps, 'depth'> & { label: string }) {
  return <Branch label={label} items={items} depth={0} />;
}
