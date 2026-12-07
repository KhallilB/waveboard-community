// Pure domain rules for milestone scoping, topological waves, critical paths,
// parallel lane assignment, and collision-safe ticket ID matching.

import { normalizeDeps } from './task.js';
import { isOwningWorktree } from '../domain/dependency-trace.mjs';
import type { DependencyInput, DependencyKind, TypedDependency } from './task.js';

export interface GraphTask {
  id: string;
  title?: string;
  status?: string;
  labels?: readonly string[];
  release?: string;
  horizon?: string;
  aliases?: readonly string[];
  deps?: readonly DependencyInput[] | null;
  typedDeps?: readonly DependencyInput[] | null;
  milestone?: string;
  lane?: string;
  seam?: string;
  readiness?: { sizeProjection?: unknown; ceiling?: unknown } | null;
  sizeProjection?: unknown;
  worktrees?: readonly LinkedWorktree[];
}

interface MilestoneScope {
  target?: string | null;
  ids?: readonly string[];
  label?: string;
  milestone?: string;
  includeDependencies?: boolean;
}

interface MatchRule {
  id: string;
  matchIds?: readonly string[];
  matchPrefixes?: readonly string[];
  matchLabels?: readonly string[];
}

interface LaneRule extends MatchRule {
  code?: string;
  name?: string;
  note?: string;
  isJoin?: boolean;
}

interface WavePlanOptions {
  target?: string | null;
  lanes?: readonly LaneRule[];
  seams?: readonly MatchRule[];
}

export interface WavePlan {
  waveById: Record<string, number>;
  waveLabelById: Record<string, string>;
  directUnblocks: Record<string, string[]>;
  transitiveUnlockCount: Record<string, number>;
  criticalPath: string[];
  cycles: string[];
  laneById: Record<string, string>;
  seamById: Record<string, string>;
  lanes: { id: string; code: string; name: string; note: string }[];
  contractBlockersById: Record<string, string[]>;
  verifiesById: Record<string, string[]>;
  verifiedBy: Record<string, string[]>;
}

type TicketTarget = string | Pick<GraphTask, 'id' | 'aliases' | 'title' | 'status'>;
type TicketTargets = readonly (TicketTarget | null | undefined)[];

interface PullRequestText {
  headRefName?: string;
  title?: string;
  body?: string;
}

export interface PullRequestTaskLink {
  taskId: string;
  fromHeader: boolean;
  closes: boolean;
  related: boolean;
  noClose: boolean;
}

export type ClosePolicy = 'commit' | 'pr';

export interface LandedCommit {
  sha: string;
  shortSha?: string;
  subject?: string;
  committedAt?: string;
  closes?: boolean;
}

type MergedPullRequest = Partial<PullRequestTaskLink> & {
  number?: number;
  url?: string;
  title?: string;
};

interface LinkedWorktree {
  path?: string;
  branch?: string;
  head?: string;
  taskIds?: readonly string[];
  touchedTaskPaths?: readonly string[];
  unmergedSubjects?: readonly string[];
  dirtyCount?: number | string;
  aheadCount?: number | string;
  matchSource?: string;
}

interface CloseCandidateTask extends Pick<GraphTask, 'id' | 'title' | 'status'> {
  guide?: { ac?: readonly { d: unknown }[]; f?: string };
  mergedPrs?: readonly MergedPullRequest[];
  landedCommits?: readonly LandedCommit[];
  mergeState?: string;
}

export interface Checkpoint {
  id: string;
  code?: string;
  name?: string;
  waves?: string;
  goal?: string;
  gateIds?: readonly string[];
}

interface StagedPlanOptions extends WavePlanOptions {
  stages?: readonly Checkpoint[];
  checkpoints?: readonly Checkpoint[];
}

interface StackPlanOptions extends WavePlanOptions {
  reviewSizeCeilingLines?: number | string;
  ceiling?: number | string;
}

interface StackPlanEntry {
  order: number;
  id: string;
  title?: string;
  status?: string;
  wave: number;
  lane: string;
  seam: string;
  baseKind: 'trunk' | 'parent';
  parentId: string | null;
  mode: 'parallel_pr' | 'serial_stack';
  closesLine: string;
  sizeProjection: number | null;
  overCeiling: boolean;
}

interface RecommendationSnapshot {
  plan?: Partial<Pick<WavePlan, 'waveById' | 'criticalPath' | 'transitiveUnlockCount'>>;
  checkpoints?: readonly (Checkpoint & { code: string; active?: boolean })[];
  tasks?: readonly GraphTask[];
  releaseVocab?: { beingCut?: string };
  executionReceipt?: { exitCode: number; failingTaskIds?: readonly string[] } | null;
  releaseReadiness?: { receipt?: { exitCode: number; failingTaskIds?: readonly string[] } | null } | null;
}

interface RecommendationOptions {
  slots?: number | string;
  excludeSeams?: readonly string[];
  stage?: string;
  release?: string;
  horizon?: string;
}


const DEP_RANK = { contract: 3, requires: 2, verifies: 1, soft: 0 };
const HARD_DEP_KINDS = new Set(['requires', 'contract']);
const isDoneTask = (t: Pick<GraphTask, 'status'> | null | undefined) => String(t?.status || '').toLowerCase() === 'done';

function getTypedDeps(task?: Pick<GraphTask, 'typedDeps' | 'deps'>): TypedDependency[] {
  const raw: readonly DependencyInput[] = Array.isArray(task?.typedDeps) && task.typedDeps.length ? task.typedDeps : (Array.isArray(task?.deps) ? task.deps : []);
  if (!raw.length) return [];
  try { return normalizeDeps(raw); } catch {
    const byId = new Map<string, TypedDependency>();
    for (const item of raw) {
      const id = typeof item === 'string' ? item : item?.id;
      if (!id) continue;
      const kind = typeof item === 'object' && item?.kind && Object.hasOwn(DEP_RANK, item.kind) ? item.kind as DependencyKind : 'requires';
      const prev = byId.get(id);
      if (!prev || DEP_RANK[kind] > DEP_RANK[prev.kind]) byId.set(id, { id, kind });
    }
    return [...byId.values()];
  }
}

const getHardDepIds = (task?: Pick<GraphTask, 'typedDeps' | 'deps'>) => getTypedDeps(task).filter((d) => HARD_DEP_KINDS.has(d.kind)).map((d) => d.id);

// Dynamic open-DAG wave depth: 1 is always Ready now, shifting up as blockers close.
export function formatWaveLabel(wave: number | null | undefined): string {
  if (wave === null || wave === undefined || !Number.isFinite(wave) || wave < 0) return '';
  const depth = Math.trunc(wave);
  if (depth === 0) return 'Completed';
  if (depth === 1) return 'Ready now';
  if (depth === 2) return 'Next up';
  return `${depth - 1} steps out`;
}

// Native tickets carry the release as a field, Backlog.md tickets as a `release:<v>` label.
export function hasScopeLabel(task: Pick<GraphTask, 'labels' | 'release'>, label: string) {
  if ((task.labels || []).includes(label)) return true;
  return label.startsWith('release:') && Boolean(task.release) && task.release === label.slice('release:'.length);
}

export function selectMilestoneScope<T extends GraphTask>(tasks: readonly T[], scope: MilestoneScope = {}): T[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const includeDeps = scope.includeDependencies !== false;

  let roots: string[] = [];
  if (scope.target) {
    if (byId.has(scope.target)) roots = [scope.target];
  } else if (Array.isArray(scope.ids) && scope.ids.length) {
    roots = scope.ids.filter((id) => byId.has(id));
  } else if (scope.label) {
    roots = tasks.filter((t) => hasScopeLabel(t, scope.label!)).map((t) => t.id);
  } else if (scope.milestone) {
    roots = tasks.filter((t) => t.milestone === scope.milestone).map((t) => t.id);
  } else {
    return [...tasks];
  }

  const seen = new Set();
  const stack = [...roots];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id) || !byId.has(id)) continue;
    seen.add(id);
    if (includeDeps || scope.target) {
      for (const dep of getHardDepIds(byId.get(id))) {
        if (byId.has(dep) && !seen.has(dep)) stack.push(dep);
      }
    }
  }

  return tasks.filter((t) => seen.has(t.id));
}

function resolveLane(task: GraphTask, laneRules: readonly LaneRule[], targetId: string | null) {
  if (task.lane) return task.lane;
  if (targetId && task.id === targetId && laneRules.some((l) => l.isJoin)) {
    return laneRules.find((l) => l.isJoin)!.id;
  }
  for (const rule of laneRules) {
    if (rule.matchIds && rule.matchIds.includes(task.id)) return rule.id;
    if (rule.matchPrefixes && rule.matchPrefixes.some((p) => task.id.startsWith(p))) return rule.id;
    if (rule.matchLabels && rule.matchLabels.some((lbl) => (task.labels || []).includes(lbl))) return rule.id;
  }
  const areaLabel = (task.labels || []).find((l) => l.startsWith('area:'));
  if (areaLabel) return `area_${areaLabel.slice(5)}`;
  return 'general';
}

function resolveSeam(task: GraphTask, seamRules: readonly MatchRule[]) {
  if (task.seam) return task.seam;
  for (const rule of seamRules) {
    if (rule.matchIds && rule.matchIds.includes(task.id)) return rule.id;
    if (rule.matchPrefixes && rule.matchPrefixes.some((p) => task.id.startsWith(p))) return rule.id;
    if (rule.matchLabels && rule.matchLabels.some((lbl) => (task.labels || []).includes(lbl))) return rule.id;
  }
  return '';
}

export function computeWavePlan(scopedTasks: readonly GraphTask[], options: WavePlanOptions = {}): WavePlan {
  const byId = new Map(scopedTasks.map((t) => [t.id, t]));
  const laneRules = options.lanes || [];
  const seamRules = options.seams || [];
  const targetId = options.target || null;

  const isDone = (t: GraphTask) => String(t.status || '').toLowerCase() === 'done';

  const waveById: WavePlan['waveById'] = {};
  const pathById: Record<string, string[]> = {};
  const cycles: string[] = [];
  const visiting = new Set();

  function solve(id: string): { w: number; path: string[] } {
    if (Object.prototype.hasOwnProperty.call(waveById, id)) {
      return { w: waveById[id], path: pathById[id] };
    }
    const task = byId.get(id);
    if (!task || isDone(task)) {
      waveById[id] = 0;
      pathById[id] = [];
      return { w: 0, path: [] };
    }
    if (visiting.has(id)) {
      cycles.push(id);
      return { w: 1, path: [id] };
    }
    visiting.add(id);
    let bestW = 0;
    let bestPath: string[] = [];
    for (const depId of getHardDepIds(task)) {
      const dep = byId.get(depId);
      if (!dep || isDone(dep)) continue;
      const res = solve(depId);
      if (res.w > bestW) {
        bestW = res.w;
        bestPath = res.path;
      }
    }
    visiting.delete(id);
    waveById[id] = bestW + 1;
    pathById[id] = [...bestPath, id];
    return { w: waveById[id], path: pathById[id] };
  }

  for (const t of scopedTasks) solve(t.id);
  const waveLabelById: WavePlan['waveLabelById'] = {};
  for (const [id, wave] of Object.entries(waveById)) {
    waveLabelById[id] = formatWaveLabel(wave);
  }

  // Reverse dependency graph (open dependents via hard deps only)
  const directUnblocks: WavePlan['directUnblocks'] = {};
  const contractBlockersById: WavePlan['contractBlockersById'] = {};
  const verifiesById: WavePlan['verifiesById'] = {};
  const verifiedBy: WavePlan['verifiedBy'] = {};
  for (const t of scopedTasks) directUnblocks[t.id] = [];
  for (const t of scopedTasks) {
    for (const { id: depId, kind } of getTypedDeps(t)) {
      if (kind === 'verifies') {
        (verifiesById[t.id] ||= []).push(depId);
        (verifiedBy[depId] ||= []).push(t.id);
      }
      if (isDone(t)) continue;
      if (HARD_DEP_KINDS.has(kind) && directUnblocks[depId]) directUnblocks[depId].push(t.id);
      if (kind === 'contract') {
        const dep = byId.get(depId);
        if (!dep || !isDone(dep)) (contractBlockersById[t.id] ||= []).push(depId);
      }
    }
  }

  const transitiveUnlockCount: WavePlan['transitiveUnlockCount'] = {};
  for (const t of scopedTasks) {
    const seen = new Set();
    const stack = [...(directUnblocks[t.id] || [])];
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const nxt of directUnblocks[cur] || []) {
        if (!seen.has(nxt)) stack.push(nxt);
      }
    }
    transitiveUnlockCount[t.id] = seen.size;
  }

  // Critical path: longest remaining chain to targetId, or deepest open node
  let criticalPath: string[] = [];
  if (targetId && pathById[targetId]) {
    criticalPath = pathById[targetId];
  } else {
    for (const t of scopedTasks) {
      const p = pathById[t.id] || [];
      if (p.length > criticalPath.length) criticalPath = p;
    }
  }

  const laneById: WavePlan['laneById'] = {};
  const seamById: WavePlan['seamById'] = {};
  const discoveredLanes = new Map<string, WavePlan['lanes'][number]>();
  for (const r of laneRules) {
    discoveredLanes.set(r.id, { id: r.id, code: r.code || r.id, name: r.name || r.id, note: r.note || '' });
  }

  for (const t of scopedTasks) {
    const lid = resolveLane(t, laneRules, targetId);
    laneById[t.id] = lid;
    if (!discoveredLanes.has(lid)) {
      const cleanName = lid.replace(/^area_/, '').replace(/[-_]/g, ' ');
      const title = cleanName.charAt(0).toUpperCase() + cleanName.slice(1);
      discoveredLanes.set(lid, { id: lid, code: title, name: title, note: 'Auto-grouped lane.' });
    }
    const sm = resolveSeam(t, seamRules);
    if (sm) seamById[t.id] = sm;
  }

  return {
    waveById,
    waveLabelById,
    directUnblocks,
    transitiveUnlockCount,
    criticalPath,
    cycles: [...new Set(cycles)],
    laneById,
    seamById,
    lanes: [...discoveredLanes.values()],
    contractBlockersById,
    verifiesById,
    verifiedBy,
  };
}

export function matchTicketIdsInText(text: unknown, knownIds: TicketTargets | null, opts: { allowDashForDot?: boolean } = {}) {
  if (!text || !knownIds || !knownIds.length) return [];
  const hay = String(text).toUpperCase();
  const entries = [];
  for (const item of knownIds) {
    if (typeof item === 'string' && item) entries.push({ token: item, canonicalId: item });
    else if (typeof item !== 'string' && item?.id) {
      const canonicalId = String(item.id);
      entries.push({ token: canonicalId, canonicalId });
      for (const alias of item.aliases || []) if (typeof alias === 'string' && alias.trim()) entries.push({ token: alias.trim(), canonicalId });
    }
  }
  const hits = [], seen = new Set();
  entries.sort((a, b) => b.token.length - a.token.length);
  for (const { token, canonicalId } of entries) {
    if (seen.has(canonicalId)) continue;
    const esc = token.toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const headGuard = token.startsWith('#') ? '(?<!#)' : '(?<![A-Z0-9.])';
    const pattern = opts.allowDashForDot ? esc.replace(/\\\./g, '[.-]') : esc;
    const tailGuard = opts.allowDashForDot ? '(?![A-Z0-9.]|-\\d)' : '(?![A-Z0-9.])';
    if (new RegExp(`${headGuard}${pattern}${tailGuard}`, 'i').test(hay)) { seen.add(canonicalId); hits.push(canonicalId); }
  }
  return hits;
}

function* prTrailerLines(body: string) {
  let fence = '';
  let comment = false;
  for (const line of body.split(/\r?\n/)) {
    if (comment) {
      const end = line.indexOf('-->');
      if (end >= 0) comment = line.slice(end + 3).replace(/<!--.*?-->/g, '').includes('<!--');
      continue;
    }
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      continue;
    }
    comment = line.replace(/<!--.*?-->/g, '').includes('<!--');
    if (!/^(?: {4}|\t)/.test(line)) yield line.split('<!--', 1)[0];
  }
}

// Only visible trailers supply closing or related links.
export function matchPrTicketLinks(pr: PullRequestText | null | undefined, knownIds: TicketTargets | null): PullRequestTaskLink[] {
  if (!pr || !knownIds || !knownIds.length) return [];
  const byId = new Map<string, PullRequestTaskLink>();
  const ensure = (id: string) => {
    if (!byId.has(id)) byId.set(id, { taskId: id, fromHeader: false, closes: false, related: false, noClose: false });
    return byId.get(id)!;
  };

  for (const id of matchTicketIdsInText(`${pr.headRefName || ''} ${pr.title || ''}`, knownIds)) {
    ensure(id).fromHeader = true;
  }

  const noCloseSet = new Set<string>();
  for (const line of prTrailerLines(String(pr.body || ''))) {
    const closeM = line.match(/^\s*(?:Closes|Fixes|Resolves)\s*(?::\s*(.+)|(#\d+[\s,\w#-]*))$/i);
    if (closeM) {
      for (const id of matchTicketIdsInText(closeM[1] || closeM[2], knownIds)) {
        ensure(id).closes = true;
      }
      continue;
    }
    const noCloseM = line.match(/^\s*No-close\s*:\s*(.+)$/i);
    if (noCloseM) {
      for (const id of matchTicketIdsInText(noCloseM[1], knownIds)) {
        noCloseSet.add(id);
      }
      continue;
    }
    const relM = line.match(/^\s*Related\s*:\s*(.+)$/i);
    if (relM) {
      for (const id of matchTicketIdsInText(relM[1], knownIds)) {
        ensure(id).related = true;
      }
    }
  }

  for (const id of noCloseSet) {
    if (byId.has(id)) {
      const rec = byId.get(id)!;
      rec.noClose = true;
      rec.closes = false;
    }
  }

  // Bulk planning PRs listing >3 Related tickets without header/Closes stay non-closing.
  const relatedOnly = [...byId.values()].filter((r) => r.related && !r.fromHeader && !r.closes);
  if (relatedOnly.length > 3) {
    for (const rec of relatedOnly) rec.noClose = true;
  }

  return [...byId.values()];
}

const SLUG_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'over', 'this', 'that', 'not',
  'add', 'fix', 'use', 'set', 'make', 'run', 'implement', 'define', 'decide',
  'prove', 'verify', 'mvp', 'pro', 'task', 'feature', 'feat', 'chore', 'docs',
  'worktree', 'branch', 'main', 'master',
]);

function tokenizeSlug(text: unknown) {
  return [...new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !SLUG_STOPWORDS.has(w))
  )];
}

function normalizeBranchSlug(branch: unknown) {
  return String(branch || '')
    .replace(/^[^/]+\//, '')
    .replace(/-[0-9a-f]{6,}$/i, '');
}

// Ticket-file matches are advisory and yield to ownership evidence.
interface WorktreeMatch {
  taskIds: string[];
  matchSource: '' | 'id' | 'commits' | 'branch-slug' | 'files';
  advisoryTaskIds?: string[];
}

export function matchWorktreeToTasks(wt: LinkedWorktree | null | undefined, tasks: TicketTargets = []): WorktreeMatch {
  if (!wt || !tasks.length) return { taskIds: [], matchSource: '' };
  const knownTargets = tasks.filter((t) => (typeof t === 'string' ? Boolean(t) : Boolean(t?.id)));
  const fileHits = matchTicketIdsInText((wt.touchedTaskPaths || []).join(' '), knownTargets);
  const fallback: WorktreeMatch = { taskIds: fileHits, matchSource: fileHits.length ? 'files' : '' };
  const owningMatch = (taskIds: string[], matchSource: 'id' | 'commits' | 'branch-slug'): WorktreeMatch => {
    const advisoryTaskIds = fileHits.filter((id) => !taskIds.includes(id));
    const match: WorktreeMatch = { taskIds, matchSource };
    if (advisoryTaskIds.length) match.advisoryTaskIds = advisoryTaskIds;
    return match;
  };
  const idOptions = { allowDashForDot: true };
  const branchHits = matchTicketIdsInText(wt.branch, knownTargets, idOptions);
  if (branchHits.length) return owningMatch(branchHits, 'id');

  if (wt.branch === 'detached') {
    // Check both the repository and worktree slug in nested Codex checkouts.
    const pathTail = String(wt.path || '').split(/[\\/]/).filter(Boolean).slice(-2).join(' ');
    const pathHits = matchTicketIdsInText(pathTail, knownTargets, idOptions);
    if (pathHits.length) return owningMatch(pathHits, 'id');
  }

  const subjects = (wt.unmergedSubjects || []).join(' ');
  if (subjects) {
    const commitHits = matchTicketIdsInText(subjects, knownTargets);
    if (commitHits.length) return owningMatch(commitHits, 'commits');
  }

  const branchTokens = tokenizeSlug(normalizeBranchSlug(wt.branch || ''));
  if (branchTokens.length < 3) return fallback;

  const scored = [];
  for (const t of tasks) {
    if (!t || typeof t === 'string' || !t.title) continue;
    const titleTokens = new Set(tokenizeSlug(t.title));
    let overlap = 0;
    for (const tok of branchTokens) {
      if (titleTokens.has(tok)) overlap += 1;
    }
    const ratio = overlap / branchTokens.length;
    if (overlap >= 3 && ratio >= 0.6) {
      scored.push({ id: t.id, overlap, ratio, open: String(t.status || '').toLowerCase() !== 'done' });
    }
  }
  if (!scored.length) return fallback;

  scored.sort((a, b) => {
    if (b.ratio !== a.ratio) return b.ratio - a.ratio;
    if (b.overlap !== a.overlap) return b.overlap - a.overlap;
    if (a.open !== b.open) return a.open ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
  const top = scored[0];
  const second = scored[1];
  if (second && top.ratio - second.ratio < 0.15 && top.overlap <= second.overlap) {
    return fallback;
  }
  return owningMatch([top.id], 'branch-slug');
}

function shellQuote(s: unknown) {
  return `'${String(s || '').replace(/'/g, `'\\''`)}'`;
}

function buildCleanupCmd(wt: LinkedWorktree, force: boolean) {
  const rmFlag = force ? '--force ' : '';
  const brFlag = force ? '-D' : '-d';
  const parts = [`git worktree remove ${rmFlag}${shellQuote(wt.path)}`];
  if (wt.branch && wt.branch !== 'detached' && wt.branch !== 'main' && wt.branch !== 'master') {
    parts.push(`git branch ${brFlag} ${shellQuote(wt.branch)}`);
  }
  return parts.join(' && ');
}

export function classifyWorktreeCleanup(linkedWorktrees: readonly LinkedWorktree[] = [], tasks: readonly GraphTask[] = []) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const items = [];
  const active = [];

  for (const wt of linkedWorktrees) {
    if (!wt?.path) continue;
    const matchedTasks = (wt.taskIds || []).map((id) => byId.get(id)).filter((task): task is GraphTask => Boolean(task));
    const hasOpen = matchedTasks.some((t) => !isDoneTask(t));
    const allDone = matchedTasks.length > 0 && !hasOpen;
    const dirty = Number(wt.dirtyCount || 0);
    const ahead = Number(wt.aheadCount || 0);
    const isProtectedBranch = wt.branch === 'main' || wt.branch === 'master';

    if (hasOpen) {
      active.push({
        path: wt.path,
        branch: wt.branch || 'detached',
        head: wt.head || '',
        taskIds: matchedTasks.map((t) => t.id),
        dirtyCount: dirty,
        aheadCount: ahead,
        matchSource: wt.matchSource || 'id',
      });
      continue;
    }

    const cleanAndMerged = dirty === 0 && ahead === 0 && !isProtectedBranch;
    let category: 'safe_done' | 'done_with_local_changes' | 'safe_merged_untracked' | 'untracked_with_changes';
    let reason;
    if (allDone && cleanAndMerged) {
      category = 'safe_done';
      reason = 'Task Done · clean tree · merged into base';
    } else if (allDone) {
      category = 'done_with_local_changes';
      const bits = [];
      if (dirty > 0) bits.push(`${dirty} uncommitted file${dirty === 1 ? '' : 's'}`);
      if (ahead > 0) bits.push(`${ahead} unmerged commit${ahead === 1 ? '' : 's'}`);
      if (isProtectedBranch) bits.push(`protected branch ${wt.branch}`);
      reason = `Task Done · review before removing (${bits.join(', ')})`;
    } else if (cleanAndMerged) {
      category = 'safe_merged_untracked';
      reason = 'No open milestone task · clean tree · merged into base';
    } else {
      category = 'untracked_with_changes';
      const bits = [];
      if (dirty > 0) bits.push(`${dirty} uncommitted file${dirty === 1 ? '' : 's'}`);
      if (ahead > 0) bits.push(`${ahead} unmerged commit${ahead === 1 ? '' : 's'}`);
      if (isProtectedBranch) bits.push(`protected branch ${wt.branch}`);
      reason = `No open milestone task · ${bits.join(', ') || 'local changes'}`;
    }

    const needsForce = !cleanAndMerged;
    items.push({
      path: wt.path,
      name: String(wt.path).split(/[\\/]/).pop() || wt.path,
      branch: wt.branch || 'detached',
      head: wt.head || '',
      taskIds: matchedTasks.map((t) => t.id),
      category,
      safe: category === 'safe_done',
      needsForce,
      dirtyCount: dirty,
      aheadCount: ahead,
      reason,
      command: buildCleanupCmd(wt, needsForce),
    });
  }

  const rank = { safe_done: 0, done_with_local_changes: 1, safe_merged_untracked: 2, untracked_with_changes: 3 };
  items.sort((a, b) => (rank[a.category] ?? 9) - (rank[b.category] ?? 9) || a.name.localeCompare(b.name));

  return {
    items,
    active,
    safeCount: items.filter((i) => i.category === 'safe_done').length,
    needsReviewCount: items.filter((i) => i.category === 'done_with_local_changes').length,
    untrackedSafeCount: items.filter((i) => i.category === 'safe_merged_untracked').length,
    activeCount: active.length,
  };
}

export function classifyCloseCandidates(
  tasks: readonly CloseCandidateTask[] = [],
  opts: { closeOn?: ClosePolicy } = {},
) {
  const closeOn: ClosePolicy = opts.closeOn === 'pr' ? 'pr' : 'commit';
  const items = [];
  for (const t of tasks || []) {
    if (!t || String(t.status || '').toLowerCase() === 'done') continue;
    const ac = t.guide?.ac || [];
    const acTotal = ac.length;
    const acDone = ac.filter((a) => !!a.d).length;
    const allAcMet = acTotal > 0 && acDone === acTotal;
    const closingPrs = (t.mergedPrs || []).filter((p) => p.closes && !p.noClose);
    const closingCommits = closeOn === 'commit'
      ? (t.landedCommits || []).filter((c) => c.closes !== false)
      : [];
    const hasMergedClose = closeOn === 'pr'
      ? (closingPrs.length > 0 || (t.mergeState === 'merged_awaiting_close' && !(t.landedCommits?.length)))
      : (t.mergeState === 'merged_awaiting_close' || closingPrs.length > 0 || closingCommits.length > 0);
    const prList = closingPrs.map((p) => `#${p.number}`).join(', ');
    const commitList = closingCommits.map((c) => c.shortSha || c.sha.slice(0, 8)).join(', ');
    const closeEvidence = [
      prList ? `merged closing PR ${prList}` : '',
      commitList ? `landed closing commit ${commitList}` : '',
    ].filter(Boolean).join(' · ') || 'merged closing change';

    let category: 'ready_to_close' | 'merged_unmet_ac' | 'ac_done_no_pr';
    let reason = '';
    if (hasMergedClose && allAcMet) {
      category = 'ready_to_close';
      reason = `All ${acDone}/${acTotal} ACs checked · ${closeEvidence}`;
    } else if (hasMergedClose) {
      category = 'merged_unmet_ac';
      const evidenceSummary = prList
        ? `Closing PR merged (${prList})`
        : commitList
          ? `Closing commit landed (${commitList})`
          : 'Closing change landed';
      reason = acTotal > 0
        ? `${evidenceSummary}, but only ${acDone}/${acTotal} ACs checked`
        : `${evidenceSummary}, no AC checklist on ticket`;
    } else if (allAcMet) {
      category = 'ac_done_no_pr';
      reason = closeOn === 'pr'
        ? `All ${acDone}/${acTotal} ACs checked, but no closing merged PR detected`
        : `All ${acDone}/${acTotal} ACs checked, but no closing merged PR or landed commit detected`;
    } else {
      continue;
    }

    items.push({
      id: t.id,
      title: t.title,
      status: t.status,
      file: t.guide?.f || '',
      acDone,
      acTotal,
      allAcMet,
      closingPrs: closingPrs.map((p) => ({ number: p.number, url: p.url, title: p.title })),
      closingCommits: closingCommits.map((c) => ({ sha: c.sha, shortSha: c.shortSha || c.sha.slice(0, 8), subject: c.subject || '' })),
      category,
      ready: category === 'ready_to_close',
      needsForce: category !== 'ready_to_close',
      reason,
    });
  }

  const rank = { ready_to_close: 0, merged_unmet_ac: 1, ac_done_no_pr: 2 };
  items.sort((a, b) => (rank[a.category] ?? 9) - (rank[b.category] ?? 9) || a.id.localeCompare(b.id));

  return {
    items,
    readyCount: items.filter((i) => i.category === 'ready_to_close').length,
    needsReviewCount: items.filter((i) => i.category !== 'ready_to_close').length,
  };
}

export function deriveTaskMergeState(
  task: Pick<GraphTask, 'status'> | null,
  mergedPrs: readonly MergedPullRequest[] = [],
  opts: { landedCommits?: readonly LandedCommit[]; closeOn?: ClosePolicy } = {},
) {
  if (String(task?.status || '').toLowerCase() === 'done') return 'done';
  const closeOn: ClosePolicy = opts.closeOn === 'pr' ? 'pr' : 'commit';
  const hasClosingPr = (mergedPrs || []).some((p) => p.closes && !p.noClose);
  const hasClosingCommit = closeOn === 'commit' && (opts.landedCommits || []).some((c) => c.closes !== false);
  if (hasClosingPr || hasClosingCommit) return 'merged_awaiting_close';
  if ((mergedPrs || []).some((p) => p.fromHeader && !p.noClose)) return 'merged_partial';
  return '';
}

export function computeCheckpointProgress(
  tasks: readonly GraphTask[],
  checkpoints: readonly Checkpoint[] = [],
  waveById: WavePlan['waveById'] = {},
  laneById: WavePlan['laneById'] = {},
) {
  if (!Array.isArray(checkpoints) || !checkpoints.length) return [];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  let activeAssigned = false;
  return checkpoints.map((cp: Checkpoint) => {
    const gateIds = (cp.gateIds || []).filter((id) => byId.has(id));
    const doneIds = gateIds.filter((id) => isDoneTask(byId.get(id)));
    const openIds = gateIds.filter((id) => !isDoneTask(byId.get(id)));
    const readyIds = openIds.filter((id) => waveById[id] === 1);
    const lanes = [...new Set(gateIds.map((id) => laneById[id]).filter(Boolean))];
    const complete = gateIds.length > 0 && openIds.length === 0;
    const active = !complete && !activeAssigned;
    if (active) activeAssigned = true;
    return {
      id: cp.id,
      code: cp.code || cp.id,
      name: cp.name || cp.id,
      waves: cp.waves || '',
      goal: cp.goal || '',
      gateIds,
      total: gateIds.length,
      done: doneIds.length,
      openIds,
      readyIds,
      lanes,
      complete,
      active,
    };
  });
}

export function validateStageOrdering(tasks: readonly GraphTask[], stages: readonly Checkpoint[] = []) {
  if (!Array.isArray(stages) || !stages.length) {
    return { backwards: [], unassignedIds: [], duplicateIds: [] };
  }
  const openTasks = tasks.filter((t) => String(t?.status || '').toLowerCase() !== 'done');
  const openSet = new Set(openTasks.map((t) => t.id));
  const stageIdxById = new Map<string, number>();
  const stageCodeByIdx = stages.map((s, i) => s.code || s.id || `S${i + 1}`);
  const duplicateIds = [];

  for (let i = 0; i < stages.length; i += 1) {
    for (const id of stages[i].gateIds || []) {
      if (!openSet.has(id)) continue;
      if (stageIdxById.has(id)) duplicateIds.push(id);
      else stageIdxById.set(id, i);
    }
  }

  const unassignedIds = openTasks.filter((t) => !stageIdxById.has(t.id)).map((t) => t.id);
  const backwards = [];
  for (const t of openTasks) {
    const ti = stageIdxById.get(t.id);
    if (ti === undefined) continue;
    for (const d of getHardDepIds(t)) {
      const di = stageIdxById.get(d);
      if (di !== undefined && di > ti) {
        backwards.push({
          taskId: t.id,
          taskStage: stageCodeByIdx[ti],
          depId: d,
          depStage: stageCodeByIdx[di],
        });
      }
    }
  }

  return { backwards, unassignedIds, duplicateIds };
}

export function simulateGraphChange(
  beforeTasks: readonly GraphTask[] = [],
  afterTasks: readonly GraphTask[] = [],
  options: StagedPlanOptions = {},
) {
  const stages = options.stages || options.checkpoints || [];
  const beforePlan = computeWavePlan(beforeTasks, options);
  const afterPlan = computeWavePlan(afterTasks, options);
  const beforeStages = validateStageOrdering(beforeTasks, stages);
  const afterStages = validateStageOrdering(afterTasks, stages);

  const wave1Of = (tasks: readonly GraphTask[], plan: WavePlan) => tasks.filter((t) => !isDoneTask(t) && plan.waveById[t.id] === 1).map((t) => t.id);
  const beforeWave1 = wave1Of(beforeTasks, beforePlan);
  const afterWave1 = wave1Of(afterTasks, afterPlan);
  const beforeW1Set = new Set(beforeWave1), afterW1Set = new Set(afterWave1);
  const afterById = new Map(afterTasks.map((t) => [t.id, t]));
  const beforeCycles = new Set(beforePlan.cycles);
  const beforeBackKeys = new Set(beforeStages.backwards.map((b) => `${b.taskId}->${b.depId}`));
  const groupSeams = (ids: string[], seamById: WavePlan['seamById']) => ids.reduce((m, id) => {
    const s = seamById[id];
    if (s) (m.get(s) || m.set(s, []).get(s)!).push(id);
    return m;
  }, new Map<string, string[]>());

  const beforeSeams = groupSeams(beforeWave1, beforePlan.seamById);
  const seamCollisions = [];
  for (const [seam, taskIds] of groupSeams(afterWave1, afterPlan.seamById)) {
    const prev = new Set(beforeSeams.get(seam) || []);
    if (taskIds.length > 1 && taskIds.some((id) => !prev.has(id))) seamCollisions.push({ seam, taskIds });
  }

  return {
    before: { criticalPath: beforePlan.criticalPath, cycles: beforePlan.cycles, wave1Ids: beforeWave1 },
    after: { criticalPath: afterPlan.criticalPath, cycles: afterPlan.cycles, wave1Ids: afterWave1 },
    criticalPathDelta: afterPlan.criticalPath.length - beforePlan.criticalPath.length,
    newlyReadyIds: afterWave1.filter((id) => !beforeW1Set.has(id)),
    newlyBlockedIds: beforeWave1.filter((id) => !afterW1Set.has(id) && afterById.has(id) && !isDoneTask(afterById.get(id))),
    newCycles: afterPlan.cycles.filter((id) => !beforeCycles.has(id)),
    backwardsStages: afterStages.backwards.filter((b) => !beforeBackKeys.has(`${b.taskId}->${b.depId}`)),
    seamCollisions,
  };
}

export function computeStackPlan(
  tasks: readonly GraphTask[] = [],
  targetIdOrIds: string | string[] | null = null,
  options: StackPlanOptions = {},
) {
  const target = Array.isArray(targetIdOrIds) ? [...targetIdOrIds] : (targetIdOrIds || null);
  const isMulti = Array.isArray(target);
  if (!target || (isMulti && !target.length)) return { target, entries: [], parallelGroups: [], warnings: [], cycles: [] };

  const scoped = selectMilestoneScope(tasks, isMulti ? { ids: target, includeDependencies: true } : { target, includeDependencies: true });
  const plan = computeWavePlan(scoped, { ...options, target: isMulti ? null : target });
  const openTasks = scoped.filter((t) => !isDoneTask(t));
  const openSet = new Set(openTasks.map((t) => t.id));
  const cpSet = new Set(plan.criticalPath);
  const defaultCeiling = Number(options.reviewSizeCeilingLines ?? options.ceiling ?? 400);

  openTasks.sort((a, b) => (
    ((plan.waveById[a.id] || 1) - (plan.waveById[b.id] || 1))
    || ((cpSet.has(a.id) ? 0 : 1) - (cpSet.has(b.id) ? 0 : 1))
    || ((plan.transitiveUnlockCount[b.id] || 0) - (plan.transitiveUnlockCount[a.id] || 0))
    || a.id.localeCompare(b.id)
  ));

  const warnings = plan.cycles.length ? [`Dependency cycle detected involving: ${plan.cycles.join(', ')}`] : [];
  const entries: StackPlanEntry[] = [];
  const lastBySeam = new Map<string, string>();
  const orderById = new Map<string, number>();

  for (const t of openTasks) {
    const order = entries.length + 1, wave = plan.waveById[t.id] || 1;
    const lane = plan.laneById[t.id] || 'general', seam = plan.seamById[t.id] || '';
    const openDeps = getHardDepIds(t).filter((id) => openSet.has(id));
    let baseKind: StackPlanEntry['baseKind'] = 'trunk';
    let parentId: StackPlanEntry['parentId'] = null;
    let mode: StackPlanEntry['mode'] = 'parallel_pr';

    if (openDeps.length) {
      openDeps.sort((a, b) => (
        ((plan.waveById[b] || 1) - (plan.waveById[a] || 1))
        || ((cpSet.has(a) ? 0 : 1) - (cpSet.has(b) ? 0 : 1))
        || ((orderById.get(a) ?? 9999) - (orderById.get(b) ?? 9999)) || a.localeCompare(b)
      ));
      baseKind = 'parent'; parentId = openDeps[0]; mode = 'serial_stack';
      if (openDeps.length > 1) warnings.push(`${t.id} depends on multiple open slices (${openDeps.join(', ')}); rebase after non-parent deps merge.`);
    } else if (seam && lastBySeam.has(seam)) {
      baseKind = 'parent'; parentId = lastBySeam.get(seam)!; mode = 'serial_stack';
      warnings.push(`Seam collision on "${seam}": serialized ${t.id} after ${parentId}.`);
    }

    if (seam) lastBySeam.set(seam, t.id);
    orderById.set(t.id, order);

    const rawProj = t.readiness?.sizeProjection ?? t.sizeProjection;
    const sizeProjection = typeof rawProj === 'number' && Number.isFinite(rawProj) ? rawProj : null;
    const taskCeiling = typeof t.readiness?.ceiling === 'number' ? t.readiness.ceiling : defaultCeiling;
    const overCeiling = sizeProjection !== null && sizeProjection > taskCeiling;
    if (overCeiling) warnings.push(`${t.id} projected at ${sizeProjection} lines (ceiling ${taskCeiling}); consider splitting.`);

    entries.push({
      order, id: t.id, title: t.title, status: t.status, wave, lane, seam,
      baseKind, parentId, mode, closesLine: `Closes: ${t.id}`, sizeProjection, overCeiling,
    });
  }

  const parallelGroups = [];
  for (const wave of [...new Set(entries.map((e) => e.wave))].sort((a, b) => a - b)) {
    const buckets: { wave: number; taskIds: string[]; seams: Set<string>; ids: Set<string> }[] = [];
    for (const e of entries.filter((x) => x.wave === wave)) {
      let bucket = buckets.find((b) => (!e.seam || !b.seams.has(e.seam)) && (!e.parentId || !b.ids.has(e.parentId)));
      if (!bucket) { bucket = { wave, taskIds: [], seams: new Set(), ids: new Set() }; buckets.push(bucket); }
      bucket.taskIds.push(e.id); if (e.seam) bucket.seams.add(e.seam); bucket.ids.add(e.id);
    }
    for (const b of buckets) parallelGroups.push({ wave: b.wave, taskIds: b.taskIds });
  }

  return { target, entries, parallelGroups, warnings, cycles: plan.cycles };
}

function recommendationHorizon(task: GraphTask) {
  return task.horizon?.trim().toLowerCase()
    || task.labels?.find(label => label.startsWith('horizon:'))?.slice('horizon:'.length);
}

export function isInDefaultRecommendationScope(task: GraphTask, release?: string) {
  return recommendationHorizon(task) !== 'later' && (!release?.trim() || hasScopeLabel(task, `release:${release.trim()}`));
}

function recommendationPriority(snapshot: RecommendationSnapshot | null | undefined) {
  const cpSet = new Set(snapshot?.plan?.criticalPath || []);
  const unlockMap = snapshot?.plan?.transitiveUnlockCount || {};
  const checkpoints = snapshot?.checkpoints || [];
  const activeStage = checkpoints.find((c) => c.active) || null;
  const activeStageSet = new Set(activeStage?.gateIds || []);
  const receipt = snapshot?.executionReceipt ?? snapshot?.releaseReadiness?.receipt ?? null;
  const failingReceiptSet = new Set(
    receipt && receipt.exitCode !== 0
      ? (receipt.failingTaskIds || []).map((id) => String(id || '').trim()).filter(Boolean)
      : [],
  );

  const compare = (a: GraphTask, b: GraphTask) => {
    const fa = failingReceiptSet.has(a.id) ? 0 : 1;
    const fb = failingReceiptSet.has(b.id) ? 0 : 1;
    if (fa !== fb) return fa - fb;
    const sa = activeStageSet.has(a.id) ? 0 : 1;
    const sb = activeStageSet.has(b.id) ? 0 : 1;
    if (sa !== sb) return sa - sb;
    const ca = cpSet.has(a.id) ? 0 : 1;
    const cb = cpSet.has(b.id) ? 0 : 1;
    if (ca !== cb) return ca - cb;
    const ua = unlockMap[a.id] || 0;
    const ub = unlockMap[b.id] || 0;
    if (ua !== ub) return ub - ua;
    return a.id.localeCompare(b.id);
  };

  return { compare, failingReceiptSet, activeStage, activeStageSet, cpSet, unlockMap };
}

export function orderRecommendationCandidates<T extends GraphTask>(snapshot: RecommendationSnapshot, tasks: readonly T[]): T[] {
  return [...tasks].sort(recommendationPriority(snapshot).compare);
}

export function recommendNextTasks(snapshot: RecommendationSnapshot | null | undefined, opts: RecommendationOptions = {}) {
  const slots = Math.max(1, Math.min(12, Number(opts.slots) || 3));
  const excludeSeams = new Set((opts.excludeSeams || []).filter(Boolean));
  const stageFilter = opts.stage?.trim().toLowerCase();
  const horizonFilter = opts.horizon?.trim().toLowerCase();
  const selectedRelease = opts.release?.trim();
  const explicitScope = Boolean(stageFilter || horizonFilter || selectedRelease);
  const waveById = snapshot?.plan?.waveById || {};
  const checkpoints = snapshot?.checkpoints || [];
  const selectedStage = stageFilter
    ? checkpoints.find(({ id, code }) => id.toLowerCase() === stageFilter || code.toLowerCase() === stageFilter)
    : undefined;
  const stageTasks = new Set(selectedStage?.gateIds);

  const stageByTask = new Map<string, NonNullable<RecommendationSnapshot['checkpoints']>[number]>();
  for (const c of checkpoints) {
    for (const id of c.gateIds || []) stageByTask.set(id, c);
  }

  const candidates = (snapshot?.tasks || []).filter((t) => {
    if (isDoneTask(t) || waveById[t.id] !== 1) return false;
    if (stageFilter && !stageTasks.has(t.id)) return false;
    if (!explicitScope) return isInDefaultRecommendationScope(t, snapshot?.releaseVocab?.beingCut);
    if (selectedRelease && !hasScopeLabel(t, `release:${selectedRelease}`)) return false;
    return !horizonFilter || recommendationHorizon(t) === horizonFilter;
  });

  const { compare, failingReceiptSet, activeStage, activeStageSet, cpSet, unlockMap } = recommendationPriority(snapshot);
  candidates.sort(compare);

  const usedSeams = new Set(excludeSeams);
  const usedLanes = new Set();
  const pickedIds = new Set();
  const picks: {
    id: string;
    title?: string;
    lane?: string;
    stage: string;
    seam: string;
    criticalPath: boolean;
    unlocks: number;
    reasons: string[];
  }[] = [];
  const skippedForSeam: { id: string; title?: string; seam: string }[] = [];

  function tryPick(t: GraphTask, enforceNewLane: boolean) {
    if (picks.length >= slots || pickedIds.has(t.id)) return;
    if (enforceNewLane && t.lane && usedLanes.has(t.lane)) return;
    if (t.seam && usedSeams.has(t.seam)) {
      if (!skippedForSeam.some((s) => s.id === t.id)) {
        skippedForSeam.push({ id: t.id, title: t.title, seam: t.seam });
      }
      return;
    }
    if (t.seam) usedSeams.add(t.seam);
    if (t.lane) usedLanes.add(t.lane);
    pickedIds.add(t.id);
    const st = stageByTask.get(t.id);
    const reasons = [];
    if (failingReceiptSet.has(t.id)) reasons.push('named by failing verification receipt');
    if (cpSet.has(t.id)) reasons.push('critical-path');
    if (activeStage && activeStageSet.has(t.id)) reasons.push(`active-stage:${activeStage.code}`);
    if (unlockMap[t.id]) reasons.push(`unlocks-${unlockMap[t.id]}`);
    if (t.worktrees?.some(isOwningWorktree)) reasons.push('active-worktree');
    picks.push({
      id: t.id,
      title: t.title,
      lane: t.lane,
      stage: st ? st.code : '',
      seam: t.seam || 'parallel-safe',
      criticalPath: cpSet.has(t.id),
      unlocks: unlockMap[t.id] || 0,
      reasons,
    });
  }

  // Give each lane a turn before picking a second task from it.
  for (const t of candidates) tryPick(t, true);
  for (const t of candidates) tryPick(t, false);

  return {
    activeStage: activeStage ? { id: activeStage.id, code: activeStage.code, name: activeStage.name } : null,
    picks,
    skippedForSeam,
  };
}
