import path from 'node:path';
import { readJsonPlan } from './readers.mjs';
import { createTaskSource, type TaskSourcePreset, type TaskSourceConfig } from '../app/task-source.mjs';

export function createJsonSource(preset: TaskSourcePreset = {}, config: TaskSourceConfig = {}) {
  const src = preset.source || {};

  return createTaskSource({
    type: 'json',
    capabilities: { read: true, write: false, gitRef: false, closeInRepo: false, docs: false },
    listTasks(opts = {}) {
      return readJsonPlan(src.file as string, {
        tasksSubdir: src.tasksSubdir,
        worktreePrefix: config.worktreePrefix,
        verifyCmd: preset.verifyCmd || config.verifyCmd,
        ...opts,
      });
    },
    watchTargets() {
      return src.file ? { paths: [path.dirname(src.file)], recursive: [] } : { paths: [], recursive: [] };
    },
  });
}
