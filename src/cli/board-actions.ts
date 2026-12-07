import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { loadProjectConfigs, matchesProject } from '../board/projects.js';
import type { CliArgs } from './arguments.js';
import type { Prompter } from './prompt.js';
import {
  type BoardResult,
  chooseBoardsToStop,
  clearStopMarker,
  collectStatus,
  defaultPrompter,
  formatBoardResults,
  formatTable,
  logFilePath,
  probeHealth,
  type RegistryEntry,
  resolveConfigPort,
  resolveConfigsDir,
  selectTargets,
  startOrHandOff,
  stopAndMark,
} from './boards.js';

type Emit = (data: unknown, message: string) => void;
type BoardState = 'live' | 'offline' | 'conflict';

const TAIL_BYTES = 1 << 20;
const FOLLOW_POLL_MS = 200;
const urlOf = (entry: RegistryEntry) => `http://127.0.0.1:${resolveConfigPort(entry.config)}`;

async function boardState(entry: RegistryEntry): Promise<BoardState> {
  const health = await probeHealth(resolveConfigPort(entry.config));
  if (!health) return 'offline';
  return matchesProject(entry, health.project, health.projectSlug) ? 'live' : 'conflict';
}

// The stop marker keeps a supervisor from counting this stop as a crash; startOrHandOff clears it.
async function restartOne(configsDir: string, entry: RegistryEntry, state: BoardState): Promise<BoardResult> {
  if (state === 'offline') return startOrHandOff(configsDir, entry);
  const stopped = await stopAndMark(configsDir, entry);
  if (stopped.action === 'respawned') {
    clearStopMarker(configsDir, entry.slug);
    const health = await probeHealth(stopped.port);
    return { ...stopped, action: 'restarted', error: undefined, ...(typeof health?.pid === 'number' ? { pid: health.pid } : {}) };
  }
  if (stopped.action !== 'stopped') {
    clearStopMarker(configsDir, entry.slug);
    return stopped;
  }
  const started = await startOrHandOff(configsDir, entry, stopped.pid);
  return started.action === 'started' ? { ...started, action: 'restarted' } : started;
}

async function runRestart(configsDir: string, args: CliArgs, emit: Emit, prompter: Prompter) {
  const slug = args._[1];
  const candidates = selectTargets(loadProjectConfigs(configsDir), slug, false);
  const states = await Promise.all(candidates.map(boardState));
  const targets = candidates.map((entry, i) => ({ entry, state: states[i] })).filter(t => slug || t.state !== 'offline');
  if (targets.length === 0) {
    emit({ ok: true, boards: [] }, 'No boards are running. Run: waveboard up');
    return 0;
  }
  const chosen = new Set(await chooseBoardsToStop(prompter, targets.map(t => t.entry), 'restart', !slug));
  const boards: BoardResult[] = [];
  for (const { entry, state } of targets.filter(t => chosen.has(t.entry))) boards.push(await restartOne(configsDir, entry, state));
  const ok = boards.every(b => b.action === 'restarted' || b.action === 'started');
  emit({ ok, boards }, formatBoardResults(boards));
  return ok ? 0 : 1;
}

function openerFor(url: string): [string, string[]] {
  const browser = process.env.BROWSER?.split(':')[0];
  if (browser) return [browser, [url]];
  if (process.platform === 'darwin') return ['open', [url]];
  if (process.platform === 'win32') return ['cmd', ['/c', 'start', '', url]];
  return ['xdg-open', [url]];
}

async function launchBrowser(url: string) {
  const [command, argv] = openerFor(url);
  const child = spawn(command, argv, { detached: true, stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (error) => reject(new Error(`Could not open ${url} with ${command}: ${error.message}`)));
  });
  child.unref();
}

async function pickBoardToOpen(entries: RegistryEntry[], prompter: Prompter) {
  if (entries.length === 0) throw new Error('No connected Waveboard projects found. Run: waveboard connect <repo>');
  const states = await Promise.all(entries.map(boardState));
  const live = entries.filter((_, i) => states[i] === 'live');
  if (live.length === 1) return live[0];
  if (live.length === 0 && entries.length === 1) return entries[0];
  const options = live.length ? live : entries;
  if (prompter.interactive) {
    const [index] = await prompter.pick('Which board should Waveboard open?', options.map(e => e.slug), { all: false });
    return options[index];
  }
  const choices = options.map(e => e.slug).join(', ');
  throw new Error(`${live.length ? 'Several boards are running' : 'No boards are running'}: ${choices}. Run: waveboard open <slug>`);
}

async function runOpen(configsDir: string, args: CliArgs, emit: Emit, prompter: Prompter) {
  const slug = args._[1];
  const entries = selectTargets(loadProjectConfigs(configsDir), slug, false);
  const entry = slug ? entries[0] : await pickBoardToOpen(entries, prompter);
  const state = await boardState(entry);
  if (state === 'conflict') throw new Error(`Port ${resolveConfigPort(entry.config)} is used by another project. Run: waveboard status`);
  let started = false;
  if (state === 'offline') {
    const result = await startOrHandOff(configsDir, entry);
    if (result.action !== 'started') throw new Error(result.error || `Could not start ${entry.slug}.`);
    started = true;
  }
  const url = urlOf(entry);
  await launchBrowser(url);
  emit({ ok: true, slug: entry.slug, url, started }, `Opened ${url}${started ? ` (started ${entry.slug})` : ''}`);
  return 0;
}

function readTail(file: string, count: number) {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (lines.at(-1) === '') lines.pop();
    return { lines: lines.slice(-count), size };
  } finally {
    fs.closeSync(fd);
  }
}

function followFile(file: string, offset: number) {
  return new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      let size: number;
      try { size = fs.statSync(file).size; } catch { return; }
      if (size < offset) offset = 0;
      if (size === offset) return;
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      fs.closeSync(fd);
      process.stdout.write(buf);
      offset = size;
    }, FOLLOW_POLL_MS);
    process.once('SIGINT', () => { clearInterval(timer); resolve(); });
  });
}

async function runLogs(configsDir: string, args: CliArgs, emit: Emit) {
  const slug = args._[1];
  if (!slug) throw new Error('Usage: waveboard logs <slug> [--lines <n>] [--follow]');
  if (args.follow === true && args.json === true) throw new Error('--follow cannot be combined with --json.');
  const count = args.lines === undefined ? 50 : Number(args.lines);
  if (!Number.isInteger(count) || count < 1) throw new Error('--lines requires a positive whole number.');
  const [entry] = selectTargets(loadProjectConfigs(configsDir), slug, true);
  const file = logFilePath(configsDir, entry.slug);
  if (!fs.existsSync(file)) {
    throw new Error(`No Waveboard log for ${entry.slug} at ${file}. Boards started outside Waveboard log somewhere else.`);
  }
  const { lines, size } = readTail(file, count);
  emit({ ok: true, slug: entry.slug, file, lines }, lines.join('\n'));
  if (args.follow === true) await followFile(file, size);
  return 0;
}

function nextStep(projects: Awaited<ReturnType<typeof collectStatus>>) {
  if (projects.length === 0) return 'waveboard connect';
  if (projects.some(p => p.liveStatus === 'wrong-project' || p.liveStatus === 'unknown' || p.liveStatus === 'unresponsive')) return 'waveboard status';
  if (projects.some(p => p.liveStatus === 'offline')) return 'waveboard up';
  return `waveboard open ${projects.length === 1 ? projects[0].slug : '<slug>'}`;
}

async function runSummary(configsDir: string, emit: Emit) {
  const projects = await collectStatus(configsDir, selectTargets(loadProjectConfigs(configsDir), undefined, false));
  const next = nextStep(projects);
  const table = projects.length ? formatTable(projects.map(p => [p.slug, p.liveStatus, p.url])) : 'No boards connected yet.';
  emit({ ok: true, configsDir, projects, next }, `${table}\n\nRun: ${next}`);
  return 0;
}

export function runBoardActions(
  cmd: 'restart' | 'open' | 'logs' | 'summary', args: CliArgs, emit: Emit, prompter: Prompter = defaultPrompter(args),
) {
  const configsDir = resolveConfigsDir();
  if (cmd === 'restart') return runRestart(configsDir, args, emit, prompter);
  if (cmd === 'open') return runOpen(configsDir, args, emit, prompter);
  if (cmd === 'logs') return runLogs(configsDir, args, emit);
  return runSummary(configsDir, emit);
}
