// Read-only Git, worktree, and GitHub PR observer with scrubbed execution environment.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isSafeGitBranch, isSafeGitRef, isSafeGitRemote } from '../domain/git-args.js';
import { matchPrTicketLinks, matchTicketIdsInText, matchWorktreeToTasks } from '../tasks/graph.js';

type WorktreeEntry = { path: string; branch?: string; head?: string };
type TicketTargets = NonNullable<Parameters<typeof matchPrTicketLinks>[1]>;
type CheckState = { status?: string; conclusion?: string; state?: string };
type CommandFailure = { stderr?: string | Buffer; stdout?: string | Buffer; message?: string; code?: number | string };

export type GitRunOptions = {
  timeoutMs?: number;
  maxBuffer?: number;
  extraEnv?: Record<string, string | undefined>;
};

export type GitRunResult =
  | { ok: true; stdout: string; stderr: string }
  | { ok: false; error: string; stderr: string; exitCode: number | null };

export type PullRequestStatus = {
  baseRefName?: string;
  headRefOid?: string;
  mergeStateStatus?: string;
  mergeable?: string;
  statusCheckRollup?: CheckState[];
  unresolvedReviewThreads?: number;
  asOf?: string;
};

export type PullRequestObservation = PullRequestStatus & {
  number: number;
  title?: string;
  url?: string;
  branch?: string;
  fromHeader: boolean;
  related: boolean;
  closes: boolean;
  noClose: boolean;
  isDraft?: boolean;
  reviewDecision?: string;
  mergedAt?: string;
};

export type LinkedWorktreeObservation = {
  path: string;
  branch: string;
  head: string;
  dirtyCount: number;
  aheadCount: number;
  matchSource: string;
  touchedTaskPaths?: string[];
  unmergedSubjects?: string[];
  taskIds?: string[];
  advisoryTaskIds?: string[];
};

export type LandedCommitObservation = {
  sha: string;
  shortSha: string;
  subject: string;
  committedAt: string;
  closes: true;
};

type LandedCommitRaw = {
  sha: string;
  shortSha: string;
  subject: string;
  committedAt: string;
  taskIds: string[];
};

type GhPullRequest = NonNullable<Parameters<typeof matchPrTicketLinks>[0]> & {
  number: number;
  url?: string;
  isDraft?: boolean;
  reviewDecision?: string;
  mergedAt?: string;
} & PullRequestStatus;

type ThreadPage = {
  nodes: { isResolved: boolean }[];
  pageInfo: { hasNextPage: boolean; endCursor?: string };
};

type ReviewQuery = {
  data?: { repository?: Partial<Record<`pr${number}`, { reviewThreads: ThreadPage }>> };
  errors?: readonly unknown[];
};

const execFileAsync = promisify(execFile);
const GIT_OBJECT_ID = /^(?:[\da-f]{40}|[\da-f]{64})$/;
const SECRET_PATTERNS = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
];

const EXEC_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  CI: '1',
  GIT_TERMINAL_PROMPT: '0',
  // Stops `git status` rewriting the watched worktree index, which re-triggered board rebuilds.
  GIT_OPTIONAL_LOCKS: '0',
  PATH: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:${process.env.HOME || ''}/.local/share/mise/shims:${process.env.HOME || ''}/.local/bin:${process.env.PATH || ''}`,
};

function redactErrorText(raw: string): string {
  let out = raw;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (_match, prefix?: string) => (typeof prefix === 'string' ? `${prefix}[REDACTED]` : '[REDACTED]'));
  }
  return out;
}

async function safeExec(cmd: string, args: string[], cwd: string, timeout = 8000): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(cmd, args, { cwd, timeout, env: EXEC_ENV, maxBuffer: 5 * 1024 * 1024 });
    return stdout;
  } catch {
    return null;
  }
}

function readGitHub(args: string[], repo: string): Promise<string | null> {
  return safeExec('gh', args, repo, 10000);
}

function parseGitHubJson<T>(out: string | null): T | null {
  try {
    return out ? (JSON.parse(out) as T) : null;
  } catch {
    return null;
  }
}

/** Runs git with scrubbed GIT_* env, disabled fsmonitor/hooks, bounded timeout, and redacted errors. */
export async function runGit(cwd: string, args: readonly string[], opts: GitRunOptions = {}): Promise<GitRunResult> {
  const base = Object.fromEntries(Object.entries(EXEC_ENV).filter(([k]) => !k.startsWith('GIT_')));
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...opts.extraEnv };
  try {
    const { stdout, stderr } = await execFileAsync(
      'git',
      ['-C', cwd, '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd, timeout: opts.timeoutMs ?? 10000, maxBuffer: opts.maxBuffer ?? 5 * 1024 * 1024, env },
    );
    return { ok: true, stdout, stderr };
  } catch (err) {
    const failure = err as CommandFailure | null;
    const stderr = redactErrorText(String(failure?.stderr || '')).trim();
    const fallback = redactErrorText(String(failure?.message || 'git command failed')).trim().split(/\r?\n/)[0];
    return {
      ok: false,
      error: (stderr.split(/\r?\n/).find(Boolean) || fallback || 'git command failed').slice(0, 360),
      stderr,
      exitCode: typeof failure?.code === 'number' ? failure.code : null,
    };
  }
}

/** Fetches remote/branch with an explicit refspec so tracking refs update regardless of fetch config. */
export async function fetchGitRef(repoDir: string | undefined, remote = 'origin', branch = 'main') {
  if (!repoDir || !fs.existsSync(repoDir)) return { ok: false as const, error: 'Repository path missing' };
  if (!isSafeGitRemote(remote) || !isSafeGitBranch(branch)) {
    return { ok: false as const, error: 'Invalid git remote or branch' };
  }
  const safeRemote = remote.trim();
  const safeBranch = branch.trim();
  const refspec = `+refs/heads/${safeBranch}:refs/remotes/${safeRemote}/${safeBranch}`;
  try {
    await execFileAsync('git', ['-C', repoDir, 'fetch', '--quiet', '--no-tags', '--', safeRemote, refspec], {
      cwd: repoDir,
      timeout: 15000,
      env: EXEC_ENV,
      maxBuffer: 5 * 1024 * 1024,
    });
    return { ok: true as const };
  } catch (err) {
    const failure = err as CommandFailure | null;
    const detail = redactErrorText(String(failure?.stderr || failure?.message || 'git fetch failed')).trim().split(/\r?\n/)[0];
    return { ok: false as const, error: detail || 'git fetch failed' };
  }
}

export async function parseWorktreeList(repoDir: string): Promise<WorktreeEntry[]> {
  const res = await runGit(repoDir, ['worktree', 'list', '--porcelain'], { timeoutMs: 8000 });
  if (!res.ok || !res.stdout) return [];
  const entries: WorktreeEntry[] = [];
  let cur: Partial<WorktreeEntry> = {};
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (cur.path) entries.push({ ...cur, path: cur.path });
      cur = {};
      continue;
    }
    const idx = line.indexOf(' ');
    const key = idx === -1 ? line : line.slice(0, idx);
    const val = idx === -1 ? '' : line.slice(idx + 1).trim();
    if (key === 'worktree') cur.path = val;
    else if (key === 'branch') cur.branch = val.replace(/^refs\/heads\//, '');
    else if (key === 'HEAD') cur.head = val.slice(0, 8);
  }
  if (cur.path) entries.push({ ...cur, path: cur.path });
  return entries;
}

async function inspectWorktreeState(wtPath: string, baseRef = 'origin/main') {
  if (!wtPath || !fs.existsSync(wtPath)) {
    return { dirtyCount: 0, touchedTaskPaths: [] as string[], aheadCount: 0, unmergedSubjects: [] as string[] };
  }
  const safeBase = isSafeGitRef(baseRef) ? baseRef.trim() : null;
  const [statusOut, aheadOut] = await Promise.all([
    safeExec('git', ['-C', wtPath, 'status', '--porcelain'], wtPath, 4000),
    safeBase ? safeExec('git', ['-C', wtPath, 'rev-list', '--count', `${safeBase}..HEAD`, '--'], wtPath, 4000) : Promise.resolve(null),
  ]);
  const statusLines = (statusOut || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const touchedTaskPaths: string[] = [];
  for (const line of statusLines) {
    const rawPath = line.slice(3).trim().replace(/^"|"$/g, '');
    if (/(?:backlog|\.waveboard)\/tasks\//i.test(rawPath)) touchedTaskPaths.push(rawPath);
  }
  const aheadCount = aheadOut !== null && /^\d+$/.test(aheadOut.trim()) ? Number(aheadOut.trim()) : 0;
  let unmergedSubjects: string[] = [];
  if (aheadCount > 0 && safeBase) {
    const [logOut, committedTasksOut] = await Promise.all([
      safeExec('git', ['-C', wtPath, 'log', '-n', '10', '--format=%s', `${safeBase}..HEAD`, '--'], wtPath, 4000),
      safeExec('git', ['-C', wtPath, 'diff', '--name-only', `${safeBase}..HEAD`, '--', '.waveboard/tasks', 'backlog/tasks'], wtPath, 4000),
    ]);
    unmergedSubjects = (logOut || '').split(/\r?\n/).filter(Boolean);
    for (const p of (committedTasksOut || '').split(/\r?\n/).filter(Boolean)) {
      touchedTaskPaths.push(p);
    }
  }
  return { dirtyCount: statusLines.length, touchedTaskPaths, aheadCount, unmergedSubjects };
}

export async function observeWorktrees(repoDir: string | undefined, tasksOrIds: TicketTargets, baseRef = 'origin/main') {
  const byId: Record<string, LinkedWorktreeObservation[]> = {};
  if (!repoDir || !fs.existsSync(repoDir)) return { byId, raw: [] as WorktreeEntry[], linked: [] as LinkedWorktreeObservation[] };
  const entries = await parseWorktreeList(repoDir);
  if (!entries.length) return { byId, raw: [] as WorktreeEntry[], linked: [] as LinkedWorktreeObservation[] };

  const primaryPath = fs.realpathSync(repoDir);
  const tasks = (tasksOrIds || []).map((x) => (typeof x === 'string' ? { id: x, title: '', status: 'To Do' } : x));
  const effectiveBase = baseRef || 'origin/main';

  const linked: LinkedWorktreeObservation[] = [];
  await Promise.all(
    entries.map(async (wt) => {
      let resolved = wt.path;
      try {
        resolved = fs.realpathSync(wt.path);
      } catch {}
      if (resolved === primaryPath) return;

      const state = await inspectWorktreeState(wt.path, effectiveBase);
      const enriched = {
        path: wt.path,
        branch: wt.branch || 'detached',
        head: wt.head || '',
        ...state,
      };
      const match = matchWorktreeToTasks(enriched, tasks);
      linked.push({ ...enriched, ...match });

      const attach = (id: string, matchSource: string) => {
        byId[id] = byId[id] || [];
        byId[id].push({
          branch: enriched.branch,
          path: enriched.path,
          head: enriched.head,
          dirtyCount: enriched.dirtyCount,
          aheadCount: enriched.aheadCount,
          matchSource,
        });
      };
      for (const id of match.taskIds) attach(id, match.matchSource);
      for (const id of match.advisoryTaskIds || []) attach(id, 'files');
    }),
  );

  linked.sort((a, b) => a.path.localeCompare(b.path));
  return { byId, raw: entries, linked };
}

async function readUnresolvedReviewCounts(repo: string, numbers: number[], read: typeof readGitHub) {
  const counts = new Map<number, number>();
  let pending = new Map(numbers.map((number) => [number, { count: 0, cursor: '' }]));
  while (pending.size) {
    const fields = [...pending].map(([number, { cursor }]) => {
      const after = cursor ? `, after: ${JSON.stringify(cursor)}` : '';
      return `pr${number}: pullRequest(number: ${number}) {
        reviewThreads(first: 100${after}) { nodes { isResolved } pageInfo { hasNextPage endCursor } }
      }`;
    });
    const query = `query($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) { ${fields.join('\n')} }
    }`;
    const out = await read(['api', 'graphql', '-F', 'owner={owner}', '-F', 'repo={repo}', '-f', `query=${query}`], repo);
    const response = parseGitHubJson<ReviewQuery>(out);
    const repository = response?.errors?.length ? undefined : response?.data?.repository;
    const next = new Map<number, { count: number; cursor: string }>();
    for (const [number, previous] of pending) {
      const page = repository?.[`pr${number}`]?.reviewThreads;
      if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean' ||
          page.nodes.some((thread) => typeof thread?.isResolved !== 'boolean')) {
        continue;
      }
      const count = previous.count + page.nodes.filter((thread) => thread.isResolved === false).length;
      const { hasNextPage, endCursor } = page.pageInfo;
      if (!hasNextPage) counts.set(number, count);
      else if (endCursor && endCursor !== previous.cursor) next.set(number, { count, cursor: endCursor });
    }
    pending = next;
  }
  return counts;
}

export async function observeOpenPrs(repoDir: string | undefined, knownIds: TicketTargets, read = readGitHub) {
  const byId: Record<string, PullRequestObservation[]> = {};
  if (!repoDir || !fs.existsSync(repoDir)) return { byId, raw: [] as GhPullRequest[] };
  const fields = [
    'number', 'title', 'headRefName', 'url', 'isDraft', 'reviewDecision', 'body',
    'baseRefName', 'mergeStateStatus', 'statusCheckRollup', 'headRefOid', 'mergeable',
  ];
  const out = await read(['pr', 'list', '--state', 'open', '--limit', '1000', '--json', fields.join(',')], repoDir);
  const prs = parseGitHubJson<GhPullRequest[]>(out);
  if (!Array.isArray(prs)) return { byId, raw: [] as GhPullRequest[] };

  const asOf = new Date().toISOString();
  const linked = prs
    .filter((pr) => Number.isSafeInteger(pr.number) && pr.number > 0)
    .map((pr) => ({ pr, links: matchPrTicketLinks(pr, knownIds) }))
    .filter(({ links }) => links.length > 0);
  const reviewCounts = linked.length
    ? await readUnresolvedReviewCounts(repoDir, linked.map(({ pr }) => pr.number), read)
    : new Map<number, number>();
  for (const { pr, links } of linked) {
    const summary = {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      branch: pr.headRefName,
      isDraft: Boolean(pr.isDraft),
      reviewDecision: pr.reviewDecision || '',
      baseRefName: pr.baseRefName,
      mergeStateStatus: pr.mergeStateStatus,
      headRefOid: pr.headRefOid,
      mergeable: pr.mergeable,
      asOf,
      unresolvedReviewThreads: reviewCounts.get(pr.number),
      statusCheckRollup: pr.statusCheckRollup?.map(({ status, conclusion, state }) => ({
        ...(status === undefined ? {} : { status }),
        ...(conclusion === undefined ? {} : { conclusion }),
        ...(state === undefined ? {} : { state }),
      })),
    };
    for (const link of links) {
      (byId[link.taskId] ??= []).push({
        ...summary,
        fromHeader: Boolean(link.fromHeader),
        related: Boolean(link.related),
        closes: link.closes,
        noClose: link.noClose,
      });
    }
  }
  return { byId, raw: prs, asOf };
}

export async function observeMergedPrs(repoDir: string | undefined, knownIds: TicketTargets, limit = 40, read = readGitHub) {
  const byId: Record<string, PullRequestObservation[]> = {};
  if (!repoDir || !fs.existsSync(repoDir)) return { byId, raw: [] as GhPullRequest[] };
  const out = await read(
    ['pr', 'list', '--state', 'merged', '--limit', String(limit), '--json', 'number,title,headRefName,url,mergedAt,body'],
    repoDir,
  );
  const prs = parseGitHubJson<GhPullRequest[]>(out);
  if (!Array.isArray(prs)) return { byId, raw: [] as GhPullRequest[] };

  for (const pr of prs) {
    const links = matchPrTicketLinks(pr, knownIds);
    for (const link of links) {
      byId[link.taskId] = byId[link.taskId] || [];
      byId[link.taskId].push({
        number: pr.number,
        title: pr.title,
        url: pr.url,
        branch: pr.headRefName,
        mergedAt: pr.mergedAt || '',
        fromHeader: Boolean(link.fromHeader),
        related: Boolean(link.related),
        closes: link.closes,
        noClose: link.noClose,
      });
    }
  }
  return { byId, raw: prs };
}

export async function resolveGitCommit(repo: string, ref: string): Promise<string | null> {
  if (!isSafeGitRef(ref)) return null;
  const sha = (await safeExec('git', ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${ref.trim()}^{commit}`], repo))?.trim();
  return sha && GIT_OBJECT_ID.test(sha) ? sha : null;
}

export async function observeLandedCommits(
  repoDir: string | undefined,
  ref = 'origin/main',
  knownIds: TicketTargets = [],
  limit = 60,
) {
  const byId: Record<string, LandedCommitObservation[]> = {};
  const raw: LandedCommitRaw[] = [];
  if (!repoDir || !fs.existsSync(repoDir) || !knownIds?.length) {
    return { byId, raw, resolvedRef: '' };
  }

  const trimmedRef = typeof ref === 'string' ? ref.trim() : '';
  if (trimmedRef && !isSafeGitRef(trimmedRef)) return { byId, raw, resolvedRef: '' };
  const candidate = trimmedRef || 'origin/main';
  let resolvedRef = '';
  if ((await safeExec('git', ['-C', repoDir, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], repoDir, 4000)) !== null) {
    resolvedRef = candidate;
  } else if ((await safeExec('git', ['-C', repoDir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], repoDir, 4000)) !== null) {
    resolvedRef = 'HEAD';
  }
  if (!resolvedRef) return { byId, raw, resolvedRef: '' };

  const boundedLimit = Math.max(1, Math.min(500, Number.isFinite(limit) ? Math.trunc(limit) : 60));
  const out = await safeExec(
    'git',
    ['-C', repoDir, 'log', '-n', String(boundedLimit), '--format=%x1e%H%x1f%h%x1f%cI%x1f%s%x1f%B', resolvedRef, '--'],
    repoDir,
    8000,
  );
  if (!out) return { byId, raw, resolvedRef };

  for (const rec of out.split('\x1e')) {
    if (!rec.trim()) continue;
    const [sha = '', shortSha = '', committedAt = '', subject = '', ...bodyParts] = rec.split('\x1f');
    const body = bodyParts.join('\x1f');
    if (!sha) continue;
    const closes = new Set<string>();
    const noClose = new Set<string>();
    for (const line of body.split(/\r?\n/)) {
      const closeM = line.match(/^\s*Closes\s*:\s*(.+)$/i);
      if (closeM) {
        for (const id of matchTicketIdsInText(closeM[1], knownIds)) closes.add(id);
        continue;
      }
      const noCloseM = line.match(/^\s*No-close\s*:\s*(.+)$/i);
      if (noCloseM) {
        for (const id of matchTicketIdsInText(noCloseM[1], knownIds)) noClose.add(id);
      }
    }
    const taskIds = [...closes].filter((id) => !noClose.has(id));
    if (!taskIds.length) continue;
    raw.push({ sha, shortSha: shortSha || sha.slice(0, 8), subject, committedAt, taskIds });
    for (const taskId of taskIds) {
      byId[taskId] = byId[taskId] || [];
      byId[taskId].push({ sha, shortSha: shortSha || sha.slice(0, 8), subject, committedAt, closes: true });
    }
  }
  return { byId, raw, resolvedRef };
}
