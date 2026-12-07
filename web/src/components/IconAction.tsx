import { Button, Tooltip } from '@kb.ui/react';

const paths = {
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  back: 'M19 12H5m7-7-7 7 7 7',
  brief: 'M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h7',
  copy: 'M9 8h11v13H9zM16 8V3H4v13h5',
  check: 'm5 12 4 4L19 6',
  chevronLeft: 'm15 18-6-6 6-6',
  chevronRight: 'm9 18 6-6-6-6',
  close: 'm6 6 12 12M18 6 6 18',
  dependencies: 'M3 3h5v5H3zM3 16h5v5H3zM16 9.5h5v5h-5zM8 5.5h4V12h4M8 18.5h4V12',
  edit: 'm15 5 4 4M4 20l1-5L16 4a2 2 0 0 1 3 3L8 19l-4 1z',
  error: 'M12 7v6m0 4h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z',
  id: 'M10 4 8 20M16 4l-2 16M5 9h14M4 15h14',
  info: 'M12 11v5m0-8h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z',
  link: 'm10 13 4-4m-7 7-1 1a3 3 0 0 1-4-4l5-5a3 3 0 0 1 4 0m2 8a3 3 0 0 0 4 0l5-5a3 3 0 0 0-4-4l-1 1',
  more: 'M4 12h.01M12 12h.01M20 12h.01',
  pickup: 'M5 19V9a4 4 0 0 1 4-4h10m-4-4 4 4-4 4',
  pullRequest: 'M6 8v8m12 0v-5a4 4 0 0 0-4-4h-2m3-3-3 3 3 3M6 3a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zm0 13a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zm12 0a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  tests: 'M9 3h6m-5 0v7L5 19a1.3 1.3 0 0 0 1.2 2h11.6a1.3 1.3 0 0 0 1.2-2l-5-9V3m-6 12h8',
  prompt: 'M3 5h18v14H3zM7 9l3 3-3 3m6 0h4',
  refresh: 'M21 12a9 9 0 1 1-2.64-6.36L21 8m0-5v5h-5',
  retro: 'M3 11a9 9 0 1 1 2 7m-2-7V5m0 6h6m3-4v5l3 2',
  spark: 'M12 2l2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5z',
} as const;

export type ActionIconName = keyof typeof paths;

export function ActionIcon({ name }: { name: ActionIconName }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}

export function IconAction({
  label,
  icon,
  id,
  onClick,
  feedback,
  loading,
  pressed,
  disabled,
}: {
  label: string;
  icon: ActionIconName;
  id?: string;
  onClick: (opener: HTMLButtonElement) => void;
  feedback?: string;
  loading?: boolean;
  pressed?: boolean;
  disabled?: boolean;
}) {
  return (
    <Tooltip content={feedback ?? label} className="wb-action-tooltip">
      <Button
        id={id}
        aria-label={label}
        aria-pressed={pressed}
        size="icon"
        variant={pressed ? 'secondary' : 'ghost'}
        onClick={(event) => onClick(event.currentTarget)}
        loading={loading}
        disabled={disabled}
      >
        <ActionIcon name={icon} />
      </Button>
    </Tooltip>
  );
}
