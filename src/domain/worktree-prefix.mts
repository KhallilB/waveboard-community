// Neutral default; `.claude/worktrees` stays recognised for existing checkouts.
export const DEFAULT_WORKTREE_PREFIX = '.waveboard/worktrees';
export const KNOWN_WORKTREE_PREFIXES: readonly string[] = Object.freeze([DEFAULT_WORKTREE_PREFIX, '.claude/worktrees']);

export interface TaskWorktreeSpec {
  slug: string;
  relPath: string;
  branch: string;
  cmd: string;
}

/** Builds a deterministic worktree slug, branch name, and creation command for a task. */
export function makeTaskWorktreeSpec(
  taskId: unknown,
  title: unknown,
  worktreePrefix = DEFAULT_WORKTREE_PREFIX,
): TaskWorktreeSpec {
  const words = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .slice(0, 3)
    .join('-');
  const slug = `${String(taskId || '').toLowerCase()}-${words}`.slice(0, 56).replace(/-+$/, '');
  const relPath = `${worktreePrefix}/${slug}`;
  const branch = `worktree/${slug}`;
  return {
    slug,
    relPath,
    branch,
    cmd: `git fetch origin main && git worktree add --no-track -b ${branch} ${relPath} origin/main`,
  };
}
