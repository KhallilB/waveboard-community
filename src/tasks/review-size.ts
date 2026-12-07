export const DEFAULT_REVIEW_CEILING = 400;

const SIZE_LINE = /^[ \t]*(?:(?:[-*]\s+)?(?:\*\*)?size projection(?:\*\*)?\s*:|#{2,6}\s+size projection\b)/im;
const SECTION_HEADINGS = [
  ['goal', 'Goal'], ['boundary', 'Boundary'], ['precision', 'Precision'], ['contract', 'Contract'], ['mechanism', 'Mechanism'],
  ['validation', 'Validation'], ['drift', 'Progress / Drift'],
] as const;

type ReviewSizeSource = {
  body?: string;
  sections?: Record<string, unknown> | null;
  readiness?: Record<string, unknown> | null;
};

type ReviewSizeOptions = { ceiling?: number; reviewSizeCeilingLines?: number };

const positiveNumber = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);

export function synthesizeTaskBody(sections?: ReviewSizeSource['sections']) {
  if (!sections || typeof sections !== 'object') return '';
  return SECTION_HEADINGS.filter(([key]) => String(sections[key] || '').trim())
    .map(([key, heading]) => `## ${heading}\n${String(sections[key]).trim()}`).join('\n\n');
}

export function parseReviewSize(task: ReviewSizeSource, opts: ReviewSizeOptions = {}) {
  const projection = task.readiness?.sizeProjection;
  const frontmatterProjection = typeof projection === 'number' && Number.isFinite(projection) ? projection : null;
  let bodyProjection = null, bodyCeiling = null, hasLine = false;
  const body = typeof task.body === 'string' ? task.body : synthesizeTaskBody(task.sections);
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!SIZE_LINE.test(lines[i])) continue;
    hasLine = true;
    const sample = lines[i].includes(':') ? lines[i].slice(lines[i].indexOf(':') + 1) : (lines[i + 1] || '');
    const numbers = sample.match(/~?(\d+)/g);
    if (numbers?.length) bodyProjection = Number(numbers[0].replace('~', ''));
    const ceilingMatch = sample.match(/(?:against\s+(?:the\s+)?|\/\s*)~?(\d+)/i);
    if (ceilingMatch) bodyCeiling = Number(ceilingMatch[1]);
    break;
  }
  const ceiling = positiveNumber(opts.ceiling) ?? positiveNumber(opts.reviewSizeCeilingLines)
    ?? positiveNumber(task.readiness?.ceiling) ?? positiveNumber(bodyCeiling) ?? DEFAULT_REVIEW_CEILING;
  return { hasSize: frontmatterProjection !== null || hasLine, sizeProjection: frontmatterProjection ?? bodyProjection, ceiling };
}

export function formatReviewSizeWarning({ sizeProjection, ceiling }: { sizeProjection?: number | null; ceiling?: number }) {
  if (sizeProjection == null || ceiling === undefined || sizeProjection <= ceiling) return '';
  return `Above review target. Estimated review size is ${sizeProjection} lines (${ceiling}-line target). The target is advisory. `
    + 'Keep changes that must land together in one PR. Split where each part can ship independently.';
}
