import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createTaskSource, resolveFetchSpec, type TaskSourceConfig, type TaskSourceDependencies, type TaskSourceOptions, type TaskSourcePreset,
} from '../app/task-source.mjs';
import { createDocsService, summarizeDocsAudit } from '../docs/service.js';
import { isRepoDone } from '../domain/dependency-trace.mjs';
import { isSafeGitBranch, isSafeGitRemote } from '../domain/git-args.js';
import { DEFAULT_MANIFEST, MANIFEST_FILENAME, loadProjectManifest, loadProjectManifestAtRef, type validateProjectManifest } from './manifest.js';
import { fetchGitRef as defaultFetchGitRef } from '../infra/git-observer.mjs';
import { readGitRefMarkdownFiles } from '../infra/readers.mjs';
import {
  TaskValidationError, allocateChildId, applyTaskPatch, computeTaskRevision,
  normalizeAc, normalizeDeps, normalizeEvidence, parseTaskMarkdown,
  serializeTaskMarkdown, serializeTaskUpdate, validateTask, validateTaskId, type Task, type TaskEvidence, type TaskPatch,
} from './task.js';

type StoreManifest = ReturnType<typeof validateProjectManifest> | typeof DEFAULT_MANIFEST;
type StoreTaskInput = Omit<Parameters<typeof serializeTaskMarkdown>[0], 'id'> & { id?: string | null };
export type TaskMutationResult = { task: Task; file: string; revision: string; previousRevision?: string };
type StoreStep = { step: string; label: string; detail: string; status: string; startedAt: number; durationMs: number };
export interface OpenPrClaimSource {
  number?: number;
  title?: string;
  headRefName?: string;
  branch?: string;
  url?: string;
}

export interface TaskIdClaim {
  id: string;
  source: 'main' | 'worktree' | 'branch' | 'pr';
  detail: string;
  branch?: string;
  worktreePath?: string;
  prNumber?: number;
  prTitle?: string;
  prUrl?: string;
  selfBranch?: boolean;
}

export interface ClaimCollectionOptions {
  repoDir?: string;
  worktreePath?: string;
  excludeTargetWorktree?: boolean;
  subdir: string;
  prefix: string;
  refs?: readonly string[];
  observePrs?: boolean;
  openPrs?: readonly OpenPrClaimSource[] | null;
  listOpenPrs?: ((repoDir: string) => readonly OpenPrClaimSource[] | null) | null;
}

type StoreOptions = TaskSourceOptions & {
  worktreePrefix?: string; verifyCmd?: string; requireTasksDir?: boolean; noReplaceObjects?: boolean;
  now?: string; expectedRevision?: string | null; remote?: string; branch?: string; repoDir?: string;
  postCloseCommands?: readonly string[]; allowedPostCloseCommands?: readonly string[];
  sign?: boolean; push?: boolean; fetch?: boolean; expectedBase?: string;
  onProgress?: ((step: StoreStep, steps: readonly StoreStep[]) => void) | null;
  observePrs?: boolean; openPrs?: readonly OpenPrClaimSource[] | null;
  listOpenPrs?: ((repoDir: string) => readonly OpenPrClaimSource[] | null) | null;
  forceId?: boolean; skipIdReservation?: boolean;
};
type CloseTaskTarget = string | { id: string; closingPrs?: readonly { number?: number }[]; closeVia?: 'children' };

const execFileAsync = promisify(execFile);
const EXEC_ENV = {
  ...process.env, CI: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
  PATH: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:${process.env.HOME || ''}/.local/share/mise/shims:${process.env.HOME || ''}/.local/bin:${process.env.PATH || ''}`,
};
const STR_FIELDS = ['parent', 'kind', 'area', 'vertical', 'slice', 'milestone', 'release', 'horizon', 'maturity', 'priority', 'lane', 'seam'] as const;

const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { status, code, ...extra });
const mapDomainError = (err: unknown) => !(err instanceof TaskValidationError) ? err
  : fail(err.code === 'AC_NOT_FOUND' ? 404 : err.code === 'AC_FROZEN' ? 409 : 400, err.code, err.message, err.details ? { details: err.details } : {});
const sortById = (tasks: Task[]) => tasks.sort((a, b) => a.id.localeCompare(b.id));
const gitAsync = (cwd: string, args: string[], env = EXEC_ENV, timeout = 30000) => execFileAsync('git', ['-C', cwd, ...args], { cwd, timeout, env, maxBuffer: 10 * 1024 * 1024 });
const toCommandList = (raw: readonly string[] | undefined): string[] =>
  Array.isArray(raw) ? raw.filter((cmd): cmd is string => typeof cmd === 'string' && cmd.length > 0) : [];

// Exact-string allowlist check prevents untrusted repo manifests from executing arbitrary shell commands.
function resolveAuthorizedPostCloseCommands(
  projectCommands: readonly string[],
  projectOwnsDocs: boolean,
  configuredCommands: readonly string[] | undefined,
  configuredAllowlist: readonly string[] | undefined,
): { ok: true; commands: string[] } | { ok: false; unallowlisted: string[] } {
  const localCommands = toCommandList(configuredCommands);
  const allowed = new Set<string>([...toCommandList(configuredAllowlist), ...localCommands]);
  if ((projectOwnsDocs || configuredCommands === undefined) && projectCommands.length) {
    const unallowlisted = [...new Set(projectCommands.filter((cmd) => !allowed.has(cmd)))];
    if (unallowlisted.length) return { ok: false, unallowlisted };
  }
  const commands = projectOwnsDocs
    ? [...projectCommands, ...localCommands.filter((cmd) => !projectCommands.includes(cmd))]
    : configuredCommands !== undefined
      ? localCommands
      : [...projectCommands];
  return { ok: true, commands };
}

function formatUnallowlistedPostCloseError(unallowlisted: readonly string[]): string {
  const listed = unallowlisted.map((cmd) => `\`${cmd}\``).join(', ');
  return `Refusing to run unallowlisted repository postCloseCommands: ${listed}. Add each exact command string to "allowedPostCloseCommands" (or "postCloseCommands") in your local project config (~/.local/share/waveboard/configs/<slug>.json) to opt in.`;
}

function summarizeCommandFailure(error: unknown, fallback = 'command failed'): string {
  const err = error as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string } | null;
  const raw = [err?.stderr, err?.stdout].filter(Boolean).join('\n');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return String(err?.message || fallback).trim().split(/\r?\n/)[0] || fallback;
  const picked = lines.slice(0, 3).join(' | ');
  return picked.length > 360 ? `${picked.slice(0, 357)}...` : picked;
}

function selectCompletedParents(
  tasks: readonly { id: string; parent?: string; status?: string }[],
  closingIds: readonly string[],
  requestedParents?: ReadonlySet<string>,
): string[] {
  const open = new Map<string, { id: string; parent?: string; status?: string }>();
  const remainingChildren = new Map<string, number>();
  for (const task of tasks) {
    const done = isRepoDone(task);
    if (!done) open.set(task.id, task);
    if (task.parent) remainingChildren.set(task.parent, (remainingChildren.get(task.parent) ?? 0) + (done ? 0 : 1));
  }
  const parents: string[] = [];
  const completed = new Set(closingIds.filter((id) => open.has(id) && !remainingChildren.has(id)));
  const addParent = (id: string) => {
    if (remainingChildren.get(id) === 0 && open.has(id) && (!requestedParents || requestedParents.has(id))) {
      parents.push(id);
      completed.add(id);
    }
  };
  for (const id of remainingChildren.keys()) addParent(id);
  for (const id of completed) {
    const parent = open.get(id)?.parent;
    if (!parent) continue;
    remainingChildren.set(parent, remainingChildren.get(parent)! - 1);
    addParent(parent);
  }
  return parents;
}

async function linkCloseoutDependencies(repo: string, tempRoot: string) {
  let installed = path.join(repo, 'node_modules');
  if (!fs.existsSync(installed)) {
    const { stdout } = await gitAsync(repo, ['rev-parse', '--git-common-dir']);
    const commonDir = path.resolve(repo, stdout.trim());
    if (path.basename(commonDir) !== '.git') return;
    installed = path.join(path.dirname(commonDir), 'node_modules');
  }
  if (fs.existsSync(installed)) fs.symlinkSync(fs.realpathSync(installed), path.join(tempRoot, 'node_modules'), 'junction');
}

// Resolves symlinks across both existing ancestors and dangling leaf links so escapes fail closed.
function safeRealpath(target: string, depth = 0): string {
  if (depth > 16) throw fail(400, 'PATH_OUTSIDE_TASKS_DIR', 'Symlink resolution exceeded safety limit');
  const abs = path.resolve(target);
  try { return fs.realpathSync(abs); } catch {
    try {
      if (fs.lstatSync(abs).isSymbolicLink()) return safeRealpath(path.resolve(safeRealpath(path.dirname(abs), depth + 1), fs.readlinkSync(abs)), depth + 1);
    } catch {}
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(safeRealpath(parent, depth + 1), path.basename(abs));
  }
}

function normalizeSubdir(raw: unknown) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const bad = !s || s.includes('\0') || path.isAbsolute(s) || path.posix.isAbsolute(s) || /^[a-zA-Z]:|^\\\\|^\//.test(s) || s.split(/[/\\]+/).includes('..');
  const norm = bad ? '' : path.posix.normalize(s.replace(/\\/g, '/')).replace(/\/+$/, '');
  if (!norm || norm === '.' || !path.posix.resolve('/repo', norm).startsWith('/repo/')) {
    throw fail(400, 'PATH_OUTSIDE_TASKS_DIR', `tasksSubdir escapes repository root: "${raw}"`);
  }
  return norm;
}

function resolveContainedTasksDir(rootReal: string, subdir: string, createDir = false) {
  const norm = normalizeSubdir(subdir);
  const candidate = path.resolve(rootReal, norm);
  let realDir = safeRealpath(candidate);
  const check = (p: string) => { if (!p.startsWith(rootReal + path.sep)) throw fail(400, 'PATH_OUTSIDE_TASKS_DIR', `Tasks directory escapes repository root: "${norm}"`); };
  check(candidate); check(realDir);
  if (createDir) { fs.mkdirSync(realDir, { recursive: true }); realDir = safeRealpath(candidate); check(realDir); }
  return { tasksDir: realDir, normSubdir: norm };
}

function assertValidTaskId(id: unknown, prefix: string) {
  const check = validateTaskId(id, prefix);
  if (!check.ok) throw fail(400, check.code, check.error);
  return check.id;
}

function resolveContainedTaskFile(rootReal: string, subdir: string, id: unknown, prefix: string, createDir = false) {
  const validId = assertValidTaskId(id, prefix);
  const { tasksDir, normSubdir } = resolveContainedTasksDir(rootReal, subdir, createDir);
  const realTarget = safeRealpath(path.resolve(tasksDir, `${validId}.md`));
  if (!realTarget.startsWith(tasksDir + path.sep) || path.dirname(realTarget) !== tasksDir) {
    throw fail(400, 'PATH_OUTSIDE_TASKS_DIR', `Task file escapes tasks directory: "${validId}"`);
  }
  return { tasksDir, filePath: realTarget, relPath: path.posix.join(normSubdir, `${validId}.md`) };
}

function writeFileAtomic(filePath: string, content: string, mode: 'create' | 'replace' = 'replace') {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    // Linking publishes the complete file without replacing a competing creation.
    if (mode === 'create') fs.linkSync(tmpPath, filePath);
    else fs.renameSync(tmpPath, filePath);
  } finally {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
  }
}

export function allocateTopLevelId(prefix: string, existingIds: readonly string[]) {
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)(?:\\.|$)`);
  let maxNum = 0, width = 3;
  for (const id of existingIds) {
    const m = typeof id === 'string' ? id.match(re) : null;
    if (!m) continue;
    const num = Number(m[1]);
    if (Number.isSafeInteger(num)) { maxNum = Math.max(maxNum, num); width = Math.max(width, m[1].length); }
  }
  return `${prefix}-${String(maxNum + 1).padStart(width, '0')}`;
}

const GIT_ENV_STRIP = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'];
const OPEN_PR_CACHE_TTL_MS = 15_000;
const OPEN_PR_CACHE_MAX = 32;
const openPrCache = new Map<string, { at: number; prs: OpenPrClaimSource[] }>();

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function canonicalTaskIdKey(id: string, prefix: string) {
  const m = id.match(new RegExp(`^(${escapeRegExp(prefix)})-(\\d+(?:\\.\\d+)*)$`, 'i'));
  if (!m) return id.toUpperCase();
  return `${prefix.toUpperCase()}-${m[2].split('.').map((seg) => String(Number(seg))).join('.')}`;
}

export function extractPrefixTaskIds(text: unknown, prefix: string): string[] {
  if (typeof text !== 'string' || !text || !prefix) return [];
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(prefix)}-(\\d+(?:\\.\\d+)*)(?![A-Za-z0-9])`, 'gi');
  const seen = new Set<string>(), out: string[] = [];
  for (const m of text.matchAll(re)) {
    const id = `${prefix}-${m[1]}`;
    if (!seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out;
}

function cleanClaimExecEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GH_PROMPT_DISABLED: '1' };
  for (const k of GIT_ENV_STRIP) delete env[k];
  const fallback = [path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', `${process.env.HOME || ''}/.local/share/mise/shims`, `${process.env.HOME || ''}/.local/bin`];
  const cur = env.PATH || '';
  env.PATH = [cur, ...fallback.filter((p) => p && !cur.split(path.delimiter).includes(p))].filter(Boolean).join(path.delimiter);
  return env;
}

function runGitSync(cwd: string, args: string[], timeout = 3000): string | null {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      cwd, encoding: 'utf8', env: cleanClaimExecEnv(), timeout, maxBuffer: 5 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch { return null; }
}

function hasRemoteGitHost(gitRoot: string): boolean {
  const out = runGitSync(gitRoot, ['remote', '-v']);
  if (!out) return false;
  for (const line of out.split(/\r?\n/)) {
    const url = line.match(/^\S+\s+(\S+)\s+\(fetch\)$/)?.[1] || '';
    if (url && (/^(?:https?|ssh|git):\/\//i.test(url) || /^[^/\\]+@[^:/\\]+:/.test(url))) return true;
  }
  return false;
}

function parsePorcelainWorktrees(out: string) {
  const entries: { path: string; branch: string; bare: boolean }[] = [];
  let cur = { path: '', branch: '', bare: false };
  const flush = () => { if (cur.path) entries.push({ ...cur }); cur = { path: '', branch: '', bare: false }; };
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) { flush(); continue; }
    if (line === 'bare') { cur.bare = true; continue; }
    const idx = line.indexOf(' ');
    if (idx === -1) continue;
    const key = line.slice(0, idx), val = line.slice(idx + 1);
    if (key === 'worktree') cur.path = val;
    else if (key === 'branch') cur.branch = val.trim().replace(/^refs\/heads\//, '');
  }
  flush();
  return entries;
}

function readOpenPrsSync(gitRoot: string): OpenPrClaimSource[] | null {
  if (!hasRemoteGitHost(gitRoot)) return [];
  const commonDir = runGitSync(gitRoot, ['rev-parse', '--git-common-dir']);
  const resolvedCommon = safeRealpath(commonDir ? path.resolve(gitRoot, commonDir) : gitRoot);
  const cacheKey = `${resolvedCommon}\0${process.env.PATH || ''}`;
  const cached = openPrCache.get(cacheKey);
  if (cached && Date.now() - cached.at < OPEN_PR_CACHE_TTL_MS) return cached.prs;
  try {
    const out = execFileSync(
      'gh',
      ['pr', 'list', '--state', 'open', '--limit', '1000', '--json', 'number,title,headRefName,url'],
      { cwd: gitRoot, encoding: 'utf8', env: cleanClaimExecEnv(), timeout: 4000, maxBuffer: 5 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const parsed = JSON.parse(out) as unknown;
    if (!Array.isArray(parsed)) return null;
    const prs = parsed.filter((p): p is OpenPrClaimSource => Boolean(p && typeof p === 'object'));
    openPrCache.set(cacheKey, { at: Date.now(), prs });
    if (openPrCache.size > OPEN_PR_CACHE_MAX) {
      const oldest = openPrCache.keys().next();
      if (!oldest.done) openPrCache.delete(oldest.value);
    }
    return prs;
  } catch { return null; }
}

export function collectClaimedTaskIds(opts: ClaimCollectionOptions): { ids: string[]; claims: TaskIdClaim[] } {
  const { prefix, subdir, refs = [], observePrs, openPrs, listOpenPrs } = opts;
  const normSubdir = normalizeSubdir(subdir);
  const claims: TaskIdClaim[] = [], ids = new Set<string>();
  const addClaim = (claim: TaskIdClaim) => { ids.add(claim.id); claims.push(claim); };

  let gitRoot: string | null = null;
  let fallbackDir = '';
  for (const dir of [opts.worktreePath, opts.repoDir]) {
    if (!dir || !fs.existsSync(dir)) continue;
    if (!fallbackDir) fallbackDir = dir;
    gitRoot = runGitSync(dir, ['rev-parse', '--show-toplevel']);
    if (gitRoot) break;
  }
  const targetDir = opts.worktreePath || opts.repoDir || '';
  const targetReal = opts.excludeTargetWorktree !== false && targetDir && fs.existsSync(targetDir) ? safeRealpath(targetDir) : '';
  const currentBranch = targetReal ? (runGitSync(targetReal, ['symbolic-ref', '--short', '-q', 'HEAD']) || '') : '';

  if (gitRoot) {
    const candidateRefs = [...new Set(['main', 'origin/main', ...refs].filter((r) => r && !r.startsWith('-') && !/[\s\u0000]/.test(r)))];
    const seenTrees = new Set<string>();
    for (const refName of candidateRefs) {
      const sha = runGitSync(gitRoot, ['rev-parse', '--verify', '--quiet', `${refName}^{commit}`]);
      if (!sha || seenTrees.has(sha)) continue;
      seenTrees.add(sha);
      const treeOut = runGitSync(gitRoot, ['ls-tree', '--name-only', `${sha}:${normSubdir}`]);
      if (!treeOut) continue;
      for (const name of treeOut.split(/\r?\n/).map((l) => l.trim())) {
        if (!name.endsWith('.md')) continue;
        const check = validateTaskId(name.slice(0, -3), prefix);
        if (check.ok) addClaim({ id: check.id, source: 'main', branch: refName, detail: `branch "${refName}"` });
      }
    }

    const wtOut = runGitSync(gitRoot, ['worktree', 'list', '--porcelain']);
    for (const wt of wtOut ? parsePorcelainWorktrees(wtOut) : []) {
      if (wt.bare || !fs.existsSync(wt.path)) continue;
      const wtReal = safeRealpath(wt.path);
      const isCurrent = Boolean(targetReal && wtReal === targetReal);
      const detail = wt.branch ? `worktree "${wtReal}" (branch "${wt.branch}")` : `worktree "${wtReal}" (detached)`;
      if (!isCurrent) {
        try {
          const { tasksDir } = resolveContainedTasksDir(wtReal, normSubdir, false);
          if (fs.existsSync(tasksDir)) {
            for (const f of fs.readdirSync(tasksDir)) {
              if (!f.endsWith('.md')) continue;
              const check = validateTaskId(f.slice(0, -3), prefix);
              if (check.ok) addClaim({ id: check.id, source: 'worktree', branch: wt.branch || undefined, worktreePath: wtReal, detail });
            }
          }
        } catch {}
      }
      for (const id of extractPrefixTaskIds(`${wt.branch} ${path.basename(wtReal)}`, prefix)) {
        addClaim({ id, source: 'worktree', branch: wt.branch || undefined, worktreePath: wtReal, detail, ...(isCurrent ? { selfBranch: true } : {}) });
      }
    }

    const refsOut = runGitSync(gitRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    for (const branch of refsOut ? refsOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : []) {
      const selfBranch = Boolean(currentBranch && branch === currentBranch);
      for (const id of extractPrefixTaskIds(branch, prefix)) {
        addClaim({ id, source: 'branch', branch, detail: `branch "${branch}"`, ...(selfBranch ? { selfBranch: true } : {}) });
      }
    }
  }

  const prDisabled = observePrs === false || process.env.WAVEBOARD_DISABLE_PR_LOOKUP === '1' || process.env.WAVEBOARD_OFFLINE === '1';
  let prs: readonly OpenPrClaimSource[] | null = null;
  if (Array.isArray(openPrs)) prs = openPrs;
  else if (!prDisabled) {
    if (typeof listOpenPrs === 'function') {
      try { prs = listOpenPrs(gitRoot || fallbackDir) || null; } catch { prs = null; }
    } else if (gitRoot) {
      prs = readOpenPrsSync(gitRoot);
    }
  }
  for (const pr of prs || []) {
    const branch = typeof pr.headRefName === 'string' ? pr.headRefName : (typeof pr.branch === 'string' ? pr.branch : '');
    const title = typeof pr.title === 'string' ? pr.title : '';
    const prNumber = typeof pr.number === 'number' && Number.isSafeInteger(pr.number) && pr.number > 0 ? pr.number : undefined;
    const label = prNumber ? `PR #${prNumber}` : 'open PR';
    const ctx = [branch && `branch "${branch}"`, title && `"${title}"`].filter(Boolean).join(', ');
    const detail = ctx ? `${label} (${ctx})` : label;
    for (const id of extractPrefixTaskIds(`${branch} ${title}`, prefix)) {
      addClaim({
        id, source: 'pr', detail,
        ...(branch ? { branch } : {}), ...(prNumber ? { prNumber } : {}),
        ...(title ? { prTitle: title } : {}), ...(typeof pr.url === 'string' && pr.url ? { prUrl: pr.url } : {}),
      });
    }
  }

  return { ids: [...ids], claims };
}

export function assertNoClaimedIdConflict(id: string, prefix: string, claims: readonly TaskIdClaim[]) {
  const key = canonicalTaskIdKey(id, prefix);
  const matched = claims.filter((c) => !c.selfBranch && canonicalTaskIdKey(c.id, prefix) === key);
  if (!matched.length) return;
  const worktreeBranches = new Set(matched.filter((c) => c.source === 'worktree' && c.branch).map((c) => c.branch));
  const seen = new Set<string>(), conflicts: Omit<TaskIdClaim, 'id' | 'selfBranch'>[] = [];
  for (const c of matched) {
    if ((c.source === 'branch' || c.source === 'main') && c.branch && worktreeBranches.has(c.branch)) continue;
    if (seen.has(c.detail)) continue;
    seen.add(c.detail);
    const { id: _id, selfBranch: _self, ...entry } = c;
    conflicts.push(entry);
  }
  const summary = conflicts.map((c) => c.detail).join(', ');
  throw fail(409, 'TASK_ID_CONFLICT', `Task ID "${id}" is already claimed by ${summary}.`, {
    taskId: id,
    conflicts,
    details: { taskId: id, conflicts },
  });
}

function assertValidTask(task: Parameters<typeof validateTask>[0], manifest: StoreManifest) {
  const res = validateTask(task, manifest);
  if (!res.ok) throw fail(400, res.errors[0]?.code || 'INVALID_TASK', res.errors.map((e) => `${e.field}: ${e.message}`).join('; '), { errors: res.errors });
}

function makeStepTracker(onProgress: StoreOptions['onProgress'] | null) {
  const steps: StoreStep[] = [], emit = (e: StoreStep) => { try { onProgress?.({ ...e }, steps.map((s) => ({ ...s }))); } catch {} };
  return {
    steps,
    start(step: string, label: string, detail = '') { const e = { step, label, detail, status: 'running', startedAt: Date.now(), durationMs: 0 }; steps.push(e); emit(e); return e; },
    finish(e: StoreStep, status: string, detail?: string) { e.status = status; if (detail !== undefined) e.detail = detail; e.durationMs = Math.max(0, Date.now() - e.startedAt); emit(e); return e; },
  };
}

function readGitRefTasks(repoRoot: string, ref: string, subdir: string, parseOpts: Parameters<typeof parseTaskMarkdown>[2], opts: StoreOptions = {}) {
  const tasks = readGitRefMarkdownFiles(
    repoRoot,
    ref,
    subdir,
    {
      requireTasksDir: opts.requireTasksDir,
      noReplaceObjects: opts.noReplaceObjects,
      env: EXEC_ENV,
      cacheTag: 'waveboard',
      cacheKeyExtra: parseOpts,
    },
    (content, rel) => parseTaskMarkdown(content, rel, parseOpts),
  );
  return sortById(tasks);
}

export function assertRepoWorktreePath(worktreePath: unknown, repoRoot: string | undefined): string {
  if (typeof worktreePath !== 'string' || !worktreePath.trim() || worktreePath.includes('\0')) {
    throw fail(400, 'INVALID_WORKTREE_PATH', 'worktreePath must be a non-empty directory path');
  }
  let wtReal: string;
  try {
    wtReal = fs.realpathSync(worktreePath);
    if (!fs.statSync(wtReal).isDirectory()) throw new Error('not a directory');
  } catch {
    throw fail(400, 'INVALID_WORKTREE_PATH', `worktreePath does not exist or is not a directory: "${worktreePath}"`);
  }
  if (!repoRoot || !fs.existsSync(repoRoot)) {
    throw fail(403, 'INVALID_WORKTREE_PATH', 'worktreePath is outside the configured repository.');
  }
  let repoReal: string;
  try {
    repoReal = fs.realpathSync(repoRoot);
  } catch {
    throw fail(403, 'INVALID_WORKTREE_PATH', 'worktreePath is outside the configured repository.');
  }
  if (wtReal === repoReal) return wtReal;
  // Query linked worktrees only from the trusted repo so untrusted paths are never read.
  const wtOut = runGitSync(repoReal, ['worktree', 'list', '--porcelain']);
  if (wtOut) {
    for (const entry of parsePorcelainWorktrees(wtOut)) {
      if (entry.bare || !entry.path) continue;
      if (safeRealpath(entry.path) === wtReal) return wtReal;
    }
  }
  throw fail(403, 'INVALID_WORKTREE_PATH', `worktreePath is outside the configured repository: "${worktreePath}"`);
}

export function createWaveboardSource(preset: TaskSourcePreset = {}, config: TaskSourceConfig = {}, deps: TaskSourceDependencies = {}) {
  const src = preset.source || {};
  const repoRoot = src.repo || src.root || config.repo || '';
  const ref = typeof src.ref === 'string' && src.ref.trim() ? src.ref.trim() : '';
  const fetchGitRef = deps.fetchGitRef || defaultFetchGitRef;
  const getManifest = (dir: string): StoreManifest => (dir ? loadProjectManifest(dir) : null) || DEFAULT_MANIFEST;
  const getSubdir = (manifest: StoreManifest) => normalizeSubdir(src.tasksSubdir || manifest.paths.tasks);
  const parseOptsFor = (manifest: StoreManifest, opts: StoreOptions = {}) => ({
    worktreePrefix: opts.worktreePrefix ?? config.worktreePrefix ?? manifest.board.worktreePrefix,
    verifyCmd: opts.verifyCmd ?? preset.verifyCmd ?? config.verifyCmd,
  });

  function resolveRealDir(dir: unknown, code: string, label: string) {
    if (typeof dir !== 'string' || !dir.trim()) throw fail(400, code, `${label} must be a non-empty directory path`);
    try { const real = fs.realpathSync(dir); if (fs.statSync(real).isDirectory()) return real; } catch {}
    throw fail(400, code, `${label} does not exist or is not a directory: "${dir}"`);
  }

  function resolveWritableRoot(opts: StoreOptions = {}) {
    if (ref && !opts?.worktreePath) throw fail(409, 'READ_ONLY_REF', 'Preset is pinned to a read-only git ref; pass worktreePath to mutate tasks.');
    return opts?.worktreePath ? assertRepoWorktreePath(opts.worktreePath, repoRoot) : resolveRealDir(repoRoot, 'INVALID_REPO_PATH', 'repo');
  }

  function readWorkingTreeTasks(rootDir: string, opts: StoreOptions = {}) {
    if (!rootDir || !fs.existsSync(rootDir)) { if (opts.requireTasksDir) throw fail(400, 'TASKS_DIR_MISSING', 'Repository directory not found'); return []; }
    const rootReal = resolveRealDir(rootDir, 'INVALID_REPO_PATH', 'repo'), manifest = getManifest(rootReal);
    const { tasksDir, normSubdir } = resolveContainedTasksDir(rootReal, getSubdir(manifest), false);
    if (!fs.existsSync(tasksDir)) { if (opts.requireTasksDir) throw fail(400, 'TASKS_DIR_MISSING', `Tasks directory missing: "${normSubdir}"`); return []; }
    const parseOpts = parseOptsFor(manifest, opts), tasks = [];
    for (const f of fs.readdirSync(tasksDir).filter((n) => n.endsWith('.md')).sort()) {
      const realFile = safeRealpath(path.join(tasksDir, f));
      if (!realFile.startsWith(tasksDir + path.sep) || path.dirname(realFile) !== tasksDir) {
        throw fail(400, 'PATH_OUTSIDE_TASKS_DIR', `Task file symlink escapes tasks directory: "${f}"`);
      }
      if (fs.statSync(realFile).isFile()) tasks.push(parseTaskMarkdown(fs.readFileSync(realFile, 'utf8'), path.posix.join(normSubdir, f), parseOpts));
    }
    return sortById(tasks);
  }

  function listTasks(opts: StoreOptions = {}) {
    if (opts.worktreePath) return readWorkingTreeTasks(resolveWritableRoot({ worktreePath: opts.worktreePath }), opts);
    if (ref) { const m = getManifest(repoRoot); return readGitRefTasks(repoRoot, ref, getSubdir(m), parseOptsFor(m, opts), opts); }
    return readWorkingTreeTasks(repoRoot, opts);
  }

  function getTask(id: string, opts: StoreOptions = {}) {
    const readRoot = opts.worktreePath ? resolveWritableRoot({ worktreePath: opts.worktreePath }) : repoRoot;
    const manifest = getManifest(readRoot);
    assertValidTaskId(id, manifest.tickets.idPrefix);
    if (ref && !opts.worktreePath) return listTasks(opts).find((t) => t.id === id) || null;
    if (!readRoot || !fs.existsSync(readRoot)) return null;
    const { filePath, relPath } = resolveContainedTaskFile(resolveRealDir(readRoot, 'INVALID_REPO_PATH', 'repo'), getSubdir(manifest), id, manifest.tickets.idPrefix, false);
    return fs.existsSync(filePath) ? parseTaskMarkdown(fs.readFileSync(filePath, 'utf8'), relPath, parseOptsFor(manifest, opts)) : null;
  }

  function createTask(input: StoreTaskInput = {}, opts: StoreOptions = {}): TaskMutationResult {
    const rootReal = resolveWritableRoot(opts), manifest = getManifest(rootReal), subdir = getSubdir(manifest), prefix = manifest.tickets.idPrefix || 'TASK';
    const { tasksDir } = resolveContainedTasksDir(rootReal, subdir, false);
    const existingIds = fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)) : [];
    const claimed = opts.skipIdReservation ? { ids: [], claims: [] } : collectClaimedTaskIds({
      repoDir: repoRoot || rootReal,
      worktreePath: opts.worktreePath,
      subdir,
      prefix,
      refs: [ref, manifest.board.defaultRef].filter(Boolean),
      observePrs: opts.observePrs ?? (config as { observePrs?: boolean }).observePrs,
      openPrs: opts.openPrs,
      listOpenPrs: opts.listOpenPrs ?? (deps.listOpenPrs as ClaimCollectionOptions['listOpenPrs']),
    });
    const explicitId = input.id !== undefined && input.id !== null && input.id !== '';
    const reservedIds = [...existingIds, ...claimed.ids];
    let id: string;
    if (explicitId) {
      id = assertValidTaskId(input.id, prefix);
    } else if (input.parent) {
      assertValidTaskId(input.parent, prefix);
      id = allocateChildId(input.parent, reservedIds);
    } else {
      id = allocateTopLevelId(prefix, reservedIds);
    }

    const checkTarget = resolveContainedTaskFile(rootReal, subdir, id, prefix, false);
    let exists = false;
    try { fs.lstatSync(checkTarget.filePath); exists = true; } catch {}
    if (exists) throw fail(409, 'TASK_EXISTS', `Task "${id}" already exists`);
    if (explicitId && !opts.forceId && !opts.skipIdReservation) assertNoClaimedIdConflict(id, prefix, claimed.claims);
    const { filePath, relPath } = resolveContainedTaskFile(rootReal, subdir, id, prefix, true);

    const now = opts.now || new Date().toISOString(), statuses = manifest.tickets.statuses || ['Draft', 'To Do', 'In Progress', 'Done'];
    let candidate: Parameters<typeof serializeTaskMarkdown>[0];
    try {
      const typedDeps = normalizeDeps(input.typedDeps ?? input.deps);
      candidate = {
        id, title: input.title, status: input.status ?? (statuses.includes('Draft') ? 'Draft' : statuses[0]), ordinal: input.ordinal ?? null,
        deps: typedDeps.map((d) => d.id), typedDeps, docs: Array.isArray(input.docs) ? [...input.docs] : [],
        evidence: normalizeEvidence(input.evidence), ac: normalizeAc(input.ac), readiness: input.readiness ? { ...input.readiness } : null,
        labels: Array.isArray(input.labels) ? [...input.labels] : [], aliases: Array.isArray(input.aliases) ? [...input.aliases] : [],
        externalRef: input.externalRef ? { ...input.externalRef } : null, createdAt: input.createdAt || now, updatedAt: input.updatedAt || now,
        sections: input.sections ? { ...input.sections } : {}, extra: input.extra ? { ...input.extra } : {},
      };
      for (const k of STR_FIELDS) candidate[k] = typeof input[k] === 'string' ? input[k] : '';
    } catch (err) { throw mapDomainError(err); }

    assertValidTask(candidate, manifest);
    const raw = serializeTaskMarkdown(candidate);
    try { writeFileAtomic(filePath, raw, 'create'); }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'EEXIST') throw fail(409, 'TASK_EXISTS', `Task "${id}" already exists`);
      throw cause;
    }
    const task = parseTaskMarkdown(raw, relPath, parseOptsFor(manifest, opts));
    return { task, file: relPath, revision: task.revision };
  }

  function updateTask(id: string, patch: TaskPatch = {}, opts: StoreOptions = {}): TaskMutationResult {
    const rootReal = resolveWritableRoot(opts), manifest = getManifest(rootReal);
    const { filePath, relPath } = resolveContainedTaskFile(rootReal, getSubdir(manifest), id, manifest.tickets.idPrefix, false);
    if (!fs.existsSync(filePath)) throw fail(404, 'TASK_NOT_FOUND', `Task "${id}" not found`);
    const raw = fs.readFileSync(filePath, 'utf8'), previousRevision = computeTaskRevision(raw);
    const parseOpts = parseOptsFor(manifest, opts), currentTask = parseTaskMarkdown(raw, relPath, parseOpts);
    if (opts.expectedRevision !== undefined && opts.expectedRevision !== null && opts.expectedRevision !== previousRevision) {
      throw fail(409, 'REVISION_CONFLICT', `Revision conflict on "${id}"`, { currentRevision: previousRevision, task: currentTask });
    }
    let nextTask;
    try { nextTask = applyTaskPatch(currentTask, patch, { ...manifest.tickets, ...(opts.now ? { now: opts.now } : {}) }); }
    catch (err) { throw mapDomainError(err); }
    assertValidTask(nextTask, manifest);
    const nextRaw = serializeTaskUpdate(nextTask, raw);
    writeFileAtomic(filePath, nextRaw);
    const task = parseTaskMarkdown(nextRaw, relPath, parseOpts);
    return { task, file: relPath, revision: task.revision, previousRevision };
  }

  function toggleAc(id: string, acId: string, done: boolean, proof: TaskEvidence | null = null, opts: StoreOptions = {}) {
    const patch = { toggleAc: { id: acId, done: Boolean(done) }, ...(proof && typeof proof === 'object' ? { addEvidence: [proof] } : {}) };
    const { task, file, revision } = updateTask(id, patch, opts);
    return { task, file, revision };
  }

  async function closeTasks(targets: readonly CloseTaskTarget[] = [], opts: StoreOptions = {}) {
    const spec = resolveFetchSpec({ ...preset, source: { type: 'waveboard', ...src } }) || { remote: 'origin', branch: 'main' };
    const remote = opts.remote || spec.remote, branch = opts.branch || spec.branch;
    const destinationRef = `refs/remotes/${remote}/${branch}`;
    const transactionEnv = { ...EXEC_ENV, GIT_NO_REPLACE_OBJECTS: '1' };
    const gitRepo = opts.repoDir || preset.gitRepo || repoRoot;
    const configuredCommands = opts.postCloseCommands ?? preset.postCloseCommands ?? config.postCloseCommands;
    const configuredAllowlist = opts.allowedPostCloseCommands ?? preset.allowedPostCloseCommands ?? config.allowedPostCloseCommands;
    const sign = opts.sign ?? (config.signCloseCommit !== false), push = opts.push !== false;
    const tracker = makeStepTracker(opts.onProgress || null);
    const abort = (entry: StoreStep | null, status: number, error: string) => { if (entry) tracker.finish(entry, 'error', error); return { ok: false as const, status, error, steps: tracker.steps }; };

    if (!gitRepo || !fs.existsSync(gitRepo)) return abort(null, 400, 'Repository path not found');
    if (!isSafeGitRemote(remote) || !isSafeGitBranch(branch)) return abort(null, 400, 'Invalid git remote or branch');
    if (!Array.isArray(targets) || !targets.length) return abort(null, 400, 'At least one task target is required');
    if (opts.fetch !== false) {
      const sFetch = tracker.start('fetch', `Fetch ${remote}/${branch}`);
      const fetched = await fetchGitRef(gitRepo, remote, branch);
      if (!fetched.ok) return abort(sFetch, 502, `Could not fetch ${remote}/${branch}: ${fetched.error}`);
      tracker.finish(sFetch, 'ok', `Synced ${remote}/${branch}`);
    }

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'waveboard-close-wt-'));
    const tmpDir = path.join(tempRoot, 'checkout');
    const localBranch = path.basename(tempRoot);
    let worktreeAdded = false;
    try {
      const sWt = tracker.start('worktree', 'Create isolated temp worktree', `${remote}/${branch}`);
      try {
        await linkCloseoutDependencies(gitRepo, tempRoot);
        await gitAsync(gitRepo, ['worktree', 'add', '-b', localBranch, tmpDir, destinationRef], transactionEnv, 15000);
      }
      catch (err) { return abort(sWt, 500, `Temp worktree failed: ${summarizeCommandFailure(err, 'git worktree add failed')}`); }
      worktreeAdded = true;
      const realTmp = fs.realpathSync(tmpDir);
      const checkoutEnv = { ...transactionEnv, GIT_WORK_TREE: realTmp };
      tracker.finish(sWt, 'ok', localBranch);
      if (opts.expectedBase) {
        const head = (await gitAsync(realTmp, ['rev-parse', 'HEAD'], checkoutEnv, 5000)).stdout.trim();
        if (head !== opts.expectedBase) return abort(null, 409, 'Closeout base changed. Retry against the current remote branch.');
      }

      try {
        await gitAsync(realTmp, ['diff', '--quiet', 'HEAD', '--', MANIFEST_FILENAME], checkoutEnv, 5000);
      } catch (err) {
        if ((err as { code?: number }).code === 1) return abort(null, 409, `Closeout checkout has an unexpected change to ${MANIFEST_FILENAME}`);
        throw err;
      }
      const tmpManifest = loadProjectManifestAtRef(realTmp, 'HEAD') || DEFAULT_MANIFEST;
      const subdir = getSubdir(tmpManifest);
      const projectOwnsDocs = tmpManifest.tickets.closeoutDocs === 'project';
      const projectCommands: readonly string[] = tmpManifest.tickets.postCloseCommands;
      const authorized = resolveAuthorizedPostCloseCommands(projectCommands, projectOwnsDocs, configuredCommands, configuredAllowlist);
      if (!authorized.ok) {
        const sAllow = tracker.start('post_close', 'Verify post-close command allowlist');
        return abort(sAllow, 403, formatUnallowlistedPostCloseError(authorized.unallowlisted));
      }
      const postCloseCommands = authorized.commands;
      const loadTasks = () => listTasks({ worktreePath: realTmp });
      const { index, graph } = tmpManifest.paths;
      const hasTraceability = [index, graph].some(file => fs.existsSync(path.join(realTmp, file)));
      const docs = !projectOwnsDocs && configuredCommands?.length !== 0 && hasTraceability
        ? createDocsService({ repoDir: realTmp, loadTasks })
        : null;
      const normalized: Exclude<CloseTaskTarget, string>[] = targets.map(t => typeof t === 'string' ? { id: t } : t);
      const requestedParents = new Set(normalized.filter(target => target.closeVia === 'children').map(target => target.id));
      const previousTasks = docs || requestedParents.size ? loadTasks() : [];
      const completedParents = requestedParents.size && opts.expectedBase
        ? new Set(selectCompletedParents(previousTasks, normalized.filter(target => !target.closeVia).map(target => target.id), requestedParents))
        : null;
      const sMark = tracker.start('mark_done', `Mark ${normalized.map((t) => t.id).join(', ')} Done`);
      const closedIds = [], prNums = new Set<number>(), references: string[] = [], now = opts.now || new Date().toISOString();
      for (const target of normalized) {
        let resolved;
        try { resolved = resolveContainedTaskFile(realTmp, subdir, target.id, tmpManifest.tickets.idPrefix, false); }
        catch (err) { return abort(sMark, err instanceof Error && 'status' in err && typeof err.status === 'number' ? err.status : 400, err instanceof Error ? err.message : String(err)); }
        if (!fs.existsSync(resolved.filePath)) return abort(sMark, 404, `Ticket file not found on ${remote}/${branch}: ${resolved.relPath}`);
        const raw = fs.readFileSync(resolved.filePath, 'utf8');
        const parsed = parseTaskMarkdown(raw, resolved.relPath);
        if (parsed.status === 'Done') continue;
        if (target.closeVia === 'children') {
          if (!completedParents?.has(target.id)) {
            return abort(sMark, 409, `${target.id} does not have all children Done or closing in this batch.`);
          }
        } else if (opts.expectedBase && (!parsed.ac.length || parsed.ac.some(ac => !ac.done))) {
          return abort(sMark, 409, `${target.id} no longer has all acceptance criteria checked.`);
        }
        writeFileAtomic(resolved.filePath, serializeTaskUpdate({ ...parsed, status: 'Done', updatedAt: now }, raw));
        closedIds.push(target.id);
        const numbers = (target.closingPrs || []).flatMap(pr => pr?.number ? [pr.number] : []);
        if (numbers.length === 0) references.push(target.id);
        for (const number of numbers) {
          prNums.add(number);
          references.push(`${target.id}: PR #${number}`);
        }
      }
      if (!closedIds.length) return abort(sMark, 409, 'All requested tasks are already Done on remote branch');
      tracker.finish(sMark, 'ok', `Updated ${closedIds.join(', ')}`);

      if (docs) {
        const sDocs = tracker.start('post_close', 'Sync traceability');
        try {
          docs.syncAfterTaskClose(previousTasks, { syncJourneyStatus: true });
          tracker.finish(sDocs, 'ok', 'Synced derived statuses, traceability index, and graph');
        } catch (err) {
          return abort(sDocs, 500, `Traceability sync failed: ${summarizeCommandFailure(err, 'could not sync traceability')}`);
        }
      }

      for (let i = 0; i < postCloseCommands.length; i += 1) {
        const cmd = postCloseCommands[i], sCmd = tracker.start('post_close', `Post-close check ${i + 1}/${postCloseCommands.length}`, cmd);
        try {
          const { stdout } = await execFileAsync('sh', ['-c', cmd], { cwd: realTmp, timeout: 60000, env: checkoutEnv, maxBuffer: 10 * 1024 * 1024 });
          tracker.finish(sCmd, 'ok', (String(stdout || '').trim().split(/\r?\n/).find(Boolean) || 'ok').slice(0, 120));
        } catch (err) { return abort(sCmd, 500, `Post-close check failed (${cmd}): ${summarizeCommandFailure(err, 'post-close command failed')}`); }
      }

      let docAudit: ReturnType<typeof summarizeDocsAudit> | undefined;
      if (docs) {
        const sDocs = tracker.start('docs_check', 'Check traceability');
        try {
          docAudit = summarizeDocsAudit(docs.auditDocs());
          if (!docAudit.ok) {
            return abort(sDocs, 409, docAudit.violations.map(finding => `${finding.file}: ${finding.message}`).join(' | '));
          }
          tracker.finish(sDocs, 'ok', 'Traceability checks passed');
        } catch (err) {
          return abort(sDocs, 500, `Traceability check failed: ${summarizeCommandFailure(err, 'could not check traceability')}`);
        }
      }

      const sCommit = tracker.start('commit', sign ? 'Create SSH-signed commit' : 'Create commit');
      await gitAsync(realTmp, ['add', '-A'], checkoutEnv, 10000);
      const prSuffix = prNums.size ? ` (${[...prNums].sort((a, b) => a - b).map((n) => `PR #${n}`).join(', ')})` : '';
      const summary = `chore(tasks): close ${closedIds.join(', ')}${prSuffix}`;
      const msg = summary.length <= 100 ? summary : `chore(tasks): close ${closedIds.length} tasks`;
      const body = closedIds.length > 1 || msg !== summary ? ['-m', ['Task closeout references', ...references].join('\n')] : [];
      try { await gitAsync(realTmp, ['commit', ...(sign ? ['-S'] : []), '-m', msg, ...body], checkoutEnv, 30000); }
      catch (err) { return abort(sCommit, 500, `Commit failed: ${summarizeCommandFailure(err, 'git commit failed')}`); }
      const commitSha = (await gitAsync(realTmp, ['rev-parse', 'HEAD'], checkoutEnv, 5000)).stdout.trim();
      tracker.finish(sCommit, 'ok', `${commitSha.slice(0, 8)} · ${msg}`);

      if (push) {
        const sPush = tracker.start('push', `Push to ${remote}/${branch}`);
        const dest = `refs/heads/${branch}`;
        if (opts.expectedBase) {
          const parents = (await gitAsync(realTmp, ['rev-list', '--parents', '-n1', commitSha], checkoutEnv, 5000)).stdout.trim().split(' ');
          if (parents.length !== 2 || parents[1] !== opts.expectedBase) {
            return abort(sPush, 409, 'Closeout commit is no longer a direct successor of its verified base.');
          }
        }
        // The automatic closeout must push onto the revision that supplied its evidence.
        const lease = opts.expectedBase ? [`--force-with-lease=${dest}:${opts.expectedBase}`] : [];
        try { await gitAsync(realTmp, ['push', ...lease, remote, `refs/heads/${localBranch}:${dest}`], checkoutEnv, 60000); }
        catch (err) { return abort(sPush, 502, `Push failed: ${summarizeCommandFailure(err, 'git push failed')}`); }
        await fetchGitRef(gitRepo, remote, branch);
        tracker.finish(sPush, 'ok', `Pushed ${commitSha.slice(0, 8)} to ${remote}/${branch}`);
      }
      return { ok: true as const, status: 200, closedIds, commitSha, pushed: !!push, message: msg, steps: tracker.steps, ...(docAudit ? { docAudit } : {}) };
    } finally {
      if (worktreeAdded || fs.existsSync(path.join(tmpDir, '.git'))) {
        try { await gitAsync(gitRepo, ['worktree', 'remove', '--force', tmpDir], EXEC_ENV, 10000); } catch {}
        try { await gitAsync(gitRepo, ['branch', '-D', localBranch], EXEC_ENV, 8000); } catch {}
      }
      try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
    }
  }

  function watchTargets() {
    if (!repoRoot) return { paths: [], recursive: [] };
    const manifest = getManifest(repoRoot), spec = resolveFetchSpec({ ...preset, source: { type: 'waveboard', ...src } });
    const headsDir = path.join(repoRoot, '.git', 'refs', 'heads');
    const remoteDir = path.join(repoRoot, '.git', 'refs', 'remotes', spec?.remote || 'origin');
    const wtDir = path.join(repoRoot, '.git', 'worktrees');
    return {
      paths: [path.join(repoRoot, getSubdir(manifest)), path.join(repoRoot, MANIFEST_FILENAME), headsDir, remoteDir, path.join(repoRoot, '.git', 'packed-refs'), wtDir],
      recursive: [headsDir, remoteDir, wtDir],
    };
  }

  const adapter = {
    type: 'waveboard',
    capabilities: { read: true, write: !ref, gitRef: Boolean(ref), closeInRepo: true, docs: true },
    listTasks, getTask, watchTargets, createTask, updateTask, toggleAc, closeTasks,
  };
  return createTaskSource(adapter) as typeof adapter & ReturnType<typeof createTaskSource>;
}
