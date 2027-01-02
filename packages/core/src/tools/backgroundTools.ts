import type { Tool, ToolOutcome } from '../loop/agentLoop.js';
import type { BackgroundRead, ConversationBackground } from '../commands/backgroundCommands.js';

// The tools that follow and end the commands a conversation started to
// keep running, by the names run_command gave them.

/** The longest the model may wait for a command to end, in seconds. */
const MAX_WAIT_SECONDS = 60;

/** What the model is told of what a command wrote since it last looked, and how it stands. */
export function backgroundOutcome(name: string, read: BackgroundRead): ToolOutcome {
  const { result } = read;
  const stands =
    result === undefined
      ? `${name} still runs.`
      : result.ended === 'stopped'
        ? `${name} was stopped.`
        : result.ended === 'not-started'
          ? `${name} could not be started.`
          : result.exitCode === undefined
            ? `${name} was ended by the system, without an exit code.`
            : `${name} ended. Exit code ${String(result.exitCode)}.`;
  const left =
    read.skipped > 0
      ? `\n[${String(read.skipped)} bytes it wrote before this were left out: only the newest is kept.]`
      : '';
  // Why a command could not start is told by the runner as its output.
  const text = result?.ended === 'not-started' ? `${read.text}${result.output}` : read.text;
  const wrote = text === '' ? '\nIt wrote nothing new.' : `\n${text}`;
  return {
    content: `${stands}${left}${wrote}`,
    summary: result === undefined ? 'still runs' : stands.slice(name.length + 1, -1),
    ...(text === '' ? {} : { output: text }),
  };
}

/** How a command had ended by what `backgroundOutcome` said of it, or nothing while it ran. */
export function backgroundEnd(name: string, content: string): string | undefined {
  if (!content.startsWith(`${name} `)) {
    return undefined;
  }
  const said = content.slice(name.length + 1);
  const code = /^ended\. Exit code (-?\d+)\./.exec(said)?.[1];
  return code === undefined
    ? /^(?:was )?(stopped|could not be started|ended by the system)\b/.exec(said)?.[1]
    : `exit code ${code}`;
}

const NAME = {
  type: 'string',
  description: 'The name run_command gave the command, such as "command 2".',
} as const;

function noSuch(name: string): ToolOutcome {
  return {
    content: `There is no command named ${name} of this chat that still runs or was not read since it ended.`,
    failed: true,
    summary: 'no such command',
  };
}

function nameProblem(
  input: Readonly<Record<string, unknown>>,
  known: string[],
): string | undefined {
  if (typeof input.name !== 'string' || input.name === '') {
    return 'name must be the name of a command, as text';
  }
  const unknown = Object.keys(input).find((key) => !known.includes(key));
  return unknown === undefined ? undefined : `there is no input named ${unknown}`;
}

export function commandOutputTool(background: ConversationBackground): Tool {
  return {
    definition: {
      name: 'command_output',
      description: `Returns what a command started with in_background wrote since you last looked, and whether it still runs or how it ended. With wait_seconds it waits, up to ${String(MAX_WAIT_SECONDS)} seconds, for the command to end.`,
      inputSchema: {
        type: 'object',
        properties: {
          name: NAME,
          wait_seconds: {
            type: 'integer',
            minimum: 0,
            maximum: MAX_WAIT_SECONDS,
            description: 'How long to wait for the command to end. Left out, it does not wait.',
          },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
    changes: false,
    timeoutMs: (MAX_WAIT_SECONDS + 15) * 1000,
    check(input) {
      const problem = nameProblem(input, ['name', 'wait_seconds']);
      if (problem !== undefined) {
        return problem;
      }
      const wait = input.wait_seconds;
      return wait === undefined ||
        (typeof wait === 'number' &&
          Number.isInteger(wait) &&
          wait >= 0 &&
          wait <= MAX_WAIT_SECONDS)
        ? undefined
        : `wait_seconds must be a whole number from 0 to ${String(MAX_WAIT_SECONDS)}`;
    },
    target: (input) => (typeof input.name === 'string' ? input.name : undefined),
    async run(input, signal) {
      const name = input.name as string;
      const wait = typeof input.wait_seconds === 'number' ? input.wait_seconds : 0;
      const read = await background.read(name, wait * 1000, signal);
      return read === undefined ? noSuch(name) : backgroundOutcome(name, read);
    },
  };
}

export function stopCommandTool(background: ConversationBackground): Tool {
  return {
    definition: {
      name: 'stop_command',
      description:
        'Ends a command started with in_background, and what it started, and returns what it wrote since you last looked.',
      inputSchema: {
        type: 'object',
        properties: { name: NAME },
        required: ['name'],
        additionalProperties: false,
      },
    },
    changes: false,
    timeoutMs: 30_000,
    check: (input) => nameProblem(input, ['name']),
    target: (input) => (typeof input.name === 'string' ? input.name : undefined),
    async run(input) {
      const name = input.name as string;
      const read = await background.stop(name);
      return read === undefined ? noSuch(name) : backgroundOutcome(name, read);
    },
  };
}
