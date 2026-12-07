import {
  Button,
  Callout,
  Combobox,
  Dialog,
  Form,
  FormActions,
  FormSection,
  Input,
  MultiSelect,
  Select,
  Textarea,
} from '@kb.ui/react';
import { type FormEvent, type ReactElement, useEffect, useRef, useState } from 'react';
import type { AcceptanceCriterion, DependencyKind, TaskCreateInput } from '../../api-contract';
import { EditableAcRow, InlineCodeText } from '../../components';
import { type BoardShell, useBoardShell } from '../../shell/BoardShellContext';
import {
  changedFields,
  cleanInput,
  type Draft,
  type EditorSeed,
  type Field,
  keepDraft,
  makeDraft,
  options,
  type SectionKey,
  sectionLabels,
  withSelected,
} from './editor-draft';
import './task-editor.css';

export type TaskEditorViewProps = {
  open: boolean;
  taskId?: string | null;
  initialDraft?: EditorSeed;
  onOpenChange: (open: boolean) => void;
  onSaved?: (taskId: string) => void;
  trigger?: ReactElement;
};

type Snapshot = NonNullable<BoardShell['snapshot']>;
type RecordState = { baseline: Draft; draft: Draft; revision?: string; ac: readonly AcceptanceCriterion[] };
type Failure = { message: string; conflict?: boolean };
type Work = 'save' | 'ac' | 'reload';

const DEFAULT_STATUSES = ['Draft', 'To Do', 'In Progress', 'Done'];
const dependencyLabels = {
  requires: 'Requires',
  contract: 'Contract',
  verifies: 'Verifies',
  soft: 'Soft',
} satisfies Record<DependencyKind, string>;
const kinds = Object.entries(dependencyLabels).map(([value, label]) => ({ value, label }));

export function TaskEditorView({ open, taskId, initialDraft, onOpenChange, onSaved, trigger }: TaskEditorViewProps) {
  const shell = useBoardShell();
  const snapshot = shell.snapshot;
  const writable = snapshot && snapshot.writable !== false && (!snapshot.sourceType || snapshot.sourceType === 'waveboard');
  if (shell.mode !== 'live' || !writable) return null;
  const key = JSON.stringify([
    snapshot.projectSlug || snapshot.project,
    snapshot.activePreset,
    snapshot.sourceRef,
    taskId,
    initialDraft?.title ?? '',
    initialDraft?.sections?.goal ?? '',
  ]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {trigger && <Dialog.Trigger render={trigger} />}
      <Dialog.Content layout="drawer" className="waveboard-sheet">
        <Dialog.Header>
          <Dialog.Title>{taskId ? `Edit ${taskId}` : 'New task'}</Dialog.Title>
          <Dialog.Description>
            {snapshot.project} · {snapshot.activePreset}
          </Dialog.Description>
        </Dialog.Header>
        <Dialog.Body>
          {open && (
            <EditorForm
              key={key}
              taskId={taskId || undefined}
              initialDraft={initialDraft}
              shell={shell}
              snapshot={snapshot}
              onSaved={onSaved}
              onClose={() => onOpenChange(false)}
            />
          )}
        </Dialog.Body>
      </Dialog.Content>
    </Dialog>
  );
}

type EditorFormProps = {
  taskId?: string;
  initialDraft?: EditorSeed;
  shell: BoardShell;
  snapshot: Snapshot;
  onSaved?: (id: string) => void;
  onClose: () => void;
};

function EditorForm({ taskId, initialDraft, shell, snapshot, onSaved, onClose }: EditorFormProps) {
  const { api } = shell;
  const { activePreset: preset, projectSlug, taskVocab } = snapshot;
  const statuses = taskVocab?.statuses ?? DEFAULT_STATUSES;
  const initialStatus = statuses.includes('To Do') ? 'To Do' : (statuses[0] ?? 'To Do');
  const scope = { projectSlug, preset };
  const path = `/api/tasks/${encodeURIComponent(taskId ?? '')}` as const;

  const [record, setRecord] = useState<RecordState | null>(() => {
    if (taskId) {
      const existing = snapshot.tasks.find((task) => task.id === taskId);
      if (!existing) return null;
      const draft = makeDraft(existing, DEFAULT_STATUSES[0]);
      return { baseline: draft, draft, revision: existing.revision, ac: existing.ac ?? [] };
    }
    const initial = makeDraft(initialDraft ?? {}, initialStatus);
    return { baseline: initial, draft: initial, ac: [] };
  });
  const [error, setError] = useState<Failure | undefined>(() =>
    taskId && !snapshot.tasks.some((task) => task.id === taskId) ? { message: `Task ${taskId} was not found.` } : undefined,
  );
  const [notice, setNotice] = useState('');
  const [work, setWork] = useState<Work>();
  const working = useRef(false);
  const mounted = useRef(false);
  const titleField = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function begin(action: Work) {
    if (working.current) return false;
    working.current = true;
    setWork(action);
    if (action !== 'reload') setError(undefined);
    setNotice('');
    return true;
  }

  function finish() {
    working.current = false;
    if (mounted.current) setWork(undefined);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!record) return;
    if (!record.draft.title.trim()) {
      setError({ message: 'Enter a task title.' });
      return;
    }
    if (!begin('save')) return;
    try {
      const result = taskId
        ? await api.request(`PATCH ${path}`, {
            scope,
            body: {
              patch: cleanInput(changedFields(record.baseline, record.draft), true),
              ...(record.revision ? { expectedRevision: record.revision } : {}),
            },
          })
        : await api.request('POST /api/tasks', {
            scope,
            body: cleanInput(record.draft) as TaskCreateInput,
          });
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ message: result.error.message, conflict: result.error.code === 'REVISION_CONFLICT' });
        return;
      }
      if (!result.data?.task?.id) {
        setError({ message: 'Could not confirm the saved task.' });
        return;
      }
      shell.refresh();
      onSaved?.(result.data.task.id);
      onClose();
    } finally {
      finish();
    }
  }

  async function reload() {
    if (!taskId || !record || !begin('reload')) return;
    try {
      const result = await api.request('GET /api/snapshot', { scope });
      if (!mounted.current) return;
      const refreshed = result.ok ? result.data.tasks.find((task) => task.id === taskId) : undefined;
      if (!result.ok || !refreshed) {
        setError({
          message: result.ok ? 'Could not load the latest task revision.' : result.error.message,
          conflict: true,
        });
        return;
      }
      const latest = makeDraft(refreshed, DEFAULT_STATUSES[0]);
      setRecord(
        (current) =>
          current && {
            baseline: latest,
            draft: keepDraft(current.baseline, current.draft, latest),
            revision: refreshed.revision,
            ac: refreshed.ac ?? [],
          },
      );
      setError(undefined);
      setNotice('Latest revision loaded. Review your draft before saving.');
    } finally {
      finish();
    }
  }

  async function toggleAc(acId: string, done: boolean) {
    if (!taskId || !record || !begin('ac')) return;
    try {
      const result = await api.request(`POST ${path}/ac/${encodeURIComponent(acId)}`, {
        scope,
        body: { done, ...(record.revision ? { expectedRevision: record.revision } : {}) },
      });
      if (!mounted.current) return;
      if (!result.ok) {
        if (result.error.code === 'REVISION_CONFLICT') {
          setError({ message: result.error.message, conflict: true });
          return;
        }
        throw new Error(result.error.message);
      }
      setRecord(
        (current) =>
          current && {
            ...current,
            revision: result.data.revision ?? result.data.task?.revision ?? current.revision,
            ac: result.data.task?.ac ?? current.ac.map((item) => (item.id === acId ? { ...item, done } : item)),
          },
      );
      shell.refresh();
    } finally {
      finish();
    }
  }

  if (!record) {
    return (
      <Callout tone="danger" role="alert">
        {error?.message ?? 'Could not load this task.'}
      </Callout>
    );
  }

  const { draft, revision, ac } = record;
  const tasks = snapshot.tasks
    .filter((task) => task.id !== taskId)
    .map((task) => ({ value: task.id, label: `${task.id} · ${task.title}` }));
  const lanes = (snapshot.plan?.lanes ?? [])
    .filter((lane) => lane.id !== 'lane_ops')
    .map((lane) => ({
      value: lane.id,
      label: `${lane.code || lane.id} · ${lane.name}`,
    }));
  const seams = Object.entries(snapshot.seams ?? {}).map(([value, seam]) => ({ value, label: seam.label || value }));
  const blocked = work === 'save' || work === 'reload';
  const setDraft = (update: (before: Draft) => Draft) =>
    setRecord((current) => current && { ...current, draft: update(current.draft) });
  const setField = (field: Field, value: string | null) => setDraft((before) => ({ ...before, [field]: value ?? '' }));
  const setDependencies = (ids: string[]) =>
    setDraft((before) => ({
      ...before,
      deps: ids.map((id) => before.deps.find((dep) => dep.id === id) ?? { id, kind: 'requires' }),
    }));
  const sectionField = (key: SectionKey, rows: number, label: string = sectionLabels[key]) => (
    <Textarea
      key={key}
      label={label}
      rows={rows}
      value={draft.sections[key]}
      onValueChange={(value) => setDraft((before) => ({ ...before, sections: { ...before.sections, [key]: value } }))}
    />
  );
  const changeKind = (id: string, kind: string | null) => {
    if (kind) {
      setDraft((before) => ({ ...before, deps: before.deps.map((dep) => (dep.id === id ? { id, kind } : dep)) }));
    }
  };

  return (
    <Form width="full" onSubmit={(event) => void submit(event)}>
      <FormSection title="Task" disabled={blocked}>
        <Input
          ref={titleField}
          label="Title"
          value={draft.title}
          onChange={(event) => setField('title', event.target.value)}
          maxLength={200}
          required
        />
        {sectionField('goal', 3)}
        <Combobox
          label="Parent"
          placeholder="Optional parent"
          value={draft.parent || null}
          options={withSelected(tasks, [draft.parent])}
          onValueChange={(value) => setField('parent', value)}
        />
        <div className="task-editor-fields">
          <Select
            label="Status"
            value={draft.status}
            options={withSelected(options(statuses, false), [draft.status])}
            onValueChange={(value) => setField('status', value)}
          />
          <Input label="Area" value={draft.area} onChange={(event) => setField('area', event.target.value)} />
          <Select
            label="Vertical"
            value={draft.vertical}
            options={withSelected(options(taskVocab?.verticals ?? []), [draft.vertical])}
            onValueChange={(value) => setField('vertical', value)}
          />
          <Input label="Slice" value={draft.slice} onChange={(event) => setField('slice', event.target.value)} />
          <Select
            label="Horizon"
            value={draft.horizon}
            options={withSelected(options(taskVocab?.horizons ?? ['now', 'next', 'later']), [draft.horizon])}
            onValueChange={(value) => setField('horizon', value)}
          />
          <Select
            label="Lane"
            value={draft.lane}
            options={withSelected([...options([]), ...lanes], [draft.lane])}
            onValueChange={(value) => setField('lane', value)}
          />
          <Select
            label="Seam"
            value={draft.seam}
            options={withSelected([...options([]), ...seams], [draft.seam])}
            onValueChange={(value) => setField('seam', value)}
          />
        </div>
      </FormSection>
      <FormSection title="Plan" disabled={blocked}>
        {sectionField('boundary', 4, 'Boundary')}
        {(['precision', 'mechanism', 'validation'] as const).map((key) => sectionField(key, 3))}
        {!taskId && (
          <Textarea
            label="Acceptance criteria"
            description="One per line."
            rows={4}
            value={draft.acText}
            onValueChange={(value) => setDraft((before) => ({ ...before, acText: value }))}
          />
        )}
      </FormSection>
      <FormSection title="Dependencies" disabled={blocked}>
        <MultiSelect
          label="Dependencies"
          placeholder="Search task IDs or titles"
          value={draft.deps.map((dep) => dep.id)}
          options={withSelected(
            tasks,
            draft.deps.map((dep) => dep.id),
          )}
          onValueChange={setDependencies}
        />
        {draft.deps.map(({ id, kind }) => (
          <Select
            key={id}
            label={`Dependency kind for ${id}`}
            value={kind}
            options={withSelected(kinds, [kind])}
            onValueChange={(value) => changeKind(id, value)}
          />
        ))}
      </FormSection>
      {taskId && ac.length > 0 && (
        <FormSection title="Acceptance criteria">
          {ac.map((item) => (
            <EditableAcRow
              key={item.id}
              label={item.text}
              checked={item.done}
              disabled={!!work}
              onToggle={(done) => toggleAc(item.id, done)}
            />
          ))}
        </FormSection>
      )}
      {error && (
        <Callout
          tone="danger"
          role="alert"
          actions={
            error.conflict && taskId ? (
              <Button type="button" loading={work === 'reload'} onClick={() => void reload()}>
                Reload latest
              </Button>
            ) : undefined
          }
        >
          {error.message}
        </Callout>
      )}
      {notice && (
        <Callout tone="info" live>
          {notice}
        </Callout>
      )}
      {taskId && revision && (
        <p>
          Revision <InlineCodeText>{revision}</InlineCodeText>
        </p>
      )}
      <FormActions align="start">
        <Button type="submit" loading={work === 'save'} disabled={!!work}>
          {taskId ? 'Save changes' : 'Create task'}
        </Button>
        <Dialog.Close render={<Button type="button" variant="secondary" />}>Cancel</Dialog.Close>
      </FormActions>
    </Form>
  );
}
