import { type ImageRef, isImageRefs } from '@icode/protocol';
import {
  type ChangedLines,
  type ChangesNote,
  isChangedLines,
  isChangesNote,
} from '../../src/changes/shownChanges';
import {
  isSentPart,
  type ReplyPart,
  textOf,
  withSent,
  withText,
  withTool,
  withoutDrafts,
} from '../../src/chats/replyParts';
import {
  allOf,
  isNothing,
  isWaitingNote,
  joinDraft,
  type ReturnedText,
  type Said,
  said,
  type SentNote,
  type WaitingNote,
  whyNotSent,
  whyTooMany,
} from '../../src/chats/shownWaiting';
import {
  type KeyProvider,
  type KeysNote,
  type OldKeyPlace,
  isKeysNote,
} from '../../src/keys/shownKeys';
import {
  CHAT_ACTIVITIES,
  CHANGE_MODES,
  type ChangeMode,
  type ChatEntry,
  type ChatListItem,
  type OlderChats,
  type ContextState,
  OWN_NUMBERS,
  type PanelMessage,
  type RunningNote,
  type RulesLine,
  type ThinkingNote,
} from '../../src/panelProtocol';
import type { KeyPlace } from '../../src/keys/keyRules';
import type { SaveEnd } from '../../src/drawing/pictureFile';
import {
  type ModelAccess,
  type ModelsNote,
  type PickedModel,
  isLevel,
  isLevels,
  isModelsNote,
} from '../../src/providers/pickList';
import { problemsOf } from './drawing/check';
import { type PictureWays, chosenInMenu } from './drawing/ways';
import { ChatImages } from './images/chatImages';
import { NotTaken, takeImage } from './images/takeImage';

/** The message being answered: its number, what it says, the reply so far, and the test token it came with. */
export interface Pending extends Said {
  readonly id: number;
  readonly reply: string;
  readonly token?: number | undefined;
  /** When it was sent, on the page's own clock. Only for the running timer. */
  readonly startedAt: number;
  /** When it was sent, on the clock of this computer. */
  readonly at?: number;
  /** The model's thinking so far, in the order it started. */
  readonly thinking: readonly PendingThinking[];
  /** The reply so far in the order things happened: its text and its tool requests. */
  readonly parts: readonly ReplyPart[];
}

/** One stretch of thinking of the reply being written. It has no time until it has ended. */
export interface PendingThinking {
  readonly block: number;
  readonly summary: string;
  readonly elapsedMs?: number;
  /** How many tool requests the reply had asked for when this thinking began. */
  readonly afterCall?: number;
}

/** The chat list, while it is shown in place of the chat. */
export interface HistoryState {
  readonly items: readonly ChatListItem[];
  readonly query: string;
  /** The rows that match the query, in order. */
  readonly matching: readonly ChatListItem[];
  /** The highlighted row among `matching`, or -1. */
  readonly highlighted: number;
  /** What the list still lacks. Nothing when it has every chat. */
  readonly more: OlderChats | undefined;
}

export interface ChatState {
  /** The key of the chat shown, as the extension last said. Null until then. */
  readonly chatKey: number | null;
  readonly entries: readonly ChatEntry[];
  readonly pending: Pending | null;
  /** What the person sent while a reply is written, and still waits, in the order it is shown. */
  readonly waiting: readonly SentNote[];
  /** Why the message in the composer was not sent while a reply is written, in words. */
  readonly notSent: string | null;
  /** Grows each time the person sends such a message, or could not, so that the page goes to it. */
  readonly sends: number;
  readonly draft: string;
  /** The images in the composer, in the order they were added. */
  readonly draftImages: readonly ImageRef[];
  /** Why something was not added to them, in words. */
  readonly notAdded: string | null;
  /** How full the chat's context is. Null until a reply has ended. */
  readonly context: ContextState | null;
  /** Why the chat is not saved, in words. Null while it is saved, or nothing is known. */
  readonly notSaved: string | null;
  /** The project rules the model follows in the chat. Null when there are none, or nothing is known. */
  readonly rules: RulesLine | null;
  readonly history: HistoryState | null;
  /** How changes to files are made, as the extension last said. Null until then. */
  readonly mode: ChangeMode | null;
  /** The size of text in chats that is set in VS Code, in pixels, or null until the extension says it. */
  readonly textSize: number | null;
  /** Whether a model can be reached, as the extension last said. Null until then. */
  readonly access: ModelAccess | null;
  /** The list of models above the message box, while it is open. */
  readonly models: ModelsNote | null;
  /** The saved keys, as the extension last said. Null until then. */
  readonly keys: KeysNote | null;
  /** Whether the list of saved keys is open above the message box. */
  readonly keysOpen: boolean;
  /** The saved keys are not known, and could not be read. */
  readonly keysFailed: boolean;
  /** Whether the form for a new key stands where the list of keys does. */
  readonly keyForm: boolean;
  /**
   * The changed lines the page asked for, by `linesKey`: null while they are
   * asked for. They go when another chat is shown.
   */
  readonly changedLines: Readonly<Record<string, ChangedLines | null>>;
  /** Grows each time the composer should take the cursor. */
  readonly focusComposer: number;
  /** The page is a chat tab, which shows its own buttons for a new chat and the chat list. */
  readonly inTab: boolean;
  /**
   * Grows each time a request ends with its message kept in the chat. The
   * composer then takes the cursor only if the person has not put it
   * somewhere else, such as on a line of the reply they are reading.
   */
  readonly replyEnded: number;
  /**
   * Requests that have ended and whose outcome the view has yet to report, each
   * with the entry that shows it. The view reports what each entry displays once
   * it has drawn it. Each is settled once: with the text read from the page, or
   * as not displayed when no view could draw it.
   */
  readonly toReport: readonly Outcome[];
}

/** The name the changed lines of one file are kept under: the key of the note, and the file's place in its list. */
export const linesKey = (key: number, file: number): string => `${String(key)}:${String(file)}`;

/** A request whose outcome is drawn by the entry at `index`. */
export interface Outcome {
  readonly id: number;
  readonly index: number;
}

/** A message from the page to the extension. The bridge adds the page's load number. */
export type PageMessage = Record<string, unknown> & { readonly type: string };

const INITIAL: ChatState = {
  chatKey: null,
  entries: [],
  pending: null,
  waiting: [],
  notSent: null,
  sends: 0,
  draft: '',
  draftImages: [],
  notAdded: null,
  context: null,
  notSaved: null,
  rules: null,
  history: null,
  mode: null,
  textSize: null,
  access: null,
  models: null,
  keys: null,
  keysOpen: false,
  keysFailed: false,
  keyForm: false,
  changedLines: {},
  focusComposer: 0,
  inTab: false,
  replyEnded: 0,
  toReport: [],
};

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Whether a message is a thinking step of the expected shape. Anything else changes nothing. */
function isThinkingStep(data: {
  readonly id?: unknown;
  readonly block?: unknown;
  readonly step?: unknown;
  readonly text?: unknown;
  readonly elapsedMs?: unknown;
  readonly afterCall?: unknown;
}): boolean {
  if (typeof data.id !== 'number' || !isCount(data.block)) {
    return false;
  }
  if (data.step === 'text') {
    return typeof data.text === 'string';
  }
  if (data.step === 'end') {
    return (
      typeof data.elapsedMs === 'number' && Number.isFinite(data.elapsedMs) && data.elapsedMs >= 0
    );
  }
  return data.step === 'start' && (data.afterCall === undefined || isCount(data.afterCall));
}

const TOOL_STATES: readonly unknown[] = [
  'succeeded',
  'failed',
  'refused',
  'cancelled',
  'interrupted',
];

/** Whether a value has what is drawn of a change to a file. */
function isChange(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const change = value as Record<string, unknown>;
  const lines = (list: unknown): boolean =>
    Array.isArray(list) && list.every((line) => typeof line === 'string');
  return (
    typeof change.path === 'string' &&
    isCount(change.line) &&
    typeof change.undoable === 'boolean' &&
    typeof change.guarded === 'boolean' &&
    lines(change.before) &&
    lines(change.removed) &&
    lines(change.added) &&
    lines(change.after)
  );
}

/** Whether a message is a step of a tool of the expected shape. Anything else changes nothing. */
function isToolStep(data: {
  readonly id?: unknown;
  readonly call?: unknown;
  readonly name?: unknown;
  readonly step?: unknown;
  readonly target?: unknown;
  readonly state?: unknown;
  readonly summary?: unknown;
  readonly change?: unknown;
  readonly waiting?: unknown;
  readonly command?: unknown;
  readonly always?: unknown;
  readonly background?: unknown;
  readonly parts?: unknown;
  readonly said?: unknown;
  readonly question?: unknown;
  readonly reading?: unknown;
  readonly output?: unknown;
  readonly lines?: unknown;
  readonly tail?: unknown;
  readonly written?: unknown;
}): boolean {
  const words = (value: unknown): boolean => value === undefined || typeof value === 'string';
  if (typeof data.id !== 'number' || !isCount(data.call) || typeof data.name !== 'string') {
    return false;
  }
  if (data.step === 'start') {
    return words(data.target);
  }
  if (data.step === 'change') {
    return (
      typeof data.waiting === 'boolean' &&
      words(data.said) &&
      (data.reading === undefined || data.reading === true) &&
      isChange(data.change)
    );
  }
  if (data.step === 'writing') {
    return (
      words(data.target) &&
      (data.lines === undefined || isCount(data.lines)) &&
      words(data.tail) &&
      (data.written === undefined || data.written === true)
    );
  }
  if (data.step === 'soon') {
    return true;
  }
  if (data.step === 'output') {
    return typeof data.output === 'string';
  }
  if (data.step === 'command') {
    return (
      typeof data.waiting === 'boolean' &&
      typeof data.always === 'boolean' &&
      (data.background === undefined || data.background === true) &&
      typeof data.command === 'string' &&
      words(data.said) &&
      words(data.question) &&
      (data.reading === undefined || data.reading === true) &&
      (data.parts === undefined ||
        (Array.isArray(data.parts) && data.parts.every((part) => typeof part === 'string')))
    );
  }
  return (
    data.step === 'end' &&
    TOOL_STATES.includes(data.state) &&
    words(data.summary) &&
    words(data.output)
  );
}

/**
 * The tool request a reply asks the person about now, for its command or its
 * change, if it asks about one: the oldest that waits. The next message they
 * send is their answer to it.
 */
export function askedAbout(parts: readonly ReplyPart[]): number | undefined {
  const asked = parts.find(
    (part) =>
      part.kind === 'tool' &&
      part.state === undefined &&
      (part.command?.waiting === true || part.change?.waiting === true),
  );
  return asked?.kind === 'tool' ? asked.call : undefined;
}

/** What has to be given before a message can be sent: a first key, one of the keys there are, or a model. */
export type Missing = 'key' | 'keys' | 'model';

/** The words of the button that opens what is missing before a message can be sent. */
export const MISSING_WORDS: Record<Missing, string> = {
  key: 'Add API key',
  keys: 'Choose a key',
  model: 'Choose a model',
};

export function missingOf({ access, keys }: ChatState): Missing | undefined {
  if (access === null) {
    return undefined;
  }
  if (access.hasKey) {
    return access.modelNeeded === true ? 'model' : undefined;
  }
  // The model that is picked decides which of the saved keys is used.
  if (keys?.items.some((item) => item.waiting === undefined && item.hidden !== true) === true) {
    return 'model';
  }
  const offers =
    keys !== null &&
    keys.items.length +
      keys.old.length +
      (keys.found ?? []).filter((one) => one.problem === undefined).length +
      (keys.local ?? []).filter((one) => one.needsKey !== true).length >
      0;
  return offers ? 'keys' : 'key';
}

/** The message a reply answers, as an entry of the chat. */
function messageOf({ text, images, at }: Pending): ChatEntry {
  return { kind: 'user', ...said(text, images), ...(at === undefined ? {} : { at }) };
}

/** What the composer holds, as its part of the state. */
function inBox({ text, images }: Said): Pick<ChatState, 'draft' | 'draftImages'> {
  return { draft: text, draftImages: images ?? [] };
}

/** Whether a value from the extension is a list of messages that come back. */
function isReturned(value: unknown): value is readonly ReturnedText[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => {
      const { key, text, images } = (item ?? {}) as Record<string, unknown>;
      return (
        isCount(key) && typeof text === 'string' && (images === undefined || isImageRefs(images))
      );
    })
  );
}

function filterItems(items: readonly ChatListItem[], query: string): readonly ChatListItem[] {
  const wanted = query.trim().toLowerCase();
  return items.filter((item) => item.title.toLowerCase().includes(wanted));
}

/**
 * The logic of the chat page, without any drawing: it receives the
 * extension's messages, keeps what the page shows, and sends the page's
 * messages. The React view only draws its state and calls its actions.
 *
 * The extension keeps every chat. The page shows the one it is told to show
 * and reports what is unsent in that chat as it changes. Every message sent
 * names the chat it was typed in. Each switch is confirmed with what is finally
 * unsent in the chat the page leaves, and with the numbers of the messages
 * that are in it because they were taken back.
 *
 * An image is sent to the extension once, when it is added. From then on it is
 * only named.
 */
export class ChatStore {
  #state: ChatState = INITIAL;
  /** The messages that came back into the draft, at its start, in the order they were written. */
  #cameBack: readonly ReturnedText[] = [];
  /** The question the draft was written under, as its reply and tool request. */
  #writtenFor: string | undefined;
  readonly #post: (message: PageMessage) => void;
  readonly #listeners = new Set<() => void>();
  #nextId = 1;
  /** Numbers of messages put back into the composer since the last report. */
  #returned: number[] = [];
  /** Messages sent while a reply is written that the extension has not told of yet. */
  #own: readonly SentNote[] = [];
  readonly #copies = new Map<number, (ok: boolean) => void>();
  #nextSave = 1;
  readonly #saves = new Map<number, (end: SaveEnd) => void>();
  #nextCopy = 1;

  /** The images being read, one after another in the order they were added. */
  #reading: Promise<void> = Promise.resolve();
  /** How many are not read yet for the composer as it is. Another one after each switch. */
  #unread = { count: 0, send: false };
  readonly images = new ChatImages((image) => {
    this.#post({ type: 'imageWanted', chat: this.#state.chatKey, image });
  });

  readonly #clock: () => number;

  constructor(post: (message: PageMessage) => void, clock: () => number = () => performance.now()) {
    this.#post = post;
    this.#clock = clock;
  }

  getState = (): ChatState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #set(change: Partial<ChatState>): void {
    // Why a message was not sent goes with that message, and with the reply it was for.
    const over = change.draft === '' || change.pending === null;
    this.#state = { ...this.#state, ...(over ? { notSent: null } : {}), ...change };
    if (change.draft === '') {
      this.#cameBack = [];
    }
    for (const listener of this.#listeners) {
      listener();
    }
  }

  /** Handles a message from the extension. Anything malformed is ignored. */
  receive(message: unknown): void {
    if (typeof message !== 'object' || message === null) {
      return;
    }
    const data = message as PanelMessage;
    switch (data.type) {
      case 'show':
        this.#show(data);
        return;
      case 'history':
        this.#openHistory(data.items, data.more);
        return;
      case 'olderChats':
        this.#addOlderChats(data.items, data.more);
        return;
      case 'chatState':
        this.#noteChatState(data.key, data.state);
        return;
      case 'changes':
        if (data.chat === this.#state.chatKey && isChangesNote(data.changes)) {
          const { changes } = data;
          this.#set({
            entries: this.#state.entries.map((entry) =>
              entry.kind === 'reply' &&
              entry.changes?.key !== undefined &&
              entry.changes.key === changes.key
                ? { ...entry, changes }
                : entry,
            ),
          });
        }
        return;
      case 'changeLines': {
        const at = linesKey(data.key, data.file);
        // Only what was asked for since this chat is shown.
        if (
          data.chat === this.#state.chatKey &&
          at in this.#state.changedLines &&
          isChangedLines(data.lines)
        ) {
          this.#set({ changedLines: { ...this.#state.changedLines, [at]: data.lines } });
        }
        return;
      }
      case 'inTab':
        this.#set({ inTab: true });
        return;
      case 'focus':
        if (this.#state.history === null) {
          this.#set({ focusComposer: this.#state.focusComposer + 1 });
        } else {
          this.closeHistory();
        }
        return;
      case 'unanswered':
        // The command no longer waited: what was written is not lost.
        if (typeof data.text === 'string') {
          this.#writtenFor = undefined;
          this.#set({
            ...inBox(joinDraft(said(data.text, data.images), this.#inBox())),
            focusComposer: this.#state.focusComposer + 1,
          });
          this.#reportDraft();
        }
        return;
      case 'image':
        this.images.hold(data.image, data.data ?? null);
        return;
      case 'waiting':
        if (data.chat === this.#state.chatKey && isWaitingNote(data.waiting)) {
          const { read } = data;
          const { pending } = this.#state;
          const parts =
            pending !== null && read?.id === pending.id && Array.isArray(read.parts)
              ? read.parts.filter(isSentPart).reduce(withSent, pending.parts)
              : undefined;
          const before = this.#state.waiting.length;
          const waiting = this.#waitingOf(data.waiting);
          this.#set({
            waiting,
            // There may be room again.
            ...(waiting.length < before ? { notSent: null } : {}),
            ...(pending === null || parts === undefined ? {} : { pending: { ...pending, parts } }),
          });
        }
        return;
      case 'began':
        if (data.chat === this.#state.chatKey && isWaitingNote(data.waiting)) {
          this.#began(data);
        }
        return;
      case 'back':
        // Of another chat, the extension keeps it until that chat is shown.
        if (
          data.chat === this.#state.chatKey &&
          isWaitingNote(data.waiting) &&
          isReturned(data.items)
        ) {
          this.#takeIn(data);
        }
        return;
      case 'submit':
        if (!this.#submit({ text: data.text }, data.token, false)) {
          this.#post({ type: 'rejected', token: data.token });
        }
        return;
      case 'thinking':
        if (isThinkingStep(data)) {
          this.#think(data);
        }
        return;
      case 'tool':
        if (isToolStep(data)) {
          this.#useTool(data);
        }
        return;
      case 'mode':
        if (CHANGE_MODES.includes(data.mode)) {
          this.#set({ mode: data.mode });
        }
        return;
      case 'textSize':
        if (Number.isFinite(data.px)) {
          this.#set({ textSize: data.px });
        }
        return;
      case 'access':
        if (typeof data.access.provider === 'string' && typeof data.access.hasKey === 'boolean') {
          const { model, id, level, levels }: Record<string, unknown> = { ...data.access };
          this.#set({
            access: {
              provider: data.access.provider,
              hasKey: data.access.hasKey,
              ...(typeof model === 'string' && model !== '' ? { model } : {}),
              ...(data.access.modelNeeded === true ? { modelNeeded: true as const } : {}),
              ...(typeof id === 'string' && id !== '' ? { id } : {}),
              ...(isLevel(level) ? { level } : {}),
              ...(isLevels(levels) ? { levels } : {}),
            },
          });
        }
        return;
      case 'keys':
        if (isKeysNote(data.keys)) {
          this.#set({ keys: data.keys, keysFailed: false });
        } else {
          this.#set({ keysFailed: true });
        }
        // Asked for by the person, so it opens in any case, and says so when no key can be listed.
        if (data.open === true) {
          this.openKeys();
        }
        return;
      case 'keysUnknown':
        this.#set({ keysFailed: data.failed === true });
        if (data.open === true) {
          this.openKeys();
        }
        return;
      case 'models':
        // The note that the list is asked for opens it, also when a command
        // asked. What came of the asking counts only while the list is
        // open: a note that was on its way when the person left is dropped.
        // A list that is shown stays until the new one is there.
        if (
          isModelsNote(data.models) &&
          (data.models.state === 'loading'
            ? this.#state.models?.state !== 'ready'
            : this.#state.models !== null)
        ) {
          this.#set({ models: data.models, keysOpen: false, keyForm: false });
        }
        return;
      case 'modelsClosed':
        // The list is in another page now, which nothing is said back about.
        this.#set({ models: null });
        return;
      case 'drawings':
        void this.#checkDrawings(data);
        return;
      case 'redrawn':
        this.#redraw(data);
        return;
      case 'text':
      case 'end':
      case 'error':
        this.#answer(data);
        return;
      case 'pictureSaved':
        this.#saves.get(data.id)?.(data.end);
        this.#saves.delete(data.id);
        return;
      case 'pictureAsked':
        chosenInMenu(data.picture, data.act);
        return;
      case 'copied': {
        const resolve = this.#copies.get(data.id);
        this.#copies.delete(data.id);
        resolve?.(data.ok);
        return;
      }
    }
  }

  // ---------------------------------------------------------------- the chat

  setDraft(text: string): void {
    // What is written while a question waits is written as its answer.
    const { pending } = this.#state;
    const call = pending === null ? undefined : askedAbout(pending.parts);
    this.#writtenFor =
      pending === null || call === undefined ? undefined : `${String(pending.id)}:${String(call)}`;
    // They go on writing: a Send from before is not meant for what comes now.
    this.#unread.send = false;
    this.#set({ draft: text, notSent: null, notAdded: null });
    this.#reportDraft();
  }

  /** What stands in the composer. */
  #inBox(): Said {
    return said(this.#state.draft, this.#state.draftImages);
  }

  /**
   * The person pasted, dropped or picked these files. Each that is an image
   * goes to the end of those in the composer, once it is read.
   */
  addImages(files: readonly File[]): void {
    const unread = this.#unread;
    unread.count += files.length;
    this.#set({ notAdded: null });
    for (const file of files) {
      this.#reading = this.#reading.then(async () => {
        const why = await this.#addImage(file, unread);
        unread.count -= 1;
        if (unread !== this.#unread) {
          return;
        }
        if (why !== undefined) {
          // The person reads that first.
          unread.send = false;
          this.#set({ notAdded: why });
        } else if (unread.count === 0 && unread.send) {
          this.send();
        }
      });
    }
  }

  /** Adds one image. Gives why it was not added, when it was not. */
  async #addImage(file: File, unread: object): Promise<string | undefined> {
    try {
      const { image, data } = await takeImage(file);
      const draftImages = [...this.#state.draftImages, image];
      const tooMany = whyTooMany(draftImages);
      if (unread !== this.#unread || tooMany !== undefined) {
        return tooMany;
      }
      this.#post({ type: 'image', data });
      this.images.hold(image.id, data);
      this.#set({ draftImages, notSent: null });
      this.#reportDraft();
      return undefined;
    } catch (error) {
      return error instanceof NotTaken ? error.message : 'This image could not be read.';
    }
  }

  /** The person took an image out of the composer again. */
  removeImage(at: number): void {
    this.#set({
      draftImages: this.#state.draftImages.filter((_, index) => index !== at),
      notSent: null,
      notAdded: null,
      focusComposer: this.#state.focusComposer + 1,
    });
    this.#reportDraft();
  }

  /**
   * The person pressed Send. While the reply asks about something, what
   * they wrote is their answer to it: the extension and the engine decide
   * whether it is a yes. While a reply is written and asks nothing, it is
   * one more message for it. Returns false when nothing could be sent.
   *
   * An answer is words: images in the composer stay for the next message.
   */
  send(): boolean {
    const { pending, chatKey, draft } = this.#state;
    const call = pending === null ? undefined : askedAbout(pending.parts);
    if (this.#unread.count > 0 && call === undefined) {
      // Sent with the image that is still being read.
      this.#unread.send = true;
      return false;
    }
    this.#unread.send = false;
    if (pending === null || call === undefined) {
      // Without a key or a model the message could only fail. It stays in the
      // box while the person gives what is missing.
      if (pending === null && !isNothing(this.#inBox()) && missingOf(this.#state) !== undefined) {
        this.openMissing();
        return false;
      }
      return pending === null
        ? this.#submit(this.#inBox(), undefined, true)
        : this.#add(this.#inBox());
    }
    const text = draft.trim();
    if (chatKey === null || text === '') {
      return false;
    }
    // A draft from before the question was shown is no answer to it: the
    // person has not read what it asks yet. It stays until they change it.
    if (this.#writtenFor !== `${String(pending.id)}:${String(call)}`) {
      this.#set(
        this.#told('This was written before the question. Change it to send it as your answer.'),
      );
      return false;
    }
    this.#writtenFor = undefined;
    this.#set({ draft: '' });
    this.#post({ type: 'answer', id: pending.id, chat: chatKey, call, text });
    this.#reportDraft();
    return true;
  }

  /**
   * The person asked for a message that waits: to change it, which brings it
   * back into the composer, or to be rid of it. The model can have read it
   * the moment before: the extension then says so, and it stays.
   */
  takeBack(key: number, edit: boolean): void {
    this.#post({ type: 'takeBack', chat: this.#state.chatKey, key, edit });
    // What was pressed can go away, and the cursor is wanted in the text.
    this.#set({ focusComposer: this.#state.focusComposer + 1 });
  }

  /** The page took away what had the cursor: it goes to the message box. */
  toComposer(): void {
    this.#set({ focusComposer: this.#state.focusComposer + 1 });
  }

  /** The person asked, from the empty composer, for the message sent last of those that wait. Gives whether there is one. */
  takeLast(): boolean {
    // The last one sent, also where one kept for later stands below it.
    const last = Math.max(...this.#state.waiting.map(({ key }) => key));
    if (
      this.#state.waiting.length === 0 ||
      this.#state.draft !== '' ||
      this.#state.draftImages.length > 0
    ) {
      return false;
    }
    this.takeBack(last, true);
    return true;
  }

  /** The person pressed Stop. It stops the reply of the chat shown. */
  stop(): void {
    const { chatKey } = this.#state;
    if (chatKey !== null) {
      this.#post({ type: 'cancel', chat: chatKey });
    }
  }

  /** The person stopped a chat from its row in the list. */
  stopChat(key: number): void {
    this.#post({ type: 'stopChat', key });
  }

  /** The person asked for their saved keys. The list opens above the message box. */
  openKeys(): void {
    this.closeModels();
    // The list is above the message box, which the chat list hides.
    this.closeHistory();
    this.#set({ keysOpen: true, keyForm: false });
    // So that what is found on this computer is looked for again.
    this.#post({ type: 'keysOpened' });
  }

  /** The person left the list of saved keys, or the form for a new one. */
  closeKeys(): void {
    if (this.#state.keysOpen) {
      this.#set({ keysOpen: false, keyForm: false });
    }
  }

  /** The person asked to add a key. The form stands where the list of keys does. */
  addKey(): void {
    this.closeModels();
    this.closeHistory();
    this.#set({ keysOpen: true, keyForm: true });
  }

  /** Opens the place where what is missing before a message can be sent is given. */
  openMissing(): void {
    const missing = missingOf(this.#state);
    if (missing === 'key') {
      this.addKey();
    } else if (missing === 'keys') {
      this.openKeys();
    } else if (missing === 'model') {
      this.closeKeys();
      this.openModels();
    }
  }

  /** The person left the form for a new key, back to the list of keys. */
  leaveKeyForm(): void {
    if (this.#state.keyForm) {
      this.#set({ keyForm: false });
    }
  }

  /**
   * The person saved the key they typed. It is passed on once and kept
   * nowhere in this page. A place is said only for a key that is not
   * recognised, and an address only for a server.
   */
  saveKey(key: string, place?: KeyPlace, address?: string, name?: string): void {
    this.closeKeys();
    this.#post({
      type: 'saveKey',
      key,
      ...(place === undefined ? {} : { place }),
      ...(address === undefined ? {} : { address }),
      ...(name === undefined ? {} : { name }),
    });
  }

  /** The person gave a saved key another name. The list stays, and shows it once it is kept. */
  renameKey(id: string, name: string): void {
    this.#post({ type: 'renameKey', id, name });
  }

  /** The person asked to remove a saved key. The editor asks once more before it does. */
  removeKey(id: string): void {
    this.closeKeys();
    this.#post({ type: 'removeKey', id });
  }

  /** The person said where a key of an earlier version belongs. */
  keepOldKey(provider: KeyProvider, place: OldKeyPlace, address?: string): void {
    this.closeKeys();
    this.#post({
      type: 'keepOldKey',
      provider,
      place,
      ...(address === undefined ? {} : { address }),
    });
  }

  removeOldKey(provider: KeyProvider): void {
    this.closeKeys();
    this.#post({ type: 'removeOldKey', provider });
  }

  /** The person asked to use a model server found on this computer. */
  useLocal(port: number): void {
    this.closeKeys();
    this.#post({ type: 'useLocal', port });
  }

  /** The person asked to use a key found in the environment. */
  useFoundKey(variable: string): void {
    this.closeKeys();
    this.#post({ type: 'useFoundKey', variable });
  }

  /** The person asked to choose the model. The list opens at once and says that it is asked for. */
  openModels(): void {
    this.#set({ models: { state: 'loading' } });
    this.#post({ type: 'models' });
  }

  /** The person left the list of models. The extension stops asking for it. */
  closeModels(): void {
    if (this.#state.models !== null) {
      this.#set({ models: null });
      this.#post({ type: 'modelsClosed' });
    }
  }

  /**
   * The person picked a model of the list with its level, or typed its name.
   * The extension keeps it. The list closes unless it is to stay.
   */
  pickModel(id: string, choice: PickedModel = {}): void {
    if (this.#state.models !== null) {
      if (choice.stay !== true) {
        this.#set({ models: null });
      }
      this.#post({ type: 'pickModel', id, ...choice });
    }
  }

  /** The person took the models of a saved key into the list of models, or left them out. */
  showKey(id: string, shown: boolean): void {
    this.#post({ type: 'showKey', id, shown });
  }

  /** The person chose how changes to files are made. The extension says back what holds. */
  setMode(mode: ChangeMode): void {
    this.#post({ type: 'mode', mode });
  }

  /**
   * Copies text through the extension, which owns the clipboard. Resolves
   * with whether the text reached the clipboard.
   */
  copy(text: string): Promise<boolean> {
    const id = this.#nextCopy;
    this.#nextCopy += 1;
    return new Promise((resolve) => {
      this.#copies.set(id, resolve);
      this.#post({ type: 'copy', id, text });
    });
  }

  /** What the page can do with its pictures. The extension owns the files and the tabs. */
  readonly pictures: PictureWays = {
    save: (file) => {
      const id = this.#nextSave;
      this.#nextSave += 1;
      return new Promise((resolve) => {
        this.#saves.set(id, resolve);
        this.#post({ type: 'savePicture', id, ...file });
      });
    },
    open: (picture) => {
      this.#post({ type: 'openPicture', ...picture });
    },
  };

  /** The view tells the extension what it displayed for a request that ended. */
  reportShown(id: number, text: string): void {
    if (this.#settleOutcome(id)) {
      this.#post({ type: 'shown', id, text });
    }
  }

  /** The view could not draw the outcome of a request. */
  reportNotShown(id: number): void {
    if (this.#settleOutcome(id)) {
      this.#post({ type: 'notShown', id });
    }
  }

  /** Removes an outcome from those awaiting a report. Returns false if it was not there. */
  #settleOutcome(id: number): boolean {
    const toReport = this.#state.toReport.filter((outcome) => outcome.id !== id);
    if (toReport.length === this.#state.toReport.length) {
      return false;
    }
    this.#set({ toReport });
    return true;
  }

  /** Settles every outcome still awaiting a report as not displayed. */
  #abandonOutcomes(): void {
    for (const { id } of this.#state.toReport) {
      this.reportNotShown(id);
    }
  }

  /**
   * Adds an outcome for the view to report. With the chat list in its place,
   * no view can draw it, so it is settled as not displayed at once.
   */
  #expectOutcome(id: number, index: number): readonly Outcome[] {
    if (this.#state.history !== null) {
      this.#post({ type: 'notShown', id });
      return this.#state.toReport;
    }
    return [...this.#state.toReport, { id, index }];
  }

  /** Asks the extension to open the rules file of a folder of the rules line, by its place in the line. */
  openRules(index: number): void {
    this.#post({ type: 'openRules', index });
  }

  /** Asks the extension to open a file named in the chat, at a line when one is given. The extension checks the path. */
  openFile(path: string, line?: number): void {
    this.#post({ type: 'openFile', path, ...(line === undefined ? {} : { line }) });
  }

  /**
   * Asks for the lines a reply changed in one file, by the key of its note
   * and the file's place in the list. They arrive in `changedLines`. Lines
   * that are there, or are asked for already, are not asked for again.
   */
  askLines(key: number, file: number): void {
    const at = linesKey(key, file);
    const known = this.#state.changedLines[at];
    if (known !== undefined && (known === null || !('why' in known))) {
      return;
    }
    this.#set({ changedLines: { ...this.#state.changedLines, [at]: null } });
    this.#post({ type: 'changeLines', chat: this.#state.chatKey, key, file });
  }

  /** Asks the extension to show what a reply changed in the editor: one file, or all when none is named. */
  openChange(key: number, file?: number): void {
    this.#post({
      type: 'openChange',
      chat: this.#state.chatKey,
      key,
      ...(file === undefined ? {} : { file }),
    });
  }

  /** Asks the extension to open a link. The extension checks it again. */
  openLink(url: string): void {
    this.#post({ type: 'openLink', url });
  }

  #reportDraft(): void {
    if (this.#state.chatKey !== null) {
      this.#post({
        type: 'draft',
        chat: this.#state.chatKey,
        ...this.#inBox(),
        returned: this.#returned,
      });
      this.#returned = [];
    }
  }

  #submit({ text, images }: Said, token: number | undefined, fromComposer: boolean): boolean {
    const message = said(text.trim(), images);
    const { pending, chatKey } = this.#state;
    if (pending !== null || chatKey === null || isNothing(message)) {
      return false;
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const left = fromComposer ? { text: '' } : this.#inBox();
    this.#set({
      pending: {
        id,
        ...message,
        reply: '',
        token,
        startedAt: this.#clock(),
        at: Date.now(),
        thinking: [],
        parts: [],
      },
      ...inBox(left),
    });
    // A message typed into the composer empties it, and the send says so.
    this.#post({
      type: 'send',
      id,
      chat: chatKey,
      ...message,
      draft: left.text,
      ...(left.images === undefined ? {} : { draftImages: left.images }),
      token,
    });
    return true;
  }

  /** One more message for the reply that is being written. It is shown at once as one that waits. */
  #add({ text, images }: Said): boolean {
    const message = said(text.trim(), images);
    const { chatKey } = this.#state;
    if (chatKey === null || isNothing(message)) {
      return false;
    }
    const why = whyNotSent(message, this.#state.waiting);
    if (why !== undefined) {
      this.#set(this.#told(why));
      return false;
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const note: SentNote = { key: id, ...message, state: 'unread' };
    this.#own = [...this.#own, note];
    this.#set({
      waiting: [...this.#state.waiting, note],
      sends: this.#state.sends + 1,
      ...inBox({ text: '' }),
    });
    this.#post({ type: 'send', id, chat: chatKey, ...message, draft: '', adds: true });
    return true;
  }

  /** What waits, as the extension tells it, and after it what it has not heard of yet. */
  #waitingOf({ items, taken }: WaitingNote): readonly SentNote[] {
    this.#own = this.#own.filter(({ key }) => key > taken);
    return [...items, ...this.#own];
  }

  /** The extension began a reply with a message that had waited. */
  #began(data: Extract<PanelMessage, { type: 'began' }>): void {
    const { pending } = this.#state;
    if (pending?.id === data.id) {
      // The page has shown it since it sent it.
      this.#set({ waiting: this.#waitingOf(data.waiting) });
      return;
    }
    if (pending?.token !== undefined) {
      this.#withdrawPending();
    } else if (pending !== null) {
      // Sent from here in the same moment: it is then one for this reply.
      this.#own = [
        ...this.#own,
        { key: pending.id, ...said(pending.text, pending.images), state: 'unread' },
      ];
    }
    this.#set({
      waiting: this.#waitingOf(data.waiting),
      notSent: null,
      pending: {
        id: data.id,
        ...said(data.text, data.images),
        reply: '',
        startedAt: this.#clock(),
        at: data.at,
        thinking: [],
        parts: [],
      },
    });
  }

  /** Messages the person had sent come back into the composer. */
  #takeIn({ id, items, waiting, why, asked }: Extract<PanelMessage, { type: 'back' }>): void {
    this.#returned.push(id);
    // Whatever was asked since, they were not written as its answer.
    this.#writtenFor = undefined;
    this.#set({
      waiting: this.#waitingOf(waiting),
      notSent: null,
      ...inBox(this.#withReturned(items)),
      ...(why === undefined ? {} : this.#told(why)),
      ...(why === undefined && asked !== true
        ? {}
        : { focusComposer: this.#state.focusComposer + 1 }),
    });
    this.#reportDraft();
  }

  /** Why a message was not sent, at the end of the chat: below the reply while one is written. */
  #told(why: string): Partial<ChatState> {
    return this.#state.pending === null
      ? { entries: [...this.#state.entries, { kind: 'error', text: why }] }
      : { notSent: why, sends: this.#state.sends + 1 };
  }

  /**
   * The draft with messages that come back into it. They stand before what
   * is typed, and in the order they were written, also with those that came
   * back before. Where the person changed one of those already, a later
   * message goes after all of it.
   */
  #withReturned(items: readonly ReturnedText[]): Said {
    const draft = this.#inBox();
    const before = this.#cameBack;
    const head = allOf(before).text;
    this.#cameBack = [...before, ...items].toSorted((one, other) => one.key - other.key);
    const last = Math.max(...before.map(({ key }) => key));
    const after = before.length > 0 && items.every(({ key }) => key > last);
    const all = after ? allOf([draft, ...items]) : joinDraft(allOf(items), draft);
    return before.length > 0 && (draft.text === head || draft.text.startsWith(`${head}\n`))
      ? said(
          joinDraft(
            { text: allOf(this.#cameBack).text },
            { text: draft.text.slice(head.length + 1) },
          ).text,
          all.images,
        )
      : all;
  }

  /** A step of the model's thinking. Each block starts once and ends once; the rest is ignored. */
  #think(data: Extract<PanelMessage, { type: 'thinking' }>): void {
    const { pending } = this.#state;
    if (pending?.id !== data.id) {
      return;
    }
    const known = pending.thinking.find((block) => block.block === data.block);
    let thinking: readonly PendingThinking[];
    if (data.step === 'start') {
      if (known !== undefined) {
        return;
      }
      thinking = [
        ...pending.thinking,
        {
          block: data.block,
          summary: '',
          ...(data.afterCall === undefined ? {} : { afterCall: data.afterCall }),
        },
      ];
    } else if (known === undefined || known.elapsedMs !== undefined) {
      return;
    } else {
      const next: PendingThinking =
        data.step === 'text'
          ? { ...known, summary: known.summary + data.text }
          : { ...known, elapsedMs: data.elapsedMs };
      thinking = pending.thinking.map((block) => (block === known ? next : block));
    }
    this.#set({ pending: { ...pending, thinking } });
  }

  /** A step of a tool the model asked for. It takes its place after what was written so far. */
  #useTool(data: Extract<PanelMessage, { type: 'tool' }>): void {
    const { pending } = this.#state;
    if (pending?.id !== data.id) {
      return;
    }
    this.#set({ pending: { ...pending, parts: withTool(pending.parts, data) } });
  }

  /** Says which drawings of a reply could not be drawn. */
  async #checkDrawings({ ask, drawings }: Extract<PanelMessage, { type: 'drawings' }>) {
    const problems = await problemsOf(drawings).catch(() => []);
    this.#post({ type: 'drawn', ask, problems });
  }

  /** The model corrected a drawing: the reply is shown with it in its place. */
  #redraw({ id, parts }: Extract<PanelMessage, { type: 'redrawn' }>): void {
    const { pending } = this.#state;
    if (pending?.id === id) {
      this.#set({ pending: { ...pending, parts, reply: textOf(parts) } });
    }
  }

  #answer(data: Extract<PanelMessage, { type: 'text' | 'end' | 'error' }>): void {
    const { pending } = this.#state;
    if (pending?.id !== data.id) {
      // Sent as another reply began here, and refused after that one had ended.
      const own = this.#own.filter(({ key }) => key === data.id);
      if (data.type === 'error' && data.withdraw === true && own.length > 0) {
        this.#own = this.#own.filter(({ key }) => key !== data.id);
        this.#returned.push(data.id);
        this.#writtenFor = undefined;
        this.#set({
          waiting: this.#state.waiting.filter(({ key }) => key !== data.id),
          ...inBox(this.#withReturned(own)),
          ...this.#told(data.message),
          focusComposer: this.#state.focusComposer + 1,
        });
        this.#reportDraft();
      }
      return;
    }
    if (data.type === 'text') {
      const parts = withText(pending.parts, data.text);
      this.#set({ pending: { ...pending, parts, reply: textOf(parts) } });
      return;
    }
    // The extension's own record of the reply in order, when tools were asked for.
    const steps: { parts?: readonly ReplyPart[] } =
      data.parts === undefined ? {} : { parts: data.parts };
    // With them, the text is theirs too: a step that never arrived here
    // must not leave the text and the parts of one reply apart.
    // Without them no tool was used: a request that was only ever written is not kept.
    const text =
      data.parts === undefined ? textOf(withoutDrafts(pending.parts)) : textOf(data.parts);
    const changed: { changes?: ChangesNote } = isChangesNote(data.changes)
      ? { changes: data.changes }
      : {};
    // The extension's own record of the thinking, with every block ended.
    const thought: { thinking?: readonly ThinkingNote[] } =
      data.thinking === undefined ? {} : { thinking: data.thinking };
    if (data.type === 'end') {
      const entries: ChatEntry[] = [
        ...this.#state.entries,
        messageOf(pending),
        {
          kind: 'reply',
          text,
          stopReason: data.stopReason,
          ...(data.elapsedMs === undefined ? {} : { elapsedMs: data.elapsedMs }),
          ...thought,
          ...steps,
          ...changed,
        },
      ];
      const reply = entries.length - 1;
      if (data.notice !== undefined) {
        entries.push({ kind: 'notice', text: data.notice });
      }
      this.#set({
        pending: null,
        entries,
        context: data.context ?? null,
        notSaved: data.notSaved ?? null,
        rules: data.rules ?? null,
        replyEnded: this.#state.replyEnded + 1,
        toReport: this.#expectOutcome(data.id, reply),
      });
      return;
    }
    // A failure says where the context stands only when it changed that.
    const context = data.context ?? this.#state.context;
    if (data.withdraw === true) {
      // Nothing came of the message. It goes back into the composer, and the reason is shown.
      this.#returned.push(pending.id);
      const tried = data.elapsedMs === undefined ? {} : { elapsedMs: data.elapsedMs };
      const entries: ChatEntry[] = [
        ...this.#state.entries,
        { kind: 'error', text: data.message, ...tried },
      ];
      this.#set({
        pending: null,
        context,
        ...inBox(joinDraft(pending, this.#inBox())),
        entries,
        ...(data.notSaved === undefined ? {} : { notSaved: data.notSaved }),
        ...(data.rules === undefined ? {} : { rules: data.rules }),
        // While it was tried the person can have gone somewhere else in the page.
        ...(data.elapsedMs === undefined
          ? { focusComposer: this.#state.focusComposer + 1 }
          : { replyEnded: this.#state.replyEnded + 1 }),
        toReport: this.#expectOutcome(data.id, entries.length - 1),
      });
      this.#reportDraft();
      return;
    }
    const entries: ChatEntry[] = [...this.#state.entries, messageOf(pending)];
    if (text !== '' || data.thinking !== undefined || data.parts !== undefined) {
      entries.push({ kind: 'reply', text, ...thought, ...steps, ...changed });
    }
    entries.push({
      kind: 'error',
      text: data.message,
      ...(data.elapsedMs === undefined ? {} : { elapsedMs: data.elapsedMs }),
    });
    this.#set({
      pending: null,
      context,
      notSaved: data.notSaved ?? null,
      rules: data.rules ?? null,
      entries,
      replyEnded: this.#state.replyEnded + 1,
      toReport: this.#expectOutcome(data.id, entries.length - 1),
    });
  }

  /**
   * The extension switches only once its last reply has ended, so a request
   * still waiting here was sent after the switch began and will be refused.
   * Its message is taken back into the composer, so nothing typed is lost.
   */
  #withdrawPending(): void {
    const { pending } = this.#state;
    if (pending === null) {
      return;
    }
    this.#returned.push(pending.id);
    this.#set({ pending: null, ...inBox(joinDraft(pending, this.#inBox())) });
    if (pending.token !== undefined) {
      this.#post({ type: 'rejected', token: pending.token });
    }
  }

  #show(data: Extract<PanelMessage, { type: 'show' }>): void {
    // The view is about to draw another chat, so an outcome it has not reported
    // yet will never be drawn. It is settled as not displayed, never as text.
    this.#abandonOutcomes();
    // A switch always ends on the chat itself.
    this.#set({ history: null });
    if (this.#state.pending !== null && this.#state.pending.id === data.leftRunning) {
      // The reply goes on in the chat the page leaves, and is shown again with it.
      this.#set({ pending: null });
    } else {
      this.#withdrawPending();
    }
    const { chatKey } = this.#state;
    const { text: draft, ...images } = this.#inBox();
    // What is unsent in the chat this page leaves.
    const left =
      chatKey === null ? null : { key: chatKey, draft, ...images, returned: this.#returned };
    // The box can be used before the page is told its first chat, and what is in it has no chat yet.
    const early: Said = chatKey === null ? this.#inBox() : { text: '' };
    if (!data.carry && chatKey !== null) {
      // An image still being read was added to the chat that is left.
      this.#unread = { count: 0, send: false };
    }
    this.#unread.send = false;
    this.#returned = [];
    // What was sent there just before has reached the extension by now, which keeps it with that chat.
    this.#own = [];
    this.#cameBack = [];
    this.#writtenFor = undefined;
    const waiting = isWaitingNote(data.waiting) ? data.waiting : { items: [], taken: 0 };
    // The page's next message takes a number of its own.
    this.#nextId = Math.max(this.#nextId, waiting.taken + 1);
    this.#post({ type: 'switched', seq: data.seq, left });
    const box = data.carry ? this.#inBox() : joinDraft(said(data.draft, data.draftImages), early);
    this.images.keepOnly(new Set((box.images ?? []).map(({ id }) => id)));
    this.#set({
      chatKey: data.key,
      entries: data.entries,
      ...inBox(box),
      notAdded: null,
      context: data.context ?? null,
      notSaved: data.notSaved ?? null,
      rules: data.rules ?? null,
      pending: this.#runningOf(data.running),
      waiting: this.#waitingOf(waiting),
      changedLines: {},
      // The window loads the page by itself when it starts: the person can be in a file by then.
      ...(chatKey === null ? {} : { focusComposer: this.#state.focusComposer + 1 }),
    });
    if (!isNothing(early)) {
      this.#reportDraft();
    }
  }

  /** A reply the chat shown is writing, as far as it has come, to go on showing. */
  #runningOf(running: RunningNote | undefined): Pending | null {
    if (
      running === undefined ||
      !isCount(running.id) ||
      typeof running.text !== 'string' ||
      !Array.isArray(running.parts) ||
      !Array.isArray(running.thinking) ||
      !isCount(running.elapsedMs)
    ) {
      return null;
    }
    if (running.id < OWN_NUMBERS) {
      this.#nextId = Math.max(this.#nextId, running.id + 1);
    }
    return {
      id: running.id,
      ...said(running.text, running.images),
      reply: textOf(running.parts),
      startedAt: this.#clock() - running.elapsedMs,
      at: Date.now() - running.elapsedMs,
      thinking: running.thinking,
      parts: running.parts,
    };
  }

  /** What a chat of the list is doing now. */
  #noteChatState(key: number, state: unknown): void {
    const { history } = this.#state;
    if (history === null) {
      return;
    }
    const known = CHAT_ACTIVITIES.find((one) => one === state);
    const update = (items: readonly ChatListItem[]): readonly ChatListItem[] =>
      items.map((item) => {
        if (item.key !== key) {
          return item;
        }
        const idle: ChatListItem = {
          key: item.key,
          title: item.title,
          description: item.description,
          ...(item.deletable === true ? { deletable: true as const } : {}),
        };
        return known === undefined ? idle : { ...idle, state: known };
      });
    this.#set({
      history: { ...history, items: update(history.items), matching: update(history.matching) },
    });
  }

  // ----------------------------------------------------------- the chat list

  #openHistory(items: readonly ChatListItem[], more: OlderChats | undefined): void {
    // The list takes the place of the chat, so nothing more of it is drawn.
    this.#abandonOutcomes();
    this.#set({
      history: {
        items,
        query: '',
        matching: items,
        highlighted: items.length > 0 ? 0 : -1,
        more,
      },
    });
  }

  /** Puts more chats after those of the list, and those that match after the ones that do. */
  #addOlderChats(older: readonly ChatListItem[], more: OlderChats | undefined): void {
    const { history } = this.#state;
    if (history === null) {
      return;
    }
    const known = new Set(history.items.map((item) => item.key));
    const added = older.filter((item) => !known.has(item.key));
    const matching = [...history.matching, ...filterItems(added, history.query)];
    this.#set({
      history: {
        ...history,
        items: [...history.items, ...added],
        matching,
        highlighted: history.highlighted === -1 && matching.length > 0 ? 0 : history.highlighted,
        more,
      },
    });
  }

  /** The person typed in the search box of the chat list. */
  setQuery(query: string): void {
    const { history } = this.#state;
    if (history === null) {
      return;
    }
    const matching = filterItems(history.items, query);
    this.#set({
      history: { ...history, query, matching, highlighted: matching.length > 0 ? 0 : -1 },
    });
  }

  /** Moves the highlight by one row, wrapping around. */
  moveHighlight(step: 1 | -1): void {
    const { history } = this.#state;
    if (history === null || history.matching.length === 0) {
      return;
    }
    const count = history.matching.length;
    this.#set({
      history: { ...history, highlighted: (history.highlighted + step + count) % count },
    });
  }

  pickHighlighted(): void {
    const item = this.#state.history?.matching[this.#state.history.highlighted];
    if (item !== undefined) {
      this.pick(item.key);
    }
  }

  pick(key: number): void {
    this.closeHistory();
    this.#post({ type: 'open', key });
  }

  newChat(): void {
    this.#post({ type: 'newChat' });
  }

  /** Asks for the chat list of this tab. */
  askHistory(): void {
    this.#post({ type: 'historyWanted' });
  }

  /**
   * Deletes a saved chat from the list, once the person confirmed it in its
   * row. The row goes at once; the extension says so when it could not.
   */
  deleteChat(key: number): void {
    const { history } = this.#state;
    if (history === null) {
      return;
    }
    const items = history.items.filter((item) => item.key !== key);
    const matching = history.matching.filter((item) => item.key !== key);
    this.#set({
      history: {
        ...history,
        items,
        matching,
        highlighted: Math.min(history.highlighted, matching.length - 1),
      },
    });
    this.#post({ type: 'deleteChat', key });
  }

  /** Leaves the list and returns to the chat. */
  closeHistory(): void {
    if (this.#state.history !== null) {
      this.#set({ history: null, focusComposer: this.#state.focusComposer + 1 });
    }
  }
}
