import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RUNTIME_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;

export interface PruneRuntimeOptions {
  versionsDir: string;
  currentLink: string;
  activeGeneration?: string;
  maxAgeMs?: number;
  nowMs?: number;
  findInUse?: (versionsDir: string, candidateNames: string[]) => Set<string>;
  removeDir?: (targetPath: string) => void;
}

export interface PruneRuntimeResult {
  pruned: string[];
  retained: string[];
}

const checkout = fileURLToPath(new URL('..', import.meta.url));
const dist = path.join(checkout, 'dist');
const require = createRequire(import.meta.url);
// Resolve through Node module resolution so hoisted npm workspaces and standalone clones both work.
const compiler = path.join(path.dirname(require.resolve('typescript/package.json')), 'bin/tsc');
const vite = path.join(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js');

function run(script: string, args: string[], env?: NodeJS.ProcessEnv) {
  execFileSync(process.execPath, [script, ...args], { cwd: checkout, stdio: 'inherit', env });
}

function buildUi(output: string, env?: NodeJS.ProcessEnv) {
  run(vite, ['build', '--mode', 'web', '--outDir', path.join(output, 'web')], env);
}

const BUILD_REVISION_RE = /^[0-9a-f]{7,40}$/i;

function resolveBuildRevision(): string | null {
  const explicit = process.env.WAVEBOARD_BUILD_REVISION?.trim();
  if (explicit && BUILD_REVISION_RE.test(explicit)) return explicit.toLowerCase();
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return BUILD_REVISION_RE.test(head) ? head.toLowerCase() : null;
  } catch {
    return null;
  }
}

function copyExistingUi(stage: string) {
  const current = path.join(dist, 'current');
  let priorRoot: string;
  try {
    if (!existsSync(current)) return;
    priorRoot = realpathSync(current);
  } catch {
    return;
  }
  for (const target of ['web', 'viewer']) {
    const source = path.join(priorRoot, 'dist', target);
    if (existsSync(source)) {
      cpSync(source, path.join(stage, 'dist', target), { recursive: true });
    }
  }
}

function stageRuntime(stage: string, mode: 'runtime' | 'package' | 'node-only') {
  run(compiler, ['-p', 'tsconfig.node.json', '--outDir', stage]);
  if (mode === 'node-only') {
    copyExistingUi(stage);
  } else {
    buildUi(path.join(stage, 'dist'), mode === 'package' ? { ...process.env, NODE_ENV: 'production' } : undefined);
  }

  for (const name of ['package.json', 'waveboard.json', 'README.md', 'docs']) {
    const srcPath = path.join(checkout, name);
    if (existsSync(srcPath)) {
      cpSync(srcPath, path.join(stage, name), { recursive: true });
    }
  }
  const skillsDir = path.join(checkout, 'skills');
  if (existsSync(skillsDir)) {
    cpSync(skillsDir, path.join(stage, 'skills'), { recursive: true });
  }
  const revision = resolveBuildRevision();
  if (revision) {
    writeFileSync(path.join(stage, 'build-info.json'), `${JSON.stringify({ revision })}\n`);
  }
  for (const directory of ['src', 'test']) {
    cpSync(path.join(checkout, directory), path.join(stage, directory), {
      recursive: true,
      filter: source => !/\.(?:[cm]?[jt]s|[jt]sx)$/.test(source),
    });
  }

  const entries = new Map([
    ['waveboard', 'index.js'],
    ['waveboard-mcp', 'mcp.js'],
  ]);
  const bin = path.join(stage, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const [name, entry] of entries) {
    const executable = path.join(bin, name);
    writeFileSync(executable, `#!/usr/bin/env node\nimport '../src/cli/${entry}';\n`);
    chmodSync(executable, 0o755);
  }
}

function runtimeDigest(stage: string) {
  const digest = createHash('sha256');
  const files = readdirSync(stage, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(stage, path.join(entry.parentPath, entry.name)))
    .sort();
  for (const file of files) {
    const hash = createHash('sha256').update(readFileSync(path.join(stage, file))).digest('hex');
    digest.update(JSON.stringify([file, hash]));
  }
  return digest.digest('hex');
}

function publishGeneration(stage: string, directory: string) {
  mkdirSync(directory, { recursive: true });
  const generation = path.join(directory, runtimeDigest(stage));
  try {
    renameSync(stage, generation);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((code !== 'EEXIST' && code !== 'ENOTEMPTY') || !existsSync(generation)) throw error;
    // Reset mtime on reuse so a concurrent switch does not immediately treat it as stale.
    try {
      const now = new Date();
      utimesSync(generation, now, now);
    } catch {}
  }

  return generation;
}

function pointToGeneration(generation: string, build: string, name: string) {
  const pointer = path.join(build, name);
  const junction = process.platform === 'win32';
  // Windows junctions store absolute paths.
  symlinkSync(junction ? generation : path.relative(dist, generation), pointer, junction ? 'junction' : 'dir');
  renameSync(pointer, path.join(dist, name));
}

function publishPackage(stage: string, build: string) {
  // Package root already ships skills/ via package.json "files".
  for (const excluded of ['scripts', 'test', 'waveboard.json', 'skills']) {
    rmSync(path.join(stage, excluded), { recursive: true, force: true });
  }
  for (const entry of readdirSync(path.join(stage, 'src'), { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && /\.test\.mjs(?:\.map)?$/.test(entry.name)) {
      rmSync(path.join(entry.parentPath, entry.name));
    }
  }
  const directory = path.join(dist, 'runtime');
  const generation = publishGeneration(stage, directory);
  pointToGeneration(generation, build, 'package-current');

  // Packlist reads the parent rules before enumerating the immutable generations.
  const selector = path.join(build, '.npmignore');
  writeFileSync(selector, '/runtime/*\n!/runtime/' + path.basename(generation) + '/\n');
  renameSync(selector, path.join(dist, '.npmignore'));
}

export function parseRuntimePruneAgeMs(argv: string[], env: NodeJS.ProcessEnv = process.env): number {
  let raw: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--prune-max-age-ms' && argv[i + 1] !== undefined) {
      raw = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--prune-max-age-ms=')) {
      raw = arg.slice('--prune-max-age-ms='.length);
    }
  }
  if (raw === undefined) raw = env.WAVEBOARD_RUNTIME_PRUNE_AGE_MS;
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return DEFAULT_RUNTIME_PRUNE_AGE_MS;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : DEFAULT_RUNTIME_PRUNE_AGE_MS;
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function cmdReferencesPath(commandLine: string, candidatePath: string): boolean {
  let idx = commandLine.indexOf(candidatePath);
  while (idx !== -1) {
    const after = commandLine[idx + candidatePath.length];
    if (after === undefined || after === path.sep || after === '/' || /[\s"'`:,)]/.test(after)) {
      return true;
    }
    idx = commandLine.indexOf(candidatePath, idx + 1);
  }
  return false;
}

export function findInUseRuntimeGenerations(versionsDir: string, candidateNames: string[]): Set<string> {
  const inUse = new Set<string>();
  if (process.platform === 'win32' || candidateNames.length === 0) return inUse;
  let output: string;
  try {
    output = execFileSync('ps', ['-axo', 'pid=,command='], {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return inUse;
  }
  const baseDirs = Array.from(new Set([path.resolve(versionsDir), safeRealpath(versionsDir)]));
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    if (Number(match[1]) === process.pid) continue;
    const command = match[2];
    for (const name of candidateNames) {
      if (inUse.has(name)) continue;
      if (baseDirs.some((dir) => cmdReferencesPath(command, path.join(dir, name)))) {
        inUse.add(name);
      }
    }
  }
  return inUse;
}

function resolveCurrentName(currentLink: string, versionsReal: string): string | null {
  try {
    const target = realpathSync(currentLink);
    return path.dirname(target) === versionsReal ? path.basename(target) : null;
  } catch {
    return null;
  }
}

export function pruneStaleRuntimeVersions(options: PruneRuntimeOptions): PruneRuntimeResult {
  const pruned: string[] = [];
  const retained: string[] = [];
  if (!existsSync(options.versionsDir)) return { pruned, retained };

  const versionsReal = safeRealpath(options.versionsDir);
  const protectedNames = new Set<string>();
  const currentName = resolveCurrentName(options.currentLink, versionsReal);
  if (currentName) protectedNames.add(currentName);
  if (options.activeGeneration) {
    const activeReal = safeRealpath(options.activeGeneration);
    if (path.dirname(activeReal) === versionsReal) protectedNames.add(path.basename(activeReal));
  }
  if (protectedNames.size === 0) return { pruned, retained };

  const maxAgeMs = options.maxAgeMs ?? DEFAULT_RUNTIME_PRUNE_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();
  const findInUse = options.findInUse ?? findInUseRuntimeGenerations;
  const removeDir = options.removeDir ?? ((targetPath: string) => rmSync(targetPath, { recursive: true, force: true }));

  let entries;
  try {
    entries = readdirSync(options.versionsDir, { withFileTypes: true });
  } catch {
    return { pruned, retained };
  }

  const expired: Array<{ name: string; fullPath: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const fullPath = path.join(options.versionsDir, entry.name);
    if (protectedNames.has(entry.name)) {
      retained.push(entry.name);
      continue;
    }
    try {
      const mtimeMs = lstatSync(fullPath).mtimeMs;
      if (nowMs - mtimeMs > maxAgeMs) {
        expired.push({ name: entry.name, fullPath });
      } else {
        retained.push(entry.name);
      }
    } catch {
      retained.push(entry.name);
    }
  }

  if (expired.length === 0) return { pruned, retained };

  let inUse = new Set<string>();
  try {
    inUse = findInUse(options.versionsDir, expired.map((entry) => entry.name));
  } catch {}

  for (const entry of expired) {
    if (inUse.has(entry.name) || resolveCurrentName(options.currentLink, versionsReal) === entry.name) {
      retained.push(entry.name);
      continue;
    }
    try {
      removeDir(entry.fullPath);
      pruned.push(entry.name);
    } catch {
      retained.push(entry.name);
    }
  }
  return { pruned, retained };
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectExecution()) {
  const uiOnly = process.argv.includes('--ui-only');
  const packageBuild = process.argv.includes('--package');
  const nodeOnly = process.argv.includes('--node-only');

  if (nodeOnly && (packageBuild || uiOnly)) {
    process.stderr.write('build-runtime: --node-only cannot be combined with --package or --ui-only\n');
    process.exit(1);
  }

  if (uiOnly) {
    buildUi(dist);
  } else {
    mkdirSync(dist, { recursive: true });
    const build = mkdtempSync(path.join(dist, 'runtime-build-'));
    const stage = path.join(build, 'next');
    const mode = packageBuild ? 'package' : nodeOnly ? 'node-only' : 'runtime';
    try {
      stageRuntime(stage, mode);
      if (packageBuild) {
        publishPackage(stage, build);
      } else {
        const versionsDir = path.join(dist, 'runtime-versions');
        const generation = publishGeneration(stage, versionsDir);
        pointToGeneration(generation, build, 'current');
        pruneStaleRuntimeVersions({
          versionsDir,
          currentLink: path.join(dist, 'current'),
          activeGeneration: generation,
          maxAgeMs: parseRuntimePruneAgeMs(process.argv, process.env),
        });
      }
    } finally {
      rmSync(build, { recursive: true, force: true });
    }
  }
}
