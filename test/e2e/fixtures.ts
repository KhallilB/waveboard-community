import { type ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { test as base, expect, type Page } from '@playwright/test';

const execFileAsync = promisify(execFile);
const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CORE_BIN = path.join(CORE_ROOT, 'bin/waveboard');
const LANTERN_FIXTURE = path.join(CORE_ROOT, 'test/fixtures/lantern-catalog');

export type BrowserErrorTracker = {
  assertClean: () => void;
};

export type IsolatedBoard = {
  repoDir: string;
  baseUrl: string;
  exportStatic: (filename?: string) => Promise<{ filePath: string; fileUrl: string }>;
};

export type BoardSetupHook = (repoDir: string) => Promise<void> | void;

const IGNORED_404 = /\/favicon\.ico$/;

export function trackBrowserErrors(page: Page): BrowserErrorTracker {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const httpErrors: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const url = msg.location().url;
    if (msg.text().includes('status of 404') && IGNORED_404.test(url)) return;
    consoleErrors.push(url ? `${msg.text()} (${url})` : msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('response', (res) => {
    if (res.status() < 400) return;
    if (res.status() === 404 && IGNORED_404.test(res.url())) return;
    httpErrors.push(`${res.status()} ${res.url()}`);
  });

  return {
    assertClean() {
      expect(httpErrors, 'unexpected HTTP >= 400 responses').toEqual([]);
      expect(consoleErrors, 'unexpected console.error messages').toEqual([]);
      expect(pageErrors, 'uncaught page errors').toEqual([]);
    },
  };
}

function waitForListeningUrl(child: ChildProcess, stderrChunks: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for waveboard server. stdout=${stdout} stderr=${stderrChunks.join('')}`));
    }, 15_000);

    const onData = (chunk: Buffer | string) => {
      stdout += String(chunk);
      const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) {
        clearTimeout(timer);
        child.stdout?.off('data', onData);
        resolve(match[0]);
      }
    };

    child.stdout?.on('data', onData);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`waveboard exited early (${signal ?? code}). stderr=${stderrChunks.join('')}`));
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve();
    }, 3_000);
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(force);
      resolve();
    }
  });
}

export async function startIsolatedBoard(setup?: BoardSetupHook): Promise<{
  board: IsolatedBoard;
  cleanup: () => Promise<void>;
}> {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waveboard-core-e2e-'));
  fs.cpSync(LANTERN_FIXTURE, repoDir, { recursive: true });
  if (setup) await setup(repoDir);

  const configsDir = path.join(repoDir, '.wb-configs');
  fs.mkdirSync(configsDir, { recursive: true });
  const env = {
    ...process.env,
    NODE_TEST_CONTEXT: 'playwright-e2e',
    WAVEBOARD_CONFIGS_DIR: configsDir,
  };

  const child = spawn(process.execPath, [CORE_BIN, '--repo', repoDir, '--port', '0'], {
    cwd: CORE_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderrChunks: string[] = [];
  child.stderr?.on('data', (chunk) => stderrChunks.push(String(chunk)));

  try {
    const baseUrl = await waitForListeningUrl(child, stderrChunks);
    const exportStatic = async (filename = 'board.html') => {
      const filePath = path.join(repoDir, filename);
      await execFileAsync(process.execPath, [CORE_BIN, 'export', '--repo', repoDir, '--out', filePath, '--isolated'], {
        cwd: CORE_ROOT,
        env,
      });
      return { filePath, fileUrl: pathToFileURL(filePath).href };
    };
    return {
      board: { repoDir, baseUrl, exportStatic },
      cleanup: async () => {
        await stopChild(child);
        fs.rmSync(repoDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await stopChild(child);
    fs.rmSync(repoDir, { recursive: true, force: true });
    throw err;
  }
}

export const test = base.extend<{
  boardSetup: BoardSetupHook | undefined;
  board: IsolatedBoard;
}>({
  boardSetup: [undefined, { option: true }],
  board: async ({ boardSetup }, use) => {
    const { board, cleanup } = await startIsolatedBoard(boardSetup);
    try {
      await use(board);
    } finally {
      await cleanup();
    }
  },
});

export { expect };
