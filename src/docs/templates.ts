// Pure domain document kinds, defaults, and canonical Markdown templates.
import { serializeFrontmatter } from '../domain/frontmatter.mjs';

export const DOC_KINDS = Object.freeze([
  'charter', 'contract', 'spec', 'slice', 'journey', 'vertical', 'guide', 'adr', 'glossary', 'index',
] as const);
export type DocKind = typeof DOC_KINDS[number];

interface DocTemplateParams {
  prefixes?: Partial<Record<DocKind, string>>;
  headings?: readonly string[];
  slug?: string;
  id?: string;
  area?: string;
  vertical?: string;
  journey?: string;
  status?: string;
  release?: string;
  source?: string;
  resolver?: string;
  signalTest?: string;
  related?: readonly string[];
  title?: string;
}

export const AREALESS_KINDS: readonly DocKind[] = Object.freeze(['index', 'glossary', 'adr', 'vertical', 'journey']);
export const DEFAULT_ID_PREFIXES = Object.freeze({
  charter: 'CAP-', contract: 'CONTRACT-', spec: 'SPEC-', slice: 'SLICE-',
  journey: 'JOURNEY-', vertical: 'VERTICAL-', guide: 'GUIDE-', adr: 'ADR-',
});
export const DEFAULT_REQUIRED_HEADINGS: Readonly<Partial<Record<DocKind, readonly string[]>>> = Object.freeze({
  charter: Object.freeze(['Owns', 'Does Not Own', 'Contracts', 'Specs', 'Key Packages', 'Related Areas']),
  contract: Object.freeze(['Purpose', 'Scope', 'Definitions', 'Rules', 'Invariants', 'Failure Modes', 'Provenance', 'Related']),
  slice: Object.freeze(['Why', 'Promise', 'Preconditions', 'Steps', 'Expected Result', 'Failure Paths', 'Evidence', 'Owning Tickets', 'Status']),
  journey: Object.freeze(['Outcome', 'Who', 'Path', 'Signals', 'Slices', 'Status']),
  vertical: Object.freeze(['North Star', 'Why It Exists', 'Journeys', 'Not This Vertical', 'Status']),
});

const FM_ORDER = ['id', 'kind', 'area', 'vertical', 'journey', 'release', 'status', 'source', 'resolver', 'signal_test', 'related'];
const EXTRA_HEADINGS: Partial<Record<DocKind, readonly string[]>> = { spec: ['Problem', 'Model', 'Behavior', 'Open Questions'], guide: ['Overview', 'Usage'], adr: ['Status', 'Context', 'Decision', 'Consequences'] };
const HINTS: Partial<Record<string, string>> = {
  Owns: '- Responsibilities owned by this area.', 'Does Not Own': '- Responsibilities owned by neighboring areas.',
  Contracts: '- `CONTRACT-<slug>` — one-line summary.', Specs: '- `SPEC-<slug>` — one-line summary.',
  'Key Packages': '- `<path>` — what lives there.', 'Related Areas': '- `<area>` — boundary summary.',
  Purpose: 'What breaks if this contract does not exist.', Scope: 'What it governs and what it leaves elsewhere.',
  Definitions: 'Terms used below not fixed in the glossary.', Rules: '1. Numbered rule so tickets can cite it directly.',
  Invariants: '- What must hold before and after every path.', 'Failure Modes': '- What going wrong looks like and system response.',
  Provenance: 'Where these rules came from — transcribed, not invented.', Related: '- `<id>` — relationship.',
  Why: 'Who benefits and what changes for them in at least one concrete outcome sentence.',
  Promise: 'The one demonstrable behavior this slice makes true.', Preconditions: '- Required state before walking this slice.',
  Steps: '1. Ordered user or system step.', 'Expected Result': 'Observable result when the slice succeeds.',
  'Failure Paths': '- Failure condition and observable handling.', Evidence: '- Citable proof: test symbol, test file, or ticket ID.',
  'Owning Tickets': '| Ticket | What it delivers |\n|---|---|\n| TASK-000 | Deliverable summary |',
  Outcome: 'What a user can accomplish at the end of this journey.', Who: 'Target actor for this journey.',
  Path: '1. Ordered slices or steps forming the journey.', Signals: '- Observable signals that the journey works.',
  Slices: '- `SLICE-<slug>` — one-line summary.', 'North Star': 'One user-recognizable sentence describing this vertical.',
  'Why It Exists': 'Why this vertical is a durable part of the product.', Journeys: '- `JOURNEY-<slug>` — one-line summary.',
  'Not This Vertical': '- Adjacent concerns belonging to another vertical.',
};

const titleCase = (s: string) => String(s || '').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim();

export function renderDocTemplate(kind: DocKind, params: DocTemplateParams = {}) {
  if (!DOC_KINDS.includes(kind)) throw new Error(`Unsupported doc kind "${kind}"`);
  const prefixes: Partial<Record<DocKind, string>> = { ...DEFAULT_ID_PREFIXES, ...(params.prefixes || {}) };
  const prefix = prefixes[kind] || '';
  const slug = params.slug || (params.id && prefix && params.id.startsWith(prefix) ? params.id.slice(prefix.length) : '') || params.area || params.vertical || (kind === 'adr' ? '0001' : 'example');
  const id = params.id || (kind === 'glossary' ? 'GLOSSARY' : kind === 'index' ? 'INDEX' : kind === 'charter' ? `${prefix}${params.area || slug}` : kind === 'vertical' ? `${prefix}${params.vertical || slug}` : `${prefix}${slug}`);
  const status = params.status || (kind === 'adr' ? 'Proposed' : 'active');
  const fm: Record<string, string | string[]> = { id, kind, status };
  if (!AREALESS_KINDS.includes(kind)) fm.area = params.area || '<area>';
  if (kind === 'vertical' || kind === 'journey' || kind === 'slice') fm.vertical = params.vertical || '<vertical>';
  if (kind === 'slice') fm.journey = params.journey || `${prefixes.journey}<slug>`;
  if (params.release) fm.release = params.release;
  if (kind === 'contract') fm.source = params.source || '<provenance source>';
  if (kind === 'adr' && params.resolver) fm.resolver = params.resolver;
  if (kind === 'journey' && params.signalTest) fm.signal_test = params.signalTest;
  if (Array.isArray(params.related) && params.related.length) fm.related = [...params.related];

  const title = params.title || (kind === 'glossary' ? 'Glossary' : kind === 'index' ? 'Index' : titleCase(slug || id));
  const lines = [`# ${title}`];
  const headings = params.headings || DEFAULT_REQUIRED_HEADINGS[kind] || EXTRA_HEADINGS[kind] || [];
  if (kind === 'glossary') lines.push('', '### <Term>', '', 'One to three sentences. Link to a contract for behavior.');
  else if (kind === 'index') lines.push('', 'Generated or curated directory index.');
  else for (const h of headings) {
    const hint = h === 'Status'
      ? (kind === 'journey' ? 'Not yet walkable' : kind === 'vertical' ? '0 of 0 journeys walkable' : kind === 'adr' ? status : 'Not yet demonstrable')
      : (HINTS[h] || '');
    lines.push('', `## ${h}`, ...(hint ? ['', hint] : []));
  }
  return serializeFrontmatter(fm, lines.join('\n'), FM_ORDER);
}
