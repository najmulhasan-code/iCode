import {
  MAX_COMMAND_CHARS,
  MAX_COMMAND_QUESTION,
  type ProposedCommand,
  isPathFromFolder,
} from '@icode/protocol';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Tool, ToolOutcome } from '../loop/agentLoop.js';
import { oneLine } from './oneLine.js';
import { type ChangedFile, changedFiles } from './tools.js';
import { fileName } from './workspace.js';
import { UNCERTAIN } from '../changes/snapshotChanges.js';
import { ALREADY_BACK } from '../changes/snapshotStore.js';
import {
  CHANGED_DURING,
  CHANGED_SINCE,
  type FileName,
  GONE,
  type KeptReply,
  type TakeBack,
  type UndoneFile,
  nameOf,
} from '../changes/turnChanges.js';

// The tool by which a model gets back what files held before its earlier
// replies: content it no longer has, such as a file a command deleted. The
// model says which replies and which files. What a file held is only ever
// read from what iCode kept.
//
// To put files back is a change like any other: the person is asked first
// when they want to be asked before changes, and about a file that can make
// code run. A file in which work of the person may be is left. The model can
// then ask for it with a question: the person sees the exact files, and
// nothing is done without their yes, which counts for what the files held
// when they were asked.

/** What is kept of the changes of a conversation, as this tool needs it. */
export interface KeptChanges {
  replies(): readonly KeptReply[] | Promise<readonly KeptReply[]>;
  /** Keeps what the files hold now, before the person is asked. */
  hold?(): Promise<void>;
  takeBack(asked: TakeBack): Promise<readonly UndoneFile[] | undefined>;
}

export interface UndoToolOptions {
  /** The folder of the workspace a path is given from. A file of another folder is named by its whole path. */
  readonly first: string;
  /** Whether what a command changed is kept too, and not only what the tools for files changed. */
  readonly ofCommands: boolean;
  /** Whether a file is one through which a change can run by itself. */
  readonly guarded: (file: FileName) => boolean;
}

/** About how many files the list of replies names in all, and the least it names of each reply. */
const MAX_LISTED = 200;
const MIN_LISTED = 3;
/** The most files an answer or a question that puts files back names. */
const MAX_LINES = 200;
/** The most characters of a message a reply is known by. */
const MAX_SAID = 100;
/** The reasons a file is left for that a yes of the person takes away. */
const THEIRS: ReadonlySet<string | undefined> = new Set([
  UNCERTAIN,
  CHANGED_DURING,
  CHANGED_SINCE,
  GONE,
]);
const NO_NAME = 'its name cannot be shown to the person';

const answer = (content: string, summary: string, failed = false): ToolOutcome => ({
  content,
  summary,
  ...(failed ? { failed } : {}),
});

const lines = (all: readonly string[], most: number): string[] => [
  ...all.slice(0, most),
  ...(all.length > most ? [`and ${String(all.length - most)} more`] : []),
];

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/**
 * The hash of what is at a place now, or nothing when nothing is there. What
 * cannot be read gives a text that is the hash of no content.
 */
async function hashNow(place: string): Promise<string | undefined> {
  try {
    if (!(await lstat(place)).isFile()) {
      return 'no file';
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(place)) {
      hash.update(chunk as Buffer);
    }
    return hash.digest('hex');
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : 'not read';
  }
}

export function undoTool(
  changes: KeptChanges,
  { first, ofCommands, guarded }: UndoToolOptions,
): Tool {
  /** The name of a file. One with a line break is written so that it stays one name. */
  const named = ({ folder, path }: FileName): string => {
    const name = fileName(first, folder, path);
    return /[\r\n]/.test(name) ? JSON.stringify(name) : name;
  };

  /** Said with the list when it can be short of what a command changed, such as a deleted file. */
  const short = ofCommands
    ? ''
    : '\nWhat a command changed is not in this list, since iCode could not keep copies for that here.';

  /** Every reply is named, however many files the ones before it have. */
  const list = (replies: readonly KeptReply[], whole: boolean): ToolOutcome => {
    const most = Math.max(MIN_LISTED, Math.floor(MAX_LISTED / Math.max(1, replies.length)));
    return replies.length === 0
      ? answer(
          `${whole ? 'No changes of earlier replies are' : 'No change of such a file is'} kept in this chat.${short}`,
          'no changes',
        )
      : answer(
          replies
            .flatMap(({ number, said, files, tookBack, gap }) => [
              `Reply ${String(number)} to ${JSON.stringify(oneLine(said, MAX_SAID) ?? '')}${
                tookBack.length === 0 ? '' : `, which put back reply ${tookBack.join(', ')}`
              }:`,
              ...lines(
                files.map((file) => `- ${named(file)}`),
                most,
              ),
              ...(gap === undefined
                ? []
                : [
                    gap === 'all'
                      ? 'It changed files, but iCode could not keep copies of them, so they cannot be put back.'
                      : 'It ran a command while iCode could not keep copies: what that command changed can be missing here and cannot be put back.',
                  ]),
            ])
            .join('\n') + short,
          replies.length === 1 ? '1 reply' : `${String(replies.length)} replies`,
        );
  };

  /**
   * What became of the files, one line for each.
   *
   * @param asked Whether the person was asked about them: asking again would change nothing.
   */
  const told = (done: readonly UndoneFile[], asked: boolean): ToolOutcome => {
    const byFile = new Map<string, UndoneFile[]>();
    for (const one of done) {
      byFile.set(nameOf(one), [...(byFile.get(nameOf(one)) ?? []), one]);
    }
    const all = [...byFile.values()].flatMap((steps) => {
      // The latest reply is taken back first. So the last step is about the
      // oldest one, and says whether the file is where it was to be brought.
      const oldest = steps.at(-1);
      if (oldest === undefined) {
        return [];
      }
      const changed = steps.findLast(({ state }) => state !== 'left');
      if (oldest.state !== 'left' || (oldest.why === ALREADY_BACK && changed !== undefined)) {
        return [{ file: oldest, words: (changed ?? oldest).state, changed: true, why: undefined }];
      }
      // The first reason is what stopped the replies before it.
      const why =
        steps.find(({ state, why }) => state === 'left' && why !== ALREADY_BACK)?.why ?? oldest.why;
      const how = changed === undefined ? 'left as it is' : 'put back only part of the way';
      return [{ file: oldest, words: `${how}, ${why ?? ''}`, changed: changed !== undefined, why }];
    });
    const put = all.filter(({ changed }) => changed).length;
    return answer(
      [
        ...lines(
          all.map(({ file, words }) => `${named(file)}: ${words}`),
          MAX_LINES,
        ),
        ...(!asked && all.some(({ why }) => THEIRS.has(why))
          ? [
              "A file that something else changed or deleted may be the person's own work. A reply after the ones you gave can be what changed it: then give its number too. Otherwise, to put it back all the same, call this tool again for those files with a question.",
            ]
          : []),
      ].join('\n'),
      put === 0 ? 'left as it is' : put === 1 ? '1 file put back' : `${String(put)} files put back`,
      put === 0,
    );
  };

  /** What the taking back of these replies did to the files. */
  const changedBy = (
    done: readonly UndoneFile[],
    replies: readonly KeptReply[],
  ): readonly ChangedFile[] => {
    const byName = new Map(
      done.filter(({ state }) => state !== 'left').map((file) => [nameOf(file), file]),
    );
    return [...byName].map(([name, { folder, path }]) => {
      // The file is where it was before the oldest of them.
      const oldest = replies
        .filter(({ files }) => files.some((file) => nameOf(file) === name))
        .toSorted((one, other) => one.number - other.number)[0];
      return {
        path: fileName(first, folder, path),
        how: (oldest?.tookBack.length ?? 0) > 0 ? 'redone' : 'undone',
      };
    });
  };

  /**
   * The files as the person reads them, one on each line, those of `whole`
   * first and never left out. Nothing when that is more than can be shown.
   */
  const shown = (
    whole: readonly FileName[],
    others: readonly FileName[],
    room: number,
  ): string | undefined => {
    const names = [...whole, ...others].map(named);
    let most = Math.max(whole.length, Math.min(names.length, MAX_LINES));
    let text = lines(names, most).join('\n');
    while (text.length > room && most > whole.length) {
      most = Math.max(whole.length, Math.floor(most / 2));
      text = lines(names, most).join('\n');
    }
    return text.length > room ? undefined : text;
  };

  return {
    definition: {
      name: 'undo_changes',
      description: `Gets back what files held before one of your earlier replies in this chat, from what iCode kept${ofCommands ? ', also files a command deleted or overwrote' : ''}. Without replies it changes nothing and lists them, the latest first, with their numbers and files. With replies it puts their files back: do that only when the person wants a change taken back. That is a change of this reply, and can be undone the same way. A file that may hold the person's own work is left, and the answer says so.${ofCommands ? ' A file that the project ignores is not kept.' : ''}`,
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
            description:
              'Only these files or folders, as the list names them. Without replies, the list names only the replies that changed one of them.',
          },
          question: {
            type: 'string',
            description: `Only for files that were left because the person's own work may be in them. What you ask the person, in your own words and their language: one short sentence, at most ${String(MAX_COMMAND_QUESTION)} characters, that says what would be lost and to which yes means put them back. They see the files right above it.`,
          },
        },
        additionalProperties: false,
      },
    },
    changes: true,
    timeoutMs: 300_000,
    check: ({ replies, files, question }) =>
      replies !== undefined && (!Array.isArray(replies) || !replies.every(isCount))
        ? 'replies must be a list of numbers'
        : files !== undefined &&
            (!Array.isArray(files) || !files.every((file) => typeof file === 'string'))
          ? 'files must be a list of names'
          : question !== undefined && typeof question !== 'string'
            ? 'question must be a sentence to the person, as text'
            : undefined,
    // Never called: what this tool does is worked out first.
    run: () => Promise.resolve(answer('Nothing was changed.', 'nothing changed', true)),
    async prepare(input) {
      const kept = await changes.replies();
      const numbers = (input.replies ?? []) as readonly number[];
      const only = (input.files as readonly string[] | undefined)?.map((name) =>
        name.replaceAll('\\', '/').replace(/^(\.\/)+|\/+$/g, ''),
      );
      const meant = (file: FileName): boolean => {
        const name = named(file);
        return only?.some((one) => name === one || name.startsWith(`${one}/`)) ?? true;
      };
      if (numbers.length === 0) {
        return list(
          only === undefined
            ? kept
            : kept
                .map((reply) => ({ ...reply, files: reply.files.filter(meant) }))
                .filter(({ files, gap }) => files.length > 0 || gap !== undefined),
          only === undefined,
        );
      }
      const replies = kept.filter(({ number }) => numbers.includes(number));
      const found = [
        ...new Map(
          replies.flatMap((reply) => reply.files.filter(meant).map((file) => [nameOf(file), file])),
        ).values(),
      ];
      const missing = numbers.filter((number) => !replies.some((one) => one.number === number));
      if (missing.length > 0 || found.length === 0) {
        return answer(
          `Nothing was changed: ${
            missing.length > 0
              ? `no changes of reply ${missing.join(', ')} are kept`
              : replies.some(({ gap }) => gap !== undefined)
                ? 'iCode could not keep copies of what those replies changed there'
                : `no change of such a file is kept of those replies${ofCommands ? ', and none is ever kept of a file the project ignores' : ''}`
          }. Call this tool without input for the list.`,
          'nothing changed',
          true,
        );
      }
      // A client is never asked about a file it could not name: such a file
      // is left, and the others are put back all the same.
      const canShow = ({ path }: FileName): boolean => isPathFromFolder(path);
      const files = found.filter(canShow);
      const unnamed = found
        .filter((file) => !canShow(file))
        .map(({ folder, path }): UndoneFile => ({
          folder,
          path,
          state: 'left',
          why: NO_NAME,
        }));
      if (files.length === 0) {
        return told(unnamed, true);
      }
      const question =
        typeof input.question === 'string'
          ? oneLine(input.question, MAX_COMMAND_QUESTION)
          : undefined;
      const words = `Put back to before reply ${numbers.join(', ')}${
        question === undefined ? '' : ', and lose what is in them now'
      }:\n`;
      // A yes to lose what files hold counts only for files that were all
      // named, and so does one to files that can make code run.
      const careful = question === undefined ? files.filter(guarded) : files;
      const names = shown(
        careful,
        question === undefined ? files.filter((file) => !guarded(file)) : [],
        MAX_COMMAND_CHARS - words.length,
      );
      if (names === undefined) {
        return answer(
          'Nothing was changed: these are too many files for one question. Ask about fewer of them.',
          'too many files',
          true,
        );
      }
      const ask: ProposedCommand & { readonly askFirst?: boolean } = {
        kind: 'command',
        command: `${words}${names}`,
        root: first,
        restores: files.map(({ folder, path }) => ({ root: folder, path })),
        ...(question === undefined
          ? careful.length === 0
            ? { ordinary: true }
            : {}
          : // Only the person can say this, whatever they wrote before.
            { question, askFirst: true }),
      };
      await changes.hold?.();
      const agreed = new Set(question === undefined ? [] : files.map(nameOf));
      const seen = new Map<string, string | undefined>();
      if (question !== undefined) {
        for (const file of files) {
          seen.set(nameOf(file), await hashNow(join(file.folder, file.path)));
        }
      }
      return {
        ask,
        apply: async (stop) => {
          const done = await changes.takeBack({
            turns: replies.map(({ turn }) => turn),
            wanted: (file) => meant(file) && canShow(file),
            allowed: (file) => agreed.has(nameOf(file)),
            seen,
            stop: () => (stop?.aborted === true ? 'the reply was stopped first' : undefined),
          });
          return done === undefined
            ? answer('Nothing was changed: the reply has ended.', 'nothing changed', true)
            : {
                ...told([...done, ...unnamed], question !== undefined),
                ...changedFiles(changedBy(done, replies)),
              };
        },
      };
    },
  };
}
