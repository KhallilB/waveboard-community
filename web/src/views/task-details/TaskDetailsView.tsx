import {
  Badge,
  Button,
  Callout,
  Disclosure,
  FormActions,
  Heading,
  Inline,
  Stack,
  Status,
  Textarea,
} from '@kb.ui/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AcceptanceCriterion, BoardSnapshot, BoardTask } from '../../api-contract';
import {
  ClickablePill,
  CopyAction,
  EditableAcRow,
  InlineCodeText,
  SafeMarkdown,
  SplitDrawerDialog,
} from '../../components';
import { createDependencyTrace, formatWaveLabel, normalizeTypedDeps } from '../../domain/trace';
import { useBoardShell } from '../../shell/BoardShellContext';
import './task-details.css';

export type TaskDetailsViewProps = {
  taskId: string | null;
  onClose: () => void;
  onEdit?: (taskId: string) => void;
  onViewInGraph?: (taskId: string) => void;
  onSelectTask?: (taskId: string) => void;
};

const cueTones = { ready: 'info', active: 'running', waiting: 'blocked', done: 'success' } as const;

function linkedCapabilities(task: BoardTask): string[] {
  const refs = new Set<string>();
  const caps = Array.isArray(task.capability) ? task.capability : task.capability ? [task.capability] : [];
  for (const cap of caps) if (cap.trim()) refs.add(cap.trim());
  for (const label of task.labels ?? []) {
    if (label.startsWith('capability:') && label.slice('capability:'.length).trim()) {
      refs.add(label.slice('capability:'.length).trim());
    }
  }
  return [...refs];
}

function TaskDetailsContent({
  task,
  snapshot,
  onEdit,
  onViewInGraph,
  onSelectTask,
}: {
  task: BoardTask;
  snapshot: BoardSnapshot;
  onEdit?: (taskId: string) => void;
  onViewInGraph?: (taskId: string) => void;
  onSelectTask?: (taskId: string) => void;
}) {
  const { api, mode, local, saveLocal, refresh } = useBoardShell();
  const writable =
    mode === 'live' && snapshot.writable !== false && (!snapshot.sourceType || snapshot.sourceType === 'waveboard');
  const scope = { projectSlug: snapshot.projectSlug, preset: snapshot.activePreset };

  const initialNote = snapshot.notes?.[task.id] ?? local.notes?.[task.id] ?? '';
  const [note, setNote] = useState(initialNote);
  const [savingNote, setSavingNote] = useState(false);
  const [noteNotice, setNoteNotice] = useState('');
  const [noteError, setNoteError] = useState('');
  const [acList, setAcList] = useState<readonly AcceptanceCriterion[]>(() => task.ac ?? []);
  const [revision, setRevision] = useState(task.revision);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    setAcList(task.ac ?? []);
    setRevision(task.revision);
  }, [task.ac, task.revision]);

  useEffect(() => {
    setNote(snapshot.notes?.[task.id] ?? local.notes?.[task.id] ?? '');
    setNoteNotice('');
    setNoteError('');
  }, [task.id, snapshot.notes, local.notes]);

  const byId = useMemo(() => new Map(snapshot.tasks.map((item) => [item.id, item])), [snapshot.tasks]);
  const trace = useMemo(() => createDependencyTrace(byId, snapshot.plan.waveById), [byId, snapshot.plan.waveById]);
  const cue = trace.cue(task);
  const wave = snapshot.autoWaves?.waveById?.[task.id] ?? snapshot.plan.waveById[task.id] ?? 0;
  const seamLabel = task.seam ? (snapshot.seams?.[task.seam]?.label || task.seam) : undefined;
  const blockers = normalizeTypedDeps(task);
  const dependents = snapshot.plan.directUnblocks[task.id] ?? [];
  const pickup = trace.pickupPath(task.id);
  const goal = task.sections?.goal?.trim() || task.guide?.g || '';
  const extraSections = [
    ['Boundary', task.sections?.boundary],
    ['Precision', task.sections?.precision],
    ['Mechanism', task.sections?.mechanism],
    ['Validation', task.sections?.validation],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]?.trim()));
  const capabilities = linkedCapabilities(task);
  const docs = task.docs ?? [];
  const evidence = task.evidence ?? [];

  async function toggleAc(acId: string, done: boolean) {
    if (!writable) {
      saveLocal({ localAc: { ...local.localAc, [`${task.id}:${acId}`]: done } });
      return;
    }
    const result = await api.request(
      `POST /api/tasks/${encodeURIComponent(task.id)}/ac/${encodeURIComponent(acId)}`,
      {
        scope,
        body: { done, ...(revision ? { expectedRevision: revision } : {}) },
      },
    );
    if (!mounted.current) return;
    if (!result.ok) throw new Error(result.error.message);
    setRevision(result.data.revision ?? result.data.task?.revision ?? revision);
    setAcList(result.data.task?.ac ?? acList.map((item) => (item.id === acId ? { ...item, done } : item)));
    refresh();
  }

  async function saveNote() {
    setSavingNote(true);
    setNoteError('');
    setNoteNotice('');
    try {
      if (mode === 'static') {
        saveLocal({ notes: { ...local.notes, [task.id]: note } });
        setNoteNotice('Note saved locally.');
        return;
      }
      const result = await api.request(`PUT /api/notes/${encodeURIComponent(task.id)}`, {
        scope,
        body: { note },
      });
      if (!mounted.current) return;
      if (!result.ok) {
        setNoteError(result.error.message);
        return;
      }
      saveLocal({ notes: { ...local.notes, [task.id]: result.data.note } });
      setNoteNotice('Note saved.');
      refresh();
    } finally {
      if (mounted.current) setSavingNote(false);
    }
  }

  const jumpTo = (id: string) => onSelectTask?.(id);

  return (
    <div className="task-details-view">
      <div className="task-details-actions">
        <Status compact tone={cueTones[cue.kind]}>
          {task.status || cue.text}
        </Status>
        {wave >= 1 && (
          <Badge appearance="plain" className="wb-wave-badge">
            {`Wave ${wave}`}
          </Badge>
        )}
        {wave >= 1 && <Badge appearance="plain">{formatWaveLabel(wave)}</Badge>}
        {seamLabel && (
          <Badge mono appearance="plain" className="wb-seam-badge">
            {seamLabel}
          </Badge>
        )}
        <Inline gap="sm">
          {writable && onEdit && (
            <Button size="sm" variant="secondary" onClick={() => onEdit(task.id)}>
              Edit
            </Button>
          )}
          {onViewInGraph && (
            <Button size="sm" variant="secondary" onClick={() => onViewInGraph(task.id)}>
              View in Graph
            </Button>
          )}
        </Inline>
      </div>

      <section className="task-details-summary" aria-label="Goal">
        <Heading level={2} size="sm">
          Goal
        </Heading>
        {goal ? (
          <SafeMarkdown content={goal} className="task-details-goal" />
        ) : (
          <p className="task-section-empty">No goal written for this task yet.</p>
        )}
        {extraSections.map(([label, content]) => (
          <Disclosure key={label} className="task-details-inline-disclosure">
            <Disclosure.Trigger className="task-details-inline-trigger">{label}</Disclosure.Trigger>
            <Disclosure.Panel>
              <SafeMarkdown content={content} />
            </Disclosure.Panel>
          </Disclosure>
        ))}
      </section>

      <section className="task-details-summary" aria-label="Acceptance criteria">
        <Heading level={2} size="sm">
          Acceptance criteria
        </Heading>
        {acList.length > 0 ? (
          <Stack gap="sm">
            {acList.map((item) => (
              <EditableAcRow
                key={item.id}
                label={item.text}
                checked={writable ? item.done : Boolean(local.localAc?.[`${task.id}:${item.id}`] ?? item.done)}
                onToggle={(done) => toggleAc(item.id, done)}
              />
            ))}
          </Stack>
        ) : (
          <p className="task-section-empty">No acceptance criteria defined.</p>
        )}
        {evidence.length > 0 && (
          <Inline align="center" gap="sm">
            <small>Evidence:</small>
            {evidence.map((item) => (
              <Badge key={`${item.class}:${item.target}`} tone={item.verified === false ? 'warning' : 'success'}>
                {item.target}
              </Badge>
            ))}
          </Inline>
        )}
      </section>

      <section className="task-details-summary" aria-label="Dependencies and impact">
        <Heading level={2} size="sm">
          Dependencies &amp; impact
        </Heading>
        <Stack gap="sm">
          <div>
            <p className="task-page-label">Upstream blockers ({blockers.length})</p>
            {blockers.length > 0 ? (
              <Inline align="center" gap="sm">
                {blockers.map((dep) => {
                  const target = byId.get(dep.id);
                  return (
                    <ClickablePill
                      key={dep.id}
                      variant="secondary"
                      title={target?.title}
                      onClick={() => jumpTo(dep.id)}
                    >
                      {dep.id}
                      {target?.title ? ` · ${target.title}` : ''}
                    </ClickablePill>
                  );
                })}
              </Inline>
            ) : (
              <p className="task-section-empty">No upstream dependencies.</p>
            )}
          </div>
          {pickup && pickup.length > 1 && (
            <div>
              <p className="task-page-label">Pickup path</p>
              <Inline align="center" gap="sm">
                {pickup.map((step) => (
                  <ClickablePill key={step.id} variant="secondary" onClick={() => jumpTo(step.id)}>
                    {step.id}
                  </ClickablePill>
                ))}
              </Inline>
            </div>
          )}
          <div>
            <p className="task-page-label">Downstream dependents ({dependents.length})</p>
            {dependents.length > 0 ? (
              <Inline align="center" gap="sm">
                {dependents.map((id) => {
                  const target = byId.get(id);
                  return (
                    <ClickablePill key={id} variant="secondary" title={target?.title} onClick={() => jumpTo(id)}>
                      {id}
                      {target?.title ? ` · ${target.title}` : ''}
                    </ClickablePill>
                  );
                })}
              </Inline>
            ) : (
              <p className="task-section-empty">No downstream tasks depend on this.</p>
            )}
          </div>
        </Stack>
      </section>

      <section className="task-details-summary" aria-label="Task note">
        <Heading level={2} size="sm">
          Task note
        </Heading>
        <Stack gap="sm">
          <Textarea
            label="Task note"
            rows={3}
            placeholder="Add a local note for this task…"
            value={note}
            onValueChange={(value) => {
              setNote(value);
              if (noteNotice) setNoteNotice('');
            }}
          />
          <FormActions align="start">
            <Button type="button" size="sm" variant="secondary" loading={savingNote} onClick={() => void saveNote()}>
              Save note
            </Button>
          </FormActions>
          {noteNotice && (
            <Callout tone="success" live>
              {noteNotice}
            </Callout>
          )}
          {noteError && (
            <Callout tone="danger" role="alert">
              {noteError}
            </Callout>
          )}
        </Stack>
      </section>

      {(docs.length > 0 || capabilities.length > 0 || task.slice) && (
        <section className="task-details-summary" aria-label="Linked docs and capability">
          <Heading level={2} size="sm">
            Linked docs &amp; capability
          </Heading>
          <Stack gap="sm">
            {capabilities.length > 0 && (
              <Inline align="center" gap="sm">
                <small>Capability:</small>
                {capabilities.map((cap) => (
                  <Badge key={cap} preserveCase>
                    {cap}
                  </Badge>
                ))}
              </Inline>
            )}
            {task.slice && (
              <Inline align="center" gap="sm">
                <small>Slice:</small>
                <InlineCodeText>{task.slice}</InlineCodeText>
              </Inline>
            )}
            {docs.length > 0 && (
              <ul>
                {docs.map((doc) => (
                  <li key={doc}>
                    <InlineCodeText>{doc}</InlineCodeText>
                  </li>
                ))}
              </ul>
            )}
          </Stack>
        </section>
      )}
    </div>
  );
}

export function TaskDetailsView({ taskId, onClose, onEdit, onViewInGraph, onSelectTask }: TaskDetailsViewProps) {
  const { snapshot } = useBoardShell();
  const open = Boolean(taskId);
  const task = taskId ? snapshot?.tasks.find((item) => item.id === taskId) : undefined;

  if (!open) return null;

  return (
    <SplitDrawerDialog
      open={open}
      title={task?.title ?? taskId ?? 'Task details'}
      backLink={
        taskId ? (
          <Inline align="center" gap="sm">
            <Badge mono>{taskId}</Badge>
            <CopyAction value={taskId} label={`Copy ${taskId}`} icon="copy" />
          </Inline>
        ) : undefined
      }
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      {task && snapshot ? (
        <TaskDetailsContent
          key={task.id}
          task={task}
          snapshot={snapshot}
          onEdit={onEdit}
          onViewInGraph={onViewInGraph}
          onSelectTask={onSelectTask}
        />
      ) : (
        <Callout tone="warning">Task {taskId} was not found in the active board.</Callout>
      )}
    </SplitDrawerDialog>
  );
}
