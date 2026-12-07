import fs from 'node:fs';
import path from 'node:path';
import { createDocsService } from '../docs/service.js';
import { resolveTaskSource } from '../app/task-source.mjs';
import { DEFAULT_ID_PREFIXES } from '../docs/templates.js';
import { loadProjectManifest } from '../tasks/manifest.js';
import { buildConfigFromArgs } from './tasks.js';
import { resolveApply, type CliArgs, type CliFlag } from './arguments.js';
import type { TaskSourceTask } from '../app/task-source.mjs';

type DocsService = ReturnType<typeof createDocsService>;
type Output = { out(text: string): void; err(text?: string): void };

const flagLength = (value: CliFlag | undefined) => value === true ? 0 : value?.length;

const CREATE_STRING_FIELDS = ['title', 'area', 'vertical', 'journey', 'slice', 'source', 'release', 'status', 'resolver', 'slug'] as const;
const emit = (io: Output, asJson: boolean, data: unknown, text: string) => io.out(asJson ? JSON.stringify(data, null, 2) : text);

function parseCsvFlags(val: CliFlag | undefined): string[] {
  const items = val === undefined || val === true ? [] : (Array.isArray(val) ? val : [val]);
  const out: string[] = [];
  for (const item of items) {
    for (const part of String(item).split(',')) {
      const slug = part.trim();
      if (slug && !out.includes(slug)) out.push(slug);
    }
  }
  return out;
}

function isRepoScaffoldInit(args: CliArgs) {
  if (args.out !== undefined) return false;
  return Boolean(
    args.repo || flagLength(args.areas) || flagLength(args.verticals)
    || flagLength(args.internal) || flagLength(args['internal-verticals'])
    || args.force || args.apply || args['dry-run'],
  );
}

function createCliDocsContext(args: CliArgs) {
  let repoDir = args.repo ? path.resolve(args.repo as string) : null;
  if (!repoDir && args.config) {
    const cfg = buildConfigFromArgs(args);
    const preset = args.preset ? cfg.presets?.find((p) => p.id === args.preset) : cfg.presets?.[0];
    repoDir = path.resolve(preset?.gitRepo || preset?.source?.repo || preset?.source?.root || cfg.repo || process.cwd());
  }
  repoDir ||= process.cwd();
  const loadTasks = () => {
    const cfg = buildConfigFromArgs({ ...args, repo: repoDir });
    const preset = args.preset ? cfg.presets?.find((p) => p.id === args.preset) : cfg.presets?.[0];
    if (!preset) return [];
    return resolveTaskSource(preset, cfg).listTasks(args.worktree ? { worktreePath: path.resolve(args.worktree as string) } : {}) as TaskSourceTask[];
  };
  return { repoDir, service: createDocsService({ repoDir, loadTasks }) };
}

function formatScaffoldText(res: ReturnType<DocsService['scaffoldDocs']>, repoDir: string) {
  const lines = [`${res.applied ? 'Scaffolded' : 'Dry-run scaffold'} ${repoDir}${res.applied ? '' : ' (pass --apply to write files)'}`];
  for (const [label, list] of ([['create', res.create], ['update', res.update], ['preserve', res.preserve], ['remove', res.remove], ['warnings', res.warnings]] as const)) {
    if (list?.length) lines.push(`${label}: ${list.join(', ')}`);
  }
  return lines.join('\n');
}

function formatCheckText(res: ReturnType<DocsService['auditDocs']>) {
  if (res.ok) return 'Docs check passed (0 findings).';
  const header = `Docs check failed (${res.findings.length} finding${res.findings.length === 1 ? '' : 's'}):`;
  const rows = res.findings.map((f) => `  [${f.rule}] ${f.file}${f.id ? ` (${f.id})` : ''}: ${f.message}`);
  return [header, ...rows].join('\n');
}

function handleRepoInit(args: CliArgs, asJson: boolean, io: Output) {
  const { repoDir, service } = createCliDocsContext(args);
  const apply = resolveApply(args, false);
  const hasInternal = Boolean(flagLength(args.internal) || flagLength(args['internal-verticals']));
  const internalVerticals = hasInternal ? parseCsvFlags([...(args.internal as string[] || []), ...(args['internal-verticals'] as string[] || [])]) : undefined;
  const input = {
    areas: parseCsvFlags(args.areas),
    verticals: parseCsvFlags(args.verticals),
    ...(hasInternal ? { internalVerticals } : {}),
    ...(typeof args.project === 'string' ? { project: args.project } : (!args.force ? { project: path.basename(repoDir) } : {})),
    ...(typeof args['docs-dir'] === 'string' ? { docsDir: args['docs-dir'] } : {}),
    ...(typeof args['tasks-dir'] === 'string' ? { tasksDir: args['tasks-dir'] } : {}),
    ...(args.force === true ? { force: true } : {}),
  };
  const res = service.scaffoldDocs(input, { apply, force: args.force === true, emitGraph: args['emit-graph'] === true });
  emit(io, asJson, res, formatScaffoldText(res, repoDir));
  return res.ok ? 0 : 1;
}

function handleDocsCreate(args: CliArgs, service: DocsService, asJson: boolean, io: Output) {
  const kind = args._[2];
  if (!kind) throw new Error('Usage: waveboard docs create <kind> <id> [--title ...] [--area ...] [--vertical ...] [--journey ...] [--source ...] [--repo <dir>] [--dry-run] [--json]');
  const apply = resolveApply(args, true);
  const rawId = args._[3] || (kind === 'slice' && typeof args.slice === 'string' ? args.slice : '');
  const prefix = DEFAULT_ID_PREFIXES[kind as keyof typeof DEFAULT_ID_PREFIXES] || '';
  const input: NonNullable<Parameters<DocsService['createDoc']>[0]> = { kind };
  for (const field of CREATE_STRING_FIELDS) {
    const value = args[field];
    if (typeof value === 'string') input[field] = value;
  }
  if (typeof args['signal-test'] === 'string') input.signalTest = args['signal-test'];
  const related = parseCsvFlags(args.related);
  if (related.length) input.related = related;
  if (rawId) {
    if (prefix && rawId.startsWith(prefix)) {
      input.id = rawId;
      const tail = rawId.slice(prefix.length);
      if (kind === 'charter' && !input.area) input.area = tail;
      if (kind === 'vertical' && !input.vertical) input.vertical = tail;
    } else if (!input.slug) {
      input.slug = rawId;
    }
  }
  const res = service.createDoc(input, { apply, linkParent: args['no-link-parent'] !== true });
  const linkNote = res.parentUpdated ? ` (linked in ${res.parentUpdated})` : res.plannedParentUpdate ? ` (would link in ${res.plannedParentUpdate})` : '';
  emit(io, asJson, res, `${res.applied ? 'Created' : 'Dry-run create'} ${res.id} (${res.kind}) -> ${res.path}${linkNote}`);
  return 0;
}

function handleDocsCmd(args: CliArgs, asJson: boolean, io: Output) {
  const sub = args._[1];
  if (sub === 'scaffold') return handleRepoInit(args, asJson, io);
  const { service } = createCliDocsContext(args);
  if (sub === 'create') return handleDocsCreate(args, service, asJson, io);
  if (sub === 'check') {
    const res = service.auditDocs();
    emit(io, asJson, res, formatCheckText(res));
    return res.ok ? 0 : 1;
  }
  if (sub === 'sync') {
    const apply = resolveApply(args, false);
    const res = service.syncTraceability({ apply, emitGraph: args['emit-graph'] === true });
    const target = res.graphPath ? `${res.indexPath} + ${res.graphPath}` : res.indexPath;
    emit(io, asJson, res, `${res.applied ? 'Synced' : 'Dry-run sync'} ${target}${res.applied ? '' : ' (pass --apply to write files)'}`);
    return 0;
  }
  if (sub === 'emit-graph') {
    const apply = resolveApply(args, false);
    const res = service.emitGraph({ apply });
    emit(io, asJson, res, `${res.applied ? 'Emitted' : 'Dry-run emit-graph'} ${res.graphPath} (${res.graph.nodes.length} nodes, ${res.graph.edges.length} edges)${res.applied ? '' : ' (pass --apply to write file)'}`);
    return 0;
  }
  throw new Error(`Unknown docs subcommand "${sub || ''}". Expected: scaffold, create, check, sync, emit-graph.`);
}

export function runDocsPrePushCheck({ repoDir, args = { _: [] } }: { repoDir?: string; args?: CliArgs } = {}) {
  const root = path.resolve((repoDir || args.repo || process.cwd()) as string);
  let docsRel = 'docs';
  try {
    const manifest = loadProjectManifest(root);
    if (manifest?.paths?.docs) docsRel = manifest.paths.docs;
  } catch { /* fallback to default docs dir */ }
  const docsAbs = path.join(root, docsRel);
  if (!fs.existsSync(docsAbs)) return null;
  const hasCorpus = ['traceability.md', 'areas', 'verticals', 'slices', 'journeys'].some((p) => fs.existsSync(path.join(docsAbs, p)));
  if (!hasCorpus) return null;
  const { service } = createCliDocsContext({ ...args, repo: root });
  const res = service.auditDocs();
  return { ok: res.ok, violationCount: res.findings.length, exitCode: res.ok ? 0 : 1, output: res.ok ? '' : formatCheckText(res) };
}

export function runDocsCliSubcommand(cmd: string, args: CliArgs, io = { out: console.log, err: console.error }) {
  const repoInit = cmd === 'init' && isRepoScaffoldInit(args);
  if (!repoInit && cmd !== 'docs') return null;
  const asJson = args.json === true;
  try {
    return repoInit ? handleRepoInit(args, asJson, io) : handleDocsCmd(args, asJson, io);
  } catch (cause) {
    const err = cause as { message?: string; code?: string };
    io.err(asJson ? JSON.stringify({ ok: false, error: err.message, code: err.code || 'CLI_ERROR' }) : err.message);
    return 1;
  }
}
