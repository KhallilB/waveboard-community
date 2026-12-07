// Pure domain snapshot ref naming, metadata parsing, path filtering, and restore safety checks.

import { validateTaskId } from './task.js';

export const SNAPSHOT_REF_PREFIX = 'refs/waveboard/snapshots';
export const PRE_RESTORE_REF_NAME = 'pre-restore';
export const SNAPSHOT_MAX_BYTES = 20 * 1024 * 1024;
export const SNAPSHOT_RETENTION_LIMIT = 10;
export const SNAPSHOT_MAX_RETRIES = 5;

const METADATA_PREFIX = 'waveboard-snapshot-v1: ';
const AI_TRAILER_LINE = /^\s*(?:co-authored-by\s*:|generated\s+with\b|signed-off-by\s*:.*\b(?:claude|codex|gemini|anthropic|openai|google)\b).*$/i;
const SECRET_PATTERNS = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
];
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', '.git']);
const EXCLUDED_FILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

const normPath = (relPath: string) => String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');

function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (_match, prefix?: string) => (typeof prefix === 'string' ? `${prefix}[REDACTED]` : '[REDACTED]'));
  }
  return out;
}

function isExcludedPath(norm: string): boolean {
  if (!norm) return true;
  if (norm === '.waveboard/tasks' || norm.startsWith('.waveboard/tasks/')) return true;
  const parts = norm.split('/');
  if (parts.some((segment) => EXCLUDED_DIRS.has(segment))) return true;
  const base = parts[parts.length - 1] || '';
  const lower = base.toLowerCase();
  if (EXCLUDED_FILES.has(lower)) return true;
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (/\.(?:pem|key|p12|pfx|jks)$/.test(lower)) return true;
  if (/^(?:credentials|secrets?)(?:\.[a-z0-9_-]+)?$/.test(lower)) return true;
  return false;
}

export type SnapshotKind = 'commit' | 'worktree';
export type SnapshotFailureCode =
  | 'INVALID_TASK_ID' | 'UNREGISTERED_WORKTREE' | 'SYMLINK_ESCAPE'
  | 'SNAPSHOT_TOO_LARGE' | 'SNAPSHOT_AUTHOR_MISSING' | 'SNAPSHOT_REF_COLLISION' | 'SNAPSHOT_GIT_ERROR'
  | 'SNAPSHOT_NOT_FOUND' | 'SNAPSHOT_BASE_NOT_ANCESTOR' | 'SNAPSHOT_PREVIEW_STALE';

export interface ParsedSnapshotRef { taskId: string; seq: number; seqStr: string; id: string; ref: string }
export interface ParsedSnapshotTarget { taskId: string; id: string; ref: string; isPreRestore: boolean; seq?: number }
export interface RestorePathPlan { filesToReset: string[]; filesToRemove: string[]; excludedTaskFiles: string[] }
export type RestoreSafetyResult =
  | { safe: true }
  | { safe: false; status: 409; code: SnapshotFailureCode; reason: string; recovery?: string };
export interface SnapshotMetadata {
  version: 1; taskId: string; kind: SnapshotKind; baseHeadOid: string; worktreePath?: string;
  createdAt: string; fileCount: number; totalBytes: number; excludedCount: number; checkLabel?: string; note?: string;
}
export interface SnapshotRecord extends Omit<SnapshotMetadata, 'version'> {
  id: string; ref: string; seq: number; oid: string; shortOid: string; author?: string; excludedPaths?: string[];
}

export function formatSnapshotSeq(seq: number): string {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`Invalid snapshot sequence: ${seq}`);
  return String(seq).padStart(4, '0');
}

export function buildSnapshotRef(taskId: string, seq: number): string {
  const checked = validateTaskId(taskId);
  if (!checked.ok) throw new Error(`Invalid task ID "${taskId}": ${checked.error}`);
  return `${SNAPSHOT_REF_PREFIX}/${taskId}/${formatSnapshotSeq(seq)}`;
}

export function parseSnapshotRef(ref: string): ParsedSnapshotRef | null {
  const prefix = `${SNAPSHOT_REF_PREFIX}/`;
  if (!ref.startsWith(prefix)) return null;
  const parts = ref.slice(prefix.length).split('/');
  if (parts.length !== 2) return null;
  const [taskId, seqStr] = parts;
  if (!validateTaskId(taskId).ok || !/^\d+$/.test(seqStr)) return null;
  const seq = Number.parseInt(seqStr, 10);
  return Number.isSafeInteger(seq) && seq >= 1 ? { taskId, seq, seqStr, id: `${taskId}/${seqStr}`, ref } : null;
}

export function sanitizeSnapshotText(raw: string | undefined, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = redactSecrets(raw.split(/\r?\n/).filter((l) => !AI_TRAILER_LINE.test(l)).join(' ')).replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, maxLen) : undefined;
}

export function formatSnapshotCommitMessage(input: Omit<SnapshotMetadata, 'version'>): string {
  const checkLabel = sanitizeSnapshotText(input.checkLabel, 120), note = sanitizeSnapshotText(input.note, 500);
  const payload: SnapshotMetadata = {
    version: 1, taskId: input.taskId, kind: input.kind, baseHeadOid: input.baseHeadOid, createdAt: input.createdAt,
    fileCount: input.fileCount, totalBytes: input.totalBytes, excludedCount: input.excludedCount,
    ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}), ...(checkLabel ? { checkLabel } : {}), ...(note ? { note } : {}),
  };
  return `waveboard snapshot ${input.taskId}${checkLabel ? `: ${checkLabel}` : ''}\n\n${METADATA_PREFIX}${JSON.stringify(payload)}\n`;
}

export function parseSnapshotCommitMessage(message: string): SnapshotMetadata | null {
  for (const line of String(message || '').split(/\r?\n/)) {
    if (!line.startsWith(METADATA_PREFIX)) continue;
    try {
      const r = JSON.parse(line.slice(METADATA_PREFIX.length)) as Partial<SnapshotMetadata>;
      if (r.version !== 1 || typeof r.taskId !== 'string' || !validateTaskId(r.taskId).ok) return null;
      if ((r.kind !== 'commit' && r.kind !== 'worktree') || typeof r.baseHeadOid !== 'string' || typeof r.createdAt !== 'string') return null;
      return {
        version: 1, taskId: r.taskId, kind: r.kind, baseHeadOid: r.baseHeadOid, createdAt: r.createdAt,
        fileCount: Number.isFinite(r.fileCount) ? Number(r.fileCount) : 0, totalBytes: Number.isFinite(r.totalBytes) ? Number(r.totalBytes) : 0,
        excludedCount: Number.isFinite(r.excludedCount) ? Number(r.excludedCount) : 0,
        ...(typeof r.worktreePath === 'string' ? { worktreePath: r.worktreePath } : {}),
        ...(typeof r.checkLabel === 'string' ? { checkLabel: r.checkLabel } : {}), ...(typeof r.note === 'string' ? { note: r.note } : {}),
      };
    } catch { return null; }
  }
  return null;
}

export const isExcludedSnapshotPath = (relPath: string) => isExcludedPath(normPath(relPath));
export const isSnapshotTaskPath = (relPath: string) => { const n = normPath(relPath); return n === '.waveboard/tasks' || n.startsWith('.waveboard/tasks/'); };
export const validateSnapshotSize = (totalBytes: number, maxBytes = SNAPSHOT_MAX_BYTES) => totalBytes <= maxBytes
  ? { ok: true as const }
  : { ok: false as const, code: 'SNAPSHOT_TOO_LARGE' as const, error: `Snapshot size (${(totalBytes / (1024 * 1024)).toFixed(2)} MB) exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB cap.` };
export const selectExpiredSnapshotRefs = (entries: readonly { ref: string; seq: number }[], keep = SNAPSHOT_RETENTION_LIMIT) =>
  [...entries].sort((a, b) => b.seq - a.seq).slice(Math.max(0, Math.trunc(keep))).map((e) => e.ref);
export const sortSnapshotsNewestFirst = <T extends { taskId: string; seq: number; createdAt: string }>(entries: readonly T[]) =>
  [...entries].sort((a, b) => (a.taskId === b.taskId ? b.seq - a.seq : b.createdAt.localeCompare(a.createdAt) || b.seq - a.seq || a.taskId.localeCompare(b.taskId)));

export function buildPreRestoreRef(taskId: string): string {
  const checked = validateTaskId(taskId);
  if (!checked.ok) throw new Error(`Invalid task ID "${taskId}": ${checked.error}`);
  return `${SNAPSHOT_REF_PREFIX}/${taskId}/${PRE_RESTORE_REF_NAME}`;
}

export function parseSnapshotTarget(raw: string): ParsedSnapshotTarget | null {
  const trimmed = String(raw || '').trim(), prefix = `${SNAPSHOT_REF_PREFIX}/`;
  if (trimmed.startsWith('refs/') && !trimmed.startsWith(prefix)) return null;
  const parts = (trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed).split('/');
  if (parts.length !== 2 || !validateTaskId(parts[0]).ok) return null;
  const [taskId, tail] = parts;
  if (tail === PRE_RESTORE_REF_NAME) return { taskId, id: `${taskId}/${tail}`, ref: `${prefix}${taskId}/${tail}`, isPreRestore: true };
  const seq = /^\d+$/.test(tail) ? Number.parseInt(tail, 10) : 0;
  return Number.isSafeInteger(seq) && seq >= 1 ? { taskId, id: `${taskId}/${tail}`, ref: `${prefix}${taskId}/${tail}`, isPreRestore: false, seq } : null;
}

export function planRestorePaths(input: { diffFromSnapshot: readonly string[]; untrackedOrExtra: readonly string[]; includeTasks?: boolean }): RestorePathPlan {
  const reset = new Set<string>(), remove = new Set<string>(), tasks = new Set<string>(), inc = input.includeTasks === true;
  const route = (raw: string, bucket: Set<string>) => {
    const p = normPath(raw);
    if (!p || (bucket === remove && reset.has(p))) return;
    if (isSnapshotTaskPath(p)) (inc ? bucket : tasks).add(p);
    else if (!isExcludedSnapshotPath(p)) bucket.add(p);
  };
  for (const raw of input.diffFromSnapshot) route(raw, reset);
  for (const raw of input.untrackedOrExtra) route(raw, remove);
  return { filesToReset: [...reset].sort(), filesToRemove: [...remove].sort(), excludedTaskFiles: [...tasks].sort() };
}

export function evaluateRestoreSafety(input: { baseIsAncestor: boolean; currentHeadOid: string; expectedHeadOid?: string }): RestoreSafetyResult {
  if (input.expectedHeadOid !== undefined && input.expectedHeadOid.trim() !== input.currentHeadOid) {
    return { safe: false, status: 409, code: 'SNAPSHOT_PREVIEW_STALE', reason: `Worktree HEAD changed since preview (expected ${input.expectedHeadOid.trim().slice(0, 8)}, current ${input.currentHeadOid.slice(0, 8)}).`, recovery: 'Re-run snapshot restore preview before applying.' };
  }
  if (!input.baseIsAncestor) {
    return { safe: false, status: 409, code: 'SNAPSHOT_BASE_NOT_ANCESTOR', reason: 'Snapshot base commit is not an ancestor of current HEAD.', recovery: 'Switch to a commit descending from the snapshot base before restoring.' };
  }
  return { safe: true };
}

export const formatLastSnapshotLine = (s: { id: string; shortOid: string; checkLabel?: string }) =>
  `- Last snapshot: ${s.id} (${s.shortOid}${s.checkLabel?.trim() ? `, self-reported ${s.checkLabel.replace(/\s+/g, ' ').trim()}` : ''})`;
