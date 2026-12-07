import fs from 'node:fs';
import path from 'node:path';
import type { BoardConfig } from '../board/board.js';
import { registrySlug } from '../board/projects.js';
import { renderStaticHtml } from '../http/export.js';
import { createWaveboardServer } from '../http/server.js';
import { readPackageVersion } from '../infra/package-version.mjs';
import { parseCliArgs, type CliArgs } from './arguments.js';
import { runBoardActions } from './board-actions.js';
import { cleanupManagedPid, resolveConfigPort, resolveConfigsDir, runBoardsCli } from './boards.js';
import { runDocsCliSubcommand } from './docs.js';
import { CLI_USAGE } from './help.js';
import { runMcpCli } from './mcp-runner.js';
import { PromptCancelled } from './prompt.js';
import { runSupervise } from './supervisor.js';
import { buildConfigFromArgs, runCliSubcommand } from './tasks.js';

const BOARD_LIFECYCLE_CMDS = new Set(['up', 'down', 'status', 'connect']);
const BOARD_ACTION_CMDS = new Set(['restart', 'open', 'logs']);

function makeEmitter(asJson: boolean) {
  return (data: unknown, message: string) => {
    process.stdout.write(`${asJson ? JSON.stringify(data, null, 2) : message}\n`);
  };
}

function handleInitConfigOut(args: CliArgs) {
  const outArg = typeof args.out === 'string' ? args.out : '';
  if (!outArg) throw new Error('Usage: waveboard init --out <config.json> [--repo <dir>] [--project <name>] [--port 4317]');
  const outPath = path.resolve(outArg);
  const config = buildConfigFromArgs(args);
  if (args.port !== undefined) config.livePort = resolveConfigPort({}, args.port);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(config, null, 2)}\n`);
  const emit = makeEmitter(args.json === true);
  emit({ ok: true, out: outPath, config }, `Wrote Waveboard config to ${outPath}`);
  return 0;
}

async function handleExport(args: CliArgs) {
  const outArg = typeof args.out === 'string' ? args.out : '';
  if (!outArg) throw new Error('Usage: waveboard export (--repo <dir> | --config <file> | --plan <file>) --out <file.html> [--preset <id>] [--isolated]');
  const config = buildConfigFromArgs(args) as BoardConfig;
  const presetId = typeof args.preset === 'string' ? args.preset : undefined;
  const html = await renderStaticHtml(config, presetId, { isolated: args.isolated === true });
  const outPath = path.resolve(outArg);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html, 'utf8');
  const emit = makeEmitter(args.json === true);
  emit({ ok: true, out: outPath, bytes: Buffer.byteLength(html, 'utf8') }, `Exported static board to ${outPath}`);
  return 0;
}

async function runForegroundServer(args: CliArgs) {
  const config = buildConfigFromArgs(args) as BoardConfig;
  const configsDir = resolveConfigsDir();
  const configPath = typeof args.config === 'string' ? path.resolve(args.config) : undefined;
  const projectSlug = registrySlug(configPath, configsDir);
  const port = resolveConfigPort(config, args.port, { allowZero: true });
  const server = createWaveboardServer(config, undefined, {
    configsDir,
    projectSlug,
    configPath,
    startedBy: process.env.WAVEBOARD_STARTED_BY || 'manual',
  });
  const addr = await server.listen(port);
  const url = `http://127.0.0.1:${addr.port}`;
  process.stdout.write(`Waveboard serving "${config.project || 'Waveboard'}" at ${url}\n`);

  await new Promise<void>((resolve) => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      cleanupManagedPid(configsDir, projectSlug, process.pid);
      void server.close().finally(resolve);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  return 0;
}

export async function runCli(argv: string[]): Promise<number> {
  if (argv[0] === 'mcp') {
    runMcpCli(argv.slice(1));
    return typeof process.exitCode === 'number' ? process.exitCode : 0;
  }

  const args = parseCliArgs(argv);
  const cmd = args._[0];

  if (args.help === true || argv.includes('-h') || cmd === 'help') {
    process.stdout.write(CLI_USAGE);
    return 0;
  }
  if (args.version === true || argv.includes('-v')) {
    process.stdout.write(`${readPackageVersion()}\n`);
    return 0;
  }

  const emit = makeEmitter(args.json === true);

  if (cmd && BOARD_LIFECYCLE_CMDS.has(cmd)) {
    return runBoardsCli(cmd as 'up' | 'down' | 'status' | 'connect', args, emit);
  }
  if (cmd && BOARD_ACTION_CMDS.has(cmd)) {
    return runBoardActions(cmd as 'restart' | 'open' | 'logs', args, emit);
  }
  if (cmd === 'supervise') {
    return runSupervise(emit);
  }
  if (cmd === 'export') {
    return handleExport(args);
  }
  if (cmd === 'init') {
    const docsCode = runDocsCliSubcommand(cmd, args);
    if (docsCode !== null) return docsCode;
    return handleInitConfigOut(args);
  }
  if (cmd === 'docs') {
    return runDocsCliSubcommand(cmd, args) ?? 1;
  }
  if (cmd === 'task' || cmd === 'waves') {
    return (await runCliSubcommand(cmd, args)) ?? 1;
  }
  if (cmd) {
    throw new Error(`Unknown command "${cmd}". Run "waveboard --help" for available commands.`);
  }

  return runForegroundServer(args);
}

const isEntrypoint = process.argv[1] && path.basename(process.argv[1]).startsWith('index');
if (isEntrypoint || process.argv[1]?.endsWith('/waveboard') || process.argv[1]?.endsWith('\\waveboard')) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch((err: unknown) => {
      if (err instanceof PromptCancelled) {
        process.exitCode = err.exitCode;
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    });
}
