import type { BoardTask, TaskSections } from '../../api-contract';

export type EditorTask = Omit<BoardTask, 'sections'> & { sections?: Partial<TaskSections> };
// A create-mode seed may carry new acceptance criteria as plain text.
export type EditorSeed = Partial<Omit<EditorTask, 'ac'>> & { ac?: readonly string[] };
type Dependency = { id: string; kind: string };
const fields = ['title', 'parent', 'status', 'area', 'vertical', 'slice', 'horizon', 'lane', 'seam'] as const;
export type Field = (typeof fields)[number];
export const sectionLabels = {
  goal: 'Goal',
  boundary: 'Boundary',
  precision: 'Precision',
  mechanism: 'Mechanism',
  validation: 'Validation',
  importedContext: 'Imported context',
} as const;
export type SectionKey = keyof typeof sectionLabels;
const sectionKeys = Object.keys(sectionLabels) as SectionKey[];
export type Draft = Record<Field, string> & {
  sections: Record<SectionKey, string>;
  acText: string;
  deps: Dependency[];
};

export function makeDraft(task: Partial<EditorTask> | EditorSeed, status: string): Draft {
  const newAc = (task.ac ?? []).filter((item): item is string => typeof item === 'string');
  return {
    title: task.title ?? '',
    sections: Object.fromEntries(sectionKeys.map((k) => [k, task.sections?.[k] ?? ''])) as Record<SectionKey, string>,
    acText: newAc.join('\n'),
    parent: task.parent ?? '',
    status: task.status ?? status,
    area: task.area ?? '',
    vertical: task.vertical ?? '',
    slice: task.slice ?? '',
    horizon: task.horizon ?? '',
    lane: task.lane ?? '',
    seam: task.seam ?? '',
    deps: (task.typedDeps ?? task.deps ?? []).map((dep) =>
      typeof dep === 'string' ? { id: dep, kind: 'requires' } : { id: dep.id, kind: dep.kind ?? 'requires' },
    ),
  };
}

export function changedFields(original: Draft, draft: Draft): Partial<Draft> {
  const patch: Partial<Draft> = {};
  for (const field of fields) if (draft[field] !== original[field]) patch[field] = draft[field];
  const sections = sectionKeys.filter((k) => draft.sections[k] !== original.sections[k]);
  if (sections.length) {
    patch.sections = Object.fromEntries(sections.map((k) => [k, draft.sections[k]])) as Draft['sections'];
  }
  const prior = new Map(original.deps.map((dep) => [dep.id, dep.kind]));
  if (prior.size !== draft.deps.length || draft.deps.some((dep) => prior.get(dep.id) !== dep.kind)) {
    patch.deps = draft.deps;
  }
  return patch;
}

export function cleanInput(input: Partial<Draft>, isPatch = false) {
  const { sections, acText, ...rest } = input;
  const result: Partial<Omit<Draft, 'sections' | 'acText'>> & {
    sections?: Partial<Draft['sections']>;
    ac?: string[];
  } = {
    ...rest,
  };
  for (const field of ['title', 'area', 'slice'] as const) {
    if (result[field] !== undefined) result[field] = result[field].trim();
  }
  // A patch sends cleared sections so they empty; a create omits blanks.
  const kept = Object.entries(sections ?? {}).flatMap(([k, v]) => (isPatch || v.trim() ? [[k, v.trim()]] : []));
  if (kept.length) result.sections = Object.fromEntries(kept);
  const ac = (acText ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (!isPatch && ac.length) result.ac = ac;
  return result;
}

export function keepDraft(original: Draft, draft: Draft, latest: Draft): Draft {
  const changes = changedFields(original, draft);
  const sections = { ...latest.sections, ...changes.sections };
  if (!changes.deps) return { ...latest, ...changes, sections };
  const pending = new Map(changes.deps.map((dep) => [dep.id, dep]));
  const previous = new Map(original.deps.map((dep) => [dep.id, dep.kind]));
  const merged = new Map(latest.deps.map((dep) => [dep.id, dep]));
  for (const id of previous.keys()) if (!pending.has(id)) merged.delete(id);
  for (const dep of pending.values()) if (previous.get(dep.id) !== dep.kind) merged.set(dep.id, dep);
  return { ...latest, ...changes, sections, deps: [...merged.values()] };
}

type Option = { value: string; label: string };
export function withSelected(options: readonly Option[], selected: readonly string[]): Option[] {
  const result = new Map(options.map((option) => [option.value, option]));
  for (const value of selected) if (value && !result.has(value)) result.set(value, { value, label: value });
  return [...result.values()];
}

export function options(values: readonly string[], allowBlank = true): Option[] {
  return [...(allowBlank ? [{ value: '', label: '(none)' }] : []), ...values.map((value) => ({ value, label: value }))];
}
