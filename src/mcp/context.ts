import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBoardService } from '../board/board.js';
import { createNotesStore } from '../board/notes.js';
import { configsDirectory, loadProjectConfigs, matchesProject, projectOrigin, stateSlug as slugify } from '../board/projects.js';
import { DEFAULT_MANIFEST, loadProjectManifest } from '../tasks/manifest.js';
import type { BoardHealth, DocsService, HttpError, McpOptions, McpProject, Snapshot, TaskService, Via } from './types.js';

const DEFAULT_BASE_DIR = path.join(os.homedir(), '.local/share/waveboard');

function buildDirectRepoProject(rawDir: string): McpProject {
  const dir = path.resolve(rawDir);
  let manifest: ReturnType<typeof loadProjectManifest> = null;
  try {
    manifest = loadProjectManifest(dir);
  } catch {
    manifest = null;
  }
  const projectName = manifest?.project || path.basename(dir) || 'waveboard';
  const slug = slugify(projectName);
  return {
    slug,
    filePath: path.join(dir, 'waveboard.json'),
    revision: 'direct-repo',
    config: {
      project: projectName,
      repo: dir,
      watch: false,
      pollPrsMs: 0,
      presets: [
        {
          id: 'default',
          name: projectName,
          source: { type: 'waveboard', repo: dir },
        },
      ],
    },
  };
}

export function createMcpContext(opts: McpOptions = {}) {
  const explicitConfigsDir = opts.configsDir;
  const configsDir = path.resolve(explicitConfigsDir || process.env.WAVEBOARD_CONFIGS_DIR || configsDirectory);
  const directRepoDir = opts.repoDir
    ? path.resolve(opts.repoDir)
    : (process.env.WAVEBOARD_REPO ? path.resolve(process.env.WAVEBOARD_REPO) : '');
  const notesDir = opts.notesDir || path.join(DEFAULT_BASE_DIR, 'notes');
  const defaultHttpBaseUrl = opts.httpBaseUrl !== undefined ? opts.httpBaseUrl : (process.env.WAVEBOARD_URL || 'http://127.0.0.1:4317');
  const httpTimeoutMs = typeof opts.httpTimeoutMs === 'number' ? opts.httpTimeoutMs : 6000;
  const httpRefreshTimeoutMs = typeof opts.httpRefreshTimeoutMs === 'number' ? opts.httpRefreshTimeoutMs : 15000;

  function loadMcpProjects(): McpProject[] {
    if (opts.repoDir && !explicitConfigsDir) {
      return [buildDirectRepoProject(opts.repoDir)];
    }
    const loaded = loadProjectConfigs(configsDir) as McpProject[];
    if (loaded.length > 0) return loaded;
    if (directRepoDir) return [buildDirectRepoProject(directRepoDir)];
    return [];
  }

  const PROJECT_SETUP_HINT = ' Run "waveboard connect <dir>" or pass --repo / WAVEBOARD_REPO.';

  function resolveProject(projectArg: unknown): McpProject {
    const all = loadMcpProjects();
    if (!all.length) throw new Error(`No Waveboard project configs found in ${configsDir}.${PROJECT_SETUP_HINT}`);
    const active = all.filter((entry) => !entry.config.archived);
    if (!projectArg && active[0]) return active[0];
    const q = String(projectArg || '').trim();
    const exact = q && all.find((entry) => entry.slug === q);
    if (exact) return exact;
    const aliases = active.filter((entry) =>
      entry.slug.toLowerCase() === q.toLowerCase() || String(entry.config.project || '').toLowerCase() === q.toLowerCase());
    if (aliases.length === 1) return aliases[0];
    const slugHint = active.length
      ? ` Call list_projects or pass a project slug: ${active.map((entry) => entry.slug).join(', ')}.`
      : ' No active projects are configured.';
    throw new Error(`Unknown or ambiguous project "${projectArg}".${slugHint}${PROJECT_SETUP_HINT}`);
  }

  function getNotesStoreFor(proj: McpProject) {
    const slug = slugify(proj.config.project || proj.slug);
    return createNotesStore(proj.config.notesFile || path.join(notesDir, `${slug}-notes.json`));
  }

  function liveBaseUrl(proj: McpProject) {
    return projectOrigin(proj, defaultHttpBaseUrl);
  }

  async function requestHttp(proj: McpProject, method: string, urlPath: string, body?: unknown, timeoutMs = httpTimeoutMs) {
    const base = liveBaseUrl(proj).replace(/\/+$/, '');
    const url = new URL(base + urlPath);
    if (proj?.config.project) url.searchParams.set('project', proj.config.project);
    const headers = new Headers();
    if (proj) headers.set('X-Waveboard-Project-Slug', proj.slug);
    // The board refuses writes without its own Origin and a JSON body type.
    headers.set('Origin', url.origin);
    if (body !== undefined || method !== 'GET') headers.set('Content-Type', 'application/json');
    return fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: proj?.config.livePort !== undefined ? 'error' : 'follow',
    });
  }

  async function tryHttp<Result>(proj: McpProject, method: string, urlPath: string, body?: unknown, timeoutMs = httpTimeoutMs) {
    if (!liveBaseUrl(proj)) return null;
    try {
      const res = await requestHttp(proj, method, urlPath, body, timeoutMs);
      return res.ok ? (await res.json() as Result) : null;
    } catch {
      return null;
    }
  }

  function matchesLiveSnapshot(proj: McpProject, snapshot: Snapshot | null | undefined, presetId?: string): snapshot is Snapshot {
    return !!snapshot
      && matchesProject(proj, snapshot.project, snapshot.projectSlug)
      && (!presetId || snapshot.activePreset === presetId);
  }

  async function readLiveSnapshot(proj: McpProject, presetId?: string) {
    const qs = presetId ? `?preset=${encodeURIComponent(presetId)}` : '';
    const snapshot = await tryHttp<Snapshot>(proj, 'GET', `/api/board/snapshot${qs}`);
    return matchesLiveSnapshot(proj, snapshot, presetId) ? snapshot : null;
  }

  async function verifyLiveBoard(proj: McpProject, presetId?: string) {
    const health = await tryHttp<BoardHealth>(proj, 'GET', '/api/board/health');
    return Boolean(
      health?.status === 'ok'
      && matchesProject(proj, health.project, health.projectSlug)
      && (!presetId || !Array.isArray(health.presets) || health.presets.includes(presetId)),
    );
  }

  async function callTaskApi<Result extends object>(
    proj: McpProject,
    presetId: string | undefined,
    method: string,
    urlPath: string,
    body: unknown,
    localFn: (service: TaskService) => Result | Promise<Result>,
    allowHttp = true,
  ): Promise<Result & { via: Via }> {
    if (allowHttp && await verifyLiveBoard(proj, presetId)) {
      const res = await requestHttp(proj, method, urlPath, body, httpTimeoutMs);
      const data = await res.json().catch(() => null) as (Result & HttpError) | null;
      if (res.ok) return { via: 'http', ...data } as Result & { via: Via };
      if (res.status !== 404 || data?.code) {
        throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), {
          status: res.status,
          code: data?.code || 'TASK_ERROR',
          ...(data?.currentRevision ? { currentRevision: data.currentRevision } : {}),
          ...(typeof data?.fix === 'string' ? { fix: data.fix } : {}),
          ...(Array.isArray(data?.recommendations) ? { recommendations: data.recommendations } : {}),
        });
      }
    }
    const svc = createBoardService({ ...proj.config, watch: false, pollPrsMs: 0 }, opts.observers);
    try {
      return { via: 'local', ...(await localFn(svc.taskService)) };
    } finally {
      svc.stop();
    }
  }

  async function callDocsApi<Result extends object>(
    proj: McpProject,
    presetId: string | undefined,
    method: string,
    urlPath: string,
    body: unknown,
    localFn: (service: DocsService) => Result | Promise<Result>,
    worktreePath?: string,
  ): Promise<Result & { via: Via }> {
    if (await verifyLiveBoard(proj, presetId)) {
      const res = await requestHttp(proj, method, urlPath, body, httpTimeoutMs);
      const data = await res.json().catch(() => null) as (Result & HttpError) | null;
      if (res.ok) return { via: 'http', ...data } as Result & { via: Via };
      if (res.status !== 404 || data?.code) {
        throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), {
          status: res.status,
          code: data?.code || 'DOCS_ERROR',
        });
      }
    }
    const svc = createBoardService({ ...proj.config, watch: false, pollPrsMs: 0 }, opts.observers);
    const docsOpts = worktreePath !== undefined ? { worktreePath } : undefined;
    try {
      return { via: 'local', ...(await localFn(svc.getDocsService(presetId, docsOpts))) };
    } finally {
      svc.stop();
    }
  }

  function hasDocsCorpus(proj: McpProject, presetId?: string) {
    const preset = proj.config.presets?.find((p) => p.id === presetId) || proj.config.presets?.[0];
    const repoDir = preset?.gitRepo || preset?.source?.repo || preset?.source?.root || proj.config.repo || '';
    if (!repoDir || !fs.existsSync(repoDir)) return false;
    try {
      if (loadProjectManifest(repoDir)) return true;
    } catch {
      return false;
    }
    return fs.existsSync(path.join(repoDir, DEFAULT_MANIFEST.paths.docs));
  }

  async function fetchSnapshot(proj: McpProject, presetId?: string, forceRefresh = false): Promise<{ snapshot: Snapshot; via: Via }> {
    if (forceRefresh) {
      const qs = presetId ? `?preset=${encodeURIComponent(presetId)}` : '';
      const refreshed = await tryHttp<{ snapshot?: Snapshot }>(proj, 'POST', `/api/board/refresh${qs}`, undefined, httpRefreshTimeoutMs);
      const snapshot = refreshed?.snapshot;
      if (matchesLiveSnapshot(proj, snapshot, presetId)) return { snapshot, via: 'http' };
    } else {
      const live = await readLiveSnapshot(proj, presetId);
      if (live) return { snapshot: live, via: 'http' };
    }
    const svc = createBoardService({ ...proj.config, watch: false, pollPrsMs: 0 }, opts.observers);
    try {
      const snapshot = await svc.getSnapshot(presetId, forceRefresh);
      return { snapshot, via: 'local' };
    } finally {
      svc.stop();
    }
  }

  return {
    opts,
    configsDir,
    directRepoDir,
    defaultHttpBaseUrl,
    httpTimeoutMs,
    httpRefreshTimeoutMs,
    loadMcpProjects,
    resolveProject,
    getNotesStoreFor,
    liveBaseUrl,
    requestHttp,
    tryHttp,
    matchesLiveSnapshot,
    readLiveSnapshot,
    verifyLiveBoard,
    callTaskApi,
    callDocsApi,
    hasDocsCorpus,
    fetchSnapshot,
  };
}

export type ToolContext = ReturnType<typeof createMcpContext>;
