import type { ToolContext } from '../context.js';
import type { DocsService, ToolArguments } from '../types.js';

function normalizeCreateDocInput(args: ToolArguments) {
  const input: Parameters<DocsService['createDoc']>[0] & Record<string, string | undefined> = {};
  for (const k of ['kind', 'id', 'title', 'area', 'vertical', 'journey', 'source'] as const) {
    if (args[k] !== undefined) input[k] = args[k];
  }
  if (args.kind === 'vertical' && !input.vertical && typeof input.id === 'string' && input.id.startsWith('VERTICAL-')) {
    input.vertical = input.id.slice(9);
  }
  if (args.kind === 'charter' && !input.area && typeof input.id === 'string' && input.id.startsWith('CAP-')) {
    input.area = input.id.slice(4);
  }
  if (args.kind === 'slice' && !input.id && args.slice) {
    if (args.slice.startsWith('SLICE-')) input.id = args.slice;
    else input.slug = args.slice;
  }
  if (args.kind === 'journey' && !input.id && args.journey) {
    if (args.journey.startsWith('JOURNEY-')) input.id = args.journey;
    else input.slug = args.journey;
    delete input.journey;
  }
  return input;
}

export function createDocsTools(context: Pick<ToolContext, 'resolveProject' | 'callDocsApi'>) {
  const { resolveProject, callDocsApi } = context;
  return {
    async scaffold_docs(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const apply = args.apply === true;
      const emitGraph = args.emitGraph === true;
      const input = {
        project: proj.config.project || proj.slug,
        areas: args.areas,
        verticals: args.verticals,
        ...(args.internal !== undefined ? { internalVerticals: args.internal } : {}),
        ...(args.force !== undefined ? { force: !!args.force } : {}),
      };
      return callDocsApi(
        proj,
        args.preset,
        'POST',
        '/api/docs/scaffold',
        { ...input, preset: args.preset, apply, emitGraph },
        (ds) => ds.scaffoldDocs(input, { apply, emitGraph }),
      );
    },

    async create_doc(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const apply = args.apply !== false;
      const input = normalizeCreateDocInput(args);
      const worktreePath = args.worktreePath;
      return callDocsApi(
        proj,
        args.preset,
        'POST',
        '/api/docs/create',
        { ...input, preset: args.preset, ...(worktreePath !== undefined ? { worktreePath } : {}), apply },
        (ds) => ds.createDoc(input, { apply }),
        worktreePath,
      );
    },

    async check_docs(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const qs = new URLSearchParams();
      if (args.preset) qs.set('preset', args.preset);
      if (args.worktreePath !== undefined) qs.set('worktreePath', args.worktreePath);
      const suffix = qs.toString() ? `?${qs}` : '';
      const res = await callDocsApi(
        proj,
        args.preset,
        'GET',
        `/api/docs/audit${suffix}`,
        undefined,
        (ds) => ds.auditDocs(),
        args.worktreePath,
      );
      return {
        project: proj.config.project || proj.slug,
        preset: args.preset || proj.config.presets?.[0]?.id || '',
        ...res,
        violationCount: (res.findings || []).length,
        counts: res.byRule || {},
        derivedSummary: {
          verticals: Object.keys(res.derived?.verticals || {}).length,
          journeys: Object.keys(res.derived?.journeys || {}).length,
          slices: Object.keys(res.derived?.slices || {}).length,
        },
      };
    },

    async sync_docs(args: ToolArguments) {
      const proj = resolveProject(args.project);
      const apply = args.apply === true;
      const emitGraph = args.emitGraph !== false;
      const worktreePath = args.worktreePath;
      const res = await callDocsApi(
        proj,
        args.preset,
        'POST',
        '/api/docs/sync',
        { preset: args.preset, ...(worktreePath !== undefined ? { worktreePath } : {}), apply, emitGraph },
        (ds) => ds.syncTraceability({ apply, emitGraph }),
        worktreePath,
      );
      return { project: proj.config.project || proj.slug, preset: args.preset || proj.config.presets?.[0]?.id || '', ...res };
    },
  };
}
