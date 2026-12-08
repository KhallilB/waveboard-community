import { createBacklogSource } from '../infra/backlog-source.mjs';
import { createJsonSource } from '../infra/json-source.mjs';
import { createWaveboardSource } from '../tasks/store.js';
import type { fetchGitRef } from '../infra/git-observer.mjs';
import type { summarizeDocsAudit } from '../docs/service.js';
import type { GraphTask } from '../tasks/graph.js';

export function UNSUPPORTED_MUTATION(action?: string, sourceType = 'source') {
  const verb = action ? `Action "${action}"` : 'Mutation';
  const hint = sourceType === 'backlog'
    ? ' Run "waveboard migrate backlog --dry-run" to migrate to .waveboard/tasks/ or switch the preset to source.type="waveboard".'
    : '';
  return Object.assign(new Error(`${verb} is not supported by "${sourceType}" task source.${hint}`), {
    status: 405,
    code: 'UNSUPPORTED_MUTATION',
  });
}
UNSUPPORTED_MUTATION.status = 405;
UNSUPPORTED_MUTATION.code = 'UNSUPPORTED_MUTATION';

const NORMALIZED = Symbol('TaskSource');

export type TaskSourceTask = GraphTask & { area?: string; horizon?: string; vertical?: string; guide?: { f?: string; wt?: string } };
export type TaskSourceOptions = { worktreePath?: string; [key: string]: unknown };

export interface ResolvedSourceLocation {
  type: string;
  repo: string | undefined;
  ref: string | undefined;
  file: string | undefined;
}

export function resolveFetchSpec(preset: TaskSourcePreset | null | undefined) {
  const src = preset?.source || {};
  if (src.fetchRemote === false) return null;
  if (src.fetchRemote) return { remote: src.fetchRemote, branch: src.fetchBranch || 'main' };
  const ref = typeof src.ref === 'string' ? src.ref.trim() : '';
  if ((src.type === 'git-ref' || src.type === 'waveboard') && ref.includes('/')) {
    const [remote, ...rest] = ref.split('/');
    const branch = rest.join('/');
    if (remote && branch) return { remote, branch };
  }
  return null;
}

export function resolveSourceLocation(
  preset: TaskSourcePreset | null | undefined,
  config: TaskSourceConfig = {},
): ResolvedSourceLocation {
  const src = preset?.source || {};
  const rawType = src.type || 'backlog';
  const type = rawType === 'dir' ? 'backlog' : rawType;
  if (type === 'json') return { type, repo: undefined, ref: undefined, file: src.file };
  const repo = (type === 'backlog' ? src.root || src.repo : src.repo || src.root) || preset?.gitRepo || config.repo;
  const ref = type === 'git-ref'
    ? (src.ref?.trim() || 'main')
    : type === 'waveboard'
      ? (src.ref?.trim() || undefined)
      : undefined;
  return { type, repo, ref, file: undefined };
}

export type TaskSourcePreset = {
  id?: string;
  name?: string;
  source?: {
    type?: string;
    repo?: string;
    root?: string;
    file?: string;
    ref?: string;
    fetchRemote?: string | false;
    fetchBranch?: string;
    tasksSubdir?: string;
  };
  verifyCmd?: string;
  gitRepo?: string;
  postCloseCommands?: string[];
  allowedPostCloseCommands?: string[];
};

export type TaskSourceConfig = {
  repo?: string;
  worktreePrefix?: string;
  verifyCmd?: string;
  postCloseCommands?: string[];
  allowedPostCloseCommands?: string[];
  signCloseCommit?: boolean;
};

export type CloseTaskTarget = { id: string; file?: string; closingPrs?: readonly { number?: number }[]; closeVia?: 'children' };
export type CloseOperationStep = { step: string; label: string; detail: string; status: string; startedAt: number; durationMs: number };
export type CloseSourceOptions = {
  remote?: string;
  branch?: string;
  postCloseCommands?: readonly string[];
  allowedPostCloseCommands?: readonly string[];
  sign?: boolean;
  push?: boolean;
  onProgress?: ((current: CloseOperationStep, steps: readonly CloseOperationStep[]) => void) | null;
  repoDir?: string;
  fetch?: boolean;
  now?: string;
  expectedBase?: string;
};
export type CloseSourceResult =
  | {
      ok: true;
      status: number;
      closedIds: string[];
      commitSha: string;
      pushed: boolean;
      message: string;
      steps: CloseOperationStep[];
      docAudit?: ReturnType<typeof summarizeDocsAudit>;
    }
  | {
      ok: false;
      status: number;
      error: string;
      steps: CloseOperationStep[];
      docAudit?: ReturnType<typeof summarizeDocsAudit>;
    };
type CloseTargets = readonly CloseTaskTarget[];
type CloseTasksFn = (repoDir: string | undefined, targets?: CloseTargets, opts?: CloseSourceOptions) => Promise<CloseSourceResult>;

type Capabilities = Record<'read' | 'write' | 'gitRef' | 'closeInRepo' | 'docs', boolean>;
type WatchTargets = { paths: string[]; recursive: string[] };
type MaybePromise<Value> = Value | PromiseLike<Value>;
type TaskSourceAdapter = {
  [NORMALIZED]?: never;
  type?: string;
  capabilities?: Partial<Capabilities>;
  listTasks(options?: TaskSourceOptions): MaybePromise<TaskSourceTask[]>;
  getTask?(id: string, options?: TaskSourceOptions): MaybePromise<TaskSourceTask | null>;
  watchTargets?(): Partial<WatchTargets> | null;
  closeTasks?(targets: CloseTargets, options?: CloseSourceOptions): Promise<CloseSourceResult>;
  createTask?(input: unknown, options?: TaskSourceOptions): unknown;
  updateTask?(id: string, patch: unknown, options?: TaskSourceOptions): unknown;
  toggleAc?(id: string, ac: string, done: boolean, proof?: unknown, options?: TaskSourceOptions): unknown;
};

export type TaskSource = {
  [NORMALIZED]: true;
  type: string;
  capabilities: Readonly<Capabilities>;
  watchTargets(): WatchTargets;
} & Required<Pick<TaskSourceAdapter, 'listTasks' | 'getTask' | 'closeTasks' | 'createTask' | 'updateTask' | 'toggleAc'>>;

export type TaskSourceDependencies = { closeTasksInRepo?: CloseTasksFn; fetchGitRef?: typeof fetchGitRef; [key: string]: unknown };

type TaskSourceFactory = (preset: TaskSourcePreset, config: TaskSourceConfig, deps: TaskSourceDependencies) => TaskSourceAdapter | TaskSource;

export function createTaskSource(adapter: TaskSourceAdapter | TaskSource): TaskSource {
  if (!adapter || typeof adapter !== 'object' || typeof adapter.listTasks !== 'function') {
    throw Object.assign(new Error('TaskSource adapter must provide listTasks()'), { status: 500, code: 'INVALID_TASK_SOURCE' });
  }
  if (adapter[NORMALIZED]) return adapter;

  const type = String(adapter.type || 'backlog');
  const caps = adapter.capabilities || {};
  const capabilities = Object.freeze({
    read: caps.read !== false,
    write: !!caps.write,
    gitRef: !!caps.gitRef,
    closeInRepo: !!caps.closeInRepo,
    docs: !!caps.docs,
  });

  const listTasks = (opts: TaskSourceOptions = {}) => adapter.listTasks(opts);
  const getTask = typeof adapter.getTask === 'function'
    ? (id: string, opts: TaskSourceOptions = {}) => adapter.getTask!(id, opts)
    : (id: string, opts: TaskSourceOptions = {}) => {
        const res = listTasks(opts);
        return res && 'then' in res && typeof res.then === 'function'
          ? res.then((tasks) => tasks.find((t) => t.id === id) || null)
          : (res as TaskSourceTask[]).find((t) => t.id === id) || null;
      };
  const watchTargets = typeof adapter.watchTargets === 'function'
    ? () => {
        const res = adapter.watchTargets!() || {};
        return {
          paths: Array.isArray(res.paths) ? res.paths.filter(Boolean) : [],
          recursive: Array.isArray(res.recursive) ? res.recursive.filter(Boolean) : [],
        };
      }
    : () => ({ paths: [], recursive: [] });
  const unsupported = (action: string) => () => { throw UNSUPPORTED_MUTATION(action, type); };

  return {
    [NORMALIZED]: true,
    type,
    capabilities,
    listTasks,
    getTask,
    watchTargets,
    closeTasks: typeof adapter.closeTasks === 'function' ? (t, o = {}) => adapter.closeTasks!(t, o) : unsupported('closeTasks'),
    createTask: typeof adapter.createTask === 'function' ? (i, o = {}) => adapter.createTask!(i, o) : unsupported('createTask'),
    updateTask: typeof adapter.updateTask === 'function' ? (id, p, o = {}) => adapter.updateTask!(id, p, o) : unsupported('updateTask'),
    toggleAc: typeof adapter.toggleAc === 'function' ? (id, ac, d, pr, o = {}) => adapter.toggleAc!(id, ac, d, pr, o) : unsupported('toggleAc'),
  };
}

const registry = new Map<string, TaskSourceFactory>([
  ['backlog', createBacklogSource],
  ['dir', createBacklogSource],
  ['git-ref', createBacklogSource],
  ['json', createJsonSource],
  ['waveboard', createWaveboardSource],
]);

export function registerTaskSource(type: string, factory: TaskSourceFactory) {
  if (typeof type !== 'string' || !type.trim() || typeof factory !== 'function') {
    throw new TypeError('registerTaskSource requires a non-empty type and factory function');
  }
  registry.set(type.trim(), factory);
}

export function resolveTaskSource(preset: TaskSourcePreset = {}, config: TaskSourceConfig = {}, deps: TaskSourceDependencies = {}) {
  const type = preset?.source?.type || 'backlog';
  const factory = registry.get(type);
  if (!factory) {
    throw Object.assign(new Error(`Unsupported task source type "${type}"`), { status: 400, code: 'UNKNOWN_TASK_SOURCE' });
  }
  return createTaskSource(factory(preset, config, deps));
}
