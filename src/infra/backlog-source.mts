import path from 'node:path';
import { readBacklogDir, readBacklogGitRef } from './readers.mjs';
import {
  UNSUPPORTED_MUTATION,
  createTaskSource,
  resolveFetchSpec,
  type TaskSourcePreset,
  type TaskSourceConfig,
  type TaskSourceDependencies,
} from '../app/task-source.mjs';

export { resolveFetchSpec };

export function createBacklogSource(preset: TaskSourcePreset = {}, config: TaskSourceConfig = {}, deps: TaskSourceDependencies = {}) {
  const src = preset.source || {};
  const isGitRef = src.type === 'git-ref';
  const type = isGitRef ? 'git-ref' : 'backlog';
  const closeFn = deps.closeTasksInRepo;

  return createTaskSource({
    type,
    capabilities: { read: true, write: false, gitRef: isGitRef, closeInRepo: Boolean(closeFn), docs: false },
    listTasks(opts = {}) {
      const readOpts = {
        tasksSubdir: src.tasksSubdir,
        worktreePrefix: config.worktreePrefix,
        verifyCmd: preset.verifyCmd || config.verifyCmd,
        ...opts,
      };
      if (isGitRef) return readBacklogGitRef(src.repo as string, src.ref || 'main', readOpts);
      return readBacklogDir((src.root || src.repo) as string, readOpts);
    },
    watchTargets() {
      const root = src.root || src.repo;
      if (!root) return { paths: [], recursive: [] };
      const spec = resolveFetchSpec(preset);
      const tasksDir = path.join(root, src.tasksSubdir || 'backlog/tasks');
      const headsDir = path.join(root, '.git', 'refs', 'heads');
      const remoteDir = path.join(root, '.git', 'refs', 'remotes', spec?.remote || 'origin');
      const packedRefs = path.join(root, '.git', 'packed-refs');
      const wtDir = path.join(root, '.git', 'worktrees');
      return {
        paths: [tasksDir, headsDir, remoteDir, packedRefs, wtDir],
        recursive: [headsDir, remoteDir, wtDir],
      };
    },
    closeTasks(targets, opts = {}) {
      const spec = resolveFetchSpec(preset) || { remote: 'origin', branch: 'main' };
      const gitRepo = opts.repoDir || preset.gitRepo || src.repo || src.root || config.repo;
      const closeOptions = {
        remote: opts.remote || spec.remote,
        branch: opts.branch || spec.branch,
        postCloseCommands: opts.postCloseCommands ?? preset.postCloseCommands ?? config.postCloseCommands ?? [],
        sign: opts.sign ?? (config.signCloseCommit !== false),
        push: opts.push !== false,
        onProgress: opts.onProgress || null,
      };
      if (!closeFn) throw UNSUPPORTED_MUTATION('closeTasks', type);
      return closeFn(gitRepo, targets, closeOptions);
    },
  });
}
