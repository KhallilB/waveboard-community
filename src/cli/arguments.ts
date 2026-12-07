export type CliFlag = string | string[] | true;
export type CliArgs = { _: string[]; [key: string]: CliFlag | undefined };

const BOOL_FLAGS = new Set([
  'help',
  'version',
  'isolated',
  'dry-run',
  'apply',
  'json',
  'ready',
  'done',
  'undone',
  'allow-scope-change',
  'strict',
  'all',
  'allow-blocked-drafts',
  'force',
  'emit-graph',
  'no-link-parent',
  'yes',
  'follow',
]);

const MULTI_FLAGS = new Set([
  'dep',
  'contract-dep',
  'add-dep',
  'add-contract',
  'remove-dep',
  'ac',
  'into',
  'areas',
  'verticals',
  'internal',
  'internal-verticals',
  'related',
]);

export function parseCliArgs(argv: string[]): CliArgs {
  const out: CliArgs = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--') || a === '--') {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const k = eq === -1 ? a.slice(2) : a.slice(2, eq);
    let val: string | true = eq !== -1 ? a.slice(eq + 1) : true;
    if (eq === -1 && !BOOL_FLAGS.has(k) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
      val = argv[++i];
    }
    if (MULTI_FLAGS.has(k)) {
      const values = (out[k] ||= []) as string[];
      if (val !== true) values.push(val);
    } else {
      out[k] = val;
    }
  }
  return out;
}

export function resolveApply(args: CliArgs, defaultApply: boolean) {
  if (args.apply === true && args['dry-run'] === true) throw new Error('Pass either --apply or --dry-run, not both.');
  return args['dry-run'] === true ? false : args.apply === true || defaultApply;
}
