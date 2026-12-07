import { Button, EmptyState, Select, Status, Toast } from '@kb.ui/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { BoardClient } from './api';
import { AppBar } from './components';
import { isRepoDone } from './domain/trace';
import { BoardShellProvider, type Connection, useBoardShell } from './shell/BoardShellContext';
import { ConnectionNotice } from './shell/ConnectionNotice';
import { BoardScope } from './views/board/BoardScope';
import { BoardView } from './views/board/BoardView';
import { GraphView } from './views/graph/GraphView';
import { type SettingsSection, SettingsView } from './views/settings';
import { TaskDetailsView } from './views/task-details';
import { TaskEditorView } from './views/task-editor';
import { TraceabilityView } from './views/traceability';

const connectionLabels = {
  offline: ['neutral', 'Offline'],
  connecting: ['neutral', 'Connecting'],
  live: ['success', 'Live'],
  reconnecting: ['warning', 'Reconnecting'],
} as const satisfies Record<Connection, readonly [string, string]>;

function WaveMark() {
  return (
    <svg className="wb-appbar-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M3 9c3 0 3-3 6-3s3 3 6 3 3-3 6-3M3 15c3 0 3-3 6-3s3 3 6 3 3-3 6-3M3 21c3 0 3-3 6-3s3 3 6 3 3-3 6-3" />
    </svg>
  );
}

function focusNext(element: HTMLElement | null, fallback?: HTMLElement | null) {
  requestAnimationFrame(() => (element?.isConnected ? element : fallback)?.focus());
}

function BoardWorkspace() {
  const { mode, snapshot, error, connection, navigation, navigate, refresh } = useBoardShell();
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorTaskId, setEditorTaskId] = useState<string | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('preferences');
  const boardButton = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const live = mode === 'live';
  const writable = Boolean(
    live && snapshot && snapshot.writable !== false && (!snapshot.sourceType || snapshot.sourceType === 'waveboard'),
  );
  const activePage = navigation.page ?? (navigation.blockers ? 'graph' : 'board');
  const activeTaskId = navigation.task ?? null;
  const [connectionTone, connectionLabel] = connectionLabels[connection];

  useEffect(() => {
    setEditorOpen(false);
    setEditorTaskId(null);
  }, [snapshot?.projectSlug, snapshot?.activePreset]);

  const defaultGraphTaskId = useMemo(() => {
    if (!snapshot?.tasks.length) return null;
    if (navigation.blockers && snapshot.tasks.some((task) => task.id === navigation.blockers)) {
      return navigation.blockers;
    }
    const criticalEnd = snapshot.plan.criticalPath.at(-1);
    if (criticalEnd && snapshot.tasks.some((task) => task.id === criticalEnd)) return criticalEnd;
    return snapshot.tasks.find((task) => !isRepoDone(task))?.id ?? snapshot.tasks[0]?.id ?? null;
  }, [navigation.blockers, snapshot]);

  function openBoard() {
    navigate({ page: undefined, blockers: undefined }, 'push');
  }

  function openGraph(taskId?: string) {
    navigate({ page: 'graph', blockers: taskId ?? defaultGraphTaskId ?? undefined, task: undefined }, 'push');
  }

  function openCapabilities() {
    navigate({ page: 'traceability', blockers: undefined }, 'push');
  }

  function openSettings() {
    setSettingsSection('preferences');
    navigate({ page: 'settings', task: undefined }, 'push');
  }

  function openTask(id: string, opener?: HTMLElement) {
    openerRef.current = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setEditorOpen(false);
    navigate({ task: id }, activeTaskId ? 'replace' : 'push');
  }

  function closeTask() {
    navigate({ task: undefined });
    focusNext(openerRef.current, boardButton.current);
  }

  function openEditor(taskId: string | null) {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setEditorTaskId(taskId);
    setEditorOpen(true);
  }

  function closeEditor(open: boolean) {
    if (open) return;
    setEditorOpen(false);
    setEditorTaskId(null);
    focusNext(openerRef.current, boardButton.current);
  }

  const graphTaskOptions = useMemo(
    () => (snapshot?.tasks ?? []).map((task) => ({ value: task.id, label: `${task.id} · ${task.title}` })),
    [snapshot?.tasks],
  );

  return (
    <>
      <AppBar
        label="Primary navigation"
        brand={<WaveMark />}
        scope={<BoardScope />}
        end={
          <>
            {live && (
              <Status compact tone={connectionTone}>
                {connectionLabel}
              </Status>
            )}
            {writable && (
              <Button size="sm" variant="primary" onClick={() => openEditor(null)}>
                + New task
              </Button>
            )}
          </>
        }
      >
        <Button
          ref={boardButton}
          size="sm"
          variant="ghost"
          aria-current={activePage === 'board' ? 'page' : undefined}
          onClick={openBoard}
        >
          Board
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-current={activePage === 'graph' ? 'page' : undefined}
          onClick={() => openGraph()}
        >
          Graph
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-current={activePage === 'traceability' ? 'page' : undefined}
          onClick={openCapabilities}
        >
          Capabilities
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-current={activePage === 'settings' ? 'page' : undefined}
          onClick={openSettings}
        >
          Settings
        </Button>
      </AppBar>

      {activePage === 'settings' ? (
        <SettingsView section={settingsSection} onSectionChange={setSettingsSection} onBack={openBoard} />
      ) : (
        <main className="waveboard-shell">
          {snapshot && error && (
            <Status live tone="warning">
              {error.message}
            </Status>
          )}
          <div hidden={activePage !== 'board'}>
            <BoardView
              onOpenTask={openTask}
              onOpenDependencies={(id) => openGraph(id)}
            />
          </div>
          {activePage === 'graph' && (
            <div>
              {!snapshot ? (
                <div>
                  <Status live>{error?.message ?? 'Loading graph…'}</Status>
                  {error && <Button onClick={refresh}>Retry</Button>}
                </div>
              ) : defaultGraphTaskId ? (
                <GraphView
                  taskId={defaultGraphTaskId}
                  onBack={openBoard}
                  onOpenTask={openTask}
                  headerAction={
                    graphTaskOptions.length > 1 ? (
                      <Select
                        label="Focus task"
                        classNames={{ label: 'kb-sr-only' }}
                        value={defaultGraphTaskId}
                        options={graphTaskOptions}
                        onValueChange={(value) => {
                          if (value) navigate({ page: 'graph', blockers: value });
                        }}
                      />
                    ) : undefined
                  }
                />
              ) : (
                <EmptyState title="No tasks to graph yet" description="Create a task to explore dependencies." />
              )}
            </div>
          )}
          {activePage === 'traceability' && <TraceabilityView />}
          <TaskDetailsView
            taskId={activeTaskId}
            onClose={closeTask}
            onEdit={writable ? (id) => openEditor(id) : undefined}
            onViewInGraph={(id) => openGraph(id)}
            onSelectTask={(id) => openTask(id)}
          />
        </main>
      )}

      <TaskEditorView
        open={editorOpen}
        onOpenChange={closeEditor}
        taskId={editorTaskId}
        onSaved={(id) => openTask(id)}
      />
    </>
  );
}

export function App({ client }: { client?: BoardClient }) {
  return (
    <BoardShellProvider client={client}>
      <Toast.Provider>
        <BoardWorkspace />
        <ConnectionNotice />
        <Toast.Viewport placement="bottom-end" />
      </Toast.Provider>
    </BoardShellProvider>
  );
}
