import fs from 'node:fs';
import path from 'node:path';
import { loadProjectConfigs } from '../board/projects.js';
import {
  type BoardResult, hasStopMarker, liveSupervisor, probeHealth, resolveConfigPort, resolveConfigsDir, startOneBoard,
  supervisorFilePath,
} from './boards.js';

type Emit = (data: unknown, message: string) => void;
type Watched = { pid?: number; stopping: boolean; crashes: number[]; retryAt: number };

const CRASH_LIMIT = 5;
const CRASH_WINDOW_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 60_000;
const envMs = (name: string, fallback: number) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback);

function signal(pid: number | undefined) {
  if (pid) try { process.kill(pid, 'SIGTERM'); } catch {}
}

// Keeps every connected, non-archived board running in its own process until SIGTERM or SIGINT.
export async function runSupervise(emit: Emit) {
  const configsDir = resolveConfigsDir();
  const file = supervisorFilePath(configsDir);
  const other = liveSupervisor(configsDir);
  if (other && other.pid !== process.pid) throw new Error(`A Waveboard supervisor is already running (PID ${other.pid}).`);
  const intervalMs = envMs('WAVEBOARD_SUPERVISE_INTERVAL_MS', 5000);
  const backoffMs = envMs('WAVEBOARD_SUPERVISE_BACKOFF_MS', 1000);
  const boards = new Map<string, Watched>();
  const record = () => {
    const crashLooping = [...boards].filter(([, w]) => w.crashes.length >= CRASH_LIMIT).map(([slug]) => slug);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify({ pid: process.pid, configsDir, crashLooping }, null, 2)}\n`, { mode: 0o600 });
  };
  const crashed = (slug: string, w: Watched, detail: string) => {
    const now = Date.now();
    w.crashes = [...w.crashes.filter(t => now - t < CRASH_WINDOW_MS), now];
    w.retryAt = now + Math.min(backoffMs * 2 ** (w.crashes.length - 1), MAX_BACKOFF_MS);
    const looping = w.crashes.length >= CRASH_LIMIT;
    emit({ event: looping ? 'crash-looping' : 'crashed', slug, crashes: w.crashes.length }, `${slug}: ${detail}${looping ? '; crash-looping, not restarting' : ''}`);
    record();
  };

  const tick = async () => {
    for (const entry of loadProjectConfigs(configsDir)) {
      const w = boards.get(entry.slug) ?? { stopping: false, crashes: [], retryAt: 0 };
      boards.set(entry.slug, w);
      const marked = hasStopMarker(configsDir, entry.slug);
      if (marked && w.crashes.length) { w.crashes = []; w.retryAt = 0; record(); }
      if (entry.config.archived) {
        if (w.pid) { w.stopping = true; signal(w.pid); }
        continue;
      }
      if (w.pid || marked || w.crashes.length >= CRASH_LIMIT || Date.now() < w.retryAt) continue;
      if (await probeHealth(resolveConfigPort(entry.config))) continue; // Live, ours or not; status reports conflicts.
      const onExit = () => {
        w.pid = undefined;
        if (w.stopping || hasStopMarker(configsDir, entry.slug)) w.stopping = false;
        else crashed(entry.slug, w, 'exited');
      };
      const started: BoardResult = await startOneBoard(configsDir, entry, { startedBy: 'login', onExit });
      if (started.action === 'started') {
        w.pid = started.pid;
        emit({ event: 'started', slug: entry.slug, pid: started.pid }, `${entry.slug}: started (PID ${started.pid})`);
      } else {
        crashed(entry.slug, w, `failed to start — ${started.error}`);
      }
    }
  };

  record();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  await new Promise<void>((resolve) => {
    const loop = async () => {
      await tick().catch(error => emit({ event: 'error', error: String(error) }, String(error)));
      if (!stopped) timer = setTimeout(loop, intervalMs);
    };
    const shutdown = () => {
      stopped = true;
      clearTimeout(timer);
      for (const w of boards.values()) { w.stopping = true; signal(w.pid); }
      if (liveSupervisor(configsDir)?.pid === process.pid) fs.rmSync(file, { force: true });
      resolve();
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    void loop();
  });
  return 0;
}
