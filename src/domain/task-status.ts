// Pure domain task status derivation from task state, blockers, worktrees, and pull requests.

export type TaskPhase = 'draft' | 'blocked' | 'ready' | 'in_progress' | 'in_review' | 'mergeable' | 'merged' | 'done';
export type TaskMove = 'you' | 'ci' | 'reviewer' | 'blocked' | 'nobody';
export type Need = 'fix' | 'merge' | 'close' | 'review' | 'check' | 'none';
export type CheckResult = 'failed' | 'pending' | 'passed' | 'unknown';

export interface PullRequestCheck {
  status?: string;
  conclusion?: string;
  state?: string;
}

export interface LinkedPullRequestInput {
  number: number;
  url?: string;
  branch?: string;
  baseRefName?: string;
  headRefOid?: string;
  mergeStateStatus?: string;
  mergeable?: string;
  statusCheckRollup?: readonly PullRequestCheck[];
  unresolvedReviewThreads?: number;
  isDraft?: boolean;
  reviewDecision?: string;
  reviewRequired?: boolean;
  mergedAt?: string;
  closes?: boolean;
  noClose?: boolean;
}

export interface LinkedWorktreeInput {
  path?: string;
  branch?: string;
  head?: string;
  dirtyCount?: number;
  aheadCount?: number;
  matchSource?: string;
}

export interface StatusTimestamps {
  pullRequests?: string;
  worktrees?: string;
}

export type TaskCheckpoint = Partial<Record<'changed' | 'blocked' | 'next', string>>;

export interface TaskStatusInput {
  taskId: string;
  status: string;
  pullRequests?: readonly LinkedPullRequestInput[];
  worktrees?: readonly LinkedWorktreeInput[];
  openDependencies?: readonly string[];
  uncheckedCriteria?: number;
  taskNote?: string;
  asOf?: StatusTimestamps;
}

export interface PullRequestSummary {
  number: number;
  url?: string;
  role: 'primary' | 'related';
  state: 'open' | 'merged';
  branch?: string;
  baseRefName?: string;
  headRefOid?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  checks: CheckResult;
  isDraft: boolean;
  reviewDecision?: string;
  reviewRequired?: boolean;
  unresolvedReviewThreads?: number;
}

export interface TaskStatusSummary {
  taskId: string;
  status: string;
  phase: TaskPhase;
  move: TaskMove;
  need: Need;
  next: string;
  prs: PullRequestSummary[];
  openDependencies: string[];
  worktreeCount: number;
  freshness: {
    primaryHeadMatchesWorktree: boolean | null;
    behindBase: boolean | null;
  };
  checkpoint: TaskCheckpoint | null;
  asOf: StatusTimestamps;
}

export interface TaskStatus {
  taskId: string;
  status: string;
  phase: TaskPhase;
  move: TaskMove;
  need: Need;
  next: string;
  summary: TaskStatusSummary;
}

type ResolvedState = { phase: TaskPhase; move: TaskMove; need: Need; next: string };

const FAILED_CHECKS = new Set(['ACTION_REQUIRED', 'CANCELLED', 'ERROR', 'FAILURE', 'STALE', 'STARTUP_FAILURE', 'TIMED_OUT']);
const PENDING_CHECKS = new Set(['EXPECTED', 'IN_PROGRESS', 'PENDING', 'QUEUED', 'REQUESTED', 'WAITING']);
const PASSING_CHECKS = new Set(['NEUTRAL', 'SKIPPED', 'SUCCESS']);

function evaluateChecks(checks: readonly PullRequestCheck[] | undefined): CheckResult {
  if (!checks || checks.length === 0) return 'unknown';
  const outcomes = checks.map((check) => check.conclusion || check.state || check.status || '');
  if (outcomes.some((outcome) => FAILED_CHECKS.has(outcome))) return 'failed';
  if (outcomes.some((outcome) => PENDING_CHECKS.has(outcome))) return 'pending';
  return outcomes.every((outcome) => PASSING_CHECKS.has(outcome)) ? 'passed' : 'unknown';
}

function parseLatestCheckpoint(note: string | undefined): TaskCheckpoint | null {
  if (!note) return null;
  let checkpoint: TaskCheckpoint | null = null;
  for (const line of note.split(/\r?\n| · (?=Changed:)/u)) {
    const match = /^(Changed|Blocked|Next):\s*(.*)$/u.exec(line.trim());
    if (!match) continue;
    const label = match[1].toLowerCase() as keyof TaskCheckpoint;
    if (label === 'changed' || !checkpoint) checkpoint = {};
    checkpoint[label] = match[2];
  }
  return checkpoint;
}

function selectPrimaryPr(
  pullRequests: readonly LinkedPullRequestInput[],
  worktrees: readonly LinkedWorktreeInput[],
): LinkedPullRequestInput | undefined {
  const branches = new Set(worktrees.map((wt) => wt.branch).filter(Boolean));
  let branchMatch: LinkedPullRequestInput | undefined;
  let openClosing: LinkedPullRequestInput | undefined;
  let anyOpen: LinkedPullRequestInput | undefined;
  let mergedClosing: LinkedPullRequestInput | undefined;
  for (const pr of pullRequests) {
    const isMerged = Boolean(pr.mergedAt);
    const isClosing = Boolean(pr.closes && !pr.noClose);
    if (!isMerged) {
      if (branches.has(pr.branch) && (!branchMatch || pr.number > branchMatch.number)) branchMatch = pr;
      if (isClosing && (!openClosing || pr.number > openClosing.number)) openClosing = pr;
      if (!anyOpen || pr.number > anyOpen.number) anyOpen = pr;
    } else if (isClosing && (!mergedClosing || pr.number > mergedClosing.number)) {
      mergedClosing = pr;
    }
  }
  return branchMatch ?? openClosing ?? anyOpen ?? mergedClosing;
}

function summarizePullRequest(pr: LinkedPullRequestInput, primary: boolean): PullRequestSummary {
  return {
    number: pr.number,
    ...(pr.url ? { url: pr.url } : {}),
    role: primary ? 'primary' : 'related',
    state: pr.mergedAt ? 'merged' : 'open',
    branch: pr.branch,
    baseRefName: pr.baseRefName,
    headRefOid: pr.headRefOid,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    checks: evaluateChecks(pr.statusCheckRollup),
    isDraft: pr.isDraft ?? false,
    reviewDecision: pr.reviewDecision,
    reviewRequired: pr.reviewRequired,
    unresolvedReviewThreads: pr.unresolvedReviewThreads,
  };
}

function verifyCriteriaMove(uncheckedCriteria: number, phase: TaskPhase): ResolvedState | undefined {
  if (uncheckedCriteria <= 0) return undefined;
  return {
    phase,
    move: 'you',
    need: 'review',
    next: uncheckedCriteria === 1 ? 'Verify the remaining acceptance criterion' : `Verify ${uncheckedCriteria} acceptance criteria`,
  };
}

function deriveState(
  status: string,
  primaryPr: PullRequestSummary | undefined,
  worktrees: readonly LinkedWorktreeInput[],
  openDependencies: readonly string[],
  uncheckedCriteria: number,
): ResolvedState {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'done') return { phase: 'done', move: 'nobody', need: 'none', next: 'Done' };

  if (primaryPr?.state === 'merged') {
    return verifyCriteriaMove(uncheckedCriteria, 'merged') ?? {
      phase: 'merged',
      move: 'you',
      need: 'close',
      next: `Close the task: PR #${primaryPr.number} merged`,
    };
  }

  if (primaryPr) {
    const threads = primaryPr.unresolvedReviewThreads ?? 0;
    if (threads > 0) {
      return {
        phase: 'in_review',
        move: 'you',
        need: 'fix',
        next: `Address ${threads} review thread${threads === 1 ? '' : 's'} on #${primaryPr.number}`,
      };
    }
    if (primaryPr.reviewDecision === 'CHANGES_REQUESTED') {
      return { phase: 'in_review', move: 'you', need: 'fix', next: `Address requested changes on #${primaryPr.number}` };
    }
    if (primaryPr.checks === 'failed') {
      return { phase: 'in_review', move: 'you', need: 'fix', next: `Fix failing checks on #${primaryPr.number}` };
    }
    if (primaryPr.mergeable === 'CONFLICTING' || primaryPr.mergeStateStatus === 'DIRTY' || primaryPr.mergeStateStatus === 'BEHIND') {
      return { phase: 'in_review', move: 'you', need: 'fix', next: `Update #${primaryPr.number} from ${primaryPr.baseRefName || 'its base'}` };
    }
    if (primaryPr.isDraft) {
      return { phase: 'in_progress', move: 'you', need: 'review', next: `Finish draft #${primaryPr.number}` };
    }
    if (primaryPr.checks === 'pending') {
      return { phase: 'in_review', move: 'ci', need: 'none', next: `Waiting on checks for #${primaryPr.number}` };
    }
    if (primaryPr.checks === 'passed') {
      if (primaryPr.reviewDecision === 'REVIEW_REQUIRED' || (primaryPr.reviewRequired && !primaryPr.reviewDecision)) {
        return { phase: 'in_review', move: 'reviewer', need: 'none', next: `Waiting on review of #${primaryPr.number}` };
      }
      if (primaryPr.mergeable === 'MERGEABLE' && (!primaryPr.mergeStateStatus || ['CLEAN', 'HAS_HOOKS'].includes(primaryPr.mergeStateStatus))) {
        return verifyCriteriaMove(uncheckedCriteria, 'mergeable') ?? {
          phase: 'mergeable',
          move: 'you',
          need: 'merge',
          next: `Merge #${primaryPr.number}`,
        };
      }
    }
    return { phase: 'in_review', move: 'reviewer', need: 'none', next: `Review #${primaryPr.number}` };
  }

  if (openDependencies.length > 0) {
    return { phase: 'blocked', move: 'blocked', need: 'none', next: `Blocked by ${openDependencies.join(', ')}` };
  }

  if (worktrees.length > 0) {
    const active = worktrees.find((wt) => Number(wt.dirtyCount || 0) > 0 || Number(wt.aheadCount || 0) > 0) ?? worktrees[0];
    const branchLabel = active.branch ? ` (${active.branch})` : '';
    const hasHeadway = Number(active.dirtyCount || 0) > 0 || Number(active.aheadCount || 0) > 0;
    return {
      phase: 'in_progress',
      move: 'you',
      need: 'check',
      next: hasHeadway ? `Continue worktree progress${branchLabel}` : `Worktree ready${branchLabel}`,
    };
  }

  if (normalized === 'in progress') return { phase: 'in_progress', move: 'you', need: 'check', next: 'Check task progress' };
  if (normalized === 'draft') return { phase: 'draft', move: 'nobody', need: 'none', next: 'Draft task' };
  return { phase: 'ready', move: 'nobody', need: 'none', next: 'Can start' };
}

/** Derives deterministic task phase, next move, and summary from local git and PR facts. */
export function buildTaskStatus({
  taskId,
  status,
  pullRequests = [],
  worktrees = [],
  openDependencies = [],
  uncheckedCriteria = 0,
  taskNote,
  asOf,
}: TaskStatusInput): TaskStatus {
  const checkpoint = parseLatestCheckpoint(taskNote);
  const primary = selectPrimaryPr(pullRequests, worktrees);
  const primaryIndex = primary ? pullRequests.indexOf(primary) : -1;
  const prs = pullRequests.map((pr, index) => summarizePullRequest(pr, index === primaryIndex));
  const primarySummary = primaryIndex >= 0 ? prs[primaryIndex] : undefined;
  const matchingWorktree = worktrees.find((wt) => primary?.branch && wt.branch === primary.branch);
  const primaryHead = primary?.headRefOid;
  const mergeState = primary?.mergeStateStatus;
  const deps = [...openDependencies];
  const resolved = deriveState(status, primarySummary, worktrees, deps, uncheckedCriteria);

  const summary: TaskStatusSummary = {
    taskId,
    status,
    ...resolved,
    prs,
    openDependencies: deps,
    worktreeCount: worktrees.length,
    freshness: {
      primaryHeadMatchesWorktree: primaryHead && matchingWorktree?.head ? primaryHead === matchingWorktree.head : null,
      behindBase: mergeState && mergeState !== 'UNKNOWN' ? mergeState === 'BEHIND' : null,
    },
    checkpoint,
    asOf: {
      ...(asOf?.pullRequests ? { pullRequests: asOf.pullRequests } : {}),
      ...(asOf?.worktrees ? { worktrees: asOf.worktrees } : {}),
    },
  };

  return {
    taskId,
    status,
    ...resolved,
    summary,
  };
}
