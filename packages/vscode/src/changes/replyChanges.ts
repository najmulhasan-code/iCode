import type { ChangedByTurn, ChatTurnReviewResult } from '@icode/protocol';
import type { ChatRecord } from '../chats/chatRecord';
import { ChatError } from '../chats/chatErrors';
import type { TurnRef } from '../chats/chatSession';
import type { ChangeSettings, ChatBackend, PanelActions } from '../chats/panelInterfaces';
import type { ChangedLines, ChangesNote } from '../panelProtocol';
import type { OpenPages, PageState } from '../views/openPages';
import { folderNames, planReview } from './reviewPlan';

/** The name the earlier files of one reply are known by, which no other reply's have. */
export function reviewOwner(turn: TurnRef): string {
  return JSON.stringify([turn.generation, turn.conversationId, turn.requestId]);
}

/** What a chat says of the files a reply changed. With more than one folder, each is named with its own. */
function changesNote({ files, named = [] }: ChangedByTurn): ChangesNote {
  const folderOf = folderNames(named);
  return {
    files,
    named: named.map(({ root, path }) => {
      const folder = folderOf(root);
      return folder === undefined ? path : `${folder}: ${path}`;
    }),
  };
}

/** The files of a note, as the engine said what became of each. */
function listOf({ files, more }: ChatTurnReviewResult): Pick<ChangesNote, 'list' | 'more'> {
  const folderOf = folderNames(files);
  return {
    list: files.map(({ root, path, change, lines }) => {
      const folder = folderOf(root);
      return {
        path,
        ...(folder === undefined ? {} : { folder }),
        change,
        ...(lines === undefined ? {} : { lines }),
      };
    }),
    ...(more === 0 ? {} : { more }),
  };
}

/**
 * What the replies of the chats changed in the files: the note a chat shows
 * of it, the lines of one file when a page asks, and the files in the editor.
 */
export class ReplyChanges {
  readonly #pages: OpenPages;
  readonly #records: ReadonlyMap<number, ChatRecord>;
  readonly #chat: ChatBackend;
  readonly #actions: PanelActions | undefined;
  readonly #changes: ChangeSettings | undefined;
  /** The number of the next note of what a reply changed. */
  #nextChanges = 1;

  constructor(
    pages: OpenPages,
    records: ReadonlyMap<number, ChatRecord>,
    chat: ChatBackend,
    actions: PanelActions | undefined,
    changes: ChangeSettings | undefined,
  ) {
    this.#pages = pages;
    this.#records = records;
    this.#chat = chat;
    this.#actions = actions;
    this.#changes = changes;
  }

  /** The note of what the reply changed in the files. */
  noteOf(
    record: ChatRecord,
    told: ChangedByTurn | undefined,
    turn: TurnRef | undefined,
  ): { changes?: ChangesNote } {
    // The engine says what the reply changed: it also knows what a command did.
    if (told === undefined) {
      return {};
    }
    record.changedFiles = true;
    const note = changesNote(told);
    if (turn === undefined || this.#chat.review === undefined) {
      return { changes: note };
    }
    const key = this.#nextChanges;
    this.#nextChanges += 1;
    record.changed.set(key, { turn, files: [] });
    return { changes: { ...note, key } };
  }

  /**
   * Asks the engine which files a finished reply changed, and gives them to
   * the note of the reply. When the engine cannot say, the note stays as it
   * is: it names the first files all the same.
   */
  async list(record: ChatRecord, key: number): Promise<void> {
    const changed = record.changed.get(key);
    let result: ChatTurnReviewResult | undefined;
    try {
      result = changed && (await this.#chat.review?.(changed.turn));
    } catch {
      return;
    }
    const at = record.entries.findIndex(
      (entry) => entry.kind === 'reply' && entry.changes?.key === key,
    );
    const entry = record.entries[at];
    if (
      changed === undefined ||
      result === undefined ||
      entry?.kind !== 'reply' ||
      entry.changes === undefined
    ) {
      return;
    }
    changed.files = result.files.map(({ root, path }) => ({ root, path }));
    const changes: ChangesNote = { ...entry.changes, ...listOf(result) };
    record.entries[at] = { ...entry, changes };
    this.#pages.postFor(record, { type: 'changes', chat: record.key, changes });
  }

  /** The changes a page asks about: of a reply of the chat it shows, by the number of their note. */
  #changedOf(page: PageState, { chat, key }: Record<string, unknown>) {
    return typeof chat === 'number' && chat === page.key && typeof key === 'number'
      ? this.#records.get(chat)?.changed.get(key)
      : undefined;
  }

  /** The page asked for the lines a reply changed in one of its files. */
  async giveLines(page: PageState, message: Record<string, unknown>): Promise<void> {
    const changed = this.#changedOf(page, message);
    const { chat, key, file: index } = message;
    const file = typeof index === 'number' ? changed?.files[index] : undefined;
    if (changed === undefined || file === undefined || this.#chat.turnLines === undefined) {
      return;
    }
    let lines: ChangedLines;
    try {
      lines = await this.#chat.turnLines(changed.turn, file.root, file.path);
    } catch (error) {
      lines = { why: error instanceof Error ? error.message : 'the lines could not be read' };
    }
    page.port.post({
      type: 'changeLines',
      chat: chat as number,
      key: key as number,
      file: index as number,
      lines,
    });
  }

  /**
   * The page asked to see what a reply changed in the editor: one file, or
   * all of them when it names none. Each is shown as it was before the reply
   * beside what it is now. What cannot be shown is told with its reason.
   */
  async open(page: PageState, message: Record<string, unknown>): Promise<void> {
    const changed = this.#changedOf(page, message);
    const backend = this.#chat;
    const actions = this.#actions;
    const { file: index } = message;
    const one = typeof index === 'number' ? changed?.files[index] : undefined;
    if (
      changed === undefined ||
      (index !== undefined && one === undefined) ||
      backend.review === undefined ||
      actions?.showChanges === undefined
    ) {
      return;
    }
    const { turn } = changed;
    const say = (line: string): void => actions.say?.(line);
    try {
      const all = await backend.review(turn);
      const result =
        one === undefined
          ? all
          : {
              files: all.files.filter(({ root, path }) => root === one.root && path === one.path),
              more: 0,
            };
      const plan = planReview(result, (root, path) => this.#changes?.unsaved(root, path) ?? false);
      if (plan.skipped.length > 0) {
        say(`Not shown: ${plan.skipped.join(', ')}`);
      }
      if (plan.rows.length === 0) {
        return;
      }
      await actions.showChanges({
        title:
          one === undefined
            ? 'Changes of this message'
            : `${plan.rows[0]?.name ?? one.path} (before the message and now)`,
        owner: reviewOwner(turn),
        files: plan.rows.map(({ root, path, name, before, now }) => ({
          root,
          path,
          name,
          now,
          before:
            before === undefined
              ? undefined
              : {
                  size: before,
                  read: () =>
                    backend.turnFile?.(turn, root, path) ??
                    Promise.reject(new Error('it cannot be read')),
                },
        })),
        failed: (line) => {
          say(`Not shown: ${line}`);
        },
      });
    } catch (error) {
      say(error instanceof ChatError ? error.message : 'The changes could not be shown.');
    }
  }
}
