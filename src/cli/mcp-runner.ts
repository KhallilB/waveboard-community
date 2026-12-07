import path from 'node:path';
import { parseArgs } from 'node:util';
import { readPackageVersion } from '../infra/package-version.mjs';
import { MCP_PROFILES, toolsForProfile } from '../mcp/definitions.js';
import { createWaveboardMcpServer } from '../mcp/server.js';
import type { McpProfile } from '../mcp/types.js';

export const MCP_USAGE = `waveboard-mcp — Waveboard stdio MCP server

Usage:
  waveboard mcp [--profile worker|planner|full] [--repo <dir>] [--help] [--version]
  waveboard-mcp [--profile worker|planner|full] [--repo <dir>] [--help] [--version]

Profiles:
  worker   Focused task execution tools (${toolsForProfile('worker').length} tools).
  planner  Planning, readiness, docs, and dependency graph tools (${toolsForProfile('planner').length} tools).
  full     Complete Open Core MCP tool set (${toolsForProfile('full').length} tools, default).

Environment:
  WAVEBOARD_MCP_PROFILE   Default profile when --profile is omitted.
  WAVEBOARD_CONFIGS_DIR   Override registered project configs directory.
  WAVEBOARD_REPO          Fallback direct repository path when no configs exist.
`;

function parseMcpFlags(argv: string[]): { profile: McpProfile | undefined; repoDir?: string } {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        profile: { type: 'string', multiple: true },
        repo: { type: 'string' },
      },
      strict: false,
    });
    const env = process.env.WAVEBOARD_MCP_PROFILE || undefined;
    if (values.profile && values.profile.length !== 1) return { profile: undefined };
    const rawProfile = values.profile?.[0] ?? env ?? 'full';
    const profile = MCP_PROFILES.find((candidate) => candidate === rawProfile);
    const repoDir = typeof values.repo === 'string' && values.repo.trim() ? path.resolve(values.repo) : undefined;
    return { profile, repoDir };
  } catch {
    return { profile: undefined };
  }
}

const DEFAULT_PARENT_CHECK_MS = 2000;

export interface WatchableStdin {
  once(event: 'end' | 'close', listener: () => void): unknown;
  off(event: 'end' | 'close', listener: () => void): unknown;
  destroyed?: boolean;
  readableEnded?: boolean;
}

export interface ParentWatchOptions {
  initialPpid?: number;
  intervalMs?: number;
  getPpid?: () => number;
  checkPid?: (pid: number) => void;
  stdin?: WatchableStdin;
  onExit?: (reason: 'parent-exit' | 'stdin-close') => void;
}

function readParentCheckMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.WAVEBOARD_MCP_PARENT_CHECK_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PARENT_CHECK_MS;
}

export function watchParentLiveness(options: ParentWatchOptions = {}) {
  const getPpid = options.getPpid ?? (() => process.ppid);
  const checkPid = options.checkPid ?? ((pid: number) => { process.kill(pid, 0); });
  const stdin = options.stdin ?? process.stdin;
  const onExit = options.onExit ?? (() => process.exit(0));
  const initialPpid = options.initialPpid ?? getPpid();
  const intervalMs = options.intervalMs ?? readParentCheckMs(process.env);

  let stopped = false;
  let stdinEnded = Boolean(stdin.readableEnded);
  let timer: ReturnType<typeof setInterval> | undefined;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    stdin.off('end', handleEnd);
    stdin.off('close', handleClose);
  };

  const triggerExit = (reason: 'parent-exit' | 'stdin-close') => {
    if (stopped) return;
    stop();
    onExit(reason);
  };

  const handleEnd = () => {
    stdinEnded = true;
  };

  const handleClose = () => {
    // Only force exit when stdin closes without EOF; protocol.ts drains queued replies on 'end'.
    if (!stdinEnded) triggerExit('stdin-close');
  };

  const isParentAlive = (): boolean => {
    const currentPpid = getPpid();
    if (currentPpid === 1 || currentPpid !== initialPpid) return false;
    try {
      checkPid(initialPpid);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH';
    }
  };

  stdin.once('end', handleEnd);
  stdin.once('close', handleClose);

  if (stdin.destroyed && !stdinEnded) {
    triggerExit('stdin-close');
    return { stop };
  }

  // Skip PID polling when launched directly under PID 1; fall back to stdin close/end.
  if (Number.isInteger(initialPpid) && initialPpid > 1) {
    timer = setInterval(() => {
      if (!isParentAlive()) triggerExit('parent-exit');
    }, intervalMs);
    timer.unref?.();
  }

  return { stop };
}

export function runMcpCli(argv: string[]) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(MCP_USAGE);
    return;
  }
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`${readPackageVersion()}\n`);
    return;
  }
  const { profile, repoDir } = parseMcpFlags(argv);
  if (profile === undefined) {
    process.stderr.write(`Invalid MCP profile. Use --profile ${MCP_PROFILES.join(', ')} (or set WAVEBOARD_MCP_PROFILE).\n`);
    process.exitCode = 2;
    return;
  }
  const server = createWaveboardMcpServer({
    configsDir: process.env.WAVEBOARD_CONFIGS_DIR,
    ...(repoDir ? { repoDir } : {}),
    profile,
  });
  server.start();
  watchParentLiveness();
}
