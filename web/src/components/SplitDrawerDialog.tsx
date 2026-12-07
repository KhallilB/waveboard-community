import { Button, Dialog, type DialogProps, Panel } from '@kb.ui/react';
import {
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ActionIcon } from './IconAction';
import './composites.css';

// Below this width the companion leaves the split and opens as its own full-width sheet over Task Details.
export const COMPANION_SHEET_QUERY = '(max-width: 790px)';
const COMPANION_STORAGE_KEY = 'waveboard:task-companion-width';
// A 65% cap on either pane leaves at least 35% for the other before the gutter.
const COMPANION_MAX = 65;
const COMPANION_MIN = 100 - COMPANION_MAX;

function readCompanionWidth() {
  try {
    const stored = window.localStorage.getItem(COMPANION_STORAGE_KEY);
    const width = stored ? Number(stored) : NaN;
    if (Number.isFinite(width)) return Math.max(COMPANION_MIN, Math.min(COMPANION_MAX, width));
  } catch {}
  return 50;
}

function subscribeToNarrow(listener: () => void) {
  const media = window.matchMedia?.(COMPANION_SHEET_QUERY);
  media?.addEventListener('change', listener);
  return () => media?.removeEventListener('change', listener);
}

function isNarrow() {
  return window.matchMedia?.(COMPANION_SHEET_QUERY).matches ?? false;
}

type SplitDrawerDialogProps = {
  title: string;
  taskId?: string;
  backLink?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger?: ReactElement;
  split?: {
    content: ReactNode;
    onCollapse: () => void;
    /** Leaves the companion entirely; the phone sheet's back button uses it. Defaults to onCollapse. */
    onDismiss?: () => void;
    returnFocus?: RefObject<HTMLElement | null>;
    manageFocus?: boolean;
    label?: string;
    kind?: 'code';
  };
  children?: ReactNode;
};

export function SplitDrawerDialog({
  title,
  taskId,
  backLink,
  open,
  onOpenChange,
  trigger,
  split,
  children,
}: SplitDrawerDialogProps) {
  const close = useRef<HTMLButtonElement>(null);
  const bodyId = useId();
  const [drawerWidth, setDrawerWidth] = useState(40);
  const [codeSplitWidth, setCodeSplitWidth] = useState(44);
  const [companionWidth, setCompanionWidth] = useState(readCompanionWidth);
  const [resizing, setResizing] = useState(false);
  const codeSplit = split?.kind === 'code';
  const narrow = useSyncExternalStore(subscribeToNarrow, isNarrow);
  const sheet = Boolean(split && !codeSplit && narrow);
  const companion = Boolean(split && !codeSplit && !narrow);
  const width = codeSplit ? codeSplitWidth : drawerWidth;
  const setWidth = codeSplit ? setCodeSplitWidth : setDrawerWidth;
  const minWidth = codeSplit ? 30 : 35;
  const maxWidth = codeSplit ? 60 : 50;
  const drag = useRef<{ x: number; width: number; availableWidth: number }>(null);

  function resize(next: number) {
    setWidth(Math.max(minWidth, Math.min(maxWidth, Math.round(next))));
  }

  function saveCompanionWidth(next: number) {
    setCompanionWidth(next);
    try {
      window.localStorage.setItem(COMPANION_STORAGE_KEY, String(next));
    } catch {}
  }

  const changeOpen: NonNullable<DialogProps['onOpenChange']> = (next, event) => {
    if (!next && event.reason === 'escape-key' && split) {
      event.cancel();
      split.onCollapse();
      if (!split.manageFocus) (split.returnFocus?.current ?? close.current)?.focus({ preventScroll: true });
      return;
    }
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      {trigger && <Dialog.Trigger render={trigger} />}
      <Dialog.Content
        layout="drawer"
        initialFocus={close}
        className="wb-split-drawer waveboard-sheet"
        data-split={!!split && !sheet}
        data-code-split={codeSplit || undefined}
        data-companion-split={companion || undefined}
        data-resizing={resizing || undefined}
        style={
          {
            '--wb-task-drawer-width': `${width}${codeSplit ? '%' : 'dvw'}`,
            '--wb-companion-size': `${companionWidth}%`,
          } as CSSProperties
        }
      >
        <Panel.Group className="wb-split-layout" direction="row">
          <div className="wb-split-main">
            <Dialog.Header className="wb-split-heading">
              <div className="wb-split-title">
                {backLink}
                <Dialog.Title tabIndex={-1}>
                  {taskId && <span className="wb-split-task-id">{taskId} </span>}
                  {title}
                </Dialog.Title>
              </div>
            </Dialog.Header>
            {!companion && (
              <hr
                className="wb-split-resize"
                tabIndex={0}
                aria-label={codeSplit ? 'Resize code and Task Details' : 'Resize task details'}
                title={codeSplit ? 'Drag to resize code and Task Details' : undefined}
                aria-orientation="vertical"
                aria-controls={bodyId}
                aria-valuemin={minWidth}
                aria-valuemax={maxWidth}
                aria-valuenow={width}
                aria-valuetext={codeSplit ? `Task Details, ${width}% of split view` : `${width}% of screen width`}
                onKeyDown={(event) => {
                  switch (event.key) {
                    case 'ArrowLeft':
                      resize(width + 1);
                      break;
                    case 'ArrowRight':
                      resize(width - 1);
                      break;
                    case 'Home':
                      resize(minWidth);
                      break;
                    case 'End':
                      resize(maxWidth);
                      break;
                    default:
                      return;
                  }
                  event.preventDefault();
                }}
                onPointerDown={(event) => {
                  if (!event.isPrimary || event.button !== 0) return;
                  const splitWidth = codeSplit
                    ? event.currentTarget.closest('.wb-split-drawer')?.clientWidth
                    : undefined;
                  drag.current = { x: event.clientX, width, availableWidth: splitWidth ?? window.innerWidth };
                  setResizing(true);
                  event.currentTarget.setPointerCapture(event.pointerId);
                }}
                onPointerMove={(event) => {
                  if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                  resize(drag.current.width + ((drag.current.x - event.clientX) / drag.current.availableWidth) * 100);
                }}
                onLostPointerCapture={() => {
                  drag.current = null;
                  setResizing(false);
                }}
                onPointerCancel={() => {
                  drag.current = null;
                  setResizing(false);
                }}
              />
            )}
            <Dialog.Body id={bodyId}>{children}</Dialog.Body>
          </div>
          {companion && (
            <Panel.Handle
              aria-label="Resize Task Details and companion"
              size={companionWidth}
              min={COMPANION_MIN}
              max={COMPANION_MAX}
              step={1}
              onSizeChange={saveCompanionWidth}
            />
          )}
          {split && !sheet && (
            <aside className="wb-split-side" aria-label={split.label ?? 'Dependency map'}>
              {split.content}
            </aside>
          )}
        </Panel.Group>
        <span className="wb-split-close">
          <Dialog.Close render={<Button ref={close} aria-label="Close" size="icon" variant="ghost" />}>
            <ActionIcon name="close" />
          </Dialog.Close>
          <span className="kb-tooltip wb-split-close-hint" aria-hidden="true">
            Close
          </span>
        </span>
        {sheet && split && <CompanionSheet split={split} fallbackFocus={close} />}
      </Dialog.Content>
    </Dialog>
  );
}

// Phones get the companion as a sheet over Task Details, like repository files, instead of a squeezed column.
function CompanionSheet({
  split,
  fallbackFocus,
}: {
  split: NonNullable<SplitDrawerDialogProps['split']>;
  fallbackFocus: RefObject<HTMLButtonElement | null>;
}) {
  const back = useRef<HTMLButtonElement>(null);
  // Rendering happens before the sheet takes focus, so this is the control that opened it.
  const [opener] = useState(() => {
    const active = document.activeElement;
    return active instanceof HTMLElement && active !== document.body ? active : null;
  });
  const label = split.label ?? 'Dependency map';
  const dismiss = split.onDismiss ?? split.onCollapse;
  return (
    <Dialog
      open
      onOpenChange={(next, event) => {
        if (next) return;
        if (event.reason === 'escape-key') split.onCollapse();
        else dismiss();
      }}
    >
      <Dialog.Content
        layout="drawer"
        // The pane brings its own heading, so name the sheet without a second visible title.
        aria-label={label}
        className="wb-companion-sheet waveboard-sheet"
        // Land on the companion's heading, as the desktop pane does, or keep focus it already placed in the sheet.
        initialFocus={() => {
          const popup = back.current?.closest('.kb-dialog-popup');
          if (popup?.contains(document.activeElement)) return false;
          const headings = popup?.querySelectorAll<HTMLElement>('aside :is(h1, h2)[tabindex="-1"]') ?? [];
          return [...headings].find((heading) => !heading.closest('[hidden]')) ?? back.current;
        }}
        finalFocus={() => {
          const target = split.returnFocus?.current ?? opener;
          const usable = target?.isConnected && !back.current?.closest('.kb-dialog-popup')?.contains(target);
          return usable ? target : fallbackFocus.current;
        }}
      >
        <div className="wb-companion-sheet-bar">
          <Button ref={back} variant="ghost" size="sm" className="wb-companion-sheet-back" onClick={dismiss}>
            <ActionIcon name="back" />
            Back to task
          </Button>
        </div>
        <aside className="wb-split-side" aria-label={label}>
          {split.content}
        </aside>
      </Dialog.Content>
    </Dialog>
  );
}
