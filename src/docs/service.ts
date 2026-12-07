// Application service for doc auditing, traceability sync, scaffolding, and doc creation.
import fs from 'node:fs';
import path from 'node:path';
import { computeWavePlan } from '../tasks/graph.js';
import { parseDocMarkdown, replaceDerivedStatus, validateTraceability, renderTraceabilityIndex } from './check.js';
import { DEFAULT_ID_PREFIXES, DEFAULT_REQUIRED_HEADINGS, renderDocTemplate } from './templates.js';
import { DEFAULT_MANIFEST, MANIFEST_FILENAME, loadProjectManifest, validateProjectManifest } from '../tasks/manifest.js';
import {
  safeResolveRepoPath, isGeneratedTemplateContent, readDocsTree, scanTestIndex, existingRepoPaths,
  writeDocFileAtomic, writeManifestAtomic, removeGeneratedFileSafe,
} from './store.js';
import { DocsRepoAdapter } from './sources.js';

type Manifest = ReturnType<typeof validateProjectManifest>;
type TraceabilityInput = NonNullable<Parameters<typeof validateTraceability>[0]>;
type DocsOptions = { manifest?: unknown; tasks?: TraceabilityInput['tasks']; wavePlan?: TraceabilityInput['wavePlan']; testIndex?: TraceabilityInput['testIndex']; apply?: boolean; emitGraph?: boolean; force?: boolean; linkParent?: boolean };
type CreateDocInput = NonNullable<Parameters<typeof renderDocTemplate>[1]> & { kind?: string; slice?: string; linkParent?: boolean };
type DocTarget = { id: string; slug: string; relPath: string; area?: string; vertical?: string; kind: keyof typeof DEFAULT_ID_PREFIXES };
type ScaffoldInput = { areas?: unknown; verticals?: unknown; internalVerticals?: unknown; force?: boolean; docsDir?: string; tasksDir?: string; project?: string };
type DocsServiceOptions = { repoDir?: string; loadTasks?: (() => TraceabilityInput['tasks']) | null; onMutate?: ((reason: string) => unknown) | null };

const SLUG_RE = /^[a-z][a-z0-9-]*$/;
const DOC_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const CREATABLE_KINDS = new Set<string>(['charter', 'contract', 'spec', 'slice', 'journey', 'vertical', 'adr', 'guide']);
const fail = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });
const isNested = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

function validateSlugs(list: unknown, field: string, allowEmpty = false): string[] {
  if (!Array.isArray(list) || (!allowEmpty && list.length === 0)) throw fail(400, 'INVALID_VOCABULARY', `${field} must be a non-empty array of slugs`);
  const out: string[] = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || !SLUG_RE.test(raw)) throw fail(400, 'INVALID_SLUG', `${field} contains invalid slug ${JSON.stringify(raw)}`);
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

function insertBackLink(raw: string, heading: string, docId: string, bullet: string) {
  const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');
  let start = -1, end = lines.length, fence = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*(?:```|~~~)/.test(lines[i])) { fence = !fence; continue; }
    if (!fence && start === -1 && lines[i].trim() === `## ${heading}`) { start = i; continue; }
    if (!fence && start !== -1 && /^##\s+/.test(lines[i])) { end = i; break; }
  }
  if (start === -1) return null;
  const body = lines.slice(start + 1, end);
  if (body.some((l) => l.includes(docId))) return null;
  const cleaned = body.filter((l) => !/^\s*(?:-\s+`[A-Z]+-<slug>`|_None yet\._)/.test(l));
  while (cleaned.length && !cleaned[cleaned.length - 1].trim()) cleaned.pop();
  return [...lines.slice(0, start + 1), ...(cleaned.length ? [...cleaned, bullet, ''] : ['', bullet, '']), ...lines.slice(end)].join('\n');
}

function resolveDocTarget(input: CreateDocInput, manifest: Manifest): DocTarget {
  const rawKind = input?.kind;
  if (!rawKind || !CREATABLE_KINDS.has(rawKind)) throw fail(400, 'INVALID_DOC_KIND', `Unsupported doc kind "${String(rawKind)}"`);
  const kind = rawKind as keyof typeof DEFAULT_ID_PREFIXES;
  const { docs } = manifest.paths, { layout } = manifest, prefix = DEFAULT_ID_PREFIXES[kind] || '';
  const chk = (v: unknown, name: string, re = DOC_SLUG_RE) => { if (typeof v !== 'string' || !re.test(v)) throw fail(400, 'INVALID_SLUG', `Invalid ${name} ${JSON.stringify(v)}`); return v; };
  const slugOf = () => input.slug ? chk(input.slug, 'slug') : (typeof input.id === 'string' && prefix && input.id.startsWith(prefix) ? chk(input.id.slice(prefix.length), 'id') : chk('', 'slug'));
  if (kind === 'charter') { const area = chk(input.area || input.slug, 'area', SLUG_RE); return { kind, id: input.id || `${prefix}${area}`, slug: area, relPath: `${docs}/${layout.areas}/${area}/README.md`, area }; }
  if (kind === 'vertical') { const vertical = chk(input.vertical || input.slug, 'vertical', SLUG_RE), id = input.id || `${prefix}${vertical}`; return { kind, id, slug: vertical, relPath: `${docs}/${layout.verticals}/${id}.md`, vertical }; }
  if (kind === 'journey' || kind === 'slice') { const slug = slugOf(), id = input.id || `${prefix}${slug}`; return { kind, id, slug, relPath: `${docs}/${layout[kind === 'journey' ? 'journeys' : 'slices']}/${id}.md` }; }
  if (kind === 'adr') {
    const slug = slugOf(), id = input.id || `${prefix}${slug.match(/^\d+/)?.[0] || slug}`;
    const file = slug.startsWith(id) ? `${slug}.md` : (id.startsWith(prefix) && slug.startsWith(id.slice(prefix.length)) ? `${prefix}${slug}.md` : `${id}-${slug}.md`);
    return { kind, id, slug, relPath: `${docs}/${layout.adrs}/${file}` };
  }
  const area = chk(input.area, 'area', SLUG_RE), slug = slugOf(), id = input.id || `${prefix}${slug}`;
  return { kind, id, slug, area, relPath: kind === 'spec' ? `${docs}/${layout.areas}/${area}/specs/${slug}/spec.md` : `${docs}/${layout.areas}/${area}/${kind === 'contract' ? 'contracts' : 'guides'}/${id}.md` };
}

function collectStaleRemovals(repoDir: string, docsDir: string, layout: Manifest['layout'], areas: string[], verticals: string[], preserve: string[], remove: string[], warnings: string[]) {
  const byName = (a: fs.Dirent, b: fs.Dirent) => a.name.localeCompare(b.name);
  const areasTarget = safeResolveRepoPath(repoDir, `${docsDir}/${layout.areas}`, { expectDir: true });
  if (areasTarget.exists) {
    for (const entry of fs.readdirSync(areasTarget.full, { withFileTypes: true }).sort(byName)) {
      if (areas.includes(entry.name)) continue;
      const areaRel = `${areasTarget.relPath}/${entry.name}`;
      if (entry.isSymbolicLink() || !entry.isDirectory()) { warnings.push(`Skipped non-directory retired area: ${areaRel}`); continue; }
      const areaAbs = path.join(areasTarget.full, entry.name), children = fs.readdirSync(areaAbs, { withFileTypes: true });
      const readmeRel = `${areaRel}/README.md`, readme = children.find((c) => c.name === 'README.md');
      let removable = false;
      if (readme && (readme.isSymbolicLink() || !readme.isFile())) warnings.push(`Skipped non-file charter: ${readmeRel}`);
      else if (readme && isGeneratedTemplateContent(fs.readFileSync(path.join(areaAbs, 'README.md'), 'utf8'), readmeRel, { strictHeadings: true })) { remove.push(readmeRel); removable = true; }
      else if (readme) { preserve.push(readmeRel); warnings.push(`Preserved edited charter in retired area "${entry.name}": ${readmeRel}`); }
      if (children.some((c) => c.name !== 'README.md' || !removable)) warnings.push(`Retired area "${areaRel}" still contains authored files; move or remove manually`);
    }
  }
  const vertsTarget = safeResolveRepoPath(repoDir, `${docsDir}/${layout.verticals}`, { expectDir: true });
  if (vertsTarget.exists) {
    for (const entry of fs.readdirSync(vertsTarget.full, { withFileTypes: true }).sort(byName)) {
      const vRel = `${vertsTarget.relPath}/${entry.name}`;
      if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.md')) continue;
      const raw = fs.readFileSync(path.join(vertsTarget.full, entry.name), 'utf8'), doc = parseDocMarkdown(raw, vRel);
      if (doc.vertical && verticals.includes(doc.vertical)) continue;
      if (isGeneratedTemplateContent(raw, vRel, { strictHeadings: true })) remove.push(vRel);
      else { preserve.push(vRel); warnings.push(`Preserved edited vertical doc: ${vRel}`); }
    }
  }
}

export function createDocsService({ repoDir: directory, loadTasks = null, onMutate = null }: DocsServiceOptions = {}) {
  const repoDir = directory as string;
  const getManifest = (o: DocsOptions = {}) => (o.manifest ? validateProjectManifest(o.manifest) : (loadProjectManifest(repoDir) || validateProjectManifest({})));
  const getTasks = (o: DocsOptions = {}): NonNullable<TraceabilityInput['tasks']> => (Array.isArray(o.tasks) ? o.tasks : (typeof loadTasks === 'function' ? (loadTasks() || []) : []));

  function evaluate(opts: DocsOptions = {}) {
    const manifest = getManifest(opts), { docs, indexExists, indexRaw, readErrors } = readDocsTree(repoDir, manifest);
    const tasks = getTasks(opts), scanned: NonNullable<TraceabilityInput['testIndex']> = opts.testIndex || scanTestIndex(repoDir, manifest);
    const docFiles = [...(scanned.docFiles || []), ...existingRepoPaths(repoDir, tasks.flatMap((t) => t.docs || []))];
    const docsAdapter = new DocsRepoAdapter({ repoRoot: repoDir, docsSources: manifest.docsSources });
    const res = validateTraceability({
      docs,
      tasks,
      manifest,
      wavePlan: opts.wavePlan || computeWavePlan(tasks),
      testIndex: { ...scanned, docFiles },
      resolveExternalDoc: (raw) => docsAdapter.resolveAnchor(raw),
    });
    const findings = [...res.findings], byRule = { ...res.byRule };
    for (const e of readErrors) { findings.push({ rule: 'doc-read-error', file: e.filePath, id: '', message: e.error }); byRule['doc-read-error'] = (byRule['doc-read-error'] || 0) + 1; }
    const expectedIndex = renderTraceabilityIndex({ docs, tasks, manifest, derived: res.derived, findings });
    return { manifest, res, findings, byRule, expectedIndex, indexExists, indexUpToDate: indexExists && indexRaw === expectedIndex };
  }

  function auditDocs(opts: DocsOptions = {}) {
    const st = evaluate(opts), findings = [...st.findings], byRule = { ...st.byRule };
    if (!st.indexUpToDate) {
      findings.push({ rule: 'index-up-to-date', file: st.manifest.paths.index, id: 'INDEX', message: st.indexExists ? 'Traceability index is out of date' : 'Traceability index is missing' });
      byRule['index-up-to-date'] = (byRule['index-up-to-date'] || 0) + 1;
    }
    return { ok: findings.length === 0, findings, byRule, derived: st.res.derived, graph: st.res.graph, indexUpToDate: st.indexUpToDate };
  }

  function syncTraceability(opts: DocsOptions = {}) {
    const apply = opts.apply === true, emitGraph = opts.emitGraph !== false, st = evaluate(opts);
    const indexPath = st.manifest.paths.index, graphPath = emitGraph ? st.manifest.paths.graph : null;
    safeResolveRepoPath(repoDir, indexPath, { expectFile: true });
    if (graphPath) safeResolveRepoPath(repoDir, graphPath, { expectFile: true });
    if (apply) {
      writeDocFileAtomic(repoDir, indexPath, st.expectedIndex);
      if (graphPath) writeDocFileAtomic(repoDir, graphPath, `${JSON.stringify(st.res.graph, null, 2)}\n`);
      onMutate?.('docs');
    }
    return { ok: st.findings.length === 0, applied: apply, indexPath, graphPath, indexChanged: !st.indexUpToDate, findings: st.findings, byRule: st.byRule };
  }

  function syncAfterTaskClose(previousTasks: NonNullable<TraceabilityInput['tasks']>, opts: { syncJourneyStatus?: boolean } = {}) {
    const before = evaluate({ tasks: previousTasks }).res.graph.nodes;
    const previousByPath = new Map(before.flatMap(node => 'derivedStatus' in node ? [[node.filePath, node.derivedStatus]] : []));
    for (const node of evaluate().res.graph.nodes) {
      if (!('derivedStatus' in node) || !node.derivedStatus) continue;
      if (node.kind === 'journey' && opts.syncJourneyStatus !== true) continue;
      const previous = previousByPath.get(node.filePath);
      if (!previous || previous === node.derivedStatus) continue;
      const { full } = safeResolveRepoPath(repoDir, node.filePath, { expectFile: true });
      const raw = fs.readFileSync(full, 'utf8');
      const updated = replaceDerivedStatus(raw, previous, node.derivedStatus);
      if (updated !== raw) writeDocFileAtomic(repoDir, node.filePath, updated);
    }
    return syncTraceability({ apply: true });
  }

  function emitGraph(opts: DocsOptions = {}) {
    const apply = opts.apply === true, st = evaluate(opts), graphPath = st.manifest.paths.graph;
    safeResolveRepoPath(repoDir, graphPath, { expectFile: true });
    if (apply) {
      writeDocFileAtomic(repoDir, graphPath, `${JSON.stringify(st.res.graph, null, 2)}\n`);
      onMutate?.('docs');
    }
    return { ok: st.findings.length === 0, applied: apply, graphPath, graph: st.res.graph, findings: st.findings, byRule: st.byRule };
  }

  function scaffoldDocs(input: ScaffoldInput = {}, opts: DocsOptions = {}) {
    const apply = opts.apply === true, force = Boolean(input.force ?? opts.force);
    const areas = validateSlugs(input.areas, 'areas'), verticals = validateSlugs(input.verticals, 'verticals');
    const existing = loadProjectManifest(repoDir);
    const internalVerticals = input.internalVerticals !== undefined
      ? validateSlugs(input.internalVerticals, 'internalVerticals', true)
      : (force ? (existing?.vocabularies?.internalVerticals || []).filter((v) => verticals.includes(v)) : []);
    for (const v of internalVerticals) if (!verticals.includes(v)) throw fail(400, 'INVALID_VOCABULARY', `internalVertical "${v}" is not in verticals`);

    const base = force && existing ? existing : DEFAULT_MANIFEST;
    const docsDir = input.docsDir || base.paths.docs, tasksDir = input.tasksDir || base.paths.tasks;
    const indexPath = input.docsDir && base.paths.index === `${base.paths.docs}/traceability.md` ? `${docsDir}/traceability.md` : base.paths.index;
    const nextManifest = validateProjectManifest({
      ...base, project: input.project ?? base.project,
      paths: { ...base.paths, docs: docsDir, tasks: tasksDir, index: indexPath },
      vocabularies: { ...base.vocabularies, verticals, internalVerticals },
    });
    if (isNested(nextManifest.paths.docs, nextManifest.paths.tasks) || isNested(nextManifest.paths.graph, nextManifest.paths.docs)
      || isNested(nextManifest.paths.graph, nextManifest.paths.tasks) || nextManifest.paths.graph === MANIFEST_FILENAME || nextManifest.paths.graph === nextManifest.paths.index) {
      throw fail(400, 'PATH_COLLISION', 'docs, tasks, graph, manifest, and index paths must not collide or nest');
    }

    // Preflight all roots and targets before any prune or write (threat-model rule 3).
    const manifestTarget = safeResolveRepoPath(repoDir, MANIFEST_FILENAME, { expectFile: true });
    safeResolveRepoPath(repoDir, nextManifest.paths.docs, { expectDir: true });
    safeResolveRepoPath(repoDir, nextManifest.paths.tasks, { expectDir: true });
    const indexTarget = safeResolveRepoPath(repoDir, nextManifest.paths.index, { expectFile: true });
    safeResolveRepoPath(repoDir, nextManifest.paths.graph, { expectFile: true });

    const { layout } = nextManifest, planned = [
      ...areas.map((a) => ({ kind: 'charter' as const, slug: a, rel: `${docsDir}/${layout.areas}/${a}/README.md`, content: renderDocTemplate('charter', { area: a }) })),
      ...verticals.map((v) => ({ kind: 'vertical' as const, slug: v, rel: `${docsDir}/${layout.verticals}/${DEFAULT_ID_PREFIXES.vertical}${v}.md`, content: renderDocTemplate('vertical', { vertical: v }) })),
      { kind: 'glossary' as const, slug: '', rel: `${docsDir}/${layout.glossary}`, content: renderDocTemplate('glossary') },
    ];
    const create: string[] = [], update: string[] = [], preserve: string[] = [], remove: string[] = [];
    const warnings: string[] = [], existingPaths: string[] = [], writes: { rel: string; content: string }[] = [];
    (manifestTarget.exists ? (existingPaths.push(MANIFEST_FILENAME), update) : create).push(MANIFEST_FILENAME);
    for (const item of planned) {
      const target = safeResolveRepoPath(repoDir, item.rel, { expectFile: true });
      if (!target.exists) { create.push(target.relPath); writes.push({ rel: target.relPath, content: item.content }); continue; }
      existingPaths.push(target.relPath);
      if (!force) continue;
      const raw = fs.readFileSync(target.full, 'utf8'), doc = parseDocMarkdown(raw, target.relPath);
      if (!doc.id || doc.kind !== item.kind || (item.kind === 'charter' && doc.area !== item.slug) || (item.kind === 'vertical' && doc.vertical !== item.slug)) {
        throw fail(409, 'DOC_COLLISION', `${target.relPath} holds conflicting document "${doc.id || '(no id)'}"`);
      }
      if (item.kind !== 'glossary' && isGeneratedTemplateContent(raw, target.relPath, { strictHeadings: false }) && raw !== item.content) {
        const req: readonly string[] = DEFAULT_REQUIRED_HEADINGS[item.kind] || [];
        const merged = renderDocTemplate(item.kind, { ...(item.kind === 'charter' ? { area: item.slug } : { vertical: item.slug }), headings: [...req, ...doc.headings.filter((h) => !req.includes(h))] });
        if (merged !== raw) { update.push(target.relPath); writes.push({ rel: target.relPath, content: merged }); continue; }
      }
      preserve.push(target.relPath);
    }
    (indexTarget.exists ? (existingPaths.push(indexTarget.relPath), update) : create).push(indexTarget.relPath);
    if (!force && existingPaths.length) throw fail(409, 'SCAFFOLD_EXISTS', `Refusing to overwrite existing files without force: ${existingPaths.join(', ')}`);
    if (force) collectStaleRemovals(repoDir, docsDir, layout, areas, verticals, preserve, remove, warnings);

    if (!apply) return { ok: true, applied: false, create, update, preserve, remove, warnings };
    for (const rel of remove) removeGeneratedFileSafe(repoDir, rel, { pruneEmptyParentDir: rel.endsWith('/README.md') });
    writeManifestAtomic(repoDir, nextManifest);
    for (const w of writes) writeDocFileAtomic(repoDir, w.rel, w.content);
    const synced = syncTraceability({ apply: true, manifest: nextManifest, emitGraph: opts.emitGraph === true });
    const audit = auditDocs({ manifest: nextManifest });
    return { ok: audit.ok && synced.ok, applied: true, create, update, preserve, remove, warnings, audit };
  }

  function createDoc(input: CreateDocInput = {}, opts: DocsOptions = {}) {
    const apply = opts.apply !== false, manifest = getManifest(opts);
    const { id, slug, relPath, area, vertical, kind } = resolveDocTarget(input, manifest);
    const target = safeResolveRepoPath(repoDir, relPath, { expectFile: true });
    if (target.exists) throw fail(409, 'DOC_EXISTS', `Doc already exists at "${target.relPath}"`);
    const content = renderDocTemplate(kind, { ...input, id, slug, area: area ?? input.area, vertical: vertical ?? input.vertical });
    let parentTarget = null, updatedParent = null;
    if ((input.linkParent ?? opts.linkParent ?? true) !== false) {
      const { docs } = manifest.paths, { layout } = manifest;
      const linkSpec = input.kind === 'slice' && input.journey ? { rel: `${docs}/${layout.journeys}/${input.journey}.md`, heading: 'Slices' }
        : input.kind === 'journey' && input.vertical ? { rel: `${docs}/${layout.verticals}/${DEFAULT_ID_PREFIXES.vertical}${input.vertical}.md`, heading: 'Journeys' }
        : (input.kind === 'contract' || input.kind === 'spec') && area ? { rel: `${docs}/${layout.areas}/${area}/README.md`, heading: input.kind === 'contract' ? 'Contracts' : 'Specs' } : null;
      if (linkSpec) {
        const pt = safeResolveRepoPath(repoDir, linkSpec.rel, { expectFile: true });
        if (pt.exists) {
          const next = insertBackLink(fs.readFileSync(pt.full, 'utf8'), linkSpec.heading, id, `- \`${id}\` — ${input.title || id}.`);
          if (next) { parentTarget = pt; updatedParent = next; }
        }
      }
    }
    if (!apply) return { ok: true, applied: false, id, kind, path: target.relPath, content, parentUpdated: null, plannedParentUpdate: parentTarget?.relPath || null };
    writeDocFileAtomic(repoDir, target.relPath, content);
    if (parentTarget && updatedParent) writeDocFileAtomic(repoDir, parentTarget.relPath, updatedParent);
    onMutate?.('docs');
    return { ok: true, applied: true, id, kind, path: target.relPath, content, parentUpdated: parentTarget?.relPath || null };
  }

  return { auditDocs, syncTraceability, syncAfterTaskClose, emitGraph, scaffoldDocs, createDoc };
}

export function summarizeDocsAudit(audit: ReturnType<ReturnType<typeof createDocsService>['auditDocs']>) {
  return {
    ok: audit.ok,
    violationCount: audit.findings.length,
    counts: audit.byRule,
    violations: audit.findings.slice(0, 25),
  };
}
