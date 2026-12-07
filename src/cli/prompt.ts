import readline from 'node:readline/promises';
import type { CliArgs } from './arguments.js';

export class PromptCancelled extends Error {
  readonly exitCode = 130;
  constructor() { super('Cancelled.'); }
}

export type Prompter = {
  interactive: boolean;
  ask(question: string, fallback?: string): Promise<string>;
  pick(question: string, choices: string[], opts: { all: boolean }): Promise<number[]>;
  confirm(question: string): Promise<boolean>;
};

type Io = { input: NodeJS.ReadableStream; output: NodeJS.WritableStream & { isTTY?: boolean } };

const MAX_TRIES = 3;

export function isInteractive(
  tty: { stdinTTY?: boolean; stdoutTTY?: boolean },
  args: Partial<CliArgs>,
  env: Record<string, string | undefined>,
) {
  return Boolean(tty.stdinTTY && tty.stdoutTTY) && args.json !== true && args.yes !== true && !env.CI;
}

// Non-interactive prompters answer every question with its default, so scripts behave as before.
export function createPrompter({ input, output }: Io, interactive: boolean): Prompter {
  // One interface per question: an open one would swallow Ctrl+C during the work that follows.
  const question = async (text: string) => {
    const abort = new AbortController();
    const rl = readline.createInterface({ input, output, terminal: Boolean(output.isTTY) });
    rl.on('SIGINT', () => abort.abort());
    rl.on('close', () => abort.abort());
    try {
      return (await rl.question(text, { signal: abort.signal })).trim();
    } catch (error) {
      if (abort.signal.aborted) throw new PromptCancelled();
      throw error;
    } finally {
      rl.close();
    }
  };

  return {
    interactive,
    async ask(text, fallback = '') {
      if (!interactive) return fallback;
      return (await question(fallback ? `${text} [${fallback}]: ` : `${text}: `)) || fallback;
    },
    async pick(text, choices, { all }) {
      if (!interactive) return choices.map((_, i) => i);
      const rows = choices.map((choice, i) => `  ${i + 1}) ${choice}`);
      output.write(`${text}\n${rows.join('\n')}\n${all ? '  a) all\n' : ''}`);
      for (let tries = 0; tries < MAX_TRIES; tries += 1) {
        const answer = (await question(`Choose 1-${choices.length}${all ? ' or a' : ''}: `)).toLowerCase();
        if (all && (answer === 'a' || answer === 'all')) return choices.map((_, i) => i);
        const index = Number.isInteger(Number(answer)) && answer !== '' ? Number(answer) - 1 : choices.indexOf(answer);
        if (index >= 0 && index < choices.length) return [index];
        output.write('Pick a number from the list.\n');
      }
      throw new Error('No board chosen. Nothing changed.');
    },
    async confirm(text) {
      if (!interactive) return true;
      return /^y(es)?$/i.test(await question(`${text} [y/N] `));
    },
  };
}
