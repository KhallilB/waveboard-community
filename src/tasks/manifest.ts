import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_WORKTREE_PREFIX, KNOWN_WORKTREE_PREFIXES } from '../domain/worktree-prefix.mjs';
import { type DocsSourceDecl, validateDocsSourceDecls } from '../domain/docs-sources.js';

export type RequireAnchors = 'off' | 'warn' | 'error';

export const MANIFEST_FILENAME = 'waveboard.json';

// A `<prefix>:<name>` evidence target resolves when `manifest` declares `name` (as a `json` key or a `pattern` capture).
export interface CommandSource {
  prefix: string;
  manifest: string;
  json?: string;
  pattern?: string;
  caseInsensitive?: boolean;
}

export const DEFAULT_MANIFEST = Object.freeze({
  schemaVersion: 1,
  project: '',
  paths: Object.freeze({ tasks: '.waveboard/tasks', docs: 'docs', index: 'docs/traceability.md', graph: '.waveboard/graph.json' }),
  layout: Object.freeze({ areas: 'areas', adrs: 'adrs', slices: 'slices', journeys: 'journeys', verticals: 'verticals', glossary: 'glossary.md' }),
  tickets: Object.freeze({
    idPrefix: 'TASK',
    allowManualIds: false,
    statuses: Object.freeze(['Draft', 'To Do', 'In Progress', 'Done']),
    freezeAcAtStatus: 'To Do',
    reviewSizeCeilingLines: 400,
    prHeading: 'Tickets',
    prHeadingAliases: Object.freeze(['Backlog']),
    postCloseCommands: Object.freeze([]),
    closeoutDocs: 'waveboard' as 'waveboard' | 'project',
    closeOn: 'commit' as 'commit' | 'pr',
    sliceKindRequiresSlice: true,
  }),
  vocabularies: Object.freeze({
    areas: Object.freeze([]),
    verticals: Object.freeze([]),
    internalVerticals: Object.freeze([]),
    kinds: Object.freeze(['slice', 'spike', 'chore', 'parent']),
    slicelessKinds: Object.freeze(['spike', 'chore', 'parent']),
    horizons: Object.freeze(['now', 'next', 'later']),
    maturities: Object.freeze(['prototype', 'alpha', 'beta', 'ga']),
    evidenceClasses: Object.freeze(['unit', 'integration', 'contract', 'determinism', 'e2e', 'manual']),
    release: Object.freeze({ shape: '^v\\d+(\\.\\d+)?$', beingCut: '', cutNext: '', requireCleanReceipt: false }),
  }),
  board: Object.freeze({
    defaultRef: 'origin/main',
    worktreePrefix: DEFAULT_WORKTREE_PREFIX,
    northStars: Object.freeze([]),
    lanes: Object.freeze([]),
    seams: Object.freeze([]),
    checkpoints: Object.freeze([]),
    presets: Object.freeze([]),
  }),
  context: Object.freeze({ budgets: Object.freeze({ briefChars: 10_000, launchChars: 16_000, listChars: 6_000 }) }),
  readiness: Object.freeze({ requireAnchors: 'warn' as RequireAnchors }),
  tests: Object.freeze({
    files: Object.freeze(['**/*.test.{js,mjs,ts,mts,tsx}', '**/*_test.go']),
    unwalked: Object.freeze(['node_modules', ...KNOWN_WORKTREE_PREFIXES, 'dist']),
    commands: Object.freeze([] as CommandSource[]),
    unenforcedPatterns: Object.freeze([] as string[]),
  }),
  docsSources: Object.freeze([] as DocsSourceDecl[]),
});

const TOP_KEYS = new Set(['$schema', 'schemaVersion', 'project', 'paths', 'layout', 'tickets', 'vocabularies', 'board', 'tests', 'context', 'readiness', 'sessions', 'preview', 'docsSources']);
const VOCAB_ARRAYS = [['areas'], ['verticals'], ['internalVerticals'], ['kinds', true], ['slicelessKinds'], ['horizons', true], ['maturities', true], ['evidenceClasses', true]] as const;
const BOARD_LISTS = ['lanes', 'seams', 'checkpoints', 'presets'] as const;
const isPlainObj = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const fail = (message: string, code = 'INVALID_MANIFEST') => Object.assign(new Error(message), { status: 400, code });

function assertContainedRelPath(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw fail(`${field} must be a non-empty relative path`, 'PATH_TRAVERSAL');
  const trimmed = value.trim();
  if (path.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed) || /^[a-zA-Z]:|^\\\\|^\//.test(trimmed)) {
    throw fail(`${field} must be a relative path inside repo root`, 'PATH_TRAVERSAL');
  }
  if (trimmed.split(/[/\\]+/).includes('..')) throw fail(`${field} must not escape repo root via ".."`, 'PATH_TRAVERSAL');
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/')).replace(/\/+$/, '');
  if (!normalized || normalized === '.' || !path.posix.resolve('/repo', normalized).startsWith('/repo/')) {
    throw fail(`${field} must stay strictly inside repo root`, 'PATH_TRAVERSAL');
  }
  return normalized;
}

function assertStringArray(value: unknown, fallback: readonly string[], field: string, nonEmpty = false): string[] {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.some((s) => typeof s !== 'string' || !s.trim())) throw fail(`${field} must be an array of non-empty strings`);
  if (nonEmpty && !value.length) throw fail(`${field} must not be empty`);
  return [...value];
}

function assertCommandSources(value: unknown): CommandSource[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw fail('tests.commands must be an array');
  const seen = new Set<string>();
  return value.map((entry, i) => {
    const field = `tests.commands[${i}]`;
    if (!isPlainObj(entry)) throw fail(`${field} must be an object`);
    for (const key of Object.keys(entry)) if (!['prefix', 'manifest', 'json', 'pattern', 'caseInsensitive'].includes(key)) throw fail(`Unknown manifest field "${field}.${key}"`);
    const { prefix, json, pattern, caseInsensitive } = entry;
    if (typeof prefix !== 'string' || !/^[a-z][a-z0-9-]*$/.test(prefix)) throw fail(`${field}.prefix must be a lowercase slug`);
    if (seen.has(prefix)) throw fail(`${field}.prefix "${prefix}" is declared twice`);
    seen.add(prefix);
    const manifest = assertContainedRelPath(entry.manifest, `${field}.manifest`);
    const extractors = [json, pattern].filter((v) => v !== undefined);
    if (extractors.length !== 1 || extractors.some((v) => typeof v !== 'string' || !v)) throw fail(`${field} needs exactly one non-empty json or pattern`);
    if (typeof pattern === 'string') {
      try { new RegExp(pattern, 'gm'); } catch (err) { throw fail(`${field}.pattern is invalid: ${err instanceof Error ? err.message : String(err)}`); }
    }
    if (caseInsensitive !== undefined && typeof caseInsensitive !== 'boolean') throw fail(`${field}.caseInsensitive must be a boolean`);
    return { prefix, manifest, ...(typeof json === 'string' ? { json } : { pattern: pattern as string }), ...(caseInsensitive !== undefined ? { caseInsensitive } : {}) };
  });
}

function assertSection(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const section = raw[key];
  if (section === undefined) return {};
  if (!isPlainObj(section)) throw fail(`${key} must be an object`);
  return section;
}

function assertRelMap<K extends string>(rawObj: Record<string, unknown>, defaults: Record<K, string>, prefix: string) {
  return Object.fromEntries(
    (Object.keys(defaults) as K[]).map((k) => [k, assertContainedRelPath(rawObj[k] ?? defaults[k], `${prefix}.${k}`)])
  ) as Record<K, string>;
}

export function validateProjectManifest(raw: unknown) {
  if (!isPlainObj(raw)) throw fail('Manifest must be a JSON object');
  for (const key of Object.keys(raw)) if (!TOP_KEYS.has(key)) throw fail(`Unknown manifest field "${key}"`);
  if ((raw.schemaVersion ?? 1) !== 1) throw fail(`Unsupported schemaVersion "${raw.schemaVersion}"; expected 1`);
  if (raw.project !== undefined && typeof raw.project !== 'string') throw fail('project must be a string');

  const paths = assertRelMap(assertSection(raw, 'paths'), DEFAULT_MANIFEST.paths, 'paths');
  const layout = assertRelMap(assertSection(raw, 'layout'), DEFAULT_MANIFEST.layout, 'layout');

  const rt = assertSection(raw, 'tickets');
  const idPrefix = rt.idPrefix ?? DEFAULT_MANIFEST.tickets.idPrefix;
  if (typeof idPrefix !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(idPrefix)) throw fail('tickets.idPrefix is invalid');
  const allowManualIds = rt.allowManualIds === undefined ? DEFAULT_MANIFEST.tickets.allowManualIds : rt.allowManualIds;
  if (typeof allowManualIds !== 'boolean') throw fail('tickets.allowManualIds must be a boolean');
  const freezeAcAtStatus = rt.freezeAcAtStatus === undefined ? DEFAULT_MANIFEST.tickets.freezeAcAtStatus : rt.freezeAcAtStatus;
  if (freezeAcAtStatus !== null && (typeof freezeAcAtStatus !== 'string' || !freezeAcAtStatus.trim())) throw fail('tickets.freezeAcAtStatus must be a non-empty string or null');
  const reviewSizeCeilingLines = rt.reviewSizeCeilingLines ?? DEFAULT_MANIFEST.tickets.reviewSizeCeilingLines;
  if (typeof reviewSizeCeilingLines !== 'number' || !Number.isInteger(reviewSizeCeilingLines) || reviewSizeCeilingLines <= 0) throw fail('tickets.reviewSizeCeilingLines must be a positive integer');
  const prHeading = rt.prHeading ?? DEFAULT_MANIFEST.tickets.prHeading;
  if (typeof prHeading !== 'string' || !prHeading.trim()) throw fail('tickets.prHeading must be a non-empty string');
  const closeOn = rt.closeOn === undefined ? DEFAULT_MANIFEST.tickets.closeOn : rt.closeOn;
  if (closeOn !== 'commit' && closeOn !== 'pr') throw fail('tickets.closeOn must be "commit" or "pr"');
  const closeoutDocs = rt.closeoutDocs === undefined ? DEFAULT_MANIFEST.tickets.closeoutDocs : rt.closeoutDocs;
  if (closeoutDocs !== 'waveboard' && closeoutDocs !== 'project') throw fail('tickets.closeoutDocs must be "waveboard" or "project"');
  const postCloseCommands = assertStringArray(rt.postCloseCommands, DEFAULT_MANIFEST.tickets.postCloseCommands, 'tickets.postCloseCommands');
  if (closeoutDocs === 'project' && !postCloseCommands.length) throw fail('tickets.postCloseCommands must not be empty with project-owned closeout docs');
  const sliceKindRequiresSlice = rt.sliceKindRequiresSlice ?? DEFAULT_MANIFEST.tickets.sliceKindRequiresSlice;
  if (typeof sliceKindRequiresSlice !== 'boolean') throw fail('tickets.sliceKindRequiresSlice must be a boolean');
  const tickets = {
    idPrefix,
    allowManualIds,
    statuses: assertStringArray(rt.statuses, DEFAULT_MANIFEST.tickets.statuses, 'tickets.statuses', true),
    freezeAcAtStatus,
    reviewSizeCeilingLines,
    prHeading: prHeading.trim(),
    prHeadingAliases: assertStringArray(rt.prHeadingAliases, DEFAULT_MANIFEST.tickets.prHeadingAliases, 'tickets.prHeadingAliases'),
    postCloseCommands,
    closeoutDocs,
    closeOn,
    sliceKindRequiresSlice,
  };

  const rv = assertSection(raw, 'vocabularies');
  const rr = rv.release === undefined ? {} : rv.release;
  if (!isPlainObj(rr)) throw fail('vocabularies.release must be an object');
  const shape = rr.shape ?? DEFAULT_MANIFEST.vocabularies.release.shape;
  if (typeof shape !== 'string') throw fail('vocabularies.release.shape must be a regex string');
  try { new RegExp(shape); } catch (err) { throw fail(`vocabularies.release.shape is invalid: ${err instanceof Error ? err.message : String(err)}`); }
  const requireCleanReceipt = rr.requireCleanReceipt === undefined ? DEFAULT_MANIFEST.vocabularies.release.requireCleanReceipt : rr.requireCleanReceipt;
  if (typeof requireCleanReceipt !== 'boolean') throw fail('vocabularies.release.requireCleanReceipt must be a boolean');
  const vocabularyLists = Object.fromEntries(
    VOCAB_ARRAYS.map(([k, req]) => [k, assertStringArray(rv[k], DEFAULT_MANIFEST.vocabularies[k], `vocabularies.${k}`, req)])
  ) as Record<typeof VOCAB_ARRAYS[number][0], string[]>;
  const vocabularies = {
    ...vocabularyLists,
    release: {
      shape,
      beingCut: typeof rr.beingCut === 'string' ? rr.beingCut : '',
      cutNext: typeof rr.cutNext === 'string' ? rr.cutNext : '',
      requireCleanReceipt,
    },
  };

  const rb = assertSection(raw, 'board');
  const boardLists = Object.fromEntries(BOARD_LISTS.map((key) => {
    const value = rb[key];
    if (value === undefined) return [key, []];
    if (!Array.isArray(value)) throw fail(`board.${key} must be an array`);
    return [key, [...value]];
  })) as Record<typeof BOARD_LISTS[number], unknown[]>;
  const defaultRef = rb.defaultRef ?? DEFAULT_MANIFEST.board.defaultRef;
  if (typeof defaultRef !== 'string' || !defaultRef.trim()) throw fail('board.defaultRef must be a non-empty string');
  const board = {
    defaultRef: defaultRef.trim(),
    worktreePrefix: assertContainedRelPath(rb.worktreePrefix ?? DEFAULT_MANIFEST.board.worktreePrefix, 'board.worktreePrefix'),
    northStars: assertStringArray(rb.northStars, DEFAULT_MANIFEST.board.northStars, 'board.northStars'),
    ...boardLists,
  };

  const rTests = assertSection(raw, 'tests');
  const unenforcedPatterns = assertStringArray(rTests.unenforcedPatterns, DEFAULT_MANIFEST.tests.unenforcedPatterns, 'tests.unenforcedPatterns');
  for (const pat of unenforcedPatterns) {
    try { new RegExp(pat); } catch (err) {
      throw fail(`tests.unenforcedPatterns contains invalid regex "${pat}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const tests = {
    files: assertStringArray(rTests.files, DEFAULT_MANIFEST.tests.files, 'tests.files'),
    unwalked: assertStringArray(rTests.unwalked, DEFAULT_MANIFEST.tests.unwalked, 'tests.unwalked'),
    commands: assertCommandSources(rTests.commands),
    unenforcedPatterns,
  };

  const configuredBudgets = assertSection(assertSection(raw, 'context'), 'budgets');
  const budgets: Record<keyof typeof DEFAULT_MANIFEST.context.budgets, number> = { ...DEFAULT_MANIFEST.context.budgets };
  for (const [key, value] of Object.entries(configuredBudgets)) {
    if (!Object.hasOwn(budgets, key)) throw fail(`Unknown manifest field "context.budgets.${key}"`);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw fail(`context.budgets.${key} must be a positive safe integer`);
    }
    budgets[key as keyof typeof budgets] = value;
  }
  const mode = assertSection(raw, 'readiness').requireAnchors;
  const requireAnchors = mode === undefined ? DEFAULT_MANIFEST.readiness.requireAnchors : mode;
  if (requireAnchors !== 'off' && requireAnchors !== 'warn' && requireAnchors !== 'error') {
    throw fail('readiness.requireAnchors must be "off", "warn", or "error"');
  }

  const rp = raw.preview === undefined ? undefined : assertSection(raw, 'preview');
  if (rp && rp.command !== undefined) assertStringArray(rp.command, [], 'preview.command', true);
  if (rp && rp.urlTemplate !== undefined && (typeof rp.urlTemplate !== 'string' || !rp.urlTemplate.trim())) throw fail('preview.urlTemplate must be a non-empty string');
  if (rp && rp.label !== undefined && (typeof rp.label !== 'string' || !rp.label.trim())) throw fail('preview.label must be a non-empty string');
  if (rp && rp.readyTimeoutMs !== undefined && (typeof rp.readyTimeoutMs !== 'number' || !Number.isFinite(rp.readyTimeoutMs) || rp.readyTimeoutMs <= 0)) {
    throw fail('preview.readyTimeoutMs must be a positive number');
  }

  const docsSources = validateDocsSourceDecls(raw.docsSources);
  const readiness: { requireAnchors: RequireAnchors } = { requireAnchors };
  return { schemaVersion: 1, project: raw.project ?? '', paths, layout, tickets, vocabularies, board, tests, docsSources,
    context: { budgets }, readiness, ...(rp ? { preview: rp } : {}) };
}

export function loadProjectManifest(repoDir: unknown) {
  if (!repoDir || typeof repoDir !== 'string') return null;
  const manifestPath = path.join(repoDir, MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) return null;
  let parsed: unknown;
  try {
    if (!fs.statSync(manifestPath).isFile()) throw new Error('must be a regular file');
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw fail(`Invalid ${MANIFEST_FILENAME}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return validateProjectManifest(parsed);
}

export function loadProjectManifestAtRef(repoDir: string, ref: string) {
  if (/[\0\r\n]/.test(ref)) throw fail('Invalid Git ref for project manifest');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const object = `${ref}:${MANIFEST_FILENAME}`;
  let text: string;
  try {
    text = execFileSync('git', ['--no-replace-objects', '-C', repoDir, 'cat-file', '--batch'], {
      input: `${object}\n`, env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 5000,
    });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr;
    if (stderr?.includes('not a git repository')) return null;
    throw err;
  }
  if (text === `${object} missing\n`) return null;
  const newline = text.indexOf('\n');
  if (!/^[a-f0-9]+ blob \d+$/.test(text.slice(0, newline))) throw fail(`Invalid tracked ${MANIFEST_FILENAME}`);
  return validateProjectManifest(JSON.parse(text.slice(newline + 1)));
}

export function loadContextBudgets(repoDir: string | undefined) {
  return (loadProjectManifest(repoDir) ?? DEFAULT_MANIFEST).context.budgets;
}

export function resolveSliceDocPath(repoDir: unknown, task?: { slice?: unknown } | null) {
  const rawSlice = typeof task?.slice === 'string' ? task.slice.trim() : '';
  if (!rawSlice || /[\x00-\x1f\x7f/\\]/.test(rawSlice) || rawSlice.includes('..')) return '';
  let manifest = null;
  try { manifest = loadProjectManifest(repoDir); } catch { return ''; }
  if (!manifest) return '';
  const fileName = rawSlice.endsWith('.md') ? rawSlice : `${rawSlice}.md`;
  return path.posix.join(manifest.paths.docs, manifest.layout.slices, fileName);
}

export function mergeManifestWithLocalConfig(manifest: unknown, localConfig: Record<string, unknown> = {}) {
  const localDefined = Object.fromEntries(Object.entries(localConfig || {}).filter(([, v]) => v !== undefined));
  if (!manifest) return localDefined;
  const validated = validateProjectManifest(manifest);
  return {
    ...(validated.project ? { project: validated.project } : {}),
    worktreePrefix: validated.board.worktreePrefix,
    northStars: validated.board.northStars,
    lanes: validated.board.lanes,
    seams: validated.board.seams,
    checkpoints: validated.board.checkpoints,
    presets: validated.board.presets,
    postCloseCommands: validated.tickets.postCloseCommands,
    ...localDefined,
    manifest: validated,
  };
}
