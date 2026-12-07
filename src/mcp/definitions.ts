import type { ToolArguments } from './types.js';

type JsonScalar = string | number | boolean | null;

interface JsonSchema {
  type?: 'array' | 'boolean' | 'integer' | 'number' | 'object' | 'string';
  description?: string;
  default?: JsonScalar;
  const?: JsonScalar;
  enum?: readonly JsonScalar[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  properties?: SchemaProperties;
  required?: string[];
}

type SchemaProperties = Record<string, JsonSchema>;
type ToolAnnotations = { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean };

interface RawToolDefinition {
  name: string;
  description: string;
  annotations?: Partial<ToolAnnotations>;
  inputSchema: JsonSchema & { type: 'object' };
}

export interface ToolDefinition extends RawToolDefinition {
  annotations: ToolAnnotations;
}

export const MCP_PROFILES = ['worker', 'planner', 'full'] as const;
export type McpProfile = (typeof MCP_PROFILES)[number];

const FORMAT_PROP: JsonSchema = {
  type: 'string',
  enum: ['compact', 'json'],
  default: 'compact',
  description: 'compact (default, scannable token-optimized text) or json (minified JSON).',
};

const stringField: JsonSchema = { type: 'string' };
const BOARD_VIEWS = ['minimal', 'standard'] as const;
const readSelection = (): SchemaProperties => ({
  view: { type: 'string', enum: BOARD_VIEWS, default: 'standard' },
  sinceRevision: stringField,
});

export function validateReadSelection(name: string, { view, sinceRevision }: ToolArguments) {
  if (name !== 'get_board_summary' && name !== 'list_tasks') return;
  const invalid = (message: string) => Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' });
  if (view !== undefined && !BOARD_VIEWS.includes(view)) {
    throw invalid(`view must be ${BOARD_VIEWS.join(', ')}.`);
  }
  if (sinceRevision !== undefined && typeof sinceRevision !== 'string') {
    throw invalid('sinceRevision must be a string.');
  }
}

const strArr: JsonSchema = { type: 'array', items: stringField };
const depArr: JsonSchema = {
  type: 'array',
  items: {
    oneOf: [
      stringField,
      {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: stringField,
          kind: { type: 'string', enum: ['requires', 'contract', 'verifies', 'soft'] },
        },
      },
    ],
  },
};
const evidenceItem: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['class', 'target'],
  properties: { class: stringField, target: stringField },
};
const acCheckItem: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['acId', 'done'],
  properties: { acId: stringField, done: { type: 'boolean' }, proof: evidenceItem },
};
const evidenceArr: JsonSchema = { type: 'array', items: evidenceItem };
const acArr: JsonSchema = {
  type: 'array',
  items: {
    oneOf: [
      stringField,
      {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { id: stringField, text: stringField, test: stringField, done: { type: 'boolean' } },
      },
    ],
  },
};
const sectionsField: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    goal: stringField,
    boundary: stringField,
    precision: stringField,
    contract: stringField,
    mechanism: stringField,
    validation: stringField,
    drift: stringField,
  },
};
const taskScalarProps: SchemaProperties = Object.fromEntries(
  ['parent', 'title', 'status', 'kind', 'area', 'vertical', 'slice', 'release', 'horizon', 'maturity', 'priority', 'lane', 'seam']
    .map((key) => [key, stringField]),
);
const TASK_NOTE_GUIDANCE = 'Short progress note for the task row (empty string clears the note).';

const taskTool = (
  name: string,
  description: string,
  [readOnlyHint, destructiveHint, idempotentHint]: [boolean, boolean, boolean],
  required: string[],
  properties: SchemaProperties,
): RawToolDefinition => ({
  name,
  description,
  annotations: { readOnlyHint, destructiveHint, idempotentHint },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    ...(required.length ? { required } : {}),
    properties: { project: stringField, preset: stringField, worktreePath: stringField, ...properties },
  },
});

const docsTool = (
  name: string,
  description: string,
  [readOnlyHint, destructiveHint, idempotentHint]: [boolean, boolean, boolean],
  required: string[],
  properties: SchemaProperties,
): RawToolDefinition => ({
  name,
  description,
  annotations: { readOnlyHint, destructiveHint, idempotentHint },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    ...(required.length ? { required } : {}),
    properties: { project: stringField, preset: stringField, ...properties },
  },
});

export const RAW_TOOL_DEFINITIONS: readonly RawToolDefinition[] = [
  {
    name: 'list_projects',
    description: 'List configured Waveboard projects, presets, and live HTTP board status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_board_summary',
    description: 'Get compact milestone overview: counts, Critical Path spine, checkpoints/stages, worktrees, and stage audit.',
    inputSchema: {
      type: 'object',
      properties: {
        ...readSelection(),
        project: { type: 'string', description: 'Project name or config slug (defaults to first configured project).' },
        preset: { type: 'string', description: 'Optional preset id.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_tasks',
    description: 'Query and filter tasks by stage, lane, wave, status, readiness, critical path, merge state, or keyword.',
    inputSchema: {
      type: 'object',
      properties: {
        ...readSelection(),
        project: stringField,
        preset: stringField,
        stage: { type: 'string', description: 'Stage code or id.' },
        lane: { type: 'string', description: 'Lane id, code, or name.' },
        vertical: stringField,
        slice: stringField,
        horizon: stringField,
        area: stringField,
        kind: stringField,
        seam: stringField,
        readiness: { type: 'string', enum: ['ready', 'needs-pass', 'blocked'], description: 'Filter open tasks by readiness verdict.' },
        wave: { type: 'integer', description: 'Dynamic open-DAG wave depth (1 = Ready now, 2 = Next up, 3+ = later).' },
        status: { type: 'string', enum: ['open', 'done', 'all'], default: 'open' },
        ready_only: { type: 'boolean', description: 'Only Ready now (Wave 1) tasks with no open blockers.' },
        critical_path_only: { type: 'boolean' },
        merge_state: { type: 'string', enum: ['merged_awaiting_close', 'merged_partial', 'done'] },
        search: stringField,
        limit: { type: 'integer', default: 40 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'trace_dependencies',
    description: 'Read open blockers, direct dependents, and the pickup path for a task, plus completion previews.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        project: stringField,
        preset: stringField,
        taskId: { type: 'string', description: 'Starting task ID.' },
        selectedTaskId: { type: 'string', description: 'Optional blocker selected in the graph. Defaults to taskId.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'recommend_next',
    description: 'Recommend Ready now (Wave 1) tasks within the selected scope, active stage first, with at most one task per shared seam.',
    inputSchema: {
      type: 'object',
      properties: {
        project: stringField,
        preset: stringField,
        slots: { type: 'integer', minimum: 1, maximum: 12, default: 3 },
        stage: { type: 'string', description: 'Select a stage by code or ID.' },
        release: { type: 'string', description: 'Select a release.' },
        horizon: { type: 'string', description: 'Select a horizon.' },
        exclude_seams: { type: 'array', items: stringField, description: 'Seams already occupied by active writers.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'audit_graph',
    description: 'Audit DAG health: dependency cycles, backwards stage dependencies, unassigned open tickets, and active seam collisions.',
    inputSchema: {
      type: 'object',
      properties: { project: stringField, preset: stringField },
      additionalProperties: false,
    },
  },
  {
    name: 'refresh_board',
    description: 'Refresh git refs, recompute the task DAG, and notify the live Waveboard UI over SSE if running.',
    inputSchema: {
      type: 'object',
      properties: { project: stringField, preset: stringField },
      additionalProperties: false,
    },
  },
  {
    name: 'export_board_markdown',
    description: 'Export the open execution plan as clean Markdown grouped by stage or dynamic open-DAG wave.',
    inputSchema: {
      type: 'object',
      properties: {
        project: stringField,
        preset: stringField,
        group_by: { type: 'string', enum: ['stage', 'wave'], default: 'stage' },
      },
      additionalProperties: false,
    },
  },
  taskTool(
    'create_task',
    'Create a Waveboard-native task (.waveboard/tasks/<ID>.md) with graph-guarded validation. Set apply: false to preview ID and wave placement without writing.',
    [false, false, false],
    ['title'],
    {
      apply: { type: 'boolean', default: true },
      id: { ...stringField, description: 'Requires tickets.allowManualIds in waveboard.json. Omit to allocate the next ID.' },
      ...taskScalarProps,
      deps: depArr,
      docs: strArr,
      evidence: evidenceArr,
      ac: acArr,
      sections: sectionsField,
      labels: strArr,
      aliases: strArr,
    },
  ),
  taskTool(
    'update_task',
    'Patch a Waveboard-native task with optimistic expectedRevision locking, graph guards, and AC freeze protection.',
    [false, false, true],
    ['taskId'],
    {
      taskId: stringField,
      apply: { type: 'boolean', default: true },
      expectedRevision: stringField,
      allowScopeChange: { type: 'boolean' },
      ...taskScalarProps,
      deps: depArr,
      addDeps: depArr,
      removeDeps: depArr,
      docs: strArr,
      addDocs: strArr,
      removeDocs: strArr,
      labels: strArr,
      addLabels: strArr,
      removeLabels: strArr,
      aliases: strArr,
      addAliases: strArr,
      removeAliases: strArr,
      evidence: evidenceArr,
      addEvidence: evidenceArr,
      removeEvidence: evidenceArr,
      ac: acArr,
      addAc: acArr,
      removeAc: strArr,
      sections: sectionsField,
    },
  ),
  taskTool(
    'relink_deps',
    'Batch add, remove, or retype (contract/requires/verifies/soft) dependency edges with cycle and stage guards. Defaults to dry-run (apply: false).',
    [false, false, true],
    ['changes'],
    {
      apply: { type: 'boolean', default: false },
      changes: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['taskId'],
          properties: { taskId: stringField, expectedRevision: stringField, add: depArr, remove: depArr, set: depArr },
        },
      },
    },
  ),
  taskTool(
    'split_task',
    'Split a task into foundational + sibling slices, optionally wiring intra-split deps and rewiring downstream dependents. Defaults to dry-run (apply: false).',
    [false, false, false],
    ['taskId', 'slices'],
    {
      taskId: stringField,
      expectedRevision: stringField,
      apply: { type: 'boolean', default: false },
      chain: { type: 'boolean', default: true },
      slices: {
        type: 'array',
        minItems: 2,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['title'],
          properties: {
            ...taskScalarProps,
            goal: stringField,
            sections: sectionsField,
            deps: depArr,
            docs: strArr,
            ac: acArr,
            dependsOnSlices: { type: 'array', items: { type: 'integer', minimum: 0 } },
          },
        },
      },
      rewireDependents: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['taskId', 'targetSliceIndexes'],
          properties: {
            taskId: stringField,
            expectedRevision: stringField,
            targetSliceIndexes: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 0 } },
          },
        },
      },
    },
  ),
  taskTool(
    'toggle_check',
    'Mark or unmark one or more task AC-### items and optionally attach typed evidence proof pointers.',
    [false, false, true],
    ['taskId'],
    {
      taskId: stringField,
      acId: stringField,
      done: { type: 'boolean' },
      proof: evidenceItem,
      checks: { type: 'array', minItems: 1, items: acCheckItem },
      expectedRevision: stringField,
    },
  ),
  {
    name: 'set_task_note',
    description: 'Save a progress note on a task. An empty note clears it.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'note'],
      properties: {
        project: stringField,
        taskId: stringField,
        note: { type: 'string', description: TASK_NOTE_GUIDANCE },
        append: { type: 'boolean', default: false, description: 'Append to the existing note instead of replacing it.' },
      },
      additionalProperties: false,
    },
  },
  docsTool(
    'scaffold_docs',
    'Scaffold waveboard.json, area charters, verticals, glossary, and traceability index. Defaults to dry-run (apply: false).',
    [false, false, true],
    ['areas', 'verticals'],
    {
      areas: strArr,
      verticals: strArr,
      internal: strArr,
      force: { type: 'boolean', default: false },
      apply: { type: 'boolean', default: false },
      emitGraph: { type: 'boolean', default: false },
    },
  ),
  docsTool(
    'create_doc',
    'Create a Waveboard doc (charter, contract, spec, slice, journey, vertical, adr, guide) with automatic parent back-linking. Set apply: false to preview.',
    [false, false, false],
    ['kind'],
    {
      worktreePath: stringField,
      kind: { type: 'string', enum: ['charter', 'contract', 'spec', 'slice', 'journey', 'vertical', 'adr', 'guide'] },
      id: stringField,
      title: stringField,
      area: stringField,
      vertical: stringField,
      journey: stringField,
      slice: stringField,
      source: stringField,
      apply: { type: 'boolean', default: true },
    },
  ),
  docsTool(
    'check_docs',
    'Audit docs traceability rules, broken references, and derived Vertical -> Journey -> Slice status ladder.',
    [true, false, true],
    [],
    { worktreePath: stringField },
  ),
  docsTool(
    'sync_docs',
    'Regenerate docs/traceability.md and .waveboard/graph.json from docs and tasks. Defaults to dry-run (apply: false).',
    [false, false, true],
    [],
    {
      worktreePath: stringField,
      apply: { type: 'boolean', default: false },
      emitGraph: { type: 'boolean', default: true },
    },
  ),
];

const READ_ANN: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const IDEMP_WRITE_ANN: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
const WRITE_ANN: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };

const DEFAULT_ANNOTATIONS: Record<string, ToolAnnotations> = Object.fromEntries([
  ...['list_projects', 'get_board_summary', 'list_tasks', 'trace_dependencies', 'recommend_next', 'audit_graph', 'export_board_markdown']
    .map((name) => [name, READ_ANN]),
  ...['refresh_board', 'set_task_note'].map((name) => [name, IDEMP_WRITE_ANN]),
]);

export const TOOL_DEFINITIONS: ToolDefinition[] = RAW_TOOL_DEFINITIONS.map((tool) => {
  const baseAnn = tool.annotations?.readOnlyHint === true ? READ_ANN : (DEFAULT_ANNOTATIONS[tool.name] || WRITE_ANN);
  return {
    ...tool,
    annotations: { ...baseAnn, ...(tool.annotations || {}) },
    inputSchema: {
      ...tool.inputSchema,
      properties: { ...(tool.inputSchema.properties || {}), format: FORMAT_PROP },
    },
  };
});

const WORKER_TOOLS = new Set([
  'list_projects',
  'get_board_summary',
  'list_tasks',
  'recommend_next',
  'trace_dependencies',
  'toggle_check',
  'set_task_note',
  'refresh_board',
]);

const PLANNER_TOOLS = new Set([
  'list_projects',
  'get_board_summary',
  'list_tasks',
  'recommend_next',
  'trace_dependencies',
  'audit_graph',
  'create_task',
  'update_task',
  'relink_deps',
  'split_task',
  'check_docs',
  'sync_docs',
]);

export function toolsForProfile(profile: McpProfile = 'full'): ToolDefinition[] {
  if (profile === 'full') return TOOL_DEFINITIONS;
  if (profile === 'planner') return TOOL_DEFINITIONS.filter((tool) => PLANNER_TOOLS.has(tool.name));
  return TOOL_DEFINITIONS.filter((tool) => WORKER_TOOLS.has(tool.name));
}
