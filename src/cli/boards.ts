import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  configsDirectory,
  discoverProjects,
  loadProjectConfigs,
  localBoardUrl,
  matchesProject,
  stateSlug,
  writeRegistration,
} from '../board/projects.js';
import { loadProjectManifest } from '../tasks/manifest.js';
import { resolveApply, type CliArgs, type CliFlag } from './arguments.js';
import { createPrompter, isInteractive, type Prompter } from './prompt.js';

export type RegistryEntry = ReturnType<typeof loadProjectConfigs>[number];
type ManagedPid = { pid: number; slug: string; project?: string; port: number; configPath?: string; startedAt?: string };
type BoardAction = 'started' | 'already-live' | 'stopped' | 'already-stopped' | 'restarted' | 'unmanaged' | 'conflict' | 'respawned' | 'failed';
type Health = { status: string; project: string; projectSlug?: string; pid?: unknown; configPath?: unknown; startedBy?: unknown };
export type BoardResult = { slug: string; project: string; port: number; url: string; action: BoardAction; pid?: number; error?: string };

const DEFAULT_PORT = 4317;
const HEALTH_POLL_MS = 100;
const START_TIMEOUT_MS = 10000;
const STOP_TIMEOUT_MS = 5000;
const RESPAWN_WATCH_MS = 1500;
const HAND_OFF_TIMEOUT_MS = 30000;

export const resolveConfigsDir = () => path.resolve(process.env.WAVEBOARD_CONFIGS_DIR || configsDirectory);
const safeSlug = (slug: string) => {
  if (!/^[\w-]+$/.test(slug)) throw new Error(`Invalid project slug "${slug}".`);
  return slug;
};
const pidFilePath = (configsDir: string, slug: string) => path.join(path.dirname(configsDir), 'pids', `${safeSlug(slug)}.json`);
export const logFilePath = (configsDir: string, slug: string) => path.join(path.dirname(configsDir), 'logs', `${safeSlug(slug)}.log`);
const stopMarkerPath = (configsDir: string, slug: string) => path.join(path.dirname(configsDir), 'stopped', safeSlug(slug));
export const supervisorFilePath = (configsDir: string) => path.join(path.dirname(configsDir), 'supervisor.json');
export const hasStopMarker = (configsDir: string, slug: string) => fs.existsSync(stopMarkerPath(configsDir, slug));
export const clearStopMarker = (configsDir: string, slug: string) => fs.rmSync(stopMarkerPath(configsDir, slug), { force: true });
function setStopMarker(configsDir: string, slug: string) {
  fs.mkdirSync(path.dirname(stopMarkerPath(configsDir, slug)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(stopMarkerPath(configsDir, slug), '');
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function resolveConfigPort(
  config: { livePort?: unknown },
  explicitPort?: CliFlag,
  { allowZero = false }: { allowZero?: boolean } = {},
): number {
  const minPort = allowZero ? 0 : 1;
  if (explicitPort === true) throw new Error(`--port requires a port number between ${minPort} and 65535.`);
  const raw = explicitPort !== undefined ? Number(explicitPort) : Number(config.livePort ?? DEFAULT_PORT);
  if (!Number.isInteger(raw) || raw < minPort || raw > 65535) {
    throw new Error(`Invalid port "${explicitPort ?? config.livePort}". Expected an integer between ${minPort} and 65535.`);
  }
  return raw;
}

export function allocateNextPort(entries: RegistryEntry[], basePort = DEFAULT_PORT): number {
  const used = new Set<number>();
  for (const entry of entries) {
    try { used.add(resolveConfigPort(entry.config)); } catch {}
  }
  for (let port = basePort; port <= 65535; port += 1) {
    if (!used.has(port)) return port;
  }
  throw new Error('No free loopback ports available.');
}

function findPortCollisions(entries: RegistryEntry[]) {
  const byPort = new Map<number, string[]>();
  for (const entry of entries) {
    const port = resolveConfigPort(entry.config);
    byPort.set(port, [...(byPort.get(port) || []), entry.slug]);
  }
  return [...byPort.entries()].filter(([, slugs]) => slugs.length > 1);
}

function readManagedPid(configsDir: string, slug: string): ManagedPid | null {
  try {
    const raw = JSON.parse(fs.readFileSync(pidFilePath(configsDir, slug), 'utf8')) as ManagedPid;
    if (typeof raw?.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0) return raw;
  } catch {}
  return null;
}

function writeManagedPid(configsDir: string, record: ManagedPid) {
  const file = pidFilePath(configsDir, record.slug);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

const removeManagedPid = (configsDir: string, slug: string) => fs.rmSync(pidFilePath(configsDir, slug), { force: true });

// Guard against deleting a PID file belonging to a newly spawned replacement process.
export function cleanupManagedPid(configsDir: string, slug: string | undefined, pid: number) {
  if (slug && readManagedPid(configsDir, slug)?.pid === pid) removeManagedPid(configsDir, slug);
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'EPERM');
  }
}

export type SupervisorRecord = { pid: number; crashLooping?: string[] };
export function liveSupervisor(configsDir: string): SupervisorRecord | null {
  try {
    const record = JSON.parse(fs.readFileSync(supervisorFilePath(configsDir), 'utf8')) as SupervisorRecord;
    return Number.isInteger(record?.pid) && isPidAlive(record.pid) ? record : null;
  } catch {
    return null;
  }
}

export async function probeHealth(port: number) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/board/health`, {
      redirect: 'error',
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return null;
    const data = await res.json() as Partial<Health> | null;
    return data?.status === 'ok' && data.project ? data as Health : null;
  } catch {
    return null;
  }
}

export function selectTargets(entries: RegistryEntry[], slug: string | undefined, includeArchived: boolean) {
  if (slug) {
    const found = entries.find(entry => entry.slug === slug);
    if (!found) {
      const available = entries.filter(e => !e.config.archived).map(e => e.slug);
      throw new Error(`Unknown project "${slug}".${available.length ? ` Available: ${available.join(', ')}.` : ''}`);
    }
    return [found];
  }
  return includeArchived ? entries : entries.filter(entry => !entry.config.archived);
}

export const formatBoardResults = (boards: BoardResult[]) =>
  boards.map(b => `${b.slug}: ${b.action} (${b.url})${b.error ? ` — ${b.error}` : ''}`).join('\n');

export function formatTable(rows: string[][]) {
  const widths = rows[0].map((_, col) => Math.max(...rows.map(row => row[col].length)));
  return rows.map(row => row.map((cell, col) => cell.padEnd(widths[col])).join('  ').trimEnd()).join('\n');
}

type StartOptions = { startedBy?: 'waveboard' | 'login'; onExit?: () => void };

export async function startOneBoard(configsDir: string, entry: RegistryEntry, opts: StartOptions = {}): Promise<BoardResult> {
  const port = resolveConfigPort(entry.config);
  const url = `http://127.0.0.1:${port}`;
  const project = entry.config.project || entry.slug;
  const logFile = logFilePath(configsDir, entry.slug);
  fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(logFile, 'a', 0o600);

  let childExited: number | string | null = null;
  const child = spawn(process.execPath, [process.argv[1], '--config', entry.filePath, '--port', String(port)], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, WAVEBOARD_CONFIGS_DIR: configsDir, WAVEBOARD_STARTED_BY: opts.startedBy ?? 'waveboard' },
  });
  fs.closeSync(logFd);
  child.once('error', (err) => { childExited = err.message; });
  child.once('exit', (code, signal) => { childExited = signal ?? code ?? 1; });

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (childExited !== null) {
      return { slug: entry.slug, project, port, url, action: 'failed', error: `Exited early (${childExited}). See ${logFile}.` };
    }
    const health = await probeHealth(port);
    if (health && matchesProject(entry, health.project, health.projectSlug)) {
      if (child.pid) {
        writeManagedPid(configsDir, { pid: child.pid, slug: entry.slug, project, port, configPath: entry.filePath, startedAt: new Date().toISOString() });
      }
      if (opts.onExit) child.once('exit', opts.onExit);
      child.unref();
      return { slug: entry.slug, project, port, url, action: 'started', pid: child.pid };
    }
    await sleep(HEALTH_POLL_MS);
  }

  if (child.pid && isPidAlive(child.pid)) {
    try { process.kill(child.pid, 'SIGTERM'); } catch {}
  }
  return { slug: entry.slug, project, port, url, action: 'failed', error: `Timed out waiting for ${url}/api/board/health. See ${logFile}.` };
}

// A live supervisor starts the board itself; waiting for it avoids two starters racing for the port.
export async function startOrHandOff(configsDir: string, entry: RegistryEntry, previousPid?: number): Promise<BoardResult> {
  const supervisor = liveSupervisor(configsDir);
  const port = resolveConfigPort(entry.config), url = `http://127.0.0.1:${port}`, project = entry.config.project || entry.slug;
  if (supervisor?.crashLooping?.includes(entry.slug) && !hasStopMarker(configsDir, entry.slug)) {
    const error = `${entry.slug} is crash-looping. See waveboard logs ${entry.slug}, then run waveboard down ${entry.slug} and up again.`;
    return { slug: entry.slug, project, port, url, action: 'failed', error };
  }
  clearStopMarker(configsDir, entry.slug);
  if (!supervisor) return startOneBoard(configsDir, entry);
  const deadline = Date.now() + HAND_OFF_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const health = await probeHealth(port);
    if (health && matchesProject(entry, health.project, health.projectSlug) && typeof health.pid === 'number' && health.pid !== previousPid) {
      return { slug: entry.slug, project, port, url, action: 'started', pid: health.pid };
    }
    await sleep(HEALTH_POLL_MS);
  }
  return { slug: entry.slug, project, port, url, action: 'failed', error: `The supervisor did not start ${entry.slug}. Run: waveboard logs ${entry.slug}` };
}

export async function stopAndMark(configsDir: string, entry: RegistryEntry) {
  setStopMarker(configsDir, entry.slug);
  return stopOneBoard(configsDir, entry);
}

export async function collectStatus(configsDir: string, targets: RegistryEntry[]) {
  const discovered = await discoverProjects(targets, { defaultUrl: localBoardUrl, timeoutMs: 1200 });
  const healths = await Promise.all(targets.map((entry, idx) =>
    discovered.projects[idx].liveStatus === 'live' ? probeHealth(resolveConfigPort(entry.config)) : null));
  const crashLooping = new Set(liveSupervisor(configsDir)?.crashLooping ?? []);
  return targets.map((entry, idx) => {
    const info = discovered.projects[idx];
    const port = resolveConfigPort(entry.config);
    const managed = readManagedPid(configsDir, entry.slug);
    const startedBy = healths[idx]?.startedBy;
    return {
      slug: entry.slug,
      project: info.project,
      port,
      url: `http://127.0.0.1:${port}`,
      liveStatus: info.liveStatus === 'offline' && crashLooping.has(entry.slug) ? 'crash-looping' : info.liveStatus,
      ...(info.revision ? { revision: info.revision } : {}),
      ...(info.respondingProject ? { respondingProject: info.respondingProject } : {}),
      archived: Boolean(entry.config.archived),
      pid: managed && isPidAlive(managed.pid) ? managed.pid : null,
      ...(typeof startedBy === 'string' ? { startedBy } : {}),
    };
  });
}

async function waitForExit(pid: number) {
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (Date.now() < deadline && isPidAlive(pid)) await sleep(HEALTH_POLL_MS);
  return !isPidAlive(pid);
}

// Signals only a pid that two health probes tie to this slug, config file, and PID record.
export async function stopOneBoard(configsDir: string, entry: RegistryEntry): Promise<BoardResult> {
  const port = resolveConfigPort(entry.config), url = `http://127.0.0.1:${port}`, project = entry.config.project || entry.slug;
  const result = (action: BoardAction, extra: Partial<BoardResult> = {}): BoardResult => ({ slug: entry.slug, project, port, url, action, ...extra });
  const managed = readManagedPid(configsDir, entry.slug);
  const managedAlive = managed ? isPidAlive(managed.pid) : false;
  if (managed && !managedAlive) removeManagedPid(configsDir, entry.slug);

  const health = await probeHealth(port);
  if (!health) {
    if (!managedAlive) return result('already-stopped');
    removeManagedPid(configsDir, entry.slug);
    return result('conflict', { error: `Board is offline on port ${port}; refusing to signal live PID ${managed!.pid}.` });
  }
  if (!matchesProject(entry, health.project, health.projectSlug)) {
    if (managedAlive) removeManagedPid(configsDir, entry.slug);
    return result('conflict', { error: `Port ${port} belongs to ${health.project}; nothing was stopped.` });
  }

  let pid: number;
  if (typeof health.pid !== 'number') {
    if (!managedAlive) return result('unmanaged', { error: 'Running an older Waveboard; restart it once so waveboard down can stop it.' });
    pid = managed!.pid; // Older board started by waveboard up: its PID record is the only proof.
  } else {
    pid = health.pid;
    const expectedConfig = fs.realpathSync(entry.filePath);
    if (health.configPath !== expectedConfig) {
      return result('conflict', { error: `Port ${port} serves ${String(health.configPath ?? 'no config')}, not ${expectedConfig}; nothing was stopped.` });
    }
    if (managedAlive && managed!.pid !== pid) {
      return result('conflict', { error: `PID file names ${managed!.pid} but the board reports ${pid}; nothing was stopped.` });
    }
    if ((await probeHealth(port))?.pid !== pid) {
      return result('conflict', { error: `Board on port ${port} changed while stopping; nothing was stopped.` });
    }
  }

  try { process.kill(pid, 'SIGTERM'); } catch {}
  if (!(await waitForExit(pid))) return result('failed', { pid, error: `PID ${pid} did not exit after SIGTERM.` });
  cleanupManagedPid(configsDir, entry.slug, pid);

  const deadline = Date.now() + RESPAWN_WATCH_MS;
  while (Date.now() < deadline) {
    const again = await probeHealth(port);
    if (again && matchesProject(entry, again.project, again.projectSlug) && again.pid !== pid) {
      return result('respawned', { pid, error: 'Another process restarted this board outside Waveboard.' });
    }
    await sleep(HEALTH_POLL_MS);
  }
  return result('stopped', { pid });
}

export function defaultPrompter(args: CliArgs) {
  const interactive = isInteractive({ stdinTTY: process.stdin.isTTY, stdoutTTY: process.stdout.isTTY }, args, process.env);
  return createPrompter({ input: process.stdin, output: process.stdout }, interactive);
}

// Interactive runs pick among live boards and confirm multi-board or non-`up` stops.
export async function chooseBoardsToStop(prompter: Prompter, entries: RegistryEntry[], verb: 'stop' | 'restart', pickable: boolean) {
  if (!prompter.interactive) return entries;
  const healths = await Promise.all(entries.map(entry => probeHealth(resolveConfigPort(entry.config))));
  const live = entries.map((entry, i) => ({ entry, health: healths[i] }))
    .filter(({ entry, health }) => health && matchesProject(entry, health.project, health.projectSlug));
  const picking = pickable && live.length > 1;
  const chosen = picking
    ? (await prompter.pick(`Which board should Waveboard ${verb}?`, live.map(b => b.entry.slug), { all: true })).map(i => live[i])
    : live;
  const outside = chosen.filter(b => b.health?.startedBy === 'login' || b.health?.startedBy === 'manual').map(b => b.entry.slug);
  if (chosen.length > 1 || outside.length > 0) {
    const names = chosen.map(b => b.entry.slug).join(', ');
    const note = outside.length ? ` ${outside.join(', ')} ${outside.length > 1 ? 'were' : 'was'} started outside waveboard up.` : '';
    const question = `${verb === 'stop' ? 'Stop' : 'Restart'} ${chosen.length} board${chosen.length > 1 ? 's' : ''} (${names})?${note}`;
    if (!(await prompter.confirm(question))) throw new Error('Cancelled. Nothing changed.');
  }
  return picking ? chosen.map(b => b.entry) : entries;
}

async function runConnect(configsDir: string, args: CliArgs, emit: (data: unknown, message: string) => void, prompter: Prompter) {
  const askRepo = prompter.interactive && !args._[1] && typeof args.repo !== 'string';
  const repoArg = args._[1] || (typeof args.repo === 'string' ? args.repo : undefined)
    || (askRepo ? await prompter.ask('Repo', process.cwd()) : process.cwd());
  const repoDir = path.resolve(repoArg);
  if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) {
    throw new Error(`Repository directory not found: ${repoDir}`);
  }
  const entries = loadProjectConfigs(configsDir);
  const manifest = loadProjectManifest(repoDir);
  const defaultSlug = stateSlug(path.basename(repoDir)).replace(/^-+|-+$/g, '') || 'project';
  const slug = typeof args.slug === 'string' && args.slug.trim()
    ? args.slug.trim()
    : askRepo ? await prompter.ask('Slug', defaultSlug) : defaultSlug;
  const project = typeof args.project === 'string' && args.project.trim()
    ? args.project.trim()
    : (manifest?.project || path.basename(repoDir));
  const livePort = args.port !== undefined
    ? resolveConfigPort({}, args.port)
    : askRepo ? resolveConfigPort({}, await prompter.ask('Port', String(allocateNextPort(entries)))) : allocateNextPort(entries);
  const isNative = Boolean(manifest) || fs.existsSync(path.join(repoDir, '.waveboard', 'tasks'));
  const ref = typeof args.ref === 'string' && args.ref.trim() ? args.ref.trim() : undefined;
  const preset = isNative
    ? { id: 'default', name: ref ? `${project} (${ref})` : `${project} (local)`, source: { type: 'waveboard', repo: repoDir, ...(ref ? { ref } : {}) } }
    : ref
      ? { id: 'default', name: `${project} (${ref})`, source: { type: 'git-ref', repo: repoDir, ref } }
      : { id: 'default', name: `${project} (local)`, source: { type: 'backlog', root: repoDir } };

  const applied = resolveApply(args, true);
  const filePath = path.join(configsDir, `${safeSlug(slug)}.json`);
  if (!applied && entries.some(entry => entry.slug === slug || (() => { try { return resolveConfigPort(entry.config) === livePort; } catch { return false; } })())) {
    throw new Error('A registered project already uses that identity or port.');
  }
  if (applied) writeRegistration(configsDir, 'POST', { slug, project, livePort, presets: [preset] });
  emit(
    { ok: true, applied, slug, project, livePort, filePath, preset },
    applied
      ? `Connected ${project} (${slug}) on port ${livePort}: ${filePath}\nRun: waveboard up ${slug}`
      : `Dry-run connect ${project} (${slug}) on port ${livePort}: ${filePath} (pass --apply to write)`,
  );
  return 0;
}

export async function runBoardsCli(
  cmd: 'up' | 'down' | 'status' | 'connect',
  args: CliArgs,
  emit: (data: unknown, message: string) => void,
  prompter: Prompter = defaultPrompter(args),
): Promise<number> {
  const configsDir = resolveConfigsDir();
  if (cmd === 'connect') return runConnect(configsDir, args, emit, prompter);

  const entries = loadProjectConfigs(configsDir);
  const targetSlug = args._[1];

  if (cmd === 'status') {
    const targets = selectTargets(entries, targetSlug, args.all === true);
    if (targets.length === 0) {
      emit({ ok: true, configsDir, projects: [] }, 'No connected Waveboard projects found. Run: waveboard connect <repo>');
      return 0;
    }
    const projects = await collectStatus(configsDir, targets);
    const rows = [
      ['SLUG', 'PROJECT', 'PORT', 'STATUS', 'REV', 'PID', 'STARTED BY', 'URL'],
      ...projects.map(p => [
        p.slug,
        p.project,
        String(p.port),
        p.archived ? `${p.liveStatus} (archived)` : p.liveStatus,
        p.revision ? p.revision.slice(0, 7) : '-',
        p.pid ? String(p.pid) : '-',
        p.startedBy ?? '-',
        p.url,
      ]),
    ];
    const hint = projects.some(p => !p.archived && p.liveStatus === 'offline') ? '\nRun: waveboard up' : '';
    emit({ ok: true, configsDir, projects }, formatTable(rows) + hint);
    return 0;
  }

  const targets = selectTargets(entries, targetSlug, false);
  if (targets.length === 0) {
    emit({ ok: true, boards: [] }, 'No connected Waveboard projects found. Run: waveboard connect <repo>');
    return 0;
  }

  if (cmd === 'up') {
    const collisions = findPortCollisions(targets);
    if (collisions.length > 0) {
      const detail = collisions.map(([port, slugs]) => `port ${port} (${slugs.join(', ')})`).join('; ');
      throw new Error(`Duplicate livePort across active configs: ${detail}. Set a distinct livePort in each config.`);
    }
    const discovered = await discoverProjects(targets, { defaultUrl: localBoardUrl, timeoutMs: 1200 });
    const boards: BoardResult[] = [];
    for (let i = 0; i < targets.length; i += 1) {
      const entry = targets[i], info = discovered.projects[i];
      const port = resolveConfigPort(entry.config), url = `http://127.0.0.1:${port}`, project = entry.config.project || entry.slug;
      if (info.liveStatus === 'live') {
        clearStopMarker(configsDir, entry.slug);
        const managed = readManagedPid(configsDir, entry.slug);
        boards.push({ slug: entry.slug, project, port, url, action: 'already-live', ...(managed && isPidAlive(managed.pid) ? { pid: managed.pid } : {}) });
      } else if (info.liveStatus === 'unresponsive') {
        boards.push({
          slug: entry.slug, project, port, url, action: 'conflict',
          error: `Port ${port} timed out on /api/board/health (board may be hung or busy).`,
        });
      } else if (info.liveStatus === 'wrong-project' || info.liveStatus === 'unknown') {
        boards.push({
          slug: entry.slug, project, port, url, action: 'conflict',
          error: info.respondingProject ? `Port ${port} is used by ${info.respondingProject}.` : `Port ${port} returned an unknown health response.`,
        });
      } else {
        boards.push(await startOrHandOff(configsDir, entry));
      }
    }
    const ok = boards.every(b => b.action === 'started' || b.action === 'already-live');
    emit({ ok, boards }, formatBoardResults(boards));
    return ok ? 0 : 1;
  }

  const boards: BoardResult[] = [];
  for (const entry of await chooseBoardsToStop(prompter, targets, 'stop', !targetSlug)) boards.push(await stopAndMark(configsDir, entry));
  const ok = boards.every(b => b.action === 'stopped' || b.action === 'already-stopped' || b.action === 'unmanaged');
  emit({ ok, boards }, formatBoardResults(boards));
  return ok ? 0 : 1;
}
