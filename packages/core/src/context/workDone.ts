import { commandStand } from '../tools/commandTools.js';
import { backgroundEnd } from '../tools/backgroundTools.js';
import type { ChatMessage } from '../providers/model.js';
import type { ToolRequest } from '../tools/tools.js';
import { lineWithin } from './lineWithin.js';

// What was done in a conversation, for a model that no longer sees it: the
// files that changed and the commands that ran. The note a model writes can
// miss one or remember it wrongly, so this is read from the results of the
// tools. They stay whole in the conversation and in its file, however often it
// is made shorter, so each time the record is made anew from all of them.

/** In bytes: of the whole record, as a share of what was sent, and of one line. */
const ROOM = { most: 6 * 1024, share: 1 / 16, line: 400 } as const;

/** Of what happened to one file, so many changes are told, the latest. */
const MOST_CHANGES = 4;

export const NONE_RUN: ReadonlySet<string> = new Set();

interface Command {
  readonly command: string;
  /** How often this same line ran. */
  readonly runs: number;
  ended: string | undefined;
  /** The name it was started under in the background. */
  readonly name?: string;
}

interface Work {
  /** What happened to each file, in order. The file that changed last is last. */
  readonly files: ReadonlyMap<string, readonly string[]>;
  /** How many changed files their results did not name. */
  readonly unnamed: number;
  /** The one that ran last is last. */
  readonly commands: readonly Command[];
}

function workIn(messages: readonly ChatMessage[], running: ReadonlySet<string>): Work {
  const asked = new Map<string, ToolRequest>();
  const files = new Map<string, readonly string[]>();
  let unnamed = 0;
  const commands = new Map<string, Command>();
  /** The last command each name was given to: an engine that starts anew counts from one again. */
  const named = new Map<string, Command>();
  for (const part of messages.flatMap(({ parts }) => parts)) {
    if (part.kind === 'tool-request') {
      asked.set(part.request.key, part.request);
      continue;
    }
    if (part.kind !== 'tool-result') {
      continue;
    }
    const { result } = part;
    for (const { path, how } of result.changed?.files ?? []) {
      const before = files.get(path) ?? [];
      files.delete(path);
      files.set(path, before.at(-1) === how ? before : [...before, how]);
    }
    unnamed += result.changed?.more ?? 0;
    const request = asked.get(result.requestKey);
    if (request?.state !== 'valid') {
      continue;
    }
    const { command, name, in_background: inBackground } = request.input;
    if (request.name === 'run_command' && typeof command === 'string') {
      const stand = commandStand(result, inBackground === true);
      if (stand === undefined) {
        continue;
      }
      if ('background' in stand) {
        const started = { command, runs: 1, ended: undefined, name: stand.background };
        named.set(stand.background, started);
        commands.set(`background ${result.requestKey}`, started);
        continue;
      }
      const key = `line ${command}`;
      const runs = (commands.get(key)?.runs ?? 0) + 1;
      commands.delete(key);
      commands.set(key, { command, runs, ended: stand.ended });
    } else if (
      (request.name === 'command_output' || request.name === 'stop_command') &&
      typeof name === 'string'
    ) {
      const started = named.get(name);
      if (started !== undefined) {
        started.ended ??= backgroundEnd(name, result.content);
      }
    }
  }
  const stillRuns = new Set([...running].map((name) => named.get(name)));
  for (const one of commands.values()) {
    if (one.name !== undefined && !stillRuns.has(one)) {
      one.ended ??= 'not known, and it no longer runs';
    }
  }
  return { files, unnamed, commands: [...commands.values()] };
}

/** The first of some lines that fit in so many bytes, and the bytes that are left. */
function fitting<T extends { readonly line: string }>(lines: readonly T[], room: number) {
  let left = room;
  let count = 0;
  for (const { line } of lines) {
    const bytes = Buffer.byteLength(line) + 1;
    if (bytes > left) {
      break;
    }
    left -= bytes;
    count += 1;
  }
  return { kept: lines.slice(0, count), left };
}

const bytesIn = (lines: readonly { readonly line: string }[]): number =>
  lines.reduce((sum, { line }) => sum + Buffer.byteLength(line) + 1, 0);

/**
 * The record of what was done, as text, or nothing when nothing was. Each line
 * is JSON, so that no name of a file and no command can end its line and pass
 * for another's. Where not all fits, the oldest go first, and a command that
 * still runs goes last.
 *
 * @param messages All of the conversation, from its beginning.
 * @param running The names of the commands that run in the background now.
 * @param sent The bytes the conversation took until now.
 */
export function workDone(
  messages: readonly ChatMessage[],
  running: ReadonlySet<string>,
  sent: number,
): string | undefined {
  const work = workIn(messages, running);
  const files = [...work.files].flatMap(([path, how]) => {
    const line = lineWithin(path, ROOM.line, (file) =>
      JSON.stringify({ file, happened: how.slice(-MOST_CHANGES) }),
    );
    return line === undefined ? [] : [{ line }];
  });
  const commands = work.commands.flatMap(({ command, runs, ended, name }, at) => {
    const line = lineWithin(command, ROOM.line, (text) =>
      JSON.stringify({
        command: text,
        ...(runs === 1 ? {} : { runs }),
        ...(name === undefined ? {} : { in_background: name }),
        ...(ended === undefined ? { still_runs: true } : { ended }),
      }),
    );
    return line === undefined ? [] : [{ line, at, runs: ended === undefined }];
  });
  if (files.length + commands.length + work.unnamed === 0) {
    return undefined;
  }
  // Files get what the commands leave, and at least half.
  const room = Math.min(ROOM.most, Math.floor(sent * ROOM.share));
  const ofFiles = fitting(
    files.toReversed(),
    Math.max(Math.floor(room / 2), room - bytesIn(commands)),
  );
  const ofCommands = fitting(
    commands.toSorted((one, other) => Number(other.runs) - Number(one.runs) || other.at - one.at),
    room - bytesIn(ofFiles.kept),
  );
  const filesOut = files.length - ofFiles.kept.length + work.unnamed;
  const commandsOut = commands.length - ofCommands.kept.length;
  const out = [
    ...(filesOut === 0 ? [] : [`${String(filesOut)} more changes of files`]),
    ...(commandsOut === 0 ? [] : [`${String(commandsOut)} older commands`]),
  ];
  const happened = new Set([...work.files.values()].flat());
  const words = [
    'What iCode itself noted of the work, one JSON object on a line, the latest last.',
    ...(out.length === 0 ? [] : [`Left out for want of room: ${out.join(' and ')}.`]),
    ...(files.length === 0
      ? []
      : [
          'A file that changed while a command ran is told too, and that can be the work of the person.',
        ]),
    ...(happened.has('undone')
      ? ['Undone: undo_changes took a change of the file back, and an earlier one can still stand.']
      : []),
    ...(happened.has('redone') ? ['Redone: what was undone was put back again.'] : []),
    ...(work.commands.some(({ runs }) => runs > 1)
      ? ['A command that ran more than once is told as it ended last.']
      : []),
    ...(work.commands.some(({ name }) => name !== undefined)
      ? ['What a command in the background changed is not known.']
      : []),
  ].join(' ');
  return [
    words,
    ...ofFiles.kept.toReversed().map(({ line }) => line),
    ...ofCommands.kept.toSorted((one, other) => one.at - other.at).map(({ line }) => line),
  ].join('\n');
}
