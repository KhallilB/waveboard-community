import { DEFAULT_MANIFEST, loadProjectManifest } from '../tasks/manifest.js';
import type { ToolContext } from './context.js';
import type { DocsAudit, McpProject, ToolArguments, Via } from './types.js';

export const QUICKSTART_GUIDE = {
  uri: 'waveboard://quickstart',
  name: 'Waveboard Community Quickstart',
  mimeType: 'text/markdown',
  description: 'Daily workflow, MCP profile selection, and core CLI-to-MCP map for Waveboard Community.',
};

const QUICKSTART_TEXT = `# Waveboard Community MCP Quickstart

## Daily loop

1. Call \`list_projects\` to see connected project slugs and live board status.
2. Call \`recommend_next\` with \`project\` to pick ready, non-colliding Wave 1 work.
3. Call \`trace_dependencies\` to inspect open blockers, dependents, and pickup paths.
4. Call \`toggle_check\` with typed test proof as ACs pass, and \`set_task_note\` for progress notes.
5. Call \`sync_docs\` and \`check_docs\` to keep traceability docs and \`.waveboard/graph.json\` clean.

## Choosing an MCP profile

Launch with \`waveboard mcp --profile worker\` (or \`planner\`, \`full\`, or \`WAVEBOARD_MCP_PROFILE\`):

- \`worker\` — 8 core execution tools (\`list_projects\`, \`get_board_summary\`, \`list_tasks\`, \`recommend_next\`, \`trace_dependencies\`, \`toggle_check\`, \`set_task_note\`, \`refresh_board\`).
- \`planner\` — 12 planning and traceability tools (\`list_projects\`, \`get_board_summary\`, \`list_tasks\`, \`recommend_next\`, \`trace_dependencies\`, \`audit_graph\`, \`create_task\`, \`update_task\`, \`relink_deps\`, \`split_task\`, \`check_docs\`, \`sync_docs\`).
- \`full\` — Complete 18-tool Open Core catalog (default).

## CLI to MCP map

| Job | CLI | MCP tool |
| --- | --- | --- |
| Connect & inspect boards | \`waveboard connect <repo>\` / \`waveboard status\` | \`list_projects\`, \`refresh_board\` |
| Board summary & next work | \`waveboard waves\` | \`get_board_summary\`, \`recommend_next\` |
| Query tasks & dependencies | \`waveboard tasks\` | \`list_tasks\`, \`trace_dependencies\`, \`audit_graph\` |
| Export open plan | \`waveboard export\` | \`export_board_markdown\` |
| Create or edit a task | \`waveboard task create\` / \`waveboard task edit\` | \`create_task\`, \`update_task\` |
| Relink or split tasks | \`waveboard task relink\` / \`waveboard task split\` | \`relink_deps\`, \`split_task\` |
| Mark AC or save note | \`waveboard task ac\` | \`toggle_check\`, \`set_task_note\` |
| Scaffold, create, check, sync docs | \`waveboard init\` / \`waveboard docs check\` / \`sync\` | \`scaffold_docs\`, \`create_doc\`, \`check_docs\`, \`sync_docs\` |
`;

const BROKEN_REF_RULES = new Set([
  'doc-related-resolves',
  'ticket-documentation-exists',
  'ticket-dependencies-resolve',
  'ticket-parent-resolves',
  'ticket-slice-resolves',
  'slice-citation-bidirectional',
  'slice-journey-resolves',
  'journey-citation-bidirectional',
  'slice-owning-tickets-exist',
  'journey-slices-exist',
  'vertical-journeys-exist',
  'vertical-citation-bidirectional',
]);

function buildTraceabilityResource(proj: McpProject, audit: DocsAudit & { via: Via }) {
  const nodes = audit.graph?.nodes || [];
  const edges = audit.graph?.edges || [];
  type DocNode = Extract<(typeof nodes)[number], { derivedStatus?: string }>;
  const docs = nodes.filter((n): n is DocNode => n.type === 'doc');
  const docById = new Map(docs.map((n) => [n.id, n]));
  const byTo = (kind: (typeof edges)[number]['kind']) => {
    const m = new Map<string, string[]>();
    for (const e of edges) {
      if (e.kind !== kind) continue;
      const ids = m.get(e.to);
      if (ids) ids.push(e.from);
      else m.set(e.to, [e.from]);
    }
    return m;
  };
  const ticketsBySlice = byTo('delivers_slice');
  const slicesByJourney = byTo('serves_journey');
  const journeysByVertical = byTo('serves_vertical');
  const sliceObj = (sid: string) => {
    const n = docById.get(sid);
    return n
      ? {
          id: n.id,
          area: n.area || '',
          filePath: n.filePath,
          status: audit.derived?.slices?.[n.id] || n.derivedStatus || n.status,
          tickets: ticketsBySlice.get(n.id) || [],
        }
      : null;
  };
  const journeyObj = (jid: string) => {
    const n = docById.get(jid);
    return n
      ? {
          id: n.id,
          vertical: n.vertical || '',
          filePath: n.filePath,
          status: audit.derived?.journeys?.[n.id] || n.derivedStatus || n.status,
          slices: (slicesByJourney.get(n.id) || []).map(sliceObj).filter(Boolean),
        }
      : null;
  };
  const tree = docs
    .filter((n) => n.kind === 'vertical')
    .map((v) => ({
      id: v.id,
      vertical: v.vertical || '',
      filePath: v.filePath,
      status: audit.derived?.verticals?.[v.id] || v.derivedStatus || v.status,
      journeys: (journeysByVertical.get(v.id) || []).map(journeyObj).filter(Boolean),
    }));
  const findings = audit.findings || [];
  return {
    project: proj.config.project || proj.slug,
    slug: proj.slug,
    via: audit.via,
    ok: !!audit.ok,
    indexUpToDate: !!audit.indexUpToDate,
    violationCount: findings.length,
    brokenReferenceCount: findings.filter((f) => BROKEN_REF_RULES.has(f.rule)).length,
    counts: audit.byRule || {},
    tree,
    derived: audit.derived || { verticals: {}, journeys: {}, slices: {} },
    findings,
  };
}

export function createMcpResources(
  context: Pick<ToolContext, 'loadMcpProjects' | 'resolveProject' | 'callTaskApi' | 'callDocsApi'>,
  callTool: (name: string, args?: ToolArguments) => Promise<unknown>,
) {
  const { loadMcpProjects, resolveProject, callTaskApi, callDocsApi } = context;

  async function listResources() {
    const all = loadMcpProjects().filter((entry) => !entry.config.archived);
    const resources = [
      QUICKSTART_GUIDE,
      {
        uri: 'waveboard://projects',
        name: 'Waveboard Projects',
        mimeType: 'application/json',
        description: 'Configured Waveboard projects and presets.',
      },
    ];
    for (const p of all) {
      const label = p.config.project || p.slug;
      resources.push(
        {
          uri: `waveboard://project/${p.slug}/summary`,
          name: `${label} Summary`,
          mimeType: 'application/json',
          description: `Live board summary, Critical Path, and stages for ${label}.`,
        },
        {
          uri: `waveboard://project/${p.slug}/manifest`,
          name: `${label} Manifest`,
          mimeType: 'application/json',
          description: `Resolved waveboard.json manifest or defaults for ${label}.`,
        },
        {
          uri: `waveboard://project/${p.slug}/task/{id}`,
          name: `${label} Task`,
          mimeType: 'application/json',
          description: `Full canonical task and revision by ID for ${label}.`,
        },
        {
          uri: `waveboard://project/${p.slug}/traceability`,
          name: `${label} Traceability`,
          mimeType: 'application/json',
          description: `Live derived Vertical -> Journey -> Slice status tree and traceability counts for ${label}.`,
        },
      );
    }
    return resources;
  }

  async function readResource(uri: string | undefined) {
    if (uri === QUICKSTART_GUIDE.uri) {
      return { uri, mimeType: QUICKSTART_GUIDE.mimeType, text: QUICKSTART_TEXT };
    }
    if (uri === 'waveboard://projects') {
      const data = await callTool('list_projects');
      return { uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) };
    }
    const taskMatch = String(uri || '').match(/^waveboard:\/\/project\/([^/]+)\/task\/([^/?#]+)$/);
    if (taskMatch) {
      const proj = resolveProject(taskMatch[1]);
      const taskId = decodeURIComponent(taskMatch[2]);
      const data = await callTaskApi(
        proj,
        undefined,
        'GET',
        `/api/tasks/${encodeURIComponent(taskId)}`,
        undefined,
        (ts) => ts.getTask(taskId),
      );
      return { uri, mimeType: 'application/json', text: JSON.stringify({ project: proj.config.project || proj.slug, slug: proj.slug, ...data }) };
    }
    const match = String(uri || '').match(/^waveboard:\/\/project\/([^/]+)\/(summary|manifest|traceability)$/);
    if (!match) throw new Error(`Unknown resource URI: ${uri}`);
    const [, slug, kind] = match;
    if (kind === 'traceability') {
      const proj = resolveProject(slug);
      const audit = await callDocsApi(proj, undefined, 'GET', '/api/docs/audit', undefined, (ds) => ds.auditDocs());
      return { uri, mimeType: 'application/json', text: JSON.stringify(buildTraceabilityResource(proj, audit)) };
    }
    if (kind === 'manifest') {
      const proj = resolveProject(slug);
      const repoDir = proj.config.repo
        || proj.config.presets?.[0]?.gitRepo
        || proj.config.presets?.[0]?.source?.repo
        || proj.config.presets?.[0]?.source?.root
        || '';
      const loaded = repoDir ? loadProjectManifest(repoDir) : null;
      const resolved = loaded || proj.config.manifest || DEFAULT_MANIFEST;
      const data = { ...resolved, project: resolved.project || proj.config.project || proj.slug, slug: proj.slug, fromFile: Boolean(loaded) };
      return { uri, mimeType: 'application/json', text: JSON.stringify(data) };
    }
    const data = await callTool('get_board_summary', { project: slug });
    return { uri, mimeType: 'application/json', text: JSON.stringify(data) };
  }

  return { listResources, readResource };
}
