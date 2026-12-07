// Token-optimized, scannable text formatters for Waveboard Community MCP tools.

import { createHash } from 'node:crypto';
import type { TraceabilityFinding, validateTraceability } from '../docs/check.js';
import {
  formatWaveLabel,
  type computeCheckpointProgress,
  type recommendNextTasks,
  type simulateGraphChange,
  type validateStageOrdering,
} from '../tasks/graph.js';
import type { TaskReadinessFinding } from '../tasks/ready.js';
import type { DependencyInput, Task } from '../tasks/task.js';
import type { DocsAudit, Snapshot } from './types.js';

interface BoardContext {
  project?: string;
  preset?: string;
  via?: string;
}

interface WriteStatus extends BoardContext {
  ok?: boolean;
  applied?: boolean;
  error?: string;
}

interface TaskRow {
  id: string;
  title?: string;
  status?: string;
  wave?: number;
  stage?: string;
  lane?: string;
  seam?: string;
  unlocks?: number;
  criticalPath?: boolean;
  readiness?: string;
  mergeState?: string;
  prs?: readonly { number: number }[];
  worktrees?: readonly { branch?: string }[];
  note?: string;
}

interface ProjectsOutput {
  projects: readonly {
    project: string;
    slug: string;
    stageCount: number;
    presets?: readonly { id: string }[];
    liveUrl?: string | null;
    repo?: string;
    liveStatus?: string;
  }[];
  httpBaseUrl?: string | null;
  liveProject?: string | null;
}

interface RefreshOutput extends BoardContext {
  activePreset?: string;
  sourceRef?: string;
  openTasks: number;
  openPrCount: number;
  mergedPrCount: number;
}

type StageAudit = ReturnType<typeof validateStageOrdering>;

interface BoardSummaryOutput extends RefreshOutput {
  stageAudit?: StageAudit;
  doneTasks: number;
  totalTasks: number;
  wave1ReadyCount: number;
  cycles: readonly string[];
  criticalPathLength: number;
  criticalPathHead: readonly string[];
  stages?: readonly (Pick<ReturnType<typeof computeCheckpointProgress>[number], 'active' | 'code' | 'waves' | 'done' | 'total' | 'lanes' | 'name'> & { readyNow?: number })[];
  inFlight?: readonly Pick<TaskRow, 'id' | 'worktrees' | 'prs' | 'mergeState'>[];
}

interface TasksOutput extends BoardContext {
  tasks: readonly TaskRow[];
  returned: number;
  totalMatched: number;
}

interface DocAudit {
  ok: boolean;
  violationCount: number;
  violations?: readonly TraceabilityFinding[];
}

interface AuditOutput extends BoardContext {
  healthy?: boolean;
  staleInProgress?: number;
  readinessBlocked?: number;
  readinessNeedsPass?: number;
  verifies?: { harnessCount?: number };
  unverifiedProducers?: readonly string[];
  docAudit?: DocAudit;
  cycles: readonly string[];
  stageAudit: StageAudit;
  awaitingClose: readonly {
    id: string;
    title?: string;
    mergedPrs: readonly { number: number }[];
    landedCommits?: readonly { sha: string; shortSha?: string }[];
  }[];
  activeSeamCollisions: readonly { seam: string; writers: readonly { id: string }[] }[];
  staleInProgressIds?: readonly string[];
  migrationHint?: string;
}

interface DependencyPreviewItem {
  taskId: string;
  after: string;
  becomesReady?: boolean;
  blockersAfter: readonly string[];
  hardContractBlockers?: readonly string[];
}

interface DependencyPreview {
  assumedFinishedTaskId: string | null;
  taskIds?: readonly string[];
  outcomes: readonly DependencyPreviewItem[];
}

interface DependencyTraceOutput extends BoardContext {
  taskId: string;
  selectedTaskId: string;
  blockerIds: readonly string[];
  pendingDetailed?: readonly { id: string; depKind?: string }[];
  hardContractBlockers?: readonly string[];
  dependentIds: readonly string[];
  pickupPath: DependencyPreview | null;
  finishPreview: DependencyPreview;
}

type Simulation = ReturnType<typeof simulateGraphChange>;
type DependencyFields = { typedDeps?: readonly DependencyInput[]; deps?: readonly DependencyInput[] };

interface TaskWriteOutput extends WriteStatus {
  task?: Partial<Task>;
  revision?: string;
  previousRevision?: string;
  wave?: number;
  simulation?: Simulation;
  criticalPathDelta?: number;
}

interface RelinkEntry {
  taskId: string;
  revision?: string;
  task?: DependencyFields;
  beforeDeps?: readonly DependencyInput[];
  afterDeps?: readonly DependencyInput[];
}

interface RelinkOutput extends WriteStatus {
  updated?: readonly RelinkEntry[];
  changes?: readonly RelinkEntry[];
  simulation?: Simulation;
}

interface SplitOutput extends WriteStatus {
  foundational?: { id: string; title?: string };
  created?: readonly (DependencyFields & { id: string; title?: string })[];
  rewired?: readonly (DependencyFields & { id: string })[];
  readinessBySlice?: Readonly<Record<string, TaskReadinessFinding>>;
  simulation?: Simulation;
}

interface ToggleAcOutput extends TaskWriteOutput {
  acId?: string;
  acIds?: readonly string[];
}

interface TraceabilityOutput extends WriteStatus {
  findings?: readonly TraceabilityFinding[];
  counts?: Readonly<Record<string, number>>;
  byRule?: Readonly<Record<string, number>>;
  derived?: Partial<ReturnType<typeof validateTraceability>['derived']>;
  indexUpToDate?: boolean;
  indexPath?: string;
  indexChanged?: boolean;
  graphPath?: string | null;
}

interface ScaffoldOutput extends WriteStatus {
  create?: readonly string[];
  update?: readonly string[];
  preserve?: readonly string[];
  remove?: readonly string[];
  warnings?: readonly string[];
}

interface CreateDocOutput extends WriteStatus {
  parentUpdated?: string | null;
  plannedParentUpdate?: string | null;
  id?: string;
  kind?: string;
  path?: string;
}

function shortLane(lane: unknown) {
  return String(lane || '')
    .replace(/^lane_/, '')
    .replace(/^Lane\s+/i, '');
}

function formatProjects(d: ProjectsOutput) {
  const lines = [`PROJECTS (${d.projects.length}) | http=${d.httpBaseUrl || 'off'}${d.liveProject ? ` live=${d.liveProject}` : ''}`];
  for (const p of d.projects) {
    const presets = (p.presets || []).map((x) => x.id).join(',');
    const detail = [p.liveUrl, p.repo].filter(Boolean).join(' ');
    const live = p.liveStatus ? `, status=${p.liveStatus}` : '';
    lines.push(`- ${p.project} (slug=${p.slug}, stages=${p.stageCount}, presets=${presets}${live})${detail ? ` ${detail}` : ''}`);
  }
  return lines.join('\n');
}

function formatSummary(d: BoardSummaryOutput) {
  const sa = d.stageAudit || { backwards: [], unassignedIds: [], duplicateIds: [] };
  const auditOk = !sa.backwards.length && !sa.unassignedIds.length && !sa.duplicateIds.length;
  const auditStr = auditOk
    ? 'OK'
    : `backwards=${sa.backwards.length} unassigned=${sa.unassignedIds.length} dupes=${sa.duplicateIds.length}`;
  const head = [
    `PROJECT ${d.project} | preset=${d.activePreset}${d.sourceRef ? ` ref=${d.sourceRef}` : ''} | via=${d.via}`,
    `PROGRESS ${d.doneTasks}/${d.totalTasks} done (${d.openTasks} open, ${d.wave1ReadyCount} ready now) | PRs open=${d.openPrCount} merged=${d.mergedPrCount} | cycles=${d.cycles.length} | stageAudit=${auditStr}`,
  ];
  if (d.criticalPathLength) {
    const tail = d.criticalPathLength > d.criticalPathHead.length ? ' -> ...' : '';
    head.push(`CP(${d.criticalPathLength}) ${d.criticalPathHead.join(' -> ')}${tail}`);
  }
  if (d.stages?.length) {
    head.push('', 'STAGES');
    for (const s of d.stages) {
      const mark = s.active ? '*' : ' ';
      const lanes = (s.lanes || []).map(shortLane).join(',');
      head.push(`${mark} ${s.code} [${s.waves}] ${s.done}/${s.total} (${s.readyNow ?? 0} ready) [${lanes}] ${s.name}`);
    }
  }
  if (d.inFlight?.length) {
    head.push('', `IN_FLIGHT (${d.inFlight.length})`);
    for (const f of d.inFlight) {
      const bits: string[] = [];
      if (f.worktrees?.length) bits.push(`wt=${f.worktrees.map((w) => w.branch || '').filter(Boolean).join(',')}`);
      if (f.prs?.length) bits.push(`pr=${f.prs.map((p) => `#${p.number}`).join(',')}`);
      if (f.mergeState) bits.push(f.mergeState);
      head.push(`- ${f.id} ${bits.join(' ')}`.trimEnd());
    }
  }
  return head.join('\n');
}

function formatTasks(d: TasksOutput) {
  const lines = [
    `TASKS ${d.project}/${d.preset} (${d.returned}/${d.totalMatched})`,
    'ID | W | STG | LANE | SEAM | U | FLAGS | TITLE',
  ];
  for (const t of d.tasks) {
    const flags: string[] = [];
    if (t.criticalPath) flags.push('CP');
    if (t.readiness) flags.push(`readiness:${t.readiness}`);
    if (t.mergeState && t.mergeState !== 'done') flags.push(t.mergeState);
    if (t.prs?.length) flags.push(t.prs.map((p) => `PR#${p.number}`).join(','));
    if (t.worktrees?.length && t.worktrees[0]?.branch) flags.push(`wt:${t.worktrees[0].branch}`);
    if (t.note) flags.push(`note:${t.note}`);
    const seam = t.seam && t.seam !== 'parallel-safe' ? t.seam : '-';
    lines.push(
      `${t.id} | W${t.wave ?? 0} | ${t.stage || '-'} | ${t.lane || '-'} | ${seam} | ${t.unlocks ?? 0} | ${flags.length ? flags.join(' ') : '-'} | ${t.title || ''}`,
    );
  }
  return lines.join('\n');
}

function formatRecommend(d: ReturnType<typeof recommendNextTasks> & BoardContext) {
  const stg = d.activeStage ? `${d.activeStage.code} (${d.activeStage.name})` : 'none';
  const lines = [`NEXT ${d.project || ''} | active=${stg} | picks=${d.picks.length}`.replace(/\s+\|\s+/, ' | ').trim()];
  d.picks.forEach((p, i) => {
    const seam = p.seam && p.seam !== 'parallel-safe' ? `seam=${p.seam}` : 'parallel';
    const why = (p.reasons || []).filter((r) => !r.startsWith('unlocks-') && !r.startsWith('active-stage:')).join(', ');
    lines.push(
      `${i + 1}. ${p.id} [${shortLane(p.lane)} | ${p.stage || '-'} | ${seam}] u=${p.unlocks}${why ? ` (${why})` : ''} — ${p.title}`,
    );
  });
  if (d.skippedForSeam?.length) {
    lines.push(`SKIPPED_SEAM: ${d.skippedForSeam.map((s) => `${s.id}(${s.seam})`).join(', ')}`);
  }
  return lines.join('\n');
}

function formatRefresh(d: RefreshOutput) {
  return `REFRESHED ${d.project}/${d.activePreset} (${d.sourceRef || 'local'}) via=${d.via} | open=${d.openTasks} openPRs=${d.openPrCount} mergedPRs=${d.mergedPrCount}`;
}

function formatAudit(d: AuditOutput) {
  const lines = [`AUDIT ${d.project}/${d.preset} | ${d.healthy ? 'HEALTHY' : 'ISSUES_FOUND'}`];
  const extras: string[] = [];
  if (d.staleInProgress) extras.push(`staleInProgress=${d.staleInProgress}`);
  if (d.readinessBlocked !== undefined) {
    extras.push(`readinessBlocked=${d.readinessBlocked} readinessNeedsPass=${d.readinessNeedsPass ?? 0}`);
  }
  if (d.verifies) extras.push(`verifies=${d.verifies.harnessCount ?? 0} unverifiedProducers=${(d.unverifiedProducers || []).length}`);
  if (d.docAudit) extras.push(`docs=${d.docAudit.ok ? 'ok' : `${d.docAudit.violationCount}_violations`}`);
  lines.push(
    `cycles=${d.cycles.length} backwards=${d.stageAudit.backwards.length} unassigned=${d.stageAudit.unassignedIds.length} dupes=${d.stageAudit.duplicateIds.length} awaitingClose=${d.awaitingClose.length} seamCollisions=${d.activeSeamCollisions.length}${extras.length ? ` ${extras.join(' ')}` : ''}`,
  );
  if (d.cycles.length) lines.push(`CYCLES: ${d.cycles.join(', ')}`);
  for (const b of d.stageAudit.backwards) {
    lines.push(`BACKWARDS: ${b.taskId}(${b.taskStage}) depends on ${b.depId}(${b.depStage})`);
  }
  if (d.stageAudit.unassignedIds.length) lines.push(`UNASSIGNED: ${d.stageAudit.unassignedIds.join(', ')}`);
  for (const a of d.awaitingClose) {
    const refs = [
      ...a.mergedPrs.map((p) => `#${p.number}`),
      ...(a.landedCommits || []).map((c) => c.shortSha || c.sha.slice(0, 8)),
    ].join(',');
    lines.push(`AWAITING_CLOSE: ${a.id} (${refs}) — ${a.title || ''}`);
  }
  for (const c of d.activeSeamCollisions) {
    lines.push(`SEAM_COLLISION(${c.seam}): ${c.writers.map((w) => w.id).join(' vs ')}`);
  }
  if (d.staleInProgressIds?.length) lines.push(`STALE_IN_PROGRESS: ${d.staleInProgressIds.join(', ')}`);
  if (d.unverifiedProducers?.length) lines.push(`UNVERIFIED_PRODUCERS: ${d.unverifiedProducers.join(', ')}`);
  for (const v of (d.docAudit?.violations || []).slice(0, 15)) {
    lines.push(`DOC_VIOLATION: [${v.rule}] ${v.id || v.file}: ${v.message}`);
  }
  if (d.migrationHint) lines.push(`HINT: ${d.migrationHint}`);
  return lines.join('\n');
}

function formatDependencyTrace(d: DependencyTraceOutput) {
  const blockers = d.pendingDetailed?.length
    ? d.pendingDetailed.map((b) => (b.depKind && b.depKind !== 'requires' ? `${b.id} [${b.depKind}]` : b.id)).join(', ')
    : d.blockerIds.join(', ');
  const lines = [
    `DEPENDENCIES ${d.taskId} | ${d.project}/${d.preset} | selected=${d.selectedTaskId}`,
    `BLOCKERS: ${blockers || 'none'}`,
    ...(d.hardContractBlockers?.length ? [`CONTRACT_BLOCKERS: ${d.hardContractBlockers.join(', ')}`] : []),
    `DEPENDENTS: ${d.dependentIds.join(', ') || 'none'}`,
    `PICKUP PATH: ${d.pickupPath?.taskIds?.join(' -> ') || 'no ready task on this path'}`,
  ];
  for (const preview of [d.pickupPath, d.finishPreview]) {
    if (!preview?.outcomes.length) continue;
    lines.push(preview.assumedFinishedTaskId ? `IF ${preview.assumedFinishedTaskId} FINISHES` : 'CURRENT DEPENDENT STATE');
    for (const item of preview.outcomes) {
      const blockersAfter = item.blockersAfter.join(', ');
      const contracts = item.hardContractBlockers?.length ? ` [contract: ${item.hardContractBlockers.join(', ')}]` : '';
      const status = item.becomesReady ? 'becomes ready' : item.after;
      lines.push(`- ${item.taskId} ${status}${blockersAfter ? ` | still blocked by ${blockersAfter}${contracts}` : ''}`);
    }
  }
  return lines.join('\n');
}

const fmtDeps = (deps: readonly DependencyInput[] = []) =>
  deps.map((x) => (typeof x === 'string' ? x : (x.kind && x.kind !== 'requires' ? `${x.id}[${x.kind}]` : x.id))).join(',') || 'none';

const fmtCpDelta = (sim?: Simulation, fb?: number) => {
  const n = sim?.criticalPathDelta ?? fb ?? 0;
  return n ? ` cp=${n > 0 ? '+' : ''}${n}` : '';
};

function fmtSimLines(sim?: Simulation) {
  if (!sim) return [];
  return [
    sim.newlyReadyIds?.length && `READY: ${sim.newlyReadyIds.join(', ')}`,
    sim.newlyBlockedIds?.length && `BLOCKED: ${sim.newlyBlockedIds.join(', ')}`,
    sim.seamCollisions?.length && `SEAM_COLLISIONS: ${sim.seamCollisions.map((c) => `${c.seam}(${c.taskIds.join(',')})`).join(' ')}`,
    sim.backwardsStages?.length && `BACKWARDS: ${sim.backwardsStages.map((b) => `${b.taskId}->${b.depId}`).join(', ')}`,
  ].filter((line): line is string => Boolean(line));
}

function formatTaskWrite(verb: 'CREATED' | 'UPDATED', d: TaskWriteOutput) {
  const t = d.task || {};
  const rev = d.revision ? ` rev=${d.revision}` : (d.previousRevision ? ` prev=${d.previousRevision}` : '');
  const wave = d.wave !== undefined ? ` W${d.wave}` : '';
  return [
    `TASK ${d.applied ? verb : 'PREVIEW'} ${t.id || '-'} [${t.status || '-'}]${wave}${rev}${fmtCpDelta(d.simulation, d.criticalPathDelta)} via=${d.via || 'local'} — ${t.title || ''}`,
    ...fmtSimLines(d.simulation),
  ].join('\n');
}

function formatRelinkDeps(d: RelinkOutput) {
  const items = d.applied ? (d.updated || []) : (d.changes || []);
  const lines = [`RELINK ${d.applied ? 'APPLIED' : 'DRY_RUN'} (${items.length})${fmtCpDelta(d.simulation)} via=${d.via || 'local'}`];
  for (const it of items) {
    const deps = d.applied
      ? fmtDeps(it.task?.typedDeps || it.task?.deps)
      : `${fmtDeps(it.beforeDeps)} -> ${fmtDeps(it.afterDeps)}`;
    lines.push(`- ${it.taskId}${it.revision ? ` rev=${it.revision}` : ''}: ${deps}`);
  }
  return [...lines, ...fmtSimLines(d.simulation)].join('\n');
}

function formatSplitTask(d: SplitOutput) {
  const f: Partial<NonNullable<SplitOutput['foundational']>> = d.foundational || {};
  const created = d.created || [];
  const rewired = d.rewired || [];
  const fmtReadiness = (id?: string) => {
    const r = id ? d.readinessBySlice?.[id] : undefined;
    if (!r) return '';
    const detail = r.reasons?.[0] || r.warnings?.[0] || '';
    return ` readiness=${r.verdict}${detail ? ` (${detail})` : ''}`;
  };
  const lines = [
    `SPLIT ${d.applied ? 'APPLIED' : 'DRY_RUN'} ${f.id || '-'} -> +${created.length} slice${created.length === 1 ? '' : 's'}${rewired.length ? ` rewired=${rewired.length}` : ''}${fmtCpDelta(d.simulation)} via=${d.via || 'local'}`,
    `- [base] ${f.id}${fmtReadiness(f.id)} — ${f.title || ''}`,
    ...created.map((c) => `- [new] ${c.id} deps=${fmtDeps(c.typedDeps || c.deps)}${fmtReadiness(c.id)} — ${c.title || ''}`),
    ...rewired.map((r) => `- [rewired] ${r.id} deps=${fmtDeps(r.typedDeps || r.deps)}`),
  ];
  return [...lines, ...fmtSimLines(d.simulation)].join('\n');
}

function formatToggleAc(d: ToggleAcOutput) {
  const t = d.task || {};
  if (d.acIds?.length) {
    const byId = new Map((t.ac || []).map((a) => [a.id, a]));
    const summary = d.acIds.map((id) => `${id}=${byId.get(id)?.done ? 'DONE' : 'OPEN'}`).join(', ');
    return `AC ${t.id || '-'} ${summary}${d.revision ? ` rev=${d.revision}` : ''}${t.evidence?.length ? ` evidence=${t.evidence.length}` : ''} via=${d.via || 'local'}`;
  }
  const ac = (t.ac || []).find((a) => a.id === d.acId) || (t.ac || [])[0] || { id: d.acId || '-', done: false, text: '' };
  return `AC ${t.id || '-'} ${ac.id}=${ac.done ? 'DONE' : 'OPEN'}${d.revision ? ` rev=${d.revision}` : ''}${t.evidence?.length ? ` evidence=${t.evidence.length}` : ''} via=${d.via || 'local'} — ${ac.text}`;
}

function formatAuditDocs(d: TraceabilityOutput) {
  const findings = d.findings || [];
  const counts = d.counts || d.byRule || {};
  const der = d.derived || {};
  const vCnt = Object.keys(der.verticals || {}).length;
  const jCnt = Object.keys(der.journeys || {}).length;
  const sCnt = Object.keys(der.slices || {}).length;
  const target = [d.project, d.preset].filter(Boolean).join('/');
  const lines = [
    `DOCS_AUDIT${target ? ` ${target}` : ''} | ${d.ok ? 'CLEAN' : `${findings.length} FINDINGS`} | index=${d.indexUpToDate ? 'up-to-date' : 'stale'} | V=${vCnt} J=${jCnt} S=${sCnt} | via=${d.via || 'local'}`,
  ];
  const rules = Object.entries(counts);
  if (rules.length) lines.push(`RULES: ${rules.map(([r, n]) => `${r}=${n}`).join(' ')}`);
  for (const [id, st] of Object.entries(der.verticals || {})) lines.push(`- ${id}: ${st}`);
  for (const f of findings.slice(0, 20)) lines.push(`! [${f.rule}] ${f.id || f.file}: ${f.message}`);
  if (findings.length > 20) lines.push(`... +${findings.length - 20} more findings`);
  return lines.join('\n');
}

function formatScaffoldDocs(d: ScaffoldOutput) {
  const lines = [
    `DOCS_SCAFFOLD (${d.applied ? 'APPLIED' : 'DRY_RUN'}, via=${d.via || 'local'}) ok=${!!d.ok} | create=${(d.create || []).length} update=${(d.update || []).length} preserve=${(d.preserve || []).length} remove=${(d.remove || []).length}`,
  ];
  for (const [tag, list] of [['CREATE', d.create], ['UPDATE', d.update], ['PRESERVE', d.preserve], ['REMOVE', d.remove]] as const) {
    if (list?.length) lines.push(`${tag}: ${list.join(', ')}`);
  }
  for (const w of d.warnings || []) lines.push(`WARN: ${w}`);
  return lines.join('\n');
}

function formatCreateDoc(d: CreateDocOutput) {
  const parent = d.parentUpdated
    ? ` parent=${d.parentUpdated}`
    : (d.plannedParentUpdate ? ` plan_parent=${d.plannedParentUpdate}` : '');
  return `DOC ${d.applied ? 'CREATED' : 'PREVIEW'} ${d.id || '-'} [${d.kind || '-'}] ${d.path || '-'}${parent} via=${d.via || 'local'}`;
}

function formatSyncTraceability(d: TraceabilityOutput) {
  const findings = d.findings || [];
  const lines = [
    `DOCS_SYNC (${d.applied ? 'APPLIED' : 'DRY_RUN'}, via=${d.via || 'local'}) ok=${!!d.ok} | index=${d.indexPath || '-'}${d.indexChanged ? ' (changed)' : ' (unchanged)'}${d.graphPath ? ` | graph=${d.graphPath}` : ''} | findings=${findings.length}`,
  ];
  for (const f of findings.slice(0, 10)) lines.push(`! [${f.rule}] ${f.id || f.file}: ${f.message}`);
  if (findings.length > 10) lines.push(`... +${findings.length - 10} more findings`);
  return lines.join('\n');
}

export function formatBoardMarkdown(
  snapshot: Snapshot,
  { groupBy = 'stage', notes = {} }: { groupBy?: string; notes?: Record<string, string> } = {},
) {
  const openTasks = snapshot.tasks.filter((t) => String(t.status || '').toLowerCase() !== 'done');
  const cpSet = new Set(snapshot.plan.criticalPath || []);
  const lines = [
    `# ${snapshot.project} — ${snapshot.activePreset}`,
    '',
    `Open: ${openTasks.length} / ${snapshot.tasks.length} | Critical Path: ${snapshot.plan.criticalPath.length}`,
  ];

  const renderTask = (task: Snapshot['tasks'][number]) => {
    const wave = snapshot.plan.waveById[task.id] || 0;
    const tags = [
      `W${wave}`,
      task.seam && task.seam !== 'parallel-safe' ? `seam:${task.seam}` : '',
      cpSet.has(task.id) ? 'CP' : '',
    ].filter(Boolean).join(' · ');
    const note = notes[task.id] ? ` — _${notes[task.id]}_` : '';
    return `- [ ] **${task.id}** (${tags}) ${task.title}${note}`;
  };

  const checkpoints = snapshot.checkpoints || [];
  if (groupBy === 'stage' && checkpoints.length) {
    const byId = new Map(openTasks.map((t) => [t.id, t]));
    const assigned = new Set<string>();
    for (const cp of checkpoints) {
      const stageTasks = (cp.gateIds || []).map((id) => byId.get(id)).filter((t): t is Snapshot['tasks'][number] => Boolean(t));
      for (const t of stageTasks) assigned.add(t.id);
      if (!stageTasks.length) continue;
      lines.push('', `## ${cp.code} — ${cp.name} (${cp.done}/${cp.total})`);
      for (const t of stageTasks) lines.push(renderTask(t));
    }
    const unassigned = openTasks.filter((t) => !assigned.has(t.id));
    if (unassigned.length) {
      lines.push('', '## Unassigned');
      for (const t of unassigned) lines.push(renderTask(t));
    }
    return lines.join('\n');
  }

  const byWave = new Map<number, Snapshot['tasks'][number][]>();
  for (const t of openTasks) {
    const w = snapshot.plan.waveById[t.id] || 0;
    const list = byWave.get(w);
    if (list) list.push(t);
    else byWave.set(w, [t]);
  }
  for (const wave of [...byWave.keys()].sort((a, b) => a - b)) {
    lines.push('', `## Wave ${wave} (${formatWaveLabel(wave)})`);
    for (const t of byWave.get(wave) || []) lines.push(renderTask(t));
  }
  return lines.join('\n');
}

interface ToolError {
  code?: string;
  message?: string;
  fix?: string;
  currentRevision?: string;
  recommendations?: { id: string }[];
  details?: Pick<ToolError, 'currentRevision' | 'recommendations'>;
}

export function formatToolError(error: unknown) {
  const err = error as ToolError | null;
  const line = (value: string | undefined) => (typeof value === 'string' ? value.split(/[\r\n]/, 1)[0].trim() : '');
  const currentRevision = line(err?.currentRevision || err?.details?.currentRevision);
  const alternatives = err?.recommendations || err?.details?.recommendations;
  const fix = line(err?.fix || (Array.isArray(alternatives) && alternatives.length ? `alternatives: ${alternatives.map(({ id }) => id).join(', ')}` : ''));
  return JSON.stringify({
    code: line(err?.code) || 'TOOL_ERROR',
    message: line(err?.message) || 'MCP tool failed.',
    ...(fix ? { fix } : {}),
    ...(currentRevision ? { currentRevision } : {}),
  });
}

export const compactListBudget = Symbol('compactListBudget');

export function withReadRevision<T extends object>(data: T, sinceRevision?: string, taskRevision?: string | null) {
  const { updatedAt: _volatile, ...stable } = data as T & { updatedAt?: unknown };
  const limit = (data as { [compactListBudget]?: number })[compactListBudget];
  const revision = taskRevision
    || createHash('sha256').update(JSON.stringify(limit === undefined ? stable : [stable, limit])).digest('hex').slice(0, 16);
  return sinceRevision === revision ? { unchanged: true, revision } : { ...data, revision };
}

function withRevisionLine(text: string, data: unknown) {
  const { revision, [compactListBudget]: limit } = data as { revision?: string; [compactListBudget]?: number };
  const footer = revision ? `\nRevision: ${revision}` : '';
  if (limit === undefined || text.length + footer.length <= limit) return text + footer;
  const omission = '… omitted (budget)';
  if (limit < omission.length + footer.length) return omission.slice(0, limit);
  const end = text.lastIndexOf('\n', limit - omission.length - footer.length - 1);
  return (end < 0 ? '' : `${text.slice(0, end)}\n`) + omission + footer;
}

export function formatToolOutput(toolName: string | undefined, data: unknown, format = 'compact') {
  if (format === 'json' || (data as { unchanged?: boolean } | null)?.unchanged === true) return JSON.stringify(data);
  switch (toolName) {
    case 'list_projects':
      return formatProjects(data as ProjectsOutput);
    case 'get_board_summary':
      return withRevisionLine(formatSummary(data as BoardSummaryOutput), data);
    case 'list_tasks':
      return withRevisionLine(formatTasks(data as TasksOutput), data);
    case 'trace_dependencies':
      return formatDependencyTrace(data as DependencyTraceOutput);
    case 'recommend_next':
      return formatRecommend(data as ReturnType<typeof recommendNextTasks> & BoardContext);
    case 'refresh_board':
      return formatRefresh(data as RefreshOutput);
    case 'audit_graph':
      return formatAudit(data as AuditOutput);
    case 'export_board_markdown':
      return (data as { markdown?: string }).markdown || '';
    case 'set_task_note': {
      const { taskId, note } = data as { taskId: string; note?: string };
      return note ? `NOTE ${taskId}: ${note}` : `NOTE ${taskId}: cleared`;
    }
    case 'create_task':
      return formatTaskWrite('CREATED', data as TaskWriteOutput);
    case 'update_task':
      return formatTaskWrite('UPDATED', data as TaskWriteOutput);
    case 'relink_deps':
      return formatRelinkDeps(data as RelinkOutput);
    case 'split_task':
      return formatSplitTask(data as SplitOutput);
    case 'toggle_check':
      return formatToggleAc(data as ToggleAcOutput);
    case 'scaffold_docs':
      return formatScaffoldDocs(data as ScaffoldOutput);
    case 'create_doc':
      return formatCreateDoc(data as CreateDocOutput);
    case 'check_docs':
      return formatAuditDocs(data as TraceabilityOutput);
    case 'sync_docs':
      return formatSyncTraceability(data as TraceabilityOutput);
    default:
      return JSON.stringify(data);
  }
}

export const compactDocAudit = (da: DocsAudit) => ({
  ok: !!da.ok,
  violationCount: (da.findings || []).length,
  counts: da.byRule || {},
  violations: (da.findings || []).slice(0, 25).map(({ rule, file, id, message }) => ({ rule, file, id, message })),
});
