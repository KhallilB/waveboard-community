import type { BoardConfig, BoardSnapshot, createBoardService } from '../board/board.js';
import type { loadProjectConfigs, ProjectConfig } from '../board/projects.js';
import type { AcceptanceCheckChange, TaskServiceConfig } from '../tasks/service.js';
import type { AcceptanceCriterion, DependencyInput, TaskEvidence, TaskSections } from '../tasks/task.js';
import type { McpProfile } from './definitions.js';

export type { McpProfile };

export type BoardService = ReturnType<typeof createBoardService>;
export type TaskService = BoardService['taskService'];
export type DocsService = ReturnType<BoardService['getDocsService']>;
export type DocsAudit = ReturnType<DocsService['auditDocs']>;
export type Via = 'http' | 'local';
export type Snapshot = BoardSnapshot & { projectSlug?: string };
export type SnapshotTask = Snapshot['tasks'][number];
export type HttpError = {
  error?: string;
  code?: string;
  fix?: string;
  currentRevision?: string;
  recommendations?: { id: string }[];
};
export type BoardHealth = { status?: string; project?: string; projectSlug?: string; presets?: string[] };

export type McpProjectConfig = ProjectConfig & BoardConfig & TaskServiceConfig & {
  manifest?: NonNullable<TaskServiceConfig['manifest']> & { project?: string };
};

export type McpProject = ReturnType<typeof loadProjectConfigs>[number] & { config: McpProjectConfig };

export interface McpOptions {
  configsDir?: string;
  repoDir?: string;
  notesDir?: string;
  httpBaseUrl?: string;
  httpTimeoutMs?: number;
  httpRefreshTimeoutMs?: number;
  profile?: McpProfile;
  observers?: Parameters<typeof createBoardService>[1];
}

export interface ToolArguments {
  format?: 'json' | 'compact';
  view?: 'minimal' | 'standard';
  sinceRevision?: string;
  project?: string;
  preset?: string;
  taskId?: string;
  selectedTaskId?: string;
  stage?: string;
  release?: string;
  lane?: string;
  vertical?: string;
  slice?: string;
  horizon?: string;
  area?: string;
  kind?: string;
  seam?: string;
  readiness?: string;
  wave?: number;
  status?: string;
  ready_only?: boolean;
  critical_path_only?: boolean;
  merge_state?: string;
  search?: string;
  limit?: number;
  slots?: number;
  exclude_seams?: string[];
  note?: string;
  append?: boolean;
  group_by?: 'stage' | 'wave' | string;
  apply?: boolean;
  worktreePath?: string;
  expectedRevision?: string;
  allowScopeChange?: boolean;
  id?: string;
  parent?: string;
  title?: string;
  maturity?: string;
  priority?: string;
  deps?: DependencyInput[];
  addDeps?: DependencyInput[];
  removeDeps?: DependencyInput[];
  docs?: string[];
  addDocs?: string[];
  removeDocs?: string[];
  labels?: string[];
  addLabels?: string[];
  removeLabels?: string[];
  aliases?: string[];
  addAliases?: string[];
  removeAliases?: string[];
  evidence?: TaskEvidence[];
  addEvidence?: TaskEvidence[];
  removeEvidence?: TaskEvidence[];
  ac?: (string | Partial<AcceptanceCriterion> & { text: string })[];
  addAc?: (string | Partial<AcceptanceCriterion> & { text: string })[];
  removeAc?: string[];
  sections?: Partial<TaskSections>;
  changes?: Parameters<TaskService['relinkDeps']>[0];
  slices?: NonNullable<Parameters<TaskService['splitTask']>[1]>['slices'];
  rewireDependents?: NonNullable<Parameters<TaskService['splitTask']>[1]>['rewireDependents'];
  chain?: boolean;
  acId?: string;
  done?: boolean;
  proof?: TaskEvidence;
  checks?: AcceptanceCheckChange[];
  areas?: string[];
  verticals?: string[];
  internal?: string[];
  force?: boolean;
  emitGraph?: boolean;
  journey?: string;
  source?: string;
}
