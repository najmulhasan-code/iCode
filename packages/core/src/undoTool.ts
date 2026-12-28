import { MAX_COMMAND_CHARS, MAX_COMMAND_QUESTION, type ProposedCommand } from '@icode/protocol';
import type { Tool, ToolOutcome } from './agentLoop.js';
import { oneLine } from './oneLine.js';
import { UNCERTAIN } from './snapshotChanges.js';
import {
  CHANGED_DURING,
  CHANGED_SINCE,
  type FileName,
  type KeptReply,
  type TakeBack,
  type UndoneFile,
  nameOf,
} from './turnChanges.js';
import type { KeptReview } from './turnReview.js';

// The tool by which a model gets back what files held before its earlier
// replies: content it no longer has, such as a file a command deleted. The
// model says which replies and which files. What a file held is only ever
// read from what iCode kept.
//
// A file in which work of the person may be is left. The model can then ask
// for it with a question, which goes the same way as one about a command:
// the person sees the exact files, and nothing is done without their yes.

/** What is kept of the changes of a conversation, as this tool needs it. */
export interface KeptChanges {
  replies(): readonly KeptReply[] | Promise<readonly KeptReply[]>;
  review(turn: string): KeptReview | undefined | Promise<KeptReview | undefined>;
  /** Keeps what the files hold now, before the person is asked. */
  hold?(): Promise<void>;
  takeBack(asked: TakeBack): Promise<readonly UndoneFile[] | undefined>;
}

/** The changes of a turn that the person is to be shown. */
export interface Shows {
  readonly turn: string;
  readonly review: KeptReview;
}

/** The most lines a list in an answer has. */
const MAX_LINES = 200;
/** The most characters of a message a reply is known by. */
const MAX_SAID = 100;
/** The reasons a file is left for that a yes of the person takes away. */
const THEIRS: ReadonlySet<string | undefined> = new Set([UNCERTAIN, CHANGED_DURING, CHANGED_SINCE]);

const answer = (content: string, summary: string, failed = false): ToolOutcome => ({
  content,
  summary,
  ...(failed ? { failed } : {}),
});

const lines = (all: readonly string[]): string =>
  [
    ...all.slice(0, MAX_LINES),
    ...(all.length > MAX_LINES ? [`and ${String(all.length - MAX_LINES)} more`] : []),
  ].join('\n');

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/**
 * @param first The folder of the workspace a path is given from. A file of
 *   another folder is named by its whole path.
 */
export function undoTool(changes: KeptChanges, first: string): Tool {
  /** The name of a file. One with a line break is written so that it stays one name. */
  const named = ({ folder, path }: FileName): string => {
    const name =
      folder === first ? path : `${folder.replace(/[\\/]+$/, '').replaceAll('\\', '/')}/${path}`;
    return /[\r\n]/.test(name) ? JSON.stringify(name) : name;
  };

  const list = (replies: readonly KeptReply[]): ToolOutcome =>
    replies.length === 0
      ? answer('No changes of earlier replies are kept in this chat.', 'no changes')
      : answer(
          lines(
            replies.flatMap(({ number, said, files, tookBack }) => [
              `Reply ${String(number)} to ${JSON.stringify(oneLine(said, MAX_SAID) ?? '')}${
                tookBack.length === 0 ? '' : `, which put back reply ${tookBack.join(', ')}`
              }:`,
              ...files.map((file) => `- ${named(file)}`),
            ]),
          ),
          replies.length === 1 ? '1 reply' : `${String(replies.length)} replies`,
        );

  /** What became of the files, one line for each. */
  const told = (done: readonly UndoneFile[]): ToolOutcome => {
    const last = new Map<string, UndoneFile[]>();
    for (const one of done) {
      last.set(nameOf(one), [...(last.get(nameOf(one)) ?? []), one]);
    }
    const all = [...last.values()].map((steps) => {
      // The latest reply is taken back first: the first reason is what stopped the others.
      const left = steps.find(({ state }) => state === 'left');
      return { step: left ?? steps.at(-1), changed: steps.some(({ state }) => state !== 'left') };
    });
    const put = all.filter(({ changed }) => changed).length;
    return answer(
      [
        lines(
          all.flatMap(({ step, changed }) =>
            step === undefined
              ? []
              : `${named(step)}: ${
                  step.state === 'left'
                    ? `${changed ? 'put back only part of the way' : 'left as it is'}, ${step.why ?? ''}`
                    : step.state
                }`,
          ),
        ),
        ...(all.some(({ step }) => THEIRS.has(step?.why))
          ? [
              "A file that something else changed may hold the person's own work. A reply after the ones you gave can be what changed it: then give its number too. Otherwise, to put it back all the same, call this tool again for those files with a question.",
            ]
          : []),
      ].join('\n'),
      put === 0 ? 'left as it is' : put === 1 ? '1 file put back' : `${String(put)} files put back`,
      put === 0,
    );
  };

  return {
    definition: {
      name: 'undo_changes',
      description:
        "Gets back what files held before one of your earlier replies in this chat, from what iCode kept, also files a command deleted or overwrote. Without input it lists those replies, the latest first, with their numbers and files. With replies it puts their files back at once. That is a change of this reply, and can be undone the same way. A file that may hold the person's own work is left, and the answer says so. A deleted file that the project ignores is not kept.",
      inputSchema: {
        type: 'object',
        properties: {
          replies: {
            type: 'array',
            items: { type: 'integer' },
            description:
              'The replies whose changes are taken back, by number. To go back to before a reply, give it and every later one.',
          },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Only these files or folders, as the list names them.',
          },
          question: {
            type: 'string',
            description: `Only for files that were left because the person's own work may be in them. What you ask the person, in your own words and their language: one short sentence, at most ${String(MAX_COMMAND_QUESTION)} characters, that says what would be lost and to which yes means put them back. They see the files right under it.`,
          },
          show: {
            type: 'integer',
            description:
              'The number of a reply whose changes are opened side by side in the editor, for when the person wants to see them.',
          },
        },
        additionalProperties: false,
      },
    },
    changes: true,
    timeoutMs: 300_000,
    check: ({ replies, files, question, show }) =>
      replies !== undefined && (!Array.isArray(replies) || !replies.every(isCount))
        ? 'replies must be a list of numbers'
        : files !== undefined &&
            (!Array.isArray(files) || !files.every((file) => typeof file === 'string'))
          ? 'files must be a list of names'
          : question !== undefined && typeof question !== 'string'
            ? 'question must be a sentence to the person, as text'
            : show !== undefined && !isCount(show)
              ? 'show must be the number of a reply'
              : undefined,
    // Never called: what this tool does is worked out first.
    run: () => Promise.resolve(answer('Nothing was changed.', 'nothing changed', true)),
    async prepare(input) {
      const kept = await changes.replies();
      if (isCount(input.show)) {
        const turn = kept.find(({ number }) => number === input.show)?.turn;
        const review = turn === undefined ? undefined : await changes.review(turn);
        return turn === undefined || review === undefined
          ? answer(`No changes of reply ${String(input.show)} are kept.`, 'nothing to show', true)
          : {
              ...answer('The editor was asked to open them side by side.', 'opened in the editor'),
              shows: { turn, review } satisfies Shows,
            };
      }
      const numbers = (input.replies ?? []) as readonly number[];
      if (numbers.length === 0) {
        return list(kept);
      }
      const only = (input.files as readonly string[] | undefined)?.map((name) =>
        name.replaceAll('\\', '/').replace(/^(\.\/)+|\/+$/g, ''),
      );
      const wanted = (file: FileName): boolean => {
        const name = named(file);
        return only?.some((one) => name === one || name.startsWith(`${one}/`)) ?? true;
      };
      const replies = kept.filter(({ number }) => numbers.includes(number));
      const files = [
        ...new Map(
          replies.flatMap((reply) =>
            reply.files.filter(wanted).map((file) => [nameOf(file), file]),
          ),
        ).values(),
      ];
      const missing = numbers.filter((number) => !replies.some((one) => one.number === number));
      if (missing.length > 0 || files.length === 0) {
        return answer(
          `Nothing was changed: ${
            missing.length > 0
              ? `no changes of reply ${missing.join(', ')} are kept`
              : 'those replies did not change such a file'
          }. Call this tool without input for the list.`,
          'nothing changed',
          true,
        );
      }
      const question =
        typeof input.question === 'string'
          ? oneLine(input.question, MAX_COMMAND_QUESTION)
          : undefined;
      const of = `before reply ${numbers.join(', ')}`;
      const names = files.map(named).join('\n');
      const ask: ProposedCommand = {
        kind: 'command',
        command:
          question === undefined
            ? `Put back to ${of}`
            : `Put back to ${of}, and lose what is in them now:\n${names}`,
        root: first,
        restores: files.map(({ folder, path }) => ({ root: folder, path })),
        ...(question === undefined ? { ordinary: true } : { question }),
      };
      if (ask.command.length > MAX_COMMAND_CHARS) {
        return answer(
          'Nothing was changed: these are too many files for one question. Ask about fewer of them.',
          'too many files',
          true,
        );
      }
      await changes.hold?.();
      const agreed = new Set(question === undefined ? [] : files.map(nameOf));
      return {
        ask,
        apply: async (stop) => {
          const done = await changes.takeBack({
            turns: replies.map(({ turn }) => turn),
            wanted,
            allowed: (file) => agreed.has(nameOf(file)),
            stop: () => (stop?.aborted === true ? 'the reply was stopped first' : undefined),
          });
          return done === undefined
            ? answer('Nothing was changed: the reply has ended.', 'nothing changed', true)
            : told(done);
        },
      };
    },
  };
}
