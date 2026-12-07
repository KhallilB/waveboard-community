import fs from 'node:fs';
import path from 'node:path';
import { resolveTaskSource, type TaskSourceTask } from '../app/task-source.mjs';
import { computeWavePlan, formatWaveLabel } from '../tasks/graph.js';
import { loadProjectManifest, mergeManifestWithLocalConfig } from '../tasks/manifest.js';
import { createTaskService } from '../tasks/service.js';
import type { Task, TaskPatch } from '../tasks/task.js';
import type { CliArgs, CliFlag } from './arguments.js';

type TaskService = ReturnType<typeof createTaskService>;
type TaskConfig = NonNullable<NonNullable<Parameters<typeof createTaskService>[0]>['config']>;
type CliPreset = NonNullable<TaskConfig['presets']>[number] & {
  name?: string;
  scope?: { target?: string; label?: string; milestone?: string };
};
export type CliConfig = Omit<TaskConfig, 'presets'> & {
  livePort?: number;
  presets?: readonly CliPreset[];
  waveNotes?: Record<string, unknown>;
  [key: string]: unknown;
};
type CliTaskOptions = NonNullable<Parameters<TaskService['createTask']>[1]>;
type Output = { out(text: string): void; err(text?: string): void };

export { parseCliArgs } from './arguments.js';

const EDIT_FIELDS = ['title', 'status', 'parent', 'area', 'vertical', 'slice', 'horizon', 'kind', 'lane', 'seam', 'release', 'priority'] as const;
const MAX_SPLIT_SPEC_BYTES = 256 * 1024;
const asList = (v: CliFlag | undefined) => (v === undefined || v === true ? [] : Array.isArray(v) ? v : [v]);
const isDone = (t: TaskSourceTask) => String(t?.status || '').toLowerCase() === 'done';
const cliFail = (code: string, message: string) => Object.assign(new Error(message), { code });

function readSplitSpecFile(rawPath: string): Parameters<TaskService['splitTask']>[1] {
  const filePath = path.resolve(rawPath);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (cause) {
    const err = cause as NodeJS.ErrnoException;
    throw cliFail(
      'INVALID_SPLIT_SPEC',
      err.code === 'ENOENT' ? `Split spec file not found: ${rawPath}` : `Cannot read split spec "${rawPath}": ${err.message}`,
    );
  }
  if (lstat.isSymbolicLink()) throw cliFail('INVALID_SPLIT_SPEC', `Split spec must not be a symlink: ${rawPath}`);
  if (!lstat.isFile()) throw cliFail('INVALID_SPLIT_SPEC', `Split spec must be a regular file: ${rawPath}`);
  if (lstat.size > MAX_SPLIT_SPEC_BYTES) throw cliFail('INVALID_SPLIT_SPEC', `Split spec exceeds 256 KB limit (${lstat.size} bytes): ${rawPath}`);

  let fd: number;
  try {
    // O_NOFOLLOW prevents a symlink swap between lstat and open.
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (cause) {
    const err = cause as NodeJS.ErrnoException;
    if (err.code === 'ELOOP') throw cliFail('INVALID_SPLIT_SPEC', `Split spec must not be a symlink: ${rawPath}`);
    throw cliFail('INVALID_SPLIT_SPEC', `Cannot open split spec "${rawPath}": ${err.message}`);
  }
  let text: string;
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) throw cliFail('INVALID_SPLIT_SPEC', `Split spec must be a regular file: ${rawPath}`);
    if (fstat.size > MAX_SPLIT_SPEC_BYTES) throw cliFail('INVALID_SPLIT_SPEC', `Split spec exceeds 256 KB limit (${fstat.size} bytes): ${rawPath}`);
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(8192);
    let total = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_SPLIT_SPEC_BYTES) throw cliFail('INVALID_SPLIT_SPEC', `Split spec exceeds 256 KB limit: ${rawPath}`);
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    text = Buffer.concat(chunks, total).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw cliFail('INVALID_JSON', `Invalid JSON in --spec "${rawPath}": ${(cause as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw cliFail('INVALID_SPLIT', 'Split spec JSON must be an object containing a slices array.');
  }
  return parsed as Parameters<TaskService['splitTask']>[1];
}

export function buildConfigFromArgs(args: Partial<CliArgs>): CliConfig {
  if (args.config) return JSON.parse(fs.readFileSync(path.resolve(args.config as string), 'utf8')) as CliConfig;
  if (args.plan) {
    const file = path.resolve(args.plan as string);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as CliConfig & { milestoneName?: string };
    return {
      project: raw.project || path.basename(file, '.json'),
      lanes: raw.lanes || [],
      seams: raw.seams || [],
      waveNotes: raw.waveNotes || {},
      presets: [
        {
          id: 'default',
          name: raw.milestoneName || 'Milestone Plan',
          source: { type: 'json', file },
          scope: args.target ? { target: args.target as string } : {},
        },
      ],
    };
  }
  const repo = path.resolve((args.repo || process.cwd()) as string);
  const scope: NonNullable<CliPreset['scope']> = {};
  if (args.target) scope.target = args.target as string;
  else if (args.label) scope.label = args.label as string;
  else if (args.milestone) scope.milestone = args.milestone as string;
  const manifest = loadProjectManifest(repo);
  if (manifest) {
    const project = (args.project || manifest.project || path.basename(repo)) as string;
    const source = { type: 'waveboard', repo, ...(args.ref ? { ref: args.ref as string } : {}) };
    return {
      ...(mergeManifestWithLocalConfig(manifest, { project, repo }) as CliConfig),
      presets: [{ id: 'default', name: `${project} (${args.target || args.label || args.milestone || 'All Tasks'})`, source, scope }],
    };
  }
  const project = (args.project || path.basename(repo)) as string;
  const source = args.ref ? { type: 'git-ref', repo, ref: args.ref as string } : { type: 'backlog', root: repo };
  return {
    project,
    repo,
    presets: [{ id: 'default', name: `${project} (${args.target || args.label || args.milestone || 'All Backlog Tasks'})`, source, scope }],
  };
}

function parseEvidenceArg(raw: string | true | undefined) {
  if (!raw || raw === true) return null;
  const idx = String(raw).indexOf(':');
  if (idx <= 0 || idx === raw.length - 1) throw new Error('Expected --evidence in "<class>:<target>" format.');
  return { class: raw.slice(0, idx).trim(), target: raw.slice(idx + 1).trim() };
}

const emit = (io: Output, asJson: boolean, data: unknown, text: string) => io.out(asJson ? JSON.stringify(data, null, 2) : text);

function formatShow(res: ReturnType<TaskService['getTask']>) {
  const t = res.task as Partial<Task>;
  const lines = [`${t.id}: ${t.title}`, `status: ${t.status}  revision: ${res.revision || '-'}`];
  const meta = (['parent', 'kind', 'area', 'vertical', 'slice', 'horizon', 'lane', 'seam'] as const)
    .filter((k) => t[k])
    .map((k) => `${k}=${t[k]}`);
  if (meta.length) lines.push(meta.join('  '));
  if (t.typedDeps?.length) lines.push(`deps: ${t.typedDeps.map((d) => (d.kind === 'requires' ? d.id : `${d.id}(${d.kind})`)).join(', ')}`);
  if (t.ac?.length) lines.push('ac:\n' + t.ac.map((a) => `  [${a.done ? 'x' : ' '}] ${a.id}: ${a.text}`).join('\n'));
  if (t.evidence?.length) lines.push(`evidence: ${t.evidence.map((e) => `${e.class}:${e.target}`).join(', ')}`);
  return lines.join('\n');
}

function handleTaskCheck(args: CliArgs, service: TaskService, io: Output, opts: CliTaskOptions) {
  const asJson = args.json === true;
  const taskId = args._[2];
  const allowBlockedDrafts = args['allow-blocked-drafts'] === true;
  const strict = args.strict === true;

  if (taskId && args.all !== true) {
    const res = service.checkReadiness({ taskId, allowBlockedDrafts }, opts);
    const details = res.reasons.length ? `\n${res.reasons.map((r) => `  - ${r}`).join('\n')}` : '';
    emit(io, asJson, res, `${res.taskId}: ${res.verdict}${details}`);
    return strict && res.verdict !== 'ready' ? 1 : 0;
  }

  const res = service.checkReadiness({ all: true, allowBlockedDrafts }, opts);
  const rows = res.tasks.map((t) => `${t.id}  ${t.verdict}${t.reasons[0] ? `  ${t.reasons[0]}` : ''}`);
  const summary = `ready=${res.counts.ready} needs-pass=${res.counts['needs-pass']} blocked=${res.counts.blocked} (skipped done: ${res.skippedDone})`;
  emit(io, asJson, res, rows.length ? `${rows.join('\n')}\n${summary}` : summary);
  const hasFailures = res.counts['needs-pass'] > 0 || res.counts.blocked > 0;
  return strict && hasFailures ? 1 : 0;
}

function handleTaskCmd(args: CliArgs, config: CliConfig, service: TaskService, preset: CliPreset, io: Output, opts: CliTaskOptions) {
  const sub = args._[1];
  const asJson = args.json === true;
  if (sub === 'create') {
    const title = args._[2] || args.title;
    if (!title || title === true) throw new Error('Usage: waveboard task create "<title>" [options]');
    const deps = [
      ...asList(args.dep).map((id) => ({ id, kind: 'requires' })),
      ...asList(args['contract-dep']).map((id) => ({ id, kind: 'contract' })),
    ];
    const input: NonNullable<Parameters<TaskService['createTask']>[0]> = {
      title: title as string,
      deps,
      ac: asList(args.ac),
      ...(args.id && args.id !== true ? { id: args.id as string } : {}),
    };
    for (const k of EDIT_FIELDS) if (k !== 'title' && typeof args[k] === 'string') input[k] = args[k];
    const res = service.createTask(input, { ...opts, apply: !args['dry-run'] });
    emit(io, asJson, res, `${res.applied ? 'Created' : 'Dry-run'} ${res.task.id}: ${res.task.title} (Wave ${res.wave})`);
    return 0;
  }
  if (sub === 'edit') {
    const id = args._[2];
    if (!id) throw new Error('Usage: waveboard task edit <ID> [options]');
    const patch: TaskPatch = {};
    for (const k of EDIT_FIELDS) if (typeof args[k] === 'string') patch[k] = args[k];
    if (asList(args['add-dep']).length) patch.addDeps = asList(args['add-dep']);
    if (asList(args['remove-dep']).length) patch.removeDeps = asList(args['remove-dep']);
    if (args['allow-scope-change'] === true) patch.allowScopeChange = true;
    const res = service.updateTask(id, patch, { ...opts, apply: !args['dry-run'] });
    emit(io, asJson, res, `${res.applied ? 'Updated' : 'Dry-run'} ${res.task.id}: ${res.task.title}`);
    return 0;
  }
  if (sub === 'relink') {
    const id = args._[2];
    if (!id) throw new Error('Usage: waveboard task relink <ID> [--add-dep ...] [--add-contract ...] [--remove-dep ...] [--apply]');
    const add = [
      ...asList(args['add-dep']).map((depId) => ({ id: depId, kind: 'requires' })),
      ...asList(args['add-contract']).map((depId) => ({ id: depId, kind: 'contract' })),
    ];
    const res = service.relinkDeps([{ taskId: id, add, remove: asList(args['remove-dep']) }], { ...opts, apply: args.apply === true });
    const d = res.simulation.criticalPathDelta;
    emit(io, asJson, res, `${res.applied ? 'Relinked' : 'Dry-run relink'} ${id} (CP delta ${d >= 0 ? '+' : ''}${d})`);
    return 0;
  }
  if (sub === 'split') {
    const id = args._[2];
    const extraTitles = args._.slice(3);
    let spec: Parameters<TaskService['splitTask']>[1];
    if (args.spec !== undefined) {
      if (!id) throw new Error('Usage: waveboard task split <ID> --spec <json-file> [--apply]');
      if (args.into !== undefined || extraTitles.length > 0) {
        throw cliFail('INVALID_SPLIT', 'Cannot combine --spec with --into or positional slice titles.');
      }
      if (typeof args.spec !== 'string' || !args.spec.trim()) {
        throw cliFail('INVALID_SPLIT', 'Expected a file path after --spec.');
      }
      spec = readSplitSpecFile(args.spec);
    } else {
      const titles = [...asList(args.into), ...extraTitles];
      if (!id || titles.length < 2) throw new Error('Usage: waveboard task split <ID> (--into "<title1>" --into "<title2>" | --spec <json-file>) [--apply]');
      spec = { slices: titles.map((title) => ({ title })) };
    }
    const res = service.splitTask(id, spec, { ...opts, apply: args.apply === true });
    const sliceIds = [res.foundational.id, ...res.created.map((t) => t.id)];
    const summary = [`${res.applied ? 'Split' : 'Dry-run split'} ${id} -> ${sliceIds.join(', ')}`];
    if (!res.applied && res.readinessBySlice) {
      for (const sid of sliceIds) {
        const r = res.readinessBySlice[sid];
        if (r) summary.push(`  ${sid}: ${r.verdict}${r.reasons[0] ? ` (${r.reasons[0]})` : ''}`);
      }
    }
    emit(io, asJson, res, summary.join('\n'));
    return 0;
  }
  if (sub === 'list') {
    const all = resolveTaskSource(preset, config).listTasks(opts.worktreePath ? { worktreePath: opts.worktreePath } : {}) as TaskSourceTask[];
    const plan = computeWavePlan(all, { lanes: config.lanes || [], seams: config.seams || [] });
    const tasks = all.filter(
      (t) =>
        (!args.horizon || t.horizon === args.horizon) &&
        (!args.vertical || t.vertical === args.vertical) &&
        (!args.area || t.area === args.area) &&
        (!args.status || t.status === args.status) &&
        (!args.ready || (!isDone(t) && plan.waveById[t.id] === 1)),
    );
    emit(
      io,
      asJson,
      { ok: true, tasks, waveById: plan.waveById },
      tasks.length ? tasks.map((t) => `${t.id}  [W${plan.waveById[t.id] || 0}]  ${t.status}  ${t.title}`).join('\n') : 'No matching tasks.',
    );
    return 0;
  }
  if (sub === 'show') {
    if (!args._[2]) throw new Error('Usage: waveboard task show <ID>');
    const res = service.getTask(args._[2], opts);
    emit(io, asJson, { ok: true, ...res }, formatShow(res));
    return 0;
  }
  if (sub === 'ac') {
    const id = args._[2];
    const acId = args._[3];
    if (!id || !acId) throw new Error('Usage: waveboard task ac <ID> <AC-ID> [--done|--undone] [--evidence <class:target>]');
    if (Boolean(args.done) === Boolean(args.undone)) throw new Error('Pass exactly one of --done or --undone.');
    const res = service.toggleAc(id, acId, args.done === true, parseEvidenceArg(args.evidence as string | true | undefined), opts);
    emit(io, asJson, res, `${res.task.id} ${acId} -> ${args.done ? 'done' : 'undone'}`);
    return 0;
  }
  if (sub === 'check') {
    return handleTaskCheck(args, service, io, opts);
  }
  throw new Error(`Unknown task subcommand "${sub || ''}". Expected: create, list, show, edit, relink, split, ac, check.`);
}

export async function runCliSubcommand(cmd: string, args: CliArgs, io = { out: console.log, err: console.error }) {
  if (!['task', 'waves'].includes(cmd)) return null;
  const asJson = args.json === true;
  try {
    const config = buildConfigFromArgs(args);
    const preset = args.preset ? config.presets?.find((p) => p.id === args.preset) : config.presets?.[0];
    if (!preset) throw new Error(`Preset "${args.preset || 'default'}" not found.`);
    const opts = {
      ...(args.preset ? { presetId: args.preset as string } : {}),
      ...(args.worktree ? { worktreePath: path.resolve(args.worktree as string) } : {}),
    };
    const service = createTaskService({ config });
    if (cmd === 'task') return handleTaskCmd(args, config, service, preset, io, opts);

    const all = resolveTaskSource(preset, config).listTasks(opts.worktreePath ? { worktreePath: opts.worktreePath } : {}) as TaskSourceTask[];
    const plan = computeWavePlan(all, { lanes: config.lanes || [], seams: config.seams || [] });
    const cpSet = new Set(plan.criticalPath);
    const open = all.filter((t) => !isDone(t) && (!args.vertical || t.vertical === args.vertical));
    const waves = [...new Set(open.map((t) => plan.waveById[t.id] || 1))]
      .sort((a, b) => a - b)
      .map((wave) => ({
        wave,
        label: formatWaveLabel(wave),
        tasks: open
          .filter((t) => (plan.waveById[t.id] || 1) === wave)
          .sort(
            (a, b) =>
              (cpSet.has(a.id) ? 0 : 1) - (cpSet.has(b.id) ? 0 : 1) ||
              (plan.transitiveUnlockCount[b.id] || 0) - (plan.transitiveUnlockCount[a.id] || 0) ||
              a.id.localeCompare(b.id),
          ),
      }));
    emit(
      io,
      asJson,
      { ok: true, waves, criticalPath: plan.criticalPath, cycles: plan.cycles },
      waves.length
        ? waves.map((w) => `${w.label} (Wave ${w.wave})\n${w.tasks.map((t) => `  ${t.id}${cpSet.has(t.id) ? ' [CP]' : ''}  ${t.title}`).join('\n')}`).join('\n')
        : 'No open tasks.',
    );
    return 0;
  } catch (cause) {
    const err = cause as { message?: string; code?: string };
    io.err(asJson ? JSON.stringify({ ok: false, error: err.message, code: err.code || 'CLI_ERROR' }) : err.message);
    return 1;
  }
}
