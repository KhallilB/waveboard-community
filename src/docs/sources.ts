import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_DOCS_SOURCE_ID,
  type DocsSourceBinding,
  type DocsSourceDecl,
  type ParsedDocAnchor,
  parseDocAnchor,
} from '../domain/docs-sources.js';
import { loadProjectManifest } from '../tasks/manifest.js';
import { realRepoRoot, safeResolveRepoPath } from './store.js';

export type DocsSourceBindings = Readonly<Record<string, DocsSourceBinding>>;

export interface DocsRepoAdapterOptions {
  repoRoot: string;
  docsSources?: readonly DocsSourceDecl[];
  bindings?: DocsSourceBindings;
  projectSlug?: string;
  configsDir?: string;
  cacheDir?: string;
}

export type ResolveDocAnchorResult =
  | { ok: true; anchor: ParsedDocAnchor; sourceRoot: string; filePath: string; relPath: string; displayPath: string }
  | { ok: false; reason: 'optional_source_unavailable' | 'source_unavailable' | 'not_found'; anchor: ParsedDocAnchor };

export interface FetchDocsSourceOptions {
  remote: string;
  ref?: string;
  targetDir: string;
  timeoutMs?: number;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const SAFE_REF_RE = /^[A-Za-z0-9._/-]+$/;

function defaultConfigsDir(): string {
  const fromEnv = process.env.WAVEBOARD_CONFIGS_DIR?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(os.homedir(), '.local/share/waveboard/configs');
}

function toSlug(name: string): string {
  return String(name || 'project').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseBindings(raw: unknown): Record<string, DocsSourceBinding> {
  if (!isPlainObj(raw)) return {};
  const out: Record<string, DocsSourceBinding> = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (!isPlainObj(entry)) continue;
    const binding: DocsSourceBinding = {};
    if (typeof entry.localPath === 'string' && entry.localPath.trim()) binding.localPath = entry.localPath.trim();
    if (typeof entry.remote === 'string' && entry.remote.trim()) binding.remote = entry.remote.trim();
    if (typeof entry.ref === 'string' && entry.ref.trim()) binding.ref = entry.ref.trim();
    out[id] = binding;
  }
  return out;
}

function loadLocalDocsConfig(repoReal: string, configsDir: string, preferredSlug?: string) {
  if (!fs.existsSync(configsDir)) return { slug: preferredSlug, bindings: {} as Record<string, DocsSourceBinding> };
  const files = fs.readdirSync(configsDir).filter((name) => name.endsWith('.json')).sort();
  for (const name of files) {
    const slug = path.basename(name, '.json');
    const filePath = path.join(configsDir, name);
    try {
      if (!fs.statSync(filePath).isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!isPlainObj(parsed)) continue;
      const candidateRepo = typeof parsed.repo === 'string' && parsed.repo.trim() ? parsed.repo.trim() : '';
      const repoMatches = candidateRepo && fs.existsSync(candidateRepo) && fs.realpathSync(candidateRepo) === repoReal;
      if (repoMatches || (preferredSlug && slug === preferredSlug)) {
        return { slug, bindings: parseBindings(parsed.docsSources) };
      }
    } catch {}
  }
  return { slug: preferredSlug, bindings: {} as Record<string, DocsSourceBinding> };
}

export function cacheDirForDocsSource(cacheDir: string, projectSlug: string, sourceId: string): string {
  const safeSlug = toSlug(projectSlug);
  if (!SLUG_RE.test(sourceId)) throw new Error(`Invalid docs source id "${sourceId}"`);
  return path.join(path.resolve(cacheDir), safeSlug, sourceId);
}

/** Local-first adapter that resolves repo: and external docsSources without network access on read. */
export class DocsRepoAdapter {
  readonly repoRoot: string;
  readonly docsSources: readonly DocsSourceDecl[];
  readonly bindings: DocsSourceBindings;
  readonly projectSlug: string;
  readonly cacheDir: string;

  constructor(options: DocsRepoAdapterOptions) {
    this.repoRoot = realRepoRoot(options.repoRoot);
    const configsDir = options.configsDir ? path.resolve(options.configsDir) : defaultConfigsDir();
    this.cacheDir = options.cacheDir ? path.resolve(options.cacheDir) : path.join(path.dirname(configsDir), 'docs-cache');
    const manifest = options.docsSources ? null : loadProjectManifest(this.repoRoot);
    this.docsSources = options.docsSources ?? manifest?.docsSources ?? [];
    const local = options.bindings ? { slug: options.projectSlug, bindings: options.bindings } : loadLocalDocsConfig(this.repoRoot, configsDir, options.projectSlug);
    this.bindings = options.bindings ?? local.bindings;
    this.projectSlug = options.projectSlug ?? local.slug ?? toSlug(manifest?.project || path.basename(this.repoRoot));
  }

  get sources(): readonly DocsSourceDecl[] {
    return this.docsSources;
  }

  hasSource(sourceId: string): boolean {
    if (sourceId === DEFAULT_DOCS_SOURCE_ID) return true;
    return Boolean(this.findDecl(sourceId) || this.bindings[sourceId]);
  }

  private findDecl(sourceId: string): DocsSourceDecl | undefined {
    return this.docsSources.find((decl) => decl.id === sourceId);
  }

  private resolveExternalRoot(sourceId: string): string | null {
    const binding = this.bindings[sourceId];
    if (binding?.localPath) {
      const candidate = path.isAbsolute(binding.localPath)
        ? binding.localPath
        : path.resolve(this.repoRoot, binding.localPath);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return fs.realpathSync(candidate);
    }
    const cached = cacheDirForDocsSource(this.cacheDir, this.projectSlug, sourceId);
    if (fs.existsSync(cached) && fs.statSync(cached).isDirectory()) return fs.realpathSync(cached);
    return null;
  }

  private resolveSourceRoot(sourceId: string, explicitPrefix: boolean): string | null {
    const decl = this.findDecl(sourceId);
    if (sourceId === DEFAULT_DOCS_SOURCE_ID) {
      return explicitPrefix && decl?.path
        ? safeResolveRepoPath(this.repoRoot, decl.path, { expectDir: true }).full
        : this.repoRoot;
    }
    const external = this.resolveExternalRoot(sourceId);
    if (!external) return null;
    return decl?.path ? safeResolveRepoPath(external, decl.path, { expectDir: true }).full : external;
  }

  resolveAnchor(raw: string): ResolveDocAnchorResult {
    const anchor = parseDocAnchor(raw);
    const explicitPrefix = raw.trim().startsWith(`${anchor.sourceId}:`);
    const decl = this.findDecl(anchor.sourceId);
    const sourceRoot = this.resolveSourceRoot(anchor.sourceId, explicitPrefix);
    if (!sourceRoot) {
      return { ok: false, reason: decl?.required === false ? 'optional_source_unavailable' : 'source_unavailable', anchor };
    }

    const target = safeResolveRepoPath(sourceRoot, anchor.relPath, { expectFile: true });
    if (!target.exists) return { ok: false, reason: 'not_found', anchor };
    const displayPath = anchor.sourceId === DEFAULT_DOCS_SOURCE_ID && !explicitPrefix ? target.relPath : `${anchor.sourceId}:${target.relPath}`;
    return { ok: true, anchor, sourceRoot, filePath: target.full, relPath: target.relPath, displayPath };
  }

  resolveDoc(raw: string): ResolveDocAnchorResult {
    return this.resolveAnchor(raw);
  }

  listDocs(sourceId = DEFAULT_DOCS_SOURCE_ID): string[] {
    const root = this.resolveSourceRoot(sourceId, true);
    if (!root || !fs.existsSync(root)) return [];
    const out: string[] = [];
    const walk = (absDir: string, relDir: string) => {
      for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink() || entry.name === '.git') continue;
        const abs = path.join(absDir, entry.name);
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(abs, rel);
        else if (entry.isFile() && entry.name.endsWith('.md')) out.push(rel);
      }
    };
    walk(root, '');
    return out;
  }
}

/** Opt-in git clone/fetch for a bound docs source; never invoked automatically on read. */
export function fetchDocsSource(options: FetchDocsSourceOptions): { ok: true; targetDir: string; head: string } {
  const remote = options.remote?.trim() || '';
  if (!remote || remote.startsWith('-') || /[\0\r\n]/.test(remote)) {
    throw new Error('Invalid docs source remote');
  }
  const ref = options.ref?.trim();
  if (ref !== undefined && (!ref || ref.startsWith('-') || ref.includes('..') || !SAFE_REF_RE.test(ref))) {
    throw new Error(`Invalid docs source ref "${options.ref}"`);
  }
  const targetDir = path.resolve(options.targetDir);
  const timeout = options.timeoutMs ?? 30_000;
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const env = { ...cleanEnv, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  const runGit = (args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      env,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  if (!fs.existsSync(path.join(targetDir, '.git'))) {
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    const args = ['clone', '--no-tags', '--depth', '1'];
    if (ref) args.push('--branch', ref);
    args.push('--', remote, targetDir);
    runGit(args);
  } else {
    const fetchArgs = ['-C', targetDir, 'fetch', '--no-tags', '--depth', '1', 'origin'];
    if (ref) fetchArgs.push(ref);
    runGit(fetchArgs);
    runGit(['-C', targetDir, 'checkout', '--detach', 'FETCH_HEAD']);
  }

  const head = runGit(['-C', targetDir, 'rev-parse', 'HEAD']);
  return { ok: true, targetDir, head };
}
