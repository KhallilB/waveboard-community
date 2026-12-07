import { resolveFetchSpec, type TaskSourcePreset } from '../app/task-source.mjs';
import {
  fetchGitRef as defaultFetchGitRef,
  observeLandedCommits as defaultObserveLandedCommits,
  observeMergedPrs as defaultObserveMergedPrs,
  observeOpenPrs as defaultObserveOpenPrs,
  observeWorktrees as defaultObserveWorktrees,
  resolveGitCommit as defaultResolveGitCommit,
  type LandedCommitObservation,
  type PullRequestStatus,
} from '../infra/git-observer.mjs';
import { resolveProjectRoots } from './projects.js';

export type { LandedCommitObservation };

export interface LinkedWorktree {
  path: string;
  branch?: string;
  head?: string;
  dirtyCount?: number;
  aheadCount?: number;
  matchSource?: string;
  taskIds?: readonly string[];
}

export interface TaskPullRequest extends PullRequestStatus {
  number: number;
  title?: string;
  url?: string;
  branch?: string;
  closes?: boolean;
  noClose?: boolean;
  fromHeader?: boolean;
  isDraft?: boolean;
  reviewDecision?: string;
  mergedAt?: string;
}

interface IndexedObservations<T> {
  byId: Record<string, T[]>;
  raw: readonly unknown[];
}

type ObservedWorktrees = IndexedObservations<LinkedWorktree> & { linked?: LinkedWorktree[] };
type ObservedPullRequests = IndexedObservations<TaskPullRequest> & { asOf?: string };
type ObservedLandedCommits = IndexedObservations<LandedCommitObservation> & { resolvedRef: string };
type LastObservedPullRequests = { asOf: string; pullRequests: readonly TaskPullRequest[] };

interface PullRequestObservation {
  open: ObservedPullRequests;
  merged: ObservedPullRequests;
  lastObservedOpen?: ReadonlyMap<string, LastObservedPullRequests>;
}

export interface FetchStatus {
  remote: string;
  ok: boolean;
  error: string;
  fetchedAt: string;
}

export interface BoardGitObservers {
  fetchGitRef?: typeof defaultFetchGitRef;
  observeWorktrees?: typeof defaultObserveWorktrees;
  observeOpenPrs?: typeof defaultObserveOpenPrs;
  observeMergedPrs?: typeof defaultObserveMergedPrs;
  observeLandedCommits?: typeof defaultObserveLandedCommits;
  resolveGitCommit?: typeof defaultResolveGitCommit;
}

type BoardGitConfig = { repo?: string; fetchRemote?: boolean; observePrs?: boolean };

export function createBoardGit(config: BoardGitConfig, observers: BoardGitObservers = {}) {
  const fetchGitRef = observers.fetchGitRef || defaultFetchGitRef;
  const observeWorktrees: (
    repo: string | undefined,
    tasks: Parameters<typeof defaultObserveWorktrees>[1],
    baseRef: string,
  ) => Promise<ObservedWorktrees> = observers.observeWorktrees || defaultObserveWorktrees;
  const observeOpenPrs: (repo: string, knownIds: string[]) => Promise<ObservedPullRequests> =
    observers.observeOpenPrs || defaultObserveOpenPrs;
  const observeMergedPrs: typeof observeOpenPrs = observers.observeMergedPrs || defaultObserveMergedPrs;
  const observeLandedCommitsImpl: (
    repo: string | undefined,
    ref: string,
    knownIds: string[],
    limit?: number,
  ) => Promise<ObservedLandedCommits> = observers.observeLandedCommits || defaultObserveLandedCommits;
  const resolveGitCommit = observers.resolveGitCommit || defaultResolveGitCommit;

  const prCache = new Map<string, PullRequestObservation & { key: string; at: number }>();
  const lastOpen = new Map<string, Map<string, LastObservedPullRequests>>();
  const fetchCache = new Map<string, number>();
  const inFlightFetches = new Map<string, Promise<FetchStatus>>();
  const inFlightPrs = new Map<string, Promise<PullRequestObservation>>();
  const lastFetchStatus = new Map<string, FetchStatus>();

  async function maybeFetchRemote(preset: TaskSourcePreset, force = false) {
    const spec = resolveFetchSpec(preset);
    const { boardRoot: repo } = resolveProjectRoots(preset, config);
    if (!spec || !repo || config.fetchRemote === false) return null;
    const key = `${repo}:${spec.remote}/${spec.branch}`;
    const target = `${spec.remote}/${spec.branch}`;
    const now = Date.now();
    const cachedAt = fetchCache.get(key) || 0;
    if (!force && cachedAt && now - cachedAt < 45000) {
      return lastFetchStatus.get(key) || { remote: target, ok: true, error: '', fetchedAt: new Date(cachedAt).toISOString() };
    }
    if (inFlightFetches.has(key)) return inFlightFetches.get(key)!;

    // Deduplicate concurrent fetches so tabs and polls never race on git ref locks.
    const pending = (async () => {
      const res = await fetchGitRef(repo, spec.remote, spec.branch);
      const finishedAt = Date.now();
      const status = {
        remote: target,
        ok: !!res?.ok,
        error: res?.ok ? '' : (res?.error || 'git fetch failed'),
        fetchedAt: new Date(finishedAt).toISOString(),
      };
      lastFetchStatus.set(key, status);
      // Back off failed fetches too so polls do not re-contend on the same ref lock.
      fetchCache.set(key, finishedAt);
      return status;
    })();
    inFlightFetches.set(key, pending);
    try {
      return await pending;
    } finally {
      inFlightFetches.delete(key);
    }
  }

  function observePullRequests(
    repo: string | undefined,
    knownIds: string[],
    force: boolean,
  ): PullRequestObservation | Promise<PullRequestObservation> {
    if (!repo || config.observePrs === false) return { open: { byId: {}, raw: [] }, merged: { byId: {}, raw: [] } };
    const key = JSON.stringify([repo, [...knownIds].sort()]);
    const inFlight = inFlightPrs.get(key);
    if (inFlight) return inFlight;
    const cached = prCache.get(repo);
    if (!force && cached?.key === key && Date.now() - cached.at < 45000) return cached;

    const pending = Promise.all([
      observeOpenPrs(repo, knownIds).catch((): ObservedPullRequests => ({ byId: {}, raw: [] })),
      observeMergedPrs(repo, knownIds).catch((): ObservedPullRequests => ({ byId: {}, raw: [] })),
    ]).then(([open, merged]) => {
      const prior = lastOpen.get(repo) ?? new Map<string, LastObservedPullRequests>();
      const asOf = open.asOf;
      let superseded = false;
      if (asOf) {
        const observedAt = Date.parse(asOf);
        for (const id of knownIds) {
          const previous = prior.get(id);
          if (previous && Date.parse(previous.asOf) > observedAt) superseded = true;
          else prior.set(id, { asOf, pullRequests: open.byId[id] ?? [] });
        }
        lastOpen.set(repo, prior);
      }
      const lastObservedOpen = new Map<string, LastObservedPullRequests>();
      if (!asOf || superseded) {
        for (const id of knownIds) {
          const previous = prior.get(id);
          if (previous) lastObservedOpen.set(id, previous);
        }
      }
      const result = {
        open: superseded ? { byId: {}, raw: [] } : open,
        merged,
        ...(lastObservedOpen.size ? { lastObservedOpen } : {}),
      };
      if (!superseded) prCache.set(repo, { key, at: Date.now(), ...result });
      return result;
    }).finally(() => {
      inFlightPrs.delete(key);
    });
    inFlightPrs.set(key, pending);
    return pending;
  }

  function observeLandedCommits(
    repo: string | undefined,
    ref: string,
    knownIds: string[],
    limit = 60,
  ): Promise<ObservedLandedCommits> {
    if (!repo || !knownIds.length) return Promise.resolve({ byId: {}, raw: [], resolvedRef: '' });
    return observeLandedCommitsImpl(repo, ref, knownIds, limit);
  }

  return {
    observeWorktrees,
    observePullRequests,
    observeLandedCommits,
    resolveGitCommit,
    maybeFetchRemote,
    clearFetchCache() {
      fetchCache.clear();
    },
    clearCaches() {
      prCache.clear();
      fetchCache.clear();
    },
  };
}
