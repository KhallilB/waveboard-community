import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TaskSourceConfig, TaskSourcePreset } from '../app/task-source.mjs';
import { DEFAULT_MANIFEST, loadProjectManifest } from '../tasks/manifest.js';
import type { createTaskService } from '../tasks/service.js';

type TaskConfig = NonNullable<NonNullable<Parameters<typeof createTaskService>[0]>['config']>;

export function resolveProjectRoots(preset: TaskSourcePreset | undefined, config: TaskSourceConfig) {
  const root = preset?.gitRepo || preset?.source?.repo || preset?.source?.root || config.repo;
  return { boardRoot: root, codeRoot: root };
}

export function getBoardTaskVocabulary(boardRoot: string | undefined, fallback: TaskConfig['manifest']) {
  let manifest: NonNullable<typeof fallback> | NonNullable<ReturnType<typeof loadProjectManifest>> | typeof DEFAULT_MANIFEST =
    fallback || DEFAULT_MANIFEST;
  try {
    if (boardRoot) manifest = loadProjectManifest(boardRoot) || manifest;
  } catch {}
  return {
    idPrefix: manifest.tickets?.idPrefix || 'TASK',
    statuses: [...(manifest.tickets?.statuses || DEFAULT_MANIFEST.tickets.statuses)],
    verticals: [...(manifest.vocabularies?.verticals || [])],
    horizons: [...(manifest.vocabularies?.horizons || DEFAULT_MANIFEST.vocabularies.horizons)],
    kinds: [...(manifest.vocabularies?.kinds || DEFAULT_MANIFEST.vocabularies.kinds)],
  };
}

export type ProjectPreset = TaskSourcePreset & { id: string; name?: string };
export type ProjectConfig = TaskSourceConfig & {
  project?: string;
  description?: string;
  livePort?: number;
  presets?: ProjectPreset[];
  archived?: boolean;
  notesFile?: string;
};
export type ProjectRegistration = { slug: string; config: ProjectConfig };
type RegistryEntry = ProjectRegistration & { filePath: string; revision: string };
export type ProjectHealth = { status: 'live'; project: string; slug?: string; revision?: string } | { status: 'offline' | 'unresponsive' | 'unknown' | 'unconfigured' };
type Health = ProjectHealth;
type ProjectSummary = { observedAt: string; [key: string]: unknown };

export const PROJECTS_HEALTH_TIMEOUT_MS = 400;

export const configsDirectory = path.join(os.homedir(), '.local/share/waveboard/configs');
export const localBoardUrl = 'http://127.0.0.1:4317';
export const stateSlug = (name: unknown) => String(name || 'project').toLowerCase().replace(/[^a-z0-9]+/g, '-');
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const entryName = /^[\w-]+$/;
const fingerprint = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const validPort = (port: unknown): port is number => typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535;
const text = (value: unknown, max = 120): value is string => typeof value === 'string' && value.length <= max && value.trim() === value && !!value;
const hasOnly = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));

function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}

export function loadProjectConfigs(directory: string): RegistryEntry[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort().flatMap(name => {
    const filePath = path.join(directory, name);
    try {
      if (!fs.statSync(filePath).isFile()) return [];
      const bytes = fs.readFileSync(filePath);
      const config: unknown = JSON.parse(bytes.toString('utf8'));
      if (!config || typeof config !== 'object' || Array.isArray(config)) return [];
      return [{ slug: path.basename(name, '.json'), filePath, config: config as ProjectConfig, revision: fingerprint(bytes) }];
    } catch {
      return [];
    }
  });
}

export function registrySlug(file: string | undefined, directory: string) {
  if (!file || path.dirname(path.resolve(file)) !== path.resolve(directory)) return undefined;
  const name = path.basename(file, '.json');
  if (path.extname(file) === '.json' && entryName.test(name) && fs.statSync(file).isFile()) return name;
}

export function projectOrigin(entry: { config: ProjectConfig } | undefined, defaultUrl: string) {
  const port = entry?.config.livePort;
  if (port === undefined) return defaultUrl;
  return entry?.config.project && validPort(port) ? 'http://127.0.0.1:' + port : '';
}

export function matchesProject(entry: ProjectRegistration, project: unknown, slug: unknown) {
  return (slug === undefined || slug === entry.slug) &&
    String(project || '').toLowerCase() === String(entry.config.project || '').toLowerCase();
}

async function probeBoardHealth(base: string, timeoutMs: number): Promise<Health> {
  try {
    const response = await fetch(base + '/api/board/health', { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (response.ok) {
      const health = await response.json() as { status?: unknown; project?: unknown; projectSlug?: string; revision?: unknown } | null;
      if (health?.status === 'ok' && typeof health.project === 'string' && health.project) {
        const revision = typeof health.revision === 'string' && health.revision.trim() ? health.revision.trim() : undefined;
        return { status: 'live', project: health.project, slug: health.projectSlug, ...(revision ? { revision } : {}) };
      }
    }
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'ECONNREFUSED') return { status: 'offline' };
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return { status: 'unresponsive' };
  }
  return { status: 'unknown' };
}

export function createHealthProbeCache({
  ttlMs = 10_000,
  now = Date.now,
  probe = probeBoardHealth,
}: {
  ttlMs?: number;
  now?: () => number;
  probe?: (base: string, timeoutMs: number) => Promise<ProjectHealth>;
} = {}) {
  const entries = new Map<string, { health: ProjectHealth; at: number }>();
  const inFlight = new Map<string, Promise<ProjectHealth>>();
  let generation = 0;

  function refresh(origin: string, timeoutMs: number): Promise<ProjectHealth> {
    const existing = inFlight.get(origin);
    if (existing) return existing;
    const gen = generation;
    const pending = probe(origin, timeoutMs)
      .then((health) => {
        if (gen === generation) entries.set(origin, { health, at: now() });
        return health;
      })
      .finally(() => {
        if (inFlight.get(origin) === pending) inFlight.delete(origin);
      });
    inFlight.set(origin, pending);
    return pending;
  }

  return {
    probe(base: string, timeoutMs: number): Promise<ProjectHealth> {
      const origin = base.replace(/\/+$/, '');
      const hit = entries.get(origin);
      if (hit) {
        if (now() - hit.at >= ttlMs) {
          refresh(origin, timeoutMs).catch(() => {});
        }
        return Promise.resolve(hit.health);
      }
      return refresh(origin, timeoutMs);
    },
    clear() {
      generation += 1;
      entries.clear();
      inFlight.clear();
    },
  };
}

export async function discoverProjects(
  entries: RegistryEntry[],
  {
    defaultUrl,
    timeoutMs,
    requireSlug = false,
    probeHealth = probeBoardHealth,
  }: {
    defaultUrl: string;
    timeoutMs: number;
    requireSlug?: boolean;
    probeHealth?: (base: string, timeoutMs: number) => Promise<Health>;
  },
) {
  const probes = new Map<string, Promise<Health>>();
  function probe(base: string): Health | Promise<Health> {
    if (!base) return { status: 'unconfigured' };
    const origin = base.replace(/\/+$/, '');
    const existing = probes.get(origin);
    if (existing) return existing;
    const health = probeHealth(origin, timeoutMs);
    probes.set(origin, health);
    return health;
  }
  const defaultHealth = probe(defaultUrl);
  const projects = await Promise.all(entries.map(async entry => {
    const base = projectOrigin(entry, defaultUrl);
    const health = await probe(base);
    const wrong = health.status === 'live' && !matchesProject(entry, health.project, health.slug);
    const legacy = health.status === 'live' && requireSlug && health.slug === undefined;
    const live = health.status === 'live' && !wrong && !legacy;
    return {
      slug: entry.slug, project: entry.config.project || entry.slug,
      presets: (Array.isArray(entry.config.presets) ? entry.config.presets : []).map(p => ({ id: p.id, name: p.name })),
      liveUrl: live ? base : null,
      liveStatus: wrong ? 'wrong-project' : legacy ? 'unknown' : health.status,
      ...(live && health.revision ? { revision: health.revision } : {}),
      ...(wrong ? { respondingProject: health.project } : {}),
    };
  }));
  const health = await defaultHealth;
  return { httpBaseUrl: defaultUrl || null, liveProject: health.status === 'live' ? health.project : null, projects };
}

const SOURCE_SPECS = {
  json: { required: ['file'], optional: [] },
  backlog: { required: ['root'], optional: [] },
  'git-ref': { required: ['repo', 'ref'], optional: [] },
  waveboard: { required: ['repo'], optional: ['ref'] },
};

function validatePreset(preset: unknown): asserts preset is ProjectPreset {
  if (!hasOnly(preset, ['id', 'name', 'source']) || !text(preset.id, 64) || !entryName.test(preset.id) ||
      !text(preset.name) || !hasOnly(preset.source, ['type', 'file', 'root', 'repo', 'ref'])) {
    fail(400, 'Enter a valid preset ID, name and source.');
  }
  const { source } = preset;
  const spec = SOURCE_SPECS[source.type as keyof typeof SOURCE_SPECS];
  if (!spec || !hasOnly(source, ['type', ...spec.required, ...spec.optional]) ||
      spec.required.some(key => !text(source[key], 4096)) ||
      spec.optional.some(key => source[key] !== undefined && !text(source[key], 4096))) {
    fail(400, 'Choose a JSON plan or a local repository.');
  }
  const sourcePath = source[spec.required[0]] as string;
  const hasRef = source.type === 'git-ref' || (source.type === 'waveboard' && source.ref !== undefined);
  if (!path.isAbsolute(sourcePath) || (hasRef && (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(source.ref as string) || (source.ref as string).includes('..')))) {
    fail(400, 'Enter an absolute source path and a valid Git ref.');
  }
  try {
    fs.accessSync(sourcePath, fs.constants.R_OK | (source.type === 'json' ? 0 : fs.constants.X_OK));
    const stat = fs.statSync(sourcePath);
    if (source.type === 'json' ? stat.isFile() && path.extname(sourcePath) === '.json' : stat.isDirectory()) return;
  } catch {}
  fail(400, 'The local source must be readable and match the selected type.');
}

function pathIdentity(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(pathIdentity(parent), path.basename(resolved));
  }
}

function statePaths(config: ProjectConfig, home: string) {
  const key = stateSlug(config.project);
  return [config.notesFile || path.join(home, 'notes', key + '-notes.json')].map(pathIdentity).filter(Boolean);
}

function createRegistration(body: unknown, entries: RegistryEntry[]): ProjectConfig {
  if (!hasOnly(body, ['slug', 'project', 'livePort', 'presets']) || !text(body.slug, 64) ||
      !slugPattern.test(body.slug) || !text(body.project) || !validPort(body.livePort) ||
      !Array.isArray(body.presets) || !body.presets.length || body.presets.length > 32) {
    fail(400, 'Enter a project ID, name, loopback port and at least one preset.');
  }
  body.presets.forEach(validatePreset);
  if (new Set(body.presets.map(preset => preset.id)).size !== body.presets.length) fail(400, 'Preset IDs must be unique.');
  const { slug, ...config } = body;
  const aliases = new Set([slug, stateSlug(config.project)]);
  const home = path.dirname(configsDirectory);
  const destinations = statePaths(config, home);
  const origin = projectOrigin({ config }, localBoardUrl);
  const overlap = (left: string, right: string) => left === right || left.startsWith(right + path.sep) || right.startsWith(left + path.sep);
  if (entries.some(entry => aliases.has(entry.slug.toLowerCase()) || aliases.has(stateSlug(entry.config.project || entry.slug)) ||
      projectOrigin(entry, localBoardUrl) === origin || statePaths(entry.config, home).some(existing =>
        destinations.some(destination => overlap(existing, destination))))) {
    fail(409, 'A registered project already uses that identity, port or state path.');
  }
  return config;
}

function editRegistration(body: unknown, entry: RegistryEntry): ProjectConfig {
  if (!hasOnly(body, ['slug', 'revision', 'description', 'presetLabels', 'archived']) ||
      (body.archived !== undefined && body.archived !== true) ||
      (body.description !== undefined && body.description !== '' && !text(body.description, 240)) ||
      (body.presetLabels !== undefined && !hasOnly(body.presetLabels, (entry.config.presets || []).map(p => p.id))) ||
      Object.values(body.presetLabels || {}).some(name => !text(name))) {
    fail(400, 'Only descriptions, existing preset labels and archive status can change.');
  }
  if (body.revision !== entry.revision) fail(409, 'Project changed. Reload it before saving.');
  if (entry.config.archived) fail(409, 'This project is archived.');
  const config = { ...entry.config };
  if (body.description !== undefined) config.description = body.description;
  if (body.presetLabels) {
    const labels = body.presetLabels as Record<string, string>;
    config.presets = config.presets!.map(preset =>
      Object.hasOwn(labels, preset.id) ? { ...preset, name: labels[preset.id] } : preset);
  }
  if (body.archived) config.archived = true;
  return config;
}

function writeAtomic(file: string, data: unknown, exclusive = false) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (exclusive) fs.linkSync(temporary, file);
    else fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function writeRegistration(directory: string, method: 'POST' | 'PATCH', body: unknown) {
  if (!body || typeof body !== 'object' || !('slug' in body) || !text(body.slug, 64) || !entryName.test(body.slug)) fail(400, 'Enter a valid project ID.');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = path.join(directory, '.registry.lock');
  let descriptor;
  try {
    descriptor = fs.openSync(lock, 'wx', 0o600);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') fail(409, 'A registry save is in progress. Retry, or see the Settings guide if the lock remains.');
    throw error;
  }
  try {
    fs.writeFileSync(descriptor, String(process.pid));
    const entries = loadProjectConfigs(directory);
    const entry = entries.find(project => project.slug === body.slug);
    const file = path.join(directory, body.slug + '.json');
    if (method === 'PATCH' && !entry) fail(404, 'Project is unavailable.');
    if (method === 'PATCH' && fs.lstatSync(entry!.filePath).isSymbolicLink()) {
      fail(409, 'Edit the linked project config directly.');
    }
    const creating = method === 'POST';
    const config = creating ? createRegistration(body, entries) : editRegistration(body, entry!);
    try {
      writeAtomic(file, config, creating);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') fail(409, 'Project ID is already registered.');
      throw error;
    }
    return { slug: body.slug, archived: !!config.archived };
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

export function readProjectSummary(directory: string, slug: string): ProjectSummary | null {
  if (!entryName.test(slug)) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, '.summaries', slug + '.json'), 'utf8')) as ProjectSummary;
  } catch {
    return null;
  }
}

export function saveProjectSummary(directory: string, slug: string, summary: ProjectSummary) {
  if (!entryName.test(slug)) return;
  const previous = readProjectSummary(directory, slug);
  if (previous && previous.observedAt >= summary.observedAt) return;
  const root = path.join(directory, '.summaries');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  writeAtomic(path.join(root, slug + '.json'), summary);
}
