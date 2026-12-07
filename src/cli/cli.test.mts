import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CORE_BIN = path.join(CORE_ROOT, 'bin/waveboard');
const LANTERN_FIXTURE = path.join(CORE_ROOT, 'test/fixtures/lantern-catalog');

async function runBin(args: string[], env: NodeJS.ProcessEnv = {}) {
  try {
    const res = await execFileAsync(process.execPath, [CORE_BIN, ...args], {
      cwd: CORE_ROOT,
      env: { ...process.env, NODE_TEST_CONTEXT: 'core-cli-test', ...env },
      timeout: 20_000,
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const failed = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not allocate free loopback port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test('CLI docs scaffold, check, and sync validate and repair traceability index', async (t) => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-core-cli-docs-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const scaffold = await runBin(['docs', 'scaffold', '--repo', repoDir, '--areas', 'core', '--verticals', 'app', '--apply', '--json']);
  assert.equal(scaffold.code, 0, scaffold.stderr);
  assert.equal(JSON.parse(scaffold.stdout).applied, true);

  const cleanCheck = await runBin(['docs', 'check', '--repo', repoDir, '--json']);
  assert.equal(cleanCheck.code, 0, cleanCheck.stderr);
  const cleanJson = JSON.parse(cleanCheck.stdout);
  assert.equal(cleanJson.ok, true);
  assert.deepEqual(cleanJson.findings, []);

  // Removing the generated traceability index must make docs check fail until docs sync repairs it.
  fs.rmSync(path.join(repoDir, 'docs', 'traceability.md'));
  const brokenCheck = await runBin(['docs', 'check', '--repo', repoDir, '--json']);
  assert.equal(brokenCheck.code, 1);
  const brokenJson = JSON.parse(brokenCheck.stdout);
  assert.equal(brokenJson.ok, false);
  assert.ok(brokenJson.findings.some((f: { rule: string }) => f.rule === 'index-up-to-date'));

  const synced = await runBin(['docs', 'sync', '--repo', repoDir, '--apply', '--json']);
  assert.equal(synced.code, 0, synced.stderr);
  assert.equal(JSON.parse(synced.stdout).applied, true);

  const repairedCheck = await runBin(['docs', 'check', '--repo', repoDir, '--json']);
  assert.equal(repairedCheck.code, 0, repairedCheck.stderr);
  assert.equal(JSON.parse(repairedCheck.stdout).ok, true);
});

test('CLI export writes a self-contained static HTML board offline', async (t) => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-core-cli-export-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  fs.cpSync(LANTERN_FIXTURE, repoDir, { recursive: true });

  const outFile = path.join(repoDir, 'dist', 'board.html');
  const exported = await runBin(['export', '--repo', repoDir, '--out', outFile, '--isolated', '--json']);
  assert.equal(exported.code, 0, exported.stderr);
  const payload = JSON.parse(exported.stdout);
  assert.equal(payload.ok, true);
  assert.ok(payload.bytes > 10_000);

  const html = fs.readFileSync(outFile, 'utf8');
  assert.ok(html.includes('id="waveboard-bootstrap"'));
  assert.ok(html.includes('LANTERN-001'));
});

test('CLI connect, up, status, and down manage a background board lifecycle in isolated configsDir', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-core-cli-lifecycle-'));
  const repoDir = path.join(tmpDir, 'repo');
  const configsDir = path.join(tmpDir, 'state', 'configs');
  fs.cpSync(LANTERN_FIXTURE, repoDir, { recursive: true });
  const env = { WAVEBOARD_CONFIGS_DIR: configsDir };

  let startedPid: number | undefined;
  t.after(async () => {
    await runBin(['down', 'lantern-cli', '--json'], env);
    if (startedPid) {
      try {
        process.kill(startedPid, 'SIGTERM');
      } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const port = await allocateFreePort();
  const connected = await runBin(['connect', repoDir, '--slug', 'lantern-cli', '--port', String(port), '--json'], env);
  assert.equal(connected.code, 0, connected.stderr);
  assert.equal(JSON.parse(connected.stdout).applied, true);

  const up = await runBin(['up', 'lantern-cli', '--json'], env);
  assert.equal(up.code, 0, up.stderr);
  const upJson = JSON.parse(up.stdout);
  assert.equal(upJson.ok, true);
  assert.equal(upJson.boards[0].action, 'started');
  startedPid = upJson.boards[0].pid;
  assert.equal(typeof startedPid, 'number');

  const liveStatus = await runBin(['status', 'lantern-cli', '--json'], env);
  assert.equal(liveStatus.code, 0, liveStatus.stderr);
  const liveJson = JSON.parse(liveStatus.stdout);
  assert.equal(liveJson.projects[0].liveStatus, 'live');
  assert.equal(liveJson.projects[0].port, port);

  const down = await runBin(['down', 'lantern-cli', '--json'], env);
  assert.equal(down.code, 0, down.stderr);
  const downJson = JSON.parse(down.stdout);
  assert.equal(downJson.ok, true);
  assert.equal(downJson.boards[0].action, 'stopped');

  const stoppedStatus = await runBin(['status', 'lantern-cli', '--json'], env);
  assert.equal(stoppedStatus.code, 0, stoppedStatus.stderr);
  assert.equal(JSON.parse(stoppedStatus.stdout).projects[0].liveStatus, 'offline');
});
