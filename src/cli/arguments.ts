import { type ParseArgsConfig, parseArgs } from 'node:util';

export type CliFlag = string | string[] | true;
export type CliArgs = { _: string[]; [key: string]: CliFlag | undefined };

export interface CliArgParserOptions {
  extraBoolFlags?: Iterable<string>;
  extraMultiFlags?: Iterable<string>;
}

const CORE_BOOL_FLAGS = [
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
  'install',
  'uninstall',
] as const;

const CORE_MULTI_FLAGS = [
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
] as const;

export function createCliArgParser(opts: CliArgParserOptions = {}): (argv: string[]) => CliArgs {
  const boolFlags = new Set<string>([...CORE_BOOL_FLAGS, ...(opts.extraBoolFlags ?? [])]);
  const multiFlags = new Set<string>([...CORE_MULTI_FLAGS, ...(opts.extraMultiFlags ?? [])]);
  const options: NonNullable<ParseArgsConfig['options']> = {};
  for (const name of boolFlags) options[name] = { type: 'boolean' };
  for (const name of multiFlags) options[name] = { type: 'string', multiple: true };

  return (argv: string[]): CliArgs => {
    const { tokens } = parseArgs({
      args: argv,
      options,
      strict: false,
      allowPositionals: true,
      tokens: true,
    });
    const out: CliArgs = { _: [] };
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.kind === 'option-terminator') continue;
      if (token.kind === 'positional') {
        out._.push(token.value);
        continue;
      }
      if (!token.rawName.startsWith('--')) {
        // Single-dash tokens (-h, -v) pass through as positionals for subcommand handlers.
        out._.push(argv[token.index]);
        while (i + 1 < tokens.length && tokens[i + 1].index === token.index) i++;
        continue;
      }
      const key = token.name;
      if (multiFlags.has(key)) {
        const values = (out[key] ||= []) as string[];
        if (typeof token.value === 'string') values.push(token.value);
        continue;
      }
      if (boolFlags.has(key)) {
        out[key] = token.value ?? true;
        continue;
      }
      let val: string | true = token.value ?? true;
      const next = tokens[i + 1];
      if (
        token.value === undefined
        && next !== undefined
        && next.index === token.index + 1
        && (next.kind === 'positional' || (next.kind === 'option' && !next.rawName.startsWith('--')))
      ) {
        val = argv[next.index];
        i++;
        while (i + 1 < tokens.length && tokens[i + 1].index === next.index) i++;
      }
      out[key] = val;
    }
    return out;
  };
}

const defaultParseCliArgs = createCliArgParser();

export function parseCliArgs(argv: string[], opts?: CliArgParserOptions): CliArgs {
  return opts ? createCliArgParser(opts)(argv) : defaultParseCliArgs(argv);
}

export function resolveApply(args: CliArgs, defaultApply: boolean) {
  if (args.apply === true && args['dry-run'] === true) throw new Error('Pass either --apply or --dry-run, not both.');
  return args['dry-run'] === true ? false : args.apply === true || defaultApply;
}
