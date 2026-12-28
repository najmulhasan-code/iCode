import {
  type ApprovalAnswer,
  type ChangedByTurn,
  type ChatTurnReviewResult,
  type ChatUndoFilesResult,
  CoreErrorCode,
  type ChatUndoResult,
  type ChatsListResult,
  type ChatsOpenResult,
  EFFORT_CHOICES,
  MAX_CHAT_TITLE,
  type RulesInUse,
  type SavedChatItem,
  type StopReason,
} from '@icode/protocol';
import { alwaysAsked, type ChangeQuestion, TurnChangeDecisions } from './changeDecisions';
import { chatListItems } from './chatList';
import {
  type AllowedCommand,
  type CommandQuestion,
  partsToAllow,
  partWords,
  TurnCommandDecisions,
  type CommandDecision,
} from './commandDecisions';
import {
  CHANGE_ANSWERS,
  CHANGE_MODES,
  type ChangeAnswer,
  type ChangeMode,
  EFFORTS,
  type Effort,
  type EffortChoices,
  ASKED_PATHS,
  ASKED_UNSURE_PATHS,
  type ChangesNote,
  type DiscardQuestion,
  KEY_PROVIDERS,
  type KeyProvider,
  type KeysNote,
  type ModelAccess,
  OLD_KEY_PLACES,
  type OldKeyPlace,
  type ModelsNote,
  type ChatActivity,
  type ChatEntry,
  type ContextState,
  type PanelMessage,
  type ReplyPart,
  type RulesLine,
  type RunningNote,
  type ThinkingNote,
  type ToolStep,
  textOf,
  usedTools,
  withText,
  withTool,
  withoutDrafts,
} from './panelProtocol';
import { KEY_PLACES, type KeyPlace, MAX_ADDRESS } from './keyRules';

/** The longest key or address a page may pass on. What is longer is no key and no address. */
const LONGEST_TYPED = MAX_ADDRESS + 64;
import {
  ChatError,
  type ChatLine,
  ConversationLostError,
  type ConversationRef,
  SavedChatInUseError,
  type ReplyEnd,
  type ThinkingStep,
  type TurnRef,
} from './chatSession';
import { validateLink } from './links';
import { planReview } from './reviewPlan';
import { rulesLine } from './rulesLine';
import { chatEntriesOf, notSavedWords } from './savedChats';

export type { ChatEntry, ChatListItem, PanelMessage } from './panelProtocol';

/** How one message sent from the panel ended. */
export type ChatOutcome =
  { readonly text: string; readonly stopReason: StopReason } | { readonly error: string };

/** What a test learns about one submission: how it ended and what the page showed for it. */
export type SubmitResult = ChatOutcome & { readonly shown?: string };

/** One open page of the chat panel. */
export interface PanelPort {
  post(message: PanelMessage): void;
  /** Loads the page again, for a page that stopped answering. */
  reload?(): void;
}

/** The part of a chat session the panel uses. */
export interface ChatBackend {
  /**
   * A chat of its own, which writes its replies beside those of the other
   * chats: in a conversation of the engine, or one its first message begins.
   */
  chat(conversation?: ConversationRef): ChatLine;
  /** A page of the saved chats of the workspace. Nothing when the engine saves none. */
  listSaved?(): Promise<ChatsListResult | undefined>;
  /** The effort choices of the model in use. Never rejects. */
  effortChoices?(): Promise<EffortChoices>;
  /** Deletes a saved chat. */
  deleteSaved?(chatId: string): Promise<void>;
  /** Opens a saved chat as a conversation of the engine, without making it the current one. */
  openSaved?(
    chatId: string,
  ): Promise<{ readonly conversation: ConversationRef; readonly opened: ChatsOpenResult }>;
  /** Lets the engine go of a conversation; its saved chat stays. */
  close?(conversation: ConversationRef): Promise<void>;
  /** Says which files are kept of a turn. Changes nothing. */
  discardFiles?(turn: TurnRef): Promise<ChatUndoFilesResult>;
  /** Says what each file kept of a turn was before it and is now. Changes nothing. */
  review?(turn: TurnRef): Promise<ChatTurnReviewResult>;
  /** What one file of a turn held before it, as `review` named it under `checkpoint`. */
  turnFile?(turn: TurnRef, checkpoint: string, root: string, path: string): Promise<Uint8Array>;
  /**
   * Puts back the files of a turn that `kept` lists, and says what became
   * of each. Those that changed while a command ran only with `uncertain`.
   */
  discard?(
    turn: TurnRef,
    kept: ChatUndoFilesResult,
    unsaved: (root: string, path: string) => boolean,
    uncertain: boolean,
  ): Promise<ChatUndoResult>;
}

/** A chat as the chat list shows it. */
export interface ChatSummary {
  readonly key: number;
  /** The first message, or the unsent text when nothing was sent. */
  readonly text: string;
  /** When it was last used, in milliseconds since 1970. */
  readonly lastUsed: number;
  readonly current: boolean;
  /** Nothing was sent in it: it holds only unsent text. */
  readonly notSent: boolean;
  /** iCode's engine has lost its history, so it can be read but not continued. */
  readonly lost: boolean;
  /**
   * Another window is in it: `working`, it had a reply that has not ended
   * and was written to lately; `taken`, it took this window's chat over.
   */
  readonly elsewhere?: 'working' | 'taken';
  /** A saved chat, not the current one, that may be deleted. */
  readonly deletable?: boolean;
  /** Set while a reply of the chat is being written, or waits for the person. */
  readonly state?: ChatActivity;
}

/** How many chats of the window are writing a reply, and how many of them wait for the person. */
export interface WorkingCount {
  readonly working: number;
  readonly waiting: number;
}

/** What starting a new chat did. `empty`: the current chat was empty, so nothing changed. */
export type NewChatResult = 'started' | 'empty';

/** What opening a chat from the list did. `elsewhere`: it is shown in another place, which was brought forward. */
export type OpenResult = 'opened' | 'current' | 'gone' | 'elsewhere';

/** The most text a page may ask to copy at once. */
const MAX_COPY_LENGTH = 1_000_000;

/**
 * How long a saved chat with a reply that has not ended counts as working
 * in another window after it was last written. A window that ended without
 * ending its reply leaves the same mark, so an old one says nothing.
 */
const OTHER_WINDOW_MS = 10 * 60_000;

/** What the controller may do in the editor on the page's behalf. */
export interface PanelActions {
  /** Puts text on the clipboard. Rejects when it could not. */
  copy(text: string): Promise<void>;
  /** Opens a web or mail address that has passed the link check. */
  openLink(url: string): void;
  /** Opens a file of the workspace in the editor: a folder as the engine was given it, and the path from it. */
  openFile?(root: string, path: string): void;
  /** Tells the person something they should know, beside the chat. */
  say?(message: string): void;
  /** Shows files as they were before a reply beside what they are now, in the editor. */
  showChanges?(review: ShownReview): Promise<void>;
  /** Lets go of the earlier files of a conversation's reviews: none is read from then on. */
  endReviews?(owner: string): void;
  /** Brings forward the place of a page, or the side view when no page is named. */
  reveal?(port: PanelPort | undefined): void;
  /** Tells how many chats write a reply now, whenever that changes, so it can be shown outside the page. */
  working?(count: WorkingCount): void;
  /**
   * What the list of saved keys above the message box asks for. A page
   * names a saved key only by its id. A new key comes from the form of the
   * page as it was typed, and is passed on without being kept here.
   */
  keys?: {
    /**
     * The person saved a key they typed, with the place they chose for one
     * that is not recognised and the address of a server. All of it is
     * checked again by what saves it.
     */
    save(key: string, place?: KeyPlace, address?: string, name?: string): void;
    /** The person gave a saved key another name. It is checked by what keeps it. */
    rename(id: string, name: string): void;
    /** The person chose the key to use in this window. */
    use(id: string): void;
    /** The person asked to remove a saved key. */
    remove(id: string): void;
    /** The person said where a key of an earlier version belongs. */
    keepOld(provider: KeyProvider, place: OldKeyPlace, address?: string): void;
    /** The person asked to remove a key of an earlier version. */
    removeOld(provider: KeyProvider): void;
    /** The person asked to use a key found in the environment, by its variable. */
    useFound?(variable: string, place: string): void;
    /** The person asked to use a model server found on this computer, by its port. */
    useLocal?(port: number): void;
    /** The person opened the list of keys. */
    opened?(): void;
    /** The person took the models of a saved key into the list of models, or left them out. */
    show?(id: string, shown: boolean): void;
  };
  /** What the list of models above the message box asks for. */
  models?: {
    /** The person opened the list in the page, which already says that it is asked for. */
    open(): void;
    /** The person picked a model of the list, or typed a name. `key` names the saved key a listed model is of. */
    pick(name: string, key?: string): void;
    /** The person left the list. */
    close(): void;
  };
}

/** What a review of a reply's changes shows in the editor. */
export interface ShownReview {
  readonly title: string;
  /** The reply, as `reviewOwner` names it. */
  readonly owner: string;
  readonly files: readonly {
    readonly root: string;
    readonly path: string;
    readonly name: string;
    /** What it held before the reply, when it was there. */
    readonly before:
      { readonly size: number; readonly read: () => Promise<Uint8Array> } | undefined;
    /** Whether it is there now. */
    readonly now: boolean;
  }[];
  /** Told when a file could not be shown after all, with a line for the person. */
  readonly failed: (line: string) => void;
}

/** The name a review of one reply's changes is known by, which no other reply's has. */
export function reviewOwner(turn: TurnRef): string {
  return JSON.stringify([turn.generation, turn.conversationId, turn.requestId]);
}

/**
 * What the controls under the message box last showed: the model in use and
 * its effort choices. Kept between starts, so that a page shows them all at
 * once when it opens, before the engine is asked again. It holds names only,
 * never a key.
 */
export interface LastSeen {
  readonly access: ModelAccess;
  readonly choices: EffortChoices;
}

/** Whether a value read back from storage is a {@link LastSeen}. */
export function isLastSeen(value: unknown): value is LastSeen {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { access, choices } = value as Record<string, unknown>;
  if (typeof access !== 'object' || access === null) {
    return false;
  }
  const { provider, hasKey, model } = access as Record<string, unknown>;
  return (
    typeof provider === 'string' &&
    typeof hasKey === 'boolean' &&
    (model === undefined || typeof model === 'string') &&
    typeof choices === 'string' &&
    (EFFORT_CHOICES as readonly string[]).includes(choices)
  );
}

/** Where {@link LastSeen} is kept between starts. */
export interface LastSeenStore {
  readonly read: () => unknown;
  readonly keep: (seen: LastSeen) => void;
}

/** The effort the person chose, kept in their settings. */
export interface EffortSetting {
  /** The effort chosen, read once when the controller is made. */
  readonly read: () => Effort;
  /** Keeps an effort the person chose in the panel. */
  readonly keep: (effort: Effort) => void;
}

/** What the controller needs to decide about changes to the person's files. */
export interface ChangeSettings {
  /** The mode the person has chosen, read once when the controller is made. */
  readonly mode: () => ChangeMode;
  /** Keeps a mode the person chose in the panel. */
  readonly keepMode: (mode: ChangeMode) => void;
  /** Whether a file is open in the editor with changes that are not saved. */
  readonly unsaved: (root: string, path: string) => boolean;
  /**
   * The commands the person allowed to run without a question, for each
   * folder, and the way to add to them. Without it every command that does
   * more than look is asked about.
   */
  readonly commands?: {
    readonly allowed: (root: string) => readonly AllowedCommand[];
    readonly allow: (root: string, parts: readonly AllowedCommand[]) => void;
  };
}

/**
 * The reply a chat is writing: what it has come to, for a page that shows
 * the chat later, and the way to its waiting changes.
 */
interface RunningReply {
  readonly id: number;
  /** The message it answers. */
  readonly text: string;
  /** When it was accepted, on the clock that only moves forward. */
  readonly started: number;
  /** The reply so far in the order things happened: its text and its tool requests. */
  parts: readonly ReplyPart[];
  /**
   * The model's thinking, block by block in the order it started. Each
   * block starts once and ends once.
   */
  readonly blocks: Map<
    number,
    { summary: string; from: number; elapsedMs?: number; afterCall: number }
  >;
  /** Whether a change or a command of the reply waits for the person. */
  readonly waiting: () => boolean;
  /** The person's answer to the change of one tool request. */
  readonly answer: (call: number, answer: ChangeAnswer) => void;
  /**
   * The message the person wrote while the command of one tool request
   * waited for them. Gives whether it was taken as the answer: it is not
   * when that command does not wait.
   */
  readonly say: (call: number, text: string) => boolean;
  /** The tool request whose command the person is asked about now, if any. */
  readonly asking: () => number | undefined;
  /** The person switched the mode in this chat. */
  readonly modeChanged: () => void;
  /** The mode was switched elsewhere: only the acceptance of the rest of the turn ends. */
  readonly restEnded: () => void;
  /** Nothing more is accepted for this request. */
  readonly end: () => void;
}

/** How long a page has to confirm a switch before it is loaded again. */
const CONFIRM_TIMEOUT_MS = 10_000;

/** How long a submission waits for the page to report what it displayed. */
const DISPLAY_TIMEOUT_MS = 10_000;

/** Everything the extension keeps about one chat. */
interface ChatRecord {
  readonly key: number;
  readonly entries: ChatEntry[];
  draft: string;
  /**
   * Text of messages that were not sent, by request number, kept until the
   * page reports that it put the text back into the composer.
   */
  readonly returns: Map<number, string>;
  /** The chat's own line to the engine, with its conversation once it has one. */
  line: ChatLine;
  /** The reply that is being written, while one is. */
  running: RunningReply | undefined;
  /** Settles when the reply that was written last has ended and been recorded. */
  done: Promise<void>;
  /** What the page and the editor were last told the chat is doing. */
  told?: ChatActivity | undefined;
  lastUsed: number;
  /** The host the last message of the chat went to. */
  sentTo?: string;
  lost: boolean;
  /** How full the context is, once a reply has ended. */
  context: ContextState | undefined;
  /** The turns of the core whose changes can be discarded, by the key of their note. */
  readonly turns: Map<number, TurnRef>;
  /** What earlier discards left of them, by the same key. */
  readonly left: Map<number, LeftFiles>;
  /** What the engine keeps of them, while the person is asked whether to put it back. */
  readonly asked: Map<number, { kept: ChatUndoFilesResult; question: DiscardQuestion }>;
  /** The saved chat the engine keeps it in, once the engine said so. */
  savedId: string | undefined;
  /** Why the chat is not saved, as the engine said with its last answer, when it is not. */
  notSaved?: string | undefined;
  /** Another window took the chat over: it saves the chat from then on. */
  taken?: boolean;
  /**
   * Opened while another window may still write a reply in it. The first
   * message sent asks first, since sending stops that reply.
   */
  theirs?: boolean;
  /** The project rules the engine gave the model with its last answer, when there were any. */
  rules?: RulesInUse | undefined;
}

/** How long the list waits for the saved chats before it shows the chats of this window alone. */
const SAVED_LIST_WAIT_MS = 2000;

/**
 * What the person is shown of the files the engine keeps of a reply. With
 * more than one folder, each file is named with its folder.
 */
export function questionOf(kept: ChatUndoFilesResult): DiscardQuestion {
  const several = new Set(kept.files.map((file) => file.root)).size > 1;
  const name = (file: { root: string; path: string }): string =>
    several
      ? `${file.root.split(/[\\/]/).filter(Boolean).at(-1) ?? file.root}: ${file.path}`
      : file.path;
  const sure = kept.files.filter((file) => file.uncertain !== true).map(name);
  const unsure = kept.files.filter((file) => file.uncertain === true).map(name);
  return {
    sure: sure.slice(0, ASKED_PATHS),
    sureCount: sure.length,
    unsure: unsure.length > ASKED_UNSURE_PATHS ? [] : unsure,
    unsureCount: unsure.length,
  };
}

/** The note without the question to the person. */
function settled(note: ChangesNote): ChangesNote {
  return {
    key: note.key,
    files: note.files,
    state: note.state,
    ...(note.note === undefined ? {} : { note: note.note }),
    ...(note.final === true ? { final: true } : {}),
  };
}

/**
 * The files of a reply that were not put back, each as a line for the
 * person. `forGood`: the engine has given them up. `forNow`: asking again
 * can still put them back, by the name the engine knows them by.
 */
interface LeftFiles {
  readonly forGood: readonly string[];
  readonly forNow: ReadonlyMap<string, string>;
}

/**
 * What is left of a reply's changes after the engine answered a discard.
 * The engine names only the files it still kept when it was asked: a file
 * that was left before and is named no longer was given up, and still
 * holds the changes of the reply.
 */
export function leftAfter(before: LeftFiles | undefined, undone: ChatUndoResult): LeftFiles {
  const name = (file: { root: string; path: string }): string => `${file.root}\n${file.path}`;
  const named = new Set(undone.files.map(name));
  const forGood = [...(before?.forGood ?? [])];
  for (const [file, line] of before?.forNow ?? []) {
    if (!named.has(file)) {
      forGood.push(line);
    }
  }
  const left = undone.files
    .filter((file) => file.state === 'left')
    .map((file) => [name(file), `${file.path}: ${file.why ?? 'it was left as it is'}`] as const);
  // When asking again can put nothing more back, what is left is left for good.
  return undone.again
    ? { forGood, forNow: new Map(left) }
    : { forGood: [...forGood, ...left.map(([, line]) => line)], forNow: new Map() };
}

/**
 * What belongs to one open page and goes with it: the way to it, the chat it
 * shows, the switch it has not confirmed, and what waits for its reports.
 */
interface PageState {
  readonly port: PanelPort;
  /** The place the page is open in. */
  readonly place: Place;
  /** The chat the page has confirmed it shows. */
  key: number | undefined;
  /** The `show` the page has not confirmed yet. */
  pending: PendingShow | undefined;
  /** The outcome of each request that ended, until the page reports what it displayed. */
  readonly outcomes: Map<number, ChatOutcome>;
  /** The submission of a test, by the request it became. */
  readonly tokenByRequest: Map<number, number>;
  /** Stops waiting for a display report, by request. */
  readonly displayTimers: Map<number, ReturnType<typeof setTimeout>>;
  /** The submissions of a test that wait for their outcome, by token. */
  readonly waiting: Map<number, (result: SubmitResult) => void>;
}

/**
 * Where a chat is shown: the side view, which is always there, or a tab,
 * which is there while its page is open. A place shows one chat, and a chat
 * is shown in one place at most.
 */
interface Place {
  /** The chat the place shows, or shows once a page is open there. */
  current: ChatRecord;
  /** The page open there, if any. */
  page: PageState | undefined;
  readonly side: boolean;
}

/** A `show` message that the page has not confirmed yet. */
interface PendingShow {
  readonly seq: number;
  readonly record: ChatRecord;
  readonly carry: boolean;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Text taken back from a request goes before what the composer already holds. */
function joinDraft(text: string, draft: string): string {
  return draft === '' ? text : `${text}\n${draft}`;
}

/** Whether a saved row had a reply that has not ended and was written to lately. */
function isWorkingElsewhere(item: SavedChatItem | undefined, now: number): boolean {
  return item?.open === true && now - item.lastAt < OTHER_WINDOW_MS;
}

/** The unsent text of a chat, with the text of messages not yet given back to the page. */
function fullDraft(record: ChatRecord): string {
  let draft = record.draft;
  for (const text of record.returns.values()) {
    draft = joinDraft(text, draft);
  }
  return draft;
}

/** Keeps the text of returned messages in the draft itself. */
function foldReturns(record: ChatRecord): void {
  record.draft = fullDraft(record);
  record.returns.clear();
}

/** The page reports its unsent text, and which returned messages that text now holds. */
function applyDraft(record: ChatRecord, text: string, returned: unknown): void {
  record.draft = text;
  if (Array.isArray(returned)) {
    for (const id of returned) {
      if (typeof id === 'number') {
        record.returns.delete(id);
      }
    }
  }
}

/**
 * The logic behind the chat panel, without the editor: it accepts requests
 * from the page, runs them, one at a time in each chat, and sends each piece
 * and each outcome to the page while it shows that chat. A reply goes on
 * when the page shows another chat or goes away; a page that shows its chat
 * again is given what the reply has come to, and goes on showing it. Only
 * the person stops a reply: from the page, from the chat's row in the list,
 * or by deleting the chat.
 *
 * It keeps every chat of this window: what each one shows, its unsent text,
 * and its conversation in the core. The page only draws the chat it is told
 * to show, so a page that closes loses nothing, and the next page shows the
 * same chat again. A chat that is opened again is only shown: nothing in it
 * runs again.
 *
 * Switches run one after another, and each waits until the page confirms it.
 * The confirmation carries the final unsent text of the chat the page left.
 * Messages from one page arrive in the order it sent them, so nothing older
 * about that chat can arrive later. Each message the page sends names the
 * chat it was sent in, and one that names any other chat is refused. A page
 * that does not confirm in time is loaded again. Chats can also be switched
 * while no page is open, and the next page shows the current one.
 *
 * Typed text is never lost. A message that is not sent stays in the record
 * of its chat until the page reports the text back in its composer.
 *
 * The page is not trusted. Only a well-formed request is acted on, and all a
 * page can ask for is to send a message, to stop the reply, to keep the
 * unsent text of the chat it shows, to open a chat from the list, to copy
 * text, to open a link that passes the link check, to answer a change that
 * waits in the reply being written, to switch the mode in which changes
 * are made, to be asked for the key of the provider in the editor's own
 * box, and to discard what a reply changed in the files. A discard is
 * two requests: one that makes the panel ask the engine for the files and
 * show them, and one that says yes to the list the panel holds from that.
 * The page is iCode's own, and the yes of the person is taken from it.
 *
 * Changes to files are decided here, one set of decisions for each request,
 * which ends with the request on every way it ends. Until changes are set
 * up, the mode is the one that asks, and no file counts as unsaved. The
 * mode is one for the window. A switch from the page lets through what
 * waits only in the chat it shows; in every chat, an acceptance of the rest
 * of a turn ends with any switch. A question that waits is never answered
 * for the person, also while no page shows its chat.
 */
export class ChatPanelController {
  readonly #chat: ChatBackend;
  readonly #now: () => number;
  readonly #elapsed: () => number;
  readonly #confirmTimeout: number;
  readonly #actions: PanelActions | undefined;
  /** The pages that are open, by the way to them. */
  readonly #pages = new Map<PanelPort, PageState>();
  /** The side view. */
  readonly #side: Place;
  /** The tabs whose page is open. */
  readonly #tabs = new Set<Place>();
  readonly #changes: ChangeSettings | undefined;
  #mode: ChangeMode;
  readonly #displayTimeout: number;
  #nextToken = 1;
  #nextChanges = 1;
  /** Changes are being put back. Nothing is sent meanwhile. */
  #discarding = false;
  /** The replies whose review is being worked out: a second press waits for nothing. */
  readonly #reviewing = new Set<TurnRef>();
  #access: ModelAccess | undefined;
  /** The name of the shell that commands run in, once the engine told it. */
  #shell: string | undefined;
  readonly #lastSeen: LastSeenStore | undefined;
  readonly #effortSetting: EffortSetting | undefined;
  /** The effort the person chose, sent with each message. */
  #effort: Effort;
  /** The effort choices of the model in use, as last told. */
  #choices: EffortChoices = 'none';
  /** Counts the questions about the choices: only the latest answer is kept. */
  #choicesAsked = 0;
  /** The choices were to be asked while no page was open: they are asked when one opens. */
  #choicesWanted = false;
  #destination: string | undefined;
  /** The saved keys as the page lists them, once they are known. */
  #keys: KeysNote | undefined;
  /** Set when the list of keys was asked for while no page was open, or before the keys were known. */
  #keysWanted = false;
  /** The list of models that is open, as it was shown last. */
  #models: ModelsNote | undefined;
  /** The page the list of models is shown in. */
  #modelsPage: PageState | undefined;

  readonly #records = new Map<number, ChatRecord>();
  #nextKey = 1;
  #nextSeq = 1;
  /** Switches run one after another. While one runs, no message is sent. */
  #switches: Promise<unknown> = Promise.resolve();
  #switching = 0;
  /** The chat list was asked for while no page was open. */
  #historyWanted = false;
  /** The saved chats the last list gave that are not chats of this window, by the key of their row. */
  #saved = new Map<number, SavedChatItem>();
  /** The key of each saved chat's row, kept for as long as the window is open. */
  readonly #savedKeys = new Map<string, number>();

  constructor(
    chat: ChatBackend,
    options: {
      readonly now?: () => number;
      /** Milliseconds on a clock that only moves forward, for measuring how long a request takes. */
      readonly elapsed?: () => number;
      readonly confirmTimeout?: number;
      readonly displayTimeout?: number;
      readonly actions?: PanelActions;
      readonly changes?: ChangeSettings;
      readonly effort?: EffortSetting;
      readonly lastSeen?: LastSeenStore;
    } = {},
  ) {
    this.#chat = chat;
    this.#now = options.now ?? Date.now;
    this.#elapsed = options.elapsed ?? (() => performance.now());
    this.#confirmTimeout = options.confirmTimeout ?? CONFIRM_TIMEOUT_MS;
    this.#displayTimeout = options.displayTimeout ?? DISPLAY_TIMEOUT_MS;
    this.#actions = options.actions;
    this.#changes = options.changes;
    this.#mode = options.changes?.mode() ?? 'ask';
    this.#effortSetting = options.effort;
    this.#effort = options.effort?.read() ?? 'medium';
    this.#lastSeen = options.lastSeen;
    // Shown at once to the first page; what is true now follows when it is known.
    const seen = options.lastSeen?.read();
    if (isLastSeen(seen)) {
      this.#access = { provider: seen.access.provider, hasKey: seen.access.hasKey };
      if (seen.access.model !== undefined) {
        this.#access = { ...this.#access, model: seen.access.model };
      }
      if (seen.access.modelNeeded === true) {
        this.#access = { ...this.#access, modelNeeded: true };
      }
      this.#choices = seen.choices;
    }
    this.#side = { current: this.#create(), page: undefined, side: true };
  }

  /**
   * The host that messages go to with the key in use, or nothing when no
   * key is. Each chat remembers where its last message went.
   */
  setDestination(host: string | undefined): void {
    this.#destination = host;
  }

  /** Whether the page of the side view is open. */
  get isOpen(): boolean {
    return this.#side.page !== undefined;
  }

  /** Every place, the side view first. */
  #places(): Place[] {
    return [this.#side, ...this.#tabs];
  }

  /** The place that shows a chat, if any. */
  #placeOf(record: ChatRecord): Place | undefined {
    return this.#places().find((place) => place.current === record);
  }

  /** Posts a message to every open page. */
  #broadcast(message: PanelMessage): void {
    for (const page of this.#pages.values()) {
      page.port.post(message);
    }
  }

  /**
   * A page has opened. Without `tab`, it is the page of the side view, and a
   * page that was open there before is let go. With `tab`, it is a tab, of a
   * new chat or of the chat it names: a chat the side view shows moves to the
   * tab, and the side view shows a new chat. A saved chat is opened in the
   * tab. A chat shown in another tab, or one that is not known, gives a new
   * chat in the tab. Each page is shown its chat with the reply that chat is
   * writing, if any.
   */
  attach(port: PanelPort, tab?: { readonly chat?: number }): void {
    const chat = tab?.chat;
    let place: Place;
    /** The saved chat a tab opens from. */
    let saved: { readonly chatId: string } | undefined;
    if (tab === undefined) {
      if (this.#side.page !== undefined) {
        this.detach(this.#side.page.port);
      }
      place = this.#side;
    } else {
      this.detach(port);
      const record = chat === undefined ? undefined : this.#records.get(chat);
      // A chat the engine lost when it restarted goes on from what it saved,
      // unless another place shows it.
      saved =
        chat === undefined
          ? undefined
          : record === undefined
            ? this.#saved.get(chat)
            : record.lost && record.savedId !== undefined && this.#placeOf(record) === undefined
              ? { chatId: record.savedId }
              : undefined;
      const free =
        record !== undefined && saved === undefined && this.#tabsShowing(record) === undefined;
      place = { current: free ? record : this.#create(), page: undefined, side: false };
      this.#tabs.add(place);
    }
    const page: PageState = {
      port,
      place,
      key: undefined,
      pending: undefined,
      outcomes: new Map(),
      tokenByRequest: new Map(),
      displayTimers: new Map(),
      waiting: new Map(),
    };
    place.page = page;
    this.#pages.set(port, page);
    port.post({ type: 'mode', mode: this.#mode });
    if (this.#shell !== undefined) {
      port.post({ type: 'shell', name: this.#shell });
    }
    port.post({ type: 'effort', effort: this.#effort, choices: this.#choices });
    if (this.#choicesWanted) {
      this.refreshEffortChoices();
    }
    if (!place.side) {
      port.post({ type: 'inTab' });
    }
    if (this.#access !== undefined) {
      port.post({ type: 'access', access: this.#access });
    }
    if (this.#keys !== undefined) {
      const open = place.side && this.#keysWanted;
      port.post({ type: 'keys', keys: this.#keys, ...(open ? { open: true as const } : {}) });
      if (open) {
        this.#keysWanted = false;
      }
    }
    if (this.#models !== undefined && place.side && this.#modelsPage === undefined) {
      // A page opens the list on the note that it is asked for, and takes
      // what came of it only while the list is open.
      this.#modelsPage = page;
      port.post({ type: 'models', models: { state: 'loading' } });
      if (this.#models.state !== 'loading') {
        port.post({ type: 'models', models: this.#models });
      }
    }
    void this.#serialize(async () => {
      // The side view lets go of a chat that moves to the tab, while the tab is open.
      const side = this.#side;
      if (!place.side && this.#pages.get(port) === page && side.current === place.current) {
        side.current = this.#create();
        if (side.page !== undefined) {
          await this.#show(side.page, side.current, false);
        }
      }
      if (chat !== undefined && saved !== undefined && this.#pages.get(port) === page) {
        // Opened in the tab, which shows the new chat when it cannot be opened.
        const empty = place.current;
        try {
          await this.#openSaved(place, chat, saved.chatId);
        } catch (error) {
          if (error instanceof ChatError) {
            this.#actions?.say?.(error.message);
          }
        }
        if (place.current !== empty && this.#records.get(empty.key) === empty) {
          this.#records.delete(empty.key);
        }
      }
      if (this.#pages.get(port) === page && page.key === undefined && page.pending === undefined) {
        await this.#show(page, place.current, false);
      }
      if (this.#pages.get(port) === page && place.side && this.#historyWanted) {
        this.#historyWanted = false;
        void this.#postHistory(page);
      }
    }).catch(() => undefined);
  }

  /** The chat a page shows, or shows once it is shown its chat. */
  shownBy(port: PanelPort): number | undefined {
    return this.#pages.get(port)?.place.current.key;
  }

  /** The tab that shows a chat, if any. */
  #tabsShowing(record: ChatRecord): Place | undefined {
    return [...this.#tabs].find((tab) => tab.current === record);
  }

  /**
   * A page is gone: the one named, or without a name, the page of the side
   * view. Nothing more is sent to it. The replies being written go on. A tab
   * whose page is gone is no place any more; its chat stays in the list.
   */
  detach(port?: PanelPort): void {
    const page = port === undefined ? this.#side.page : this.#pages.get(port);
    if (page === undefined) {
      if (port === undefined) {
        for (const record of this.#unshown()) {
          foldReturns(record);
        }
      }
      return;
    }
    if (this.#modelsPage === page) {
      // The page that showed a list, or had asked for one, is gone, and
      // nobody can pick from it.
      this.#models = undefined;
      this.#modelsPage = undefined;
      this.#actions?.models?.close();
    }
    this.#pages.delete(page.port);
    page.place.page = undefined;
    if (!page.place.side) {
      this.#tabs.delete(page.place);
      // A chat left with nothing in it is not kept.
      const left = page.place.current;
      if (
        this.#placeOf(left) === undefined &&
        left.running === undefined &&
        left.entries.length === 0 &&
        fullDraft(left) === ''
      ) {
        this.#records.delete(left.key);
      }
    }
    // A switch waiting for this page goes on without it.
    if (page.pending !== undefined) {
      clearTimeout(page.pending.timer);
      page.pending.resolve();
      page.pending = undefined;
    }
    // No page can give back the text of a chat no page shows, so its record keeps it.
    for (const record of this.#unshown()) {
      foldReturns(record);
    }
    for (const timer of page.displayTimers.values()) {
      clearTimeout(timer);
    }
    for (const resolve of page.waiting.values()) {
      resolve({ error: 'The chat panel was closed.' });
    }
  }

  /**
   * A tab is closed: its page goes, as in `detach`. A finished chat it
   * showed that is saved, and holds nothing that only this window keeps, is
   * let go: the engine forgets its conversation, and the chat stays in the
   * list as a saved chat that opens again from what was saved.
   */
  closeTab(port: PanelPort): void {
    const place = this.#pages.get(port)?.place;
    this.detach(port);
    if (place === undefined || place.side) {
      return;
    }
    const record = place.current;
    const conversation = record.line.conversation;
    const { savedId } = record;
    if (
      this.#records.get(record.key) !== record ||
      this.#placeOf(record) !== undefined ||
      record.running !== undefined ||
      conversation === undefined ||
      savedId === undefined ||
      record.notSaved !== undefined ||
      record.lost ||
      // Changes that can still be put back live only in the engine.
      record.turns.size > 0 ||
      record.asked.size > 0 ||
      fullDraft(record) !== ''
    ) {
      return;
    }
    const chat = this.#chat;
    if (chat.close === undefined) {
      return;
    }
    // Before the chat can be opened again, which waits for this. The window
    // keeps the chat until the engine has let go of it: one it refuses to
    // let go of, because something still works in it, stays as it is.
    void this.#serialize(async () => {
      try {
        await chat.close?.(conversation);
      } catch {
        return;
      }
      if (this.#records.get(record.key) !== record) {
        return;
      }
      if (this.#placeOf(record) !== undefined || record.running !== undefined) {
        // Shown or used again meanwhile: the engine no longer has its
        // conversation, so it goes on from what was saved.
        record.lost = true;
        return;
      }
      this.#records.delete(record.key);
      this.#savedKeys.set(savedId, record.key);
      const first = record.entries.find((entry) => entry.kind === 'user');
      this.#saved.set(record.key, {
        chatId: savedId,
        title: first?.kind === 'user' ? first.text.slice(0, MAX_CHAT_TITLE) : '',
        turns: record.entries.filter((entry) => entry.kind === 'user').length,
        lastAt: record.lastUsed,
      });
    }).catch(() => undefined);
  }

  /** The chats that no open page shows, or is about to show. */
  #unshown(): ChatRecord[] {
    const shown = new Set<number>();
    for (const page of this.#pages.values()) {
      for (const key of [page.key, page.pending?.record.key]) {
        if (key !== undefined) {
          shown.add(key);
        }
      }
    }
    return [...this.#records.values()].filter((record) => !shown.has(record.key));
  }

  /** Handles a message that a page sent. */
  handle(port: PanelPort, message: unknown): void {
    const page = this.#pages.get(port);
    if (page === undefined || !isRecord(message)) {
      return;
    }
    const { place } = page;
    if (message.type === 'cancel') {
      // Only the reply of the chat the page shows.
      const record =
        typeof message.chat === 'number' && message.chat === page.key
          ? this.#records.get(message.chat)
          : undefined;
      if (record !== undefined) {
        this.#stop(record);
      }
    } else if (message.type === 'newChat') {
      // From the buttons of a tab.
      void this.newChat(port);
    } else if (message.type === 'historyWanted') {
      this.showHistory(port);
    } else if (message.type === 'stopChat' && typeof message.key === 'number') {
      // From the chat's row in the list.
      const record = this.#records.get(message.key);
      if (record !== undefined) {
        this.#stop(record);
      }
    } else if (message.type === 'decide') {
      // The answer to a change counts only for the reply that is running in
      // the chat the page shows. Any other is too late or not the person's.
      // A command has no such answer: the person answers it in a message.
      const { id, call, answer } = message;
      const running = page.key === undefined ? undefined : this.#records.get(page.key)?.running;
      const known = CHANGE_ANSWERS.find((one) => one === answer);
      if (
        running !== undefined &&
        running.id === id &&
        typeof call === 'number' &&
        known !== undefined
      ) {
        running.answer(call, known);
      }
    } else if (message.type === 'effort') {
      const effort = EFFORTS.find((one) => one === message.effort);
      if (effort !== undefined && effort !== this.#effort) {
        this.#effort = effort;
        this.#effortSetting?.keep(effort);
        this.#broadcast({ type: 'effort', effort, choices: this.#choices });
      }
    } else if (message.type === 'mode') {
      const mode = CHANGE_MODES.find((one) => one === message.mode);
      if (mode !== undefined) {
        this.#changes?.keepMode(mode);
        this.#switchMode(mode, page.key === undefined ? undefined : this.#records.get(page.key));
      }
    } else if (message.type === 'saveKey') {
      const { key, address, name } = message;
      const place = KEY_PLACES.find((one) => one === message.place);
      const typed = (one: unknown): one is string | undefined =>
        one === undefined || (typeof one === 'string' && one.length <= LONGEST_TYPED);
      if (typeof key === 'string' && key.length <= LONGEST_TYPED && typed(address) && typed(name)) {
        this.#actions?.keys?.save(key, place, address, name);
      }
    } else if (
      (message.type === 'useKey' ||
        message.type === 'removeKey' ||
        message.type === 'renameKey' ||
        message.type === 'showKey') &&
      typeof message.id === 'string' &&
      message.id.length <= 64
    ) {
      // Only a key the page was told of is named by a page.
      if (this.#keys?.items.some((item) => item.id === message.id) === true) {
        if (message.type === 'useKey') {
          this.#actions?.keys?.use(message.id);
        } else if (message.type === 'removeKey') {
          this.#actions?.keys?.remove(message.id);
        } else if (message.type === 'showKey') {
          if (typeof message.shown === 'boolean') {
            this.#actions?.keys?.show?.(message.id, message.shown);
          }
        } else if (typeof message.name === 'string' && message.name.length <= LONGEST_TYPED) {
          this.#actions?.keys?.rename(message.id, message.name);
        }
      }
    } else if (message.type === 'keysOpened') {
      this.#actions?.keys?.opened?.();
    } else if (message.type === 'useLocal' && typeof message.port === 'number') {
      const { port } = message;
      // Only a server the page was told of, that needs no key.
      const line = this.#keys?.local?.find((one) => one.port === port);
      if (line !== undefined && line.needsKey !== true) {
        this.#actions?.keys?.useLocal?.(port);
      }
    } else if (message.type === 'useFoundKey' && typeof message.variable === 'string') {
      const { variable } = message;
      // Only a variable the page was told of, with a key that can be used.
      const line = this.#keys?.found?.find((one) => one.variable === variable);
      if (line?.place !== undefined && line.problem === undefined) {
        // With the host the page showed: a key is linked only for that host.
        this.#actions?.keys?.useFound?.(variable, line.place);
      }
    } else if (message.type === 'keepOldKey' || message.type === 'removeOldKey') {
      const provider = KEY_PROVIDERS.find((one) => one === message.provider);
      const place = OLD_KEY_PLACES.find((one) => one === message.place);
      const old = this.#keys?.old.find((one) => one.provider === provider);
      if (provider !== undefined && old !== undefined) {
        if (message.type === 'removeOldKey') {
          this.#actions?.keys?.removeOld(provider);
        } else if (place === 'other') {
          // An address the person typed. It is checked, and asked about, by what saves the key.
          const { address } = message;
          if (typeof address === 'string' && address.length <= LONGEST_TYPED) {
            this.#actions?.keys?.keepOld(provider, place, address);
          }
        } else if (place !== undefined && (place !== 'suggested' || old.suggested !== undefined)) {
          this.#actions?.keys?.keepOld(provider, place);
        }
      }
    } else if (message.type === 'models') {
      this.#modelsPage = page;
      this.#actions?.models?.open();
    } else if (message.type === 'pickModel' && typeof message.id === 'string') {
      const { key } = message;
      // Only a key the page was told of is named by a page.
      const known =
        typeof key === 'string' && this.#keys?.items.some((item) => item.id === key) === true;
      this.#models = undefined;
      this.#modelsPage = undefined;
      if (key === undefined || known) {
        this.#actions?.models?.pick(message.id, known ? key : undefined);
      } else {
        // The page has closed its list. A key that is gone names no model.
        this.#actions?.models?.close();
      }
    } else if (message.type === 'modelsClosed') {
      this.#models = undefined;
      this.#modelsPage = undefined;
      this.#actions?.models?.close();
    } else if (message.type === 'discard' && typeof message.key === 'number') {
      void this.#askDiscard(page, message.chat, message.key);
    } else if (message.type === 'review' && typeof message.key === 'number') {
      void this.#review(page, message.chat, message.key);
    } else if (message.type === 'discardConfirm' && typeof message.key === 'number') {
      void this.#confirmDiscard(page, message.chat, message.key, message.uncertain === true);
    } else if (message.type === 'discardCancel' && typeof message.key === 'number') {
      this.#cancelDiscard(place, message.chat, message.key);
    } else if (message.type === 'send') {
      this.#handleSend(page, message);
    } else if (message.type === 'answer') {
      this.#handleAnswer(page, message);
    } else if (message.type === 'draft') {
      this.#handleDraft(page, message);
    } else if (message.type === 'switched') {
      this.#handleSwitched(page, message);
    } else if (
      message.type === 'copy' &&
      typeof message.id === 'number' &&
      typeof message.text === 'string'
    ) {
      this.#copy(port, message.id, message.text);
    } else if (message.type === 'openLink' && typeof message.url === 'string') {
      // The page checked the link when it drew it. It is checked again here,
      // because the page is not trusted.
      const url = validateLink(message.url);
      if (url !== '') {
        this.#actions?.openLink(url);
      }
    } else if (message.type === 'openRules' && typeof message.index === 'number') {
      // A file of the rules line, by its place in the line. The page names no
      // path, so it can open only a rules file the engine named.
      const rules = place.current.rules;
      const file =
        rules === undefined ? undefined : [...rules.files, ...(rules.nested ?? [])][message.index];
      if (file !== undefined) {
        this.#actions?.openFile?.(file.root, file.path);
      }
    } else if (message.type === 'deleteChat' && typeof message.key === 'number') {
      // A chat the page asked to delete, after the person confirmed it there.
      void this.deleteChat(message.key).catch((error: unknown) => {
        if (error instanceof ChatError) {
          this.#actions?.say?.(error.message);
        }
      });
    } else if (message.type === 'open' && typeof message.key === 'number') {
      // A chat picked from the list. An unknown chat changes nothing; one
      // that cannot be opened says why.
      const { key } = message;
      void this.#serialize(() => this.#open(place, key)).catch((error: unknown) => {
        if (error instanceof ChatError) {
          this.#actions?.say?.(error.message);
        }
      });
    } else if (message.type === 'shown' || message.type === 'notShown') {
      this.#handleShown(page, message);
    } else if (message.type === 'rejected' && typeof message.token === 'number') {
      this.#settle(page, message.token, { error: 'The chat panel did not accept the message.' });
    }
  }

  /** The saved keys have changed, or are known for the first time. */
  setKeys(keys: KeysNote): void {
    this.#keys = keys;
    for (const page of this.#pages.values()) {
      const open = page.place.side && this.#keysWanted;
      page.port.post({ type: 'keys', keys, ...(open ? { open: true as const } : {}) });
    }
    if (this.#side.page !== undefined) {
      this.#keysWanted = false;
    }
  }

  /**
   * Shows the list of saved keys above the message box of the side view. A
   * page that is not open yet is shown it once it is.
   */
  showKeys(): void {
    const page = this.#side.page;
    if (page === undefined || this.#keys === undefined) {
      this.#keysWanted = true;
    } else {
      page.port.post({ type: 'keys', keys: this.#keys, open: true });
    }
  }

  /**
   * Shows the list of models above the message box. It is kept until the
   * person picks from it or leaves it, in the page that asked for it, or in
   * the side view when a command asked; a page of the side view that opens
   * meanwhile is shown it too.
   */
  showModels(models: ModelsNote): void {
    this.#models = models;
    this.#modelsPage ??= this.#side.page;
    this.#modelsPage?.port.post({ type: 'models', models });
  }

  /** The engine has started, and told which shell it runs commands in. */
  setShell(name: string): void {
    this.#shell = name;
    this.#broadcast({ type: 'shell', name });
  }

  /** Whether a model can be reached has changed, or is known for the first time. */
  setAccess(access: ModelAccess): void {
    const before = this.#access;
    this.#access = access;
    // An answer about the choices of the model before is no longer wanted.
    this.#choicesAsked += 1;
    // Another model's choices are kept only once its own are known.
    if (before?.provider === access.provider && before.model === access.model) {
      this.#keepSeen();
    }
    this.#broadcast({ type: 'access', access });
    // Another key or model may have other choices.
    this.refreshEffortChoices();
  }

  /** Keeps what the controls show now, for the next start. */
  #keepSeen(): void {
    if (this.#access !== undefined) {
      this.#lastSeen?.keep({ access: this.#access, choices: this.#choices });
    }
  }

  /** The person's settings name another effort. */
  setEffort(effort: Effort): void {
    if (effort !== this.#effort) {
      this.#effort = effort;
      this.#broadcast({ type: 'effort', effort, choices: this.#choices });
    }
  }

  /**
   * Asks again which effort choices the model in use has: when the key or
   * the model changes, and after a reply, during which a model can refuse
   * High. An answer that a later question overtook is dropped.
   */
  refreshEffortChoices(): void {
    if (this.#chat.effortChoices === undefined) {
      return;
    }
    // Asking starts the engine: never while nobody looks at a chat.
    if (this.#pages.size === 0) {
      this.#choicesWanted = true;
      return;
    }
    this.#choicesWanted = false;
    this.#choicesAsked += 1;
    const asked = this.#choicesAsked;
    void this.#chat.effortChoices().then((choices) => {
      if (asked !== this.#choicesAsked) {
        return;
      }
      if (choices !== this.#choices) {
        this.#choices = choices;
        this.#broadcast({ type: 'effort', effort: this.#effort, choices });
      }
      this.#keepSeen();
    });
  }

  /**
   * The person's settings name another mode. A mode that is the same as
   * now changes nothing: it is the settings saying what the panel was told.
   * It counts for every change from now on, and lets nothing through that waits.
   */
  setMode(mode: ChangeMode): void {
    if (mode !== this.#mode) {
      this.#switchMode(mode, undefined);
    }
  }

  /**
   * A switch of the mode counts at once in every chat. In the chat it was
   * made in, it counts for the changes that wait too.
   */
  #switchMode(mode: ChangeMode, madeIn: ChatRecord | undefined): void {
    this.#mode = mode;
    for (const record of this.#records.values()) {
      if (record === madeIn) {
        record.running?.modeChanged();
      } else {
        record.running?.restEnded();
      }
    }
    this.#broadcast({ type: 'mode', mode });
  }

  /**
   * The turn of a reply of the current chat whose changes can be discarded
   * now: only while nothing else runs, no reply, no switch, no other discard.
   */
  #discardable(
    page: PageState,
    chat: unknown,
    key: number,
  ): { record: ChatRecord; turn: TurnRef } | undefined {
    const record = page.place.current;
    const turn = record.turns.get(key);
    const note = this.#noteOf(record, key);
    return chat !== record.key ||
      chat !== page.key ||
      turn === undefined ||
      note === undefined ||
      note.state === 'discarded' ||
      note.final === true ||
      record.running !== undefined ||
      this.#switching > 0 ||
      this.#discarding
      ? undefined
      : { record, turn };
  }

  /** The note of what a reply changed, as the chat holds it now. */
  #noteOf(record: ChatRecord, key: number): ChangesNote | undefined {
    const entry = record.entries.find((one) => one.kind === 'reply' && one.changes?.key === key);
    return entry?.kind === 'reply' ? entry.changes : undefined;
  }

  /** Changes the note of what a reply changed, and tells the page. */
  #renote(record: ChatRecord, key: number, make: (now: ChangesNote) => ChangesNote): void {
    const at = record.entries.findIndex(
      (entry) => entry.kind === 'reply' && entry.changes?.key === key,
    );
    const entry = record.entries[at];
    if (entry?.kind === 'reply' && entry.changes !== undefined) {
      const changes = make(entry.changes);
      record.entries[at] = { ...entry, changes };
      this.#tellChanges(record, changes);
    }
  }

  /** Says in the note of a reply that its changes could not be put back. What was said before is kept. */
  #discardFailed(record: ChatRecord, key: number, error: unknown): void {
    const failed = error instanceof Error ? error.message : 'The changes could not be put back.';
    this.#renote(record, key, (now) => {
      const said = now.note;
      const note =
        said === undefined || said.endsWith(failed) ? (said ?? failed) : `${said}\n${failed}`;
      return { ...settled(now), note };
    });
  }

  /**
   * The person asked to discard what a reply changed. Nothing is put back
   * yet: the engine is asked which files it keeps of the reply, and the
   * page shows them with the question. When the engine names no file,
   * nothing more is asked of it, and the note says that nothing is kept.
   */
  async #askDiscard(page: PageState, chat: unknown, key: number): Promise<void> {
    const found = this.#discardable(page, chat, key);
    if (found === undefined || this.#chat.discardFiles === undefined) {
      return;
    }
    const { record, turn } = found;
    this.#discarding = true;
    let kept: ChatUndoFilesResult;
    try {
      kept = await this.#chat.discardFiles(turn);
    } catch (error) {
      this.#discardFailed(record, key, error);
      return;
    } finally {
      this.#discarding = false;
    }
    if (kept.files.length === 0) {
      // Nothing to show, so nothing to say yes to, and nothing is put back.
      record.turns.delete(key);
      record.left.delete(key);
      this.#renote(record, key, (now) => ({
        ...settled(now),
        note: 'Nothing is kept of this reply that could be put back.',
        final: true,
      }));
      return;
    }
    const question = questionOf(kept);
    record.asked.set(key, { kept, question });
    this.#renote(record, key, (now) => ({ ...now, asking: question }));
  }

  /**
   * Reviews the changes of the latest reply of the side view's chat that
   * still has them, as its Review button does. For the extension's own tests.
   */
  async reviewLatest(): Promise<void> {
    const page = this.#side.page;
    const record = this.#side.current;
    const key = Math.max(...record.turns.keys());
    if (page !== undefined && Number.isFinite(key)) {
      await this.#review(page, record.key, key);
    }
  }

  /** Adds a line to the note of a reply's changes, unless the note ends with it already. */
  #addNote(record: ChatRecord, key: number, line: string): void {
    this.#renote(record, key, (now) => {
      const said = now.note;
      const note = said === undefined ? line : said.includes(line) ? said : `${said}\n${line}`;
      return { ...now, note };
    });
  }

  /**
   * The person asked to see what a reply changed, each file before the
   * reply beside what it is now, in the editor. The engine is asked what
   * each file was and is; what cannot be shown is named in the note. When
   * the engine keeps nothing of the reply any more, nothing can be
   * reviewed or discarded, and the note says so for good.
   */
  async #review(page: PageState, chat: unknown, key: number): Promise<void> {
    const found = this.#discardable(page, chat, key);
    const backend = this.#chat;
    const actions = this.#actions;
    if (
      found === undefined ||
      backend.review === undefined ||
      backend.turnFile === undefined ||
      actions?.showChanges === undefined ||
      found.record.asked.has(key) ||
      this.#reviewing.has(found.turn)
    ) {
      return;
    }
    const { record, turn } = found;
    let result: ChatTurnReviewResult;
    this.#reviewing.add(turn);
    try {
      result = await backend.review(turn);
    } catch (error) {
      // A discard that ended meanwhile has said what it has to say.
      if (record.turns.get(key) !== turn) {
        return;
      }
      if (error instanceof ChatError && error.code === CoreErrorCode.NothingToUndo) {
        record.turns.delete(key);
        record.left.delete(key);
        this.#renote(record, key, (now) => ({
          ...settled(now),
          note: 'iCode no longer keeps what this reply changed, so it cannot be shown or put back.',
          final: true,
        }));
      } else {
        this.#addNote(
          record,
          key,
          error instanceof Error ? error.message : 'The changes could not be shown.',
        );
      }
      return;
    } finally {
      this.#reviewing.delete(turn);
    }
    // Looked at again: a reply, a switch or a discard may have begun meanwhile.
    if (this.#discardable(page, chat, key)?.turn !== turn) {
      return;
    }
    const plan = planReview(result, (root, path) => this.#changes?.unsaved(root, path) ?? false);
    if (plan.skipped.length > 0) {
      this.#addNote(
        record,
        key,
        `${plan.rows.length === 0 ? 'Nothing of this reply can be shown side by side' : 'Not shown'}:\n${plan.skipped.join('\n')}`,
      );
    }
    if (plan.rows.length === 0) {
      return;
    }
    try {
      await actions.showChanges({
        title: 'Changes of this message',
        owner: reviewOwner(turn),
        files: plan.rows.map((row) => ({
          root: row.root,
          path: row.path,
          name: row.name,
          now: row.now,
          before:
            row.before === undefined
              ? undefined
              : {
                  size: row.before,
                  read: () =>
                    backend.turnFile?.(turn, result.checkpoint, row.root, row.path) ??
                    Promise.reject(new Error('it cannot be read')),
                },
        })),
        failed: (line) => {
          // A read that fails because a later reply runs says nothing of this one.
          if (record.running === undefined && record.turns.get(key) === turn) {
            this.#addNote(record, key, `Not shown: ${line}`);
          }
        },
      });
    } catch {
      this.#addNote(record, key, 'The changes could not be shown.');
    }
  }

  /** Takes back every question about a discard that is shown in a chat. */
  #withdrawQuestions(record: ChatRecord): void {
    for (const key of [...record.asked.keys()]) {
      record.asked.delete(key);
      this.#renote(record, key, settled);
    }
  }

  /** The person saw the files and said to put them back, with or without the uncertain ones. */
  async #confirmDiscard(
    page: PageState,
    chat: unknown,
    key: number,
    uncertain: boolean,
  ): Promise<void> {
    const found = this.#discardable(page, chat, key);
    const asked = found?.record.asked.get(key);
    if (found === undefined || asked === undefined) {
      return;
    }
    found.record.asked.delete(key);
    // A yes to the uncertain files counts only when every one of them was named.
    const named = asked.question.unsure.length === asked.question.unsureCount;
    await this.#discard(found.record, key, found.turn, asked.kept, uncertain && named);
  }

  /** The person saw the files and said to leave them. */
  #cancelDiscard(place: Place, chat: unknown, key: number): void {
    const record = place.current;
    if (chat === record.key && record.asked.delete(key)) {
      this.#renote(record, key, settled);
    }
  }

  /**
   * Puts back the files of a reply that `kept` lists, and tells the page
   * what became of them.
   */
  async #discard(
    record: ChatRecord,
    key: number,
    turn: TurnRef,
    kept: ChatUndoFilesResult,
    uncertain: boolean,
  ): Promise<void> {
    if (this.#chat.discard === undefined) {
      return;
    }
    // What a review shows of the reply's earlier files is read no more.
    this.#actions?.endReviews?.(reviewOwner(turn));
    this.#discarding = true;
    try {
      const undone = await this.#chat.discard(
        turn,
        kept,
        (root, path) => this.#changes?.unsaved(root, path) ?? false,
        uncertain,
      );
      const left = leftAfter(record.left.get(key), undone);
      const lines = [...left.forGood, ...left.forNow.values()];
      const over = left.forNow.size === 0;
      if (over) {
        record.turns.delete(key);
        record.left.delete(key);
      } else {
        record.left.set(key, left);
      }
      this.#renote(record, key, (now) => ({
        key,
        files: now.files,
        ...(lines.length === 0
          ? { state: 'discarded' }
          : { state: 'partly', note: lines.join('\n'), ...(over ? { final: true } : {}) }),
      }));
    } catch (error) {
      this.#discardFailed(record, key, error);
    } finally {
      this.#discarding = false;
    }
  }

  /** Tells the page what became of the changes of a reply, when it shows that chat. */
  #tellChanges(record: ChatRecord, changes: ChangesNote): void {
    this.#postFor(record, { type: 'changes', chat: record.key, changes });
  }

  /**
   * Posts a message about a chat to the page while it shows that chat, or
   * will show it once it reads the message: the page reads them in order.
   */
  #postFor(record: ChatRecord, message: PanelMessage): void {
    this.#pageShowing(record)?.port.post(message);
  }

  /** The page that shows a chat, or will show it once it reads what it was sent. */
  #pageShowing(record: ChatRecord): PageState | undefined {
    return [...this.#pages.values()].find(
      (page) => (page.pending?.record.key ?? page.key) === record.key,
    );
  }

  /** What a chat is doing now. */
  #activityOf(record: ChatRecord): ChatActivity | undefined {
    const { running } = record;
    return running === undefined ? undefined : running.waiting() ? 'waiting' : 'working';
  }

  /** Tells the page and the editor what a chat is doing, when that changed. */
  #tellActivity(record: ChatRecord): void {
    const state = this.#activityOf(record);
    if (state === record.told) {
      return;
    }
    record.told = state;
    this.#broadcast({
      type: 'chatState',
      key: record.key,
      ...(state === undefined ? {} : { state }),
    });
    let working = 0;
    let waiting = 0;
    for (const one of this.#records.values()) {
      if (one.told === 'working') {
        working += 1;
      } else if (one.told === 'waiting') {
        waiting += 1;
      }
    }
    this.#actions?.working?.({ working: working + waiting, waiting });
  }

  /**
   * For an engine that keeps what is needed to discard the changes of the
   * latest reply that changed files, and of no reply before it: the notes
   * of the earlier replies say so from now on.
   */
  #closeEarlierChanges(record: ChatRecord): void {
    for (const key of record.turns.keys()) {
      const at = record.entries.findIndex(
        (entry) => entry.kind === 'reply' && entry.changes?.key === key,
      );
      const entry = record.entries[at];
      if (entry?.kind === 'reply' && entry.changes !== undefined) {
        const changes: ChangesNote = { ...settled(entry.changes), final: true };
        record.entries[at] = { ...entry, changes };
        this.#tellChanges(record, changes);
      }
    }
    record.turns.clear();
    record.left.clear();
    record.asked.clear();
  }

  /** Stops the reply a chat is writing. Its waiting changes are refused first. */
  #stop(record: ChatRecord): void {
    if (record.running !== undefined) {
      record.running.end();
      record.line.cancel();
    }
  }

  /** Copies text for the page and tells it whether the copy succeeded. */
  #copy(port: PanelPort, id: number, text: string): void {
    const answer = (ok: boolean): void => {
      if (this.#pages.has(port)) {
        port.post({ type: 'copied', id, ok });
      }
    };
    const actions = this.#actions;
    if (actions === undefined || text.length > MAX_COPY_LENGTH) {
      answer(false);
      return;
    }
    actions.copy(text).then(
      () => {
        answer(true);
      },
      () => {
        answer(false);
      },
    );
  }

  /**
   * Starts a new chat in the side view, or in the tab of a page. The
   * previous chat stays in the list, and a reply it is writing goes on. When
   * the previous chat can no longer be continued, its unsent text moves to
   * the new chat. A page that is not open changes nothing.
   */
  newChat(port?: PanelPort): Promise<NewChatResult> {
    const place = port === undefined ? this.#side : this.#pages.get(port)?.place;
    if (place === undefined) {
      return Promise.resolve('empty');
    }
    return this.#serialize(async (): Promise<NewChatResult> => {
      const { page } = place;
      if (place.current.entries.length === 0) {
        page?.port.post({ type: 'focus' });
        return 'empty';
      }
      const previous = place.current;
      place.current = this.#create();
      if (page !== undefined && place.page === page) {
        await this.#show(page, place.current, previous.lost);
      } else if (previous.lost) {
        // No page carries the text over, so the records do.
        place.current.draft = fullDraft(previous);
        previous.draft = '';
        previous.returns.clear();
      }
      return 'started';
    });
  }

  /**
   * Opens a chat from the list. A reply being written in the chat that was
   * shown goes on. A saved chat that is not a chat of this window is opened
   * from the engine and becomes one.
   */
  open(key: number): Promise<OpenResult> {
    return this.#serialize(() => this.#open(this.#side, key));
  }

  /** Opens a chat from the list in a place. One that another place shows is brought forward there. */
  async #open(place: Place, key: number): Promise<OpenResult> {
    const saved = this.#saved.get(key);
    if (saved !== undefined && !this.#records.has(key)) {
      return this.#openSaved(place, key, saved.chatId);
    }
    const target = this.#records.get(key);
    if (target === undefined) {
      return 'gone';
    }
    // A chat the engine lost when it restarted goes on from what it saved,
    // unless another place shows it.
    if (target.lost && target.savedId !== undefined && (this.#placeOf(target) ?? place) === place) {
      return this.#openSaved(place, key, target.savedId);
    }
    return this.#showIn(place, target);
  }

  /**
   * Shows a chat of this window in a place, unless another place shows it:
   * that place is brought forward. Without a page, the next page there shows it.
   */
  async #showIn(place: Place, target: ChatRecord): Promise<OpenResult> {
    const { page } = place;
    if (target === place.current) {
      page?.port.post({ type: 'focus' });
      return 'current';
    }
    const other = this.#placeOf(target);
    if (other !== undefined) {
      this.#actions?.reveal?.(other.page?.port);
      return 'elsewhere';
    }
    target.lastUsed = this.#now();
    place.current = target;
    if (page !== undefined && place.page === page) {
      await this.#show(page, target, false);
    }
    return 'opened';
  }

  /**
   * Opens a saved chat from the engine as a chat of this window, under the
   * key of its row, and shows it. The chat that was shown stays in the list.
   */
  async #openSaved(place: Place, key: number, chatId: string): Promise<OpenResult> {
    if (this.#chat.openSaved === undefined) {
      return 'gone';
    }
    // Only a row of the list that another window works in now: not one of
    // this window's own chats, as after the engine restarted, nor an old
    // one a window left open when it ended.
    const theirs = isWorkingElsewhere(this.#saved.get(key), this.#now());
    // Opened before anything is set aside: a chat that cannot be opened changes nothing.
    let found: Awaited<ReturnType<NonNullable<ChatBackend['openSaved']>>>;
    try {
      found = await this.#chat.openSaved(chatId);
    } catch (error) {
      if (error instanceof SavedChatInUseError) {
        return this.#openInWindow(place, key, chatId, error.conversationId);
      }
      throw error;
    }
    const { conversation, opened } = found;
    const record: ChatRecord = {
      key,
      entries: chatEntriesOf(opened.entries),
      draft: '',
      returns: new Map(),
      line: this.#chat.chat(conversation),
      running: undefined,
      done: Promise.resolve(),
      lastUsed: this.#now(),
      lost: false,
      context: opened.context === undefined ? undefined : { kind: 'known', ...opened.context },
      turns: new Map(),
      left: new Map(),
      asked: new Map(),
      savedId: chatId,
      ...(opened.saving.state === 'stopped' ? { notSaved: notSavedWords(opened.saving.why) } : {}),
      ...(theirs ? { theirs: true } : {}),
    };
    this.#records.set(key, record);
    this.#saved.delete(key);
    place.current = record;
    const { page } = place;
    if (page !== undefined) {
      await this.#show(page, record, false);
    }
    return 'opened';
  }

  /**
   * Deletes the saved chat of a row of the list: a saved chat, or a chat of
   * this window that is saved and that no place shows. Its row goes. A
   * reply it is writing is stopped first. Gives whether there was such a chat.
   *
   * @throws ChatError when the engine could not delete it.
   */
  deleteChat(key: number): Promise<boolean> {
    return this.#serialize(async () => {
      const record = this.#records.get(key);
      const chatId =
        record === undefined
          ? this.#saved.get(key)?.chatId
          : this.#placeOf(record) !== undefined
            ? undefined
            : record.savedId;
      if (chatId === undefined || this.#chat.deleteSaved === undefined) {
        return false;
      }
      // A saved row may be a chat of this window whose id the list did not
      // know yet: that chat decides, and the shown chat is never deleted.
      const holder = [...this.#records.values()].find((one) => one.savedId === chatId);
      if (holder !== undefined && this.#placeOf(holder) !== undefined) {
        throw new ChatError('The chat that is shown cannot be deleted. Open another chat first.');
      }
      for (const one of new Set([record, holder])) {
        if (one !== undefined) {
          this.#stop(one);
          await one.done;
        }
      }
      await this.#chat.deleteSaved(chatId);
      this.#saved.delete(key);
      this.#savedKeys.delete(chatId);
      // The engine's conversation ended with its chat.
      this.#records.delete(key);
      if (holder !== undefined) {
        this.#records.delete(holder.key);
      }
      return true;
    });
  }

  /**
   * A saved chat that is already a chat of this window, whose saved id the
   * panel had not heard yet: its row goes, and that chat is shown. It is
   * found by its conversation.
   */
  async #openInWindow(
    place: Place,
    row: number,
    chatId: string,
    conversationId: string,
  ): Promise<OpenResult> {
    this.#saved.delete(row);
    const holder =
      [...this.#records.values()].find(
        (record) => record.line.conversation?.id === conversationId,
      ) ?? place.current;
    holder.savedId = chatId;
    return this.#showIn(place, holder);
  }

  /**
   * Shows the chat list in the side view, or in the tab of a page. With no
   * page open in the side view, its next page shows it once it has shown the
   * current chat.
   */
  showHistory(port?: PanelPort): void {
    const page = port === undefined ? this.#side.page : this.#pages.get(port);
    if (page === undefined) {
      this.#historyWanted ||= port === undefined;
    } else {
      void this.#postHistory(page);
    }
  }

  /**
   * Posts the chat list, with the saved chats when the engine gives them in
   * time. Without them it shows the chats of this window, as before.
   */
  async #postHistory(page: PageState): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SAVED_LIST_WAIT_MS);
    });
    await Promise.race([this.refreshSaved(), late]);
    clearTimeout(timer);
    if (this.#pages.get(page.port) === page) {
      page.port.post({
        type: 'history',
        items: chatListItems(this.chats(page.place.side ? undefined : page.port), this.#now()),
      });
    }
  }

  /**
   * Asks the engine for the saved chats, the latest first, and keeps those
   * that are not chats of this window for the list. A failure keeps none.
   */
  async refreshSaved(): Promise<void> {
    let listed: ChatsListResult | undefined;
    try {
      listed = await this.#chat.listSaved?.();
    } catch {
      listed = undefined;
    }
    const mine = new Set([...this.#records.values()].map((record) => record.savedId));
    const saved = new Map<number, SavedChatItem>();
    for (const item of listed?.chats ?? []) {
      if (mine.has(item.chatId)) {
        continue;
      }
      let key = this.#savedKeys.get(item.chatId);
      if (key === undefined) {
        // From the same numbers as the chats of this window, so no two rows share one.
        key = this.#nextKey;
        this.#nextKey += 1;
        this.#savedKeys.set(item.chatId, key);
      }
      saved.set(key, item);
    }
    this.#saved = saved;
  }

  /**
   * The chats of this window that hold anything, and the saved chats of the
   * last list that are not among them, the most recently used first, as the
   * list of a place shows them: that of the side view, or of the tab of a page.
   */
  chats(port?: PanelPort): ChatSummary[] {
    const place = (port === undefined ? undefined : this.#pages.get(port)?.place) ?? this.#side;
    const now = this.#now();
    const saved: ChatSummary[] = [...this.#saved].map(([key, item]) => ({
      key,
      text: item.title,
      lastUsed: item.lastAt,
      current: false,
      notSent: false,
      lost: false,
      ...(isWorkingElsewhere(item, now) ? { elsewhere: 'working' as const } : {}),
      deletable: true,
    }));
    return (
      [...this.#records.values()]
        .filter((record) => record.entries.length > 0 || fullDraft(record).trim() !== '')
        .map((record): ChatSummary => {
          const first = record.entries.find((entry) => entry.kind === 'user');
          const state = this.#activityOf(record);
          return {
            key: record.key,
            text: first?.text ?? fullDraft(record),
            lastUsed: record.lastUsed,
            current: record === place.current,
            notSent: record.entries.length === 0,
            lost: record.lost,
            ...(this.#placeOf(record) === undefined && record.savedId !== undefined
              ? { deletable: true }
              : {}),
            ...(state === undefined ? {} : { state }),
            ...(record.taken === true
              ? { elsewhere: 'taken' as const }
              : record.theirs === true
                ? { elsewhere: 'working' as const }
                : {}),
          };
        })
        .concat(saved)
        // Of two chats used at the same moment, the one begun later comes first.
        .sort((a, b) => b.lastUsed - a.lastUsed || b.key - a.key)
    );
  }

  /**
   * Submits a message as if it had been typed into the panel. Resolves when
   * the page reports what it showed for it. Used by the end-to-end tests.
   */
  async submit(text: string): Promise<SubmitResult> {
    // A page that has just opened is first shown its chat.
    await this.#switches;
    const page = this.#side.page;
    if (page === undefined) {
      return { error: 'The chat panel is not open.' };
    }
    const { port } = page;
    if (text.trim() === '') {
      return { error: 'The message is empty.' };
    }
    const token = this.#nextToken;
    this.#nextToken += 1;
    return new Promise((resolve) => {
      page.waiting.set(token, resolve);
      port.post({ type: 'submit', text, token });
    });
  }

  #create(): ChatRecord {
    const record: ChatRecord = {
      key: this.#nextKey,
      entries: [],
      draft: '',
      returns: new Map(),
      line: this.#chat.chat(),
      running: undefined,
      done: Promise.resolve(),
      lastUsed: this.#now(),
      lost: false,
      context: undefined,
      turns: new Map(),
      left: new Map(),
      asked: new Map(),
      savedId: undefined,
    };
    this.#nextKey += 1;
    this.#records.set(record.key, record);
    return record;
  }

  /** The line of the project rules of a chat, as the page is sent it. */
  #rulesOf(record: ChatRecord): { rules?: RulesLine } {
    const line = rulesLine(record.rules);
    return line === undefined ? {} : { rules: line };
  }

  /**
   * Tells the page to show a chat, and resolves once it has, or has closed.
   * A page that does not confirm in time is loaded again, and the switch goes
   * on without it.
   */
  #show(page: PageState, record: ChatRecord, carry: boolean): Promise<void> {
    const { port } = page;
    const seq = this.#nextSeq;
    this.#nextSeq += 1;
    // The page is given the whole text, so from now on the page holds it.
    foldReturns(record);
    // A reply of the chat the page leaves goes on: the message the page waits for there was taken.
    const left = page.key === undefined ? undefined : this.#records.get(page.key);
    const leftRunning = left?.running?.id;
    const running = record.running === undefined ? undefined : this.#runningNote(record.running);
    return new Promise((resolve) => {
      if (this.#pages.get(port) !== page) {
        // Only a page that is open is shown a chat.
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        if (this.#pages.get(port) === page && page.pending?.seq === seq) {
          this.detach(port);
          port.reload?.();
        }
      }, this.#confirmTimeout);
      page.pending = { seq, record, carry, timer, resolve };
      port.post({
        type: 'show',
        seq,
        key: record.key,
        // The message of a reply being written is the page's to draw, with the reply.
        entries: running === undefined ? [...record.entries] : record.entries.slice(0, -1),
        draft: record.draft,
        carry,
        ...(record.context === undefined ? {} : { context: record.context }),
        ...(record.notSaved === undefined ? {} : { notSaved: record.notSaved }),
        ...this.#rulesOf(record),
        ...(running === undefined ? {} : { running }),
        ...(leftRunning === undefined ? {} : { leftRunning }),
      });
    });
  }

  /** What a reply being written has come to, for a page that shows its chat. */
  #runningNote(running: RunningReply): RunningNote {
    return {
      id: running.id,
      text: running.text,
      parts: running.parts,
      thinking: [...running.blocks].map(([block, one]) => ({
        block,
        summary: one.summary,
        ...(one.elapsedMs === undefined ? {} : { elapsedMs: one.elapsedMs }),
        afterCall: one.afterCall,
      })),
      elapsedMs: Math.max(0, Math.floor(this.#elapsed() - running.started)),
    };
  }

  /** The page confirms a switch, with the final unsent text of the chat it left. */
  #handleSwitched(page: PageState, message: Record<string, unknown>): void {
    const { pending } = page;
    if (pending === undefined || message.seq !== pending.seq) {
      return;
    }
    page.pending = undefined;
    clearTimeout(pending.timer);
    const { left } = message;
    const leftRecord = page.key === undefined ? undefined : this.#records.get(page.key);
    if (
      leftRecord !== undefined &&
      isRecord(left) &&
      left.key === leftRecord.key &&
      typeof left.draft === 'string'
    ) {
      applyDraft(leftRecord, left.draft, left.returned);
      if (pending.carry) {
        // The page kept its composer text for the new chat.
        pending.record.draft = fullDraft(leftRecord);
        leftRecord.draft = '';
        leftRecord.returns.clear();
      }
      // A chat left with nothing in it is not kept.
      if (
        this.#placeOf(leftRecord) === undefined &&
        leftRecord.entries.length === 0 &&
        fullDraft(leftRecord) === ''
      ) {
        this.#records.delete(leftRecord.key);
      }
    }
    page.key = pending.record.key;
    pending.resolve();
  }

  /** The page reports the unsent text of the chat it shows. */
  #handleDraft(page: PageState, message: Record<string, unknown>): void {
    const { chat, text, returned } = message;
    if (typeof chat === 'number' && chat === page.key && typeof text === 'string') {
      const record = this.#records.get(chat);
      if (record !== undefined) {
        applyDraft(record, text, returned);
      }
    }
  }

  /** Runs one switch after the ones before it. */
  #serialize<T>(task: () => Promise<T>): Promise<T> {
    this.#switching += 1;
    const run = async (): Promise<T> => {
      try {
        return await task();
      } finally {
        // Cleared before the caller learns the result, so a message sent
        // right after a switch is accepted.
        this.#switching -= 1;
      }
    };
    const result = this.#switches.then(run);
    this.#switches = result.catch(() => undefined);
    return result;
  }

  #handleSend(page: PageState, message: Record<string, unknown>): void {
    const { port, place } = page;
    const { id, text, token, chat, draft } = message;
    if (typeof id !== 'number' || typeof text !== 'string') {
      return;
    }
    if (typeof token === 'number') {
      page.tokenByRequest.set(id, token);
    }
    const trimmed = text.trim();
    // A send also says what the composer holds after it.
    const shown =
      typeof chat === 'number' && chat === page.key ? this.#records.get(chat) : undefined;
    if (shown !== undefined && typeof draft === 'string') {
      shown.draft = draft;
    }
    // Every request gets an answer, so the page can never wait forever. A
    // refused message was not sent, so the page puts it back into the
    // composer, and the record keeps it until the page says it has.
    const refuse = (reason: string): void => {
      if (shown !== undefined && trimmed !== '') {
        shown.returns.set(id, trimmed);
      }
      this.#recordOutcome(page, id, { error: reason });
      const refused: PanelMessage = { type: 'error', id, message: reason, withdraw: true };
      // Not after a show of another chat: that show took the message back, and
      // a reply of that chat may run with the same number.
      if (shown === undefined) {
        port.post(refused);
      } else {
        this.#postFor(shown, refused);
      }
    };
    if (trimmed === '') {
      refuse('The message is empty.');
    } else if (shown?.running !== undefined) {
      refuse('A reply is still being written. Wait for it or stop it first.');
    } else if (this.#switching > 0) {
      refuse('The chat is being switched. Send the message again in a moment.');
    } else if (this.#discarding) {
      refuse('Changes are being put back. Send the message again in a moment.');
    } else if (chat !== place.current.key || chat !== page.key) {
      refuse('The chat was switched before this message arrived. Send it again.');
    } else if (place.current.lost) {
      refuse(new ConversationLostError().message);
    } else if (place.current.theirs === true) {
      // Asked once: the same message sent again goes.
      place.current.theirs = false;
      refuse(
        'This chat may still be writing a reply in another window. Sending here stops that reply. Send again to go ahead.',
      );
    } else {
      const record = place.current;
      // A question about a discard is not left open over a new reply.
      this.#withdrawQuestions(record);
      // A chat is sent whole with its next message. When that goes to
      // another place than its last one did, the person is told, however
      // the chat was reached: after another key was chosen, or from the list.
      const to = this.#destination;
      if (to !== undefined) {
        if (record.sentTo !== undefined && record.sentTo !== to) {
          this.#actions?.say?.(
            `This chat now goes to ${to}. Its earlier messages are sent there too.`,
          );
        }
        record.sentTo = to;
      }
      record.entries.push({ kind: 'user', text: trimmed });
      record.lastUsed = this.#now();
      record.done = this.#run(id, trimmed, record, this.#elapsed()).finally(() => {
        this.refreshEffortChoices();
      });
    }
  }

  /**
   * The person wrote a message while a command of the reply of the chat the
   * page shows waited for them: it is their answer to that command, and to
   * no other. A message that comes when the command no longer waits is no
   * answer, and goes back to the page.
   */
  #handleAnswer(page: PageState, message: Record<string, unknown>): void {
    const { id, call, chat, text } = message;
    if (typeof id !== 'number' || typeof text !== 'string') {
      return;
    }
    const said = text.trim();
    const running =
      typeof chat === 'number' && chat === page.key ? this.#records.get(chat)?.running : undefined;
    const taken =
      said !== '' && running?.id === id && typeof call === 'number' && running.say(call, said);
    if (!taken && said !== '') {
      page.port.post({ type: 'unanswered', id, text: said });
    }
  }

  /**
   * Answers the command the chat in the side view asks about now with a
   * message, as writing it into the message box and sending it does. Gives
   * whether a command waited for it. Used by the end-to-end tests.
   */
  answerCommand(text: string): boolean {
    const running = this.#side.current.running;
    const call = running?.asking();
    return running !== undefined && call !== undefined && running.say(call, text.trim());
  }

  /**
   * Runs one request and records it in the chat it was sent in, whatever
   * happens to the page. Its pieces and its outcome go to the page while
   * it shows that chat.
   */
  async #run(id: number, text: string, record: ChatRecord, started: number): Promise<void> {
    const post = (message: PanelMessage): void => {
      this.#postFor(record, message);
    };
    // The changes the person is asked about now, by tool request.
    const asked = new Map<
      number,
      { readonly question: ChangeQuestion; readonly give: (answer: ChangeAnswer) => void }
    >();
    // The commands the person is asked about now, by tool request.
    const askedCommands = new Map<
      number,
      { readonly question: CommandQuestion; readonly give: (answer: unknown) => void }
    >();
    /** Whether a change was shown as one that waits. */
    const shown = new Set<number>();
    let over = false;
    const noteChange = (question: ChangeQuestion, waiting: boolean): void => {
      const step: ToolStep = {
        call: question.call,
        step: 'change',
        name: question.name,
        change: question.change,
        waiting,
        must: alwaysAsked(question),
      };
      running.parts = withTool(running.parts, step);
      post({ type: 'tool', id, ...step });
      this.#tellActivity(record);
    };
    const decisions = new TurnChangeDecisions({
      mode: () => this.#mode,
      unsaved: (root, path) => this.#changes?.unsaved(root, path) ?? false,
      showPerson: (question, answer) => {
        // One tool request makes one change, and is asked about once.
        if (asked.has(question.call)) {
          throw new Error('a change of this tool request waits already');
        }
        asked.set(question.call, { question, give: answer });
        shown.add(question.call);
        noteChange(question, true);
        return () => {
          asked.delete(question.call);
          noteChange(question, false);
        };
      },
    });
    const onChange = async (question: ChangeQuestion): Promise<ApprovalAnswer> => {
      const decision = await decisions.decide(question);
      // A change that was answered without the person is shown as well.
      if (!shown.has(question.call) && !over) {
        noteChange(question, false);
      }
      return decision;
    };
    const noteCommand = (question: CommandQuestion, waiting: boolean, said?: string): void => {
      const allowing = partsToAllow(question) ?? [];
      const step: ToolStep = {
        call: question.call,
        step: 'command',
        name: question.name,
        command: question.command.command,
        waiting,
        always: allowing.length > 0,
        ...(question.command.question === undefined ? {} : { question: question.command.question }),
        // The engine has their words read before anything runs.
        ...(said === undefined ? {} : { reading: true }),
        ...(question.command.background === true ? { background: true } : {}),
        ...(allowing.length === 0 ? {} : { parts: allowing.map(partWords) }),
        ...(said === undefined ? {} : { said }),
      };
      running.parts = withTool(running.parts, step);
      post({ type: 'tool', id, ...step });
      this.#tellActivity(record);
    };
    const commandDecisions = new TurnCommandDecisions({
      allowed: (root) => this.#changes?.commands?.allowed(root) ?? [],
      allow: (root, allowed) => this.#changes?.commands?.allow(root, allowed),
      unasked: () => this.#mode === 'auto',
      showPerson: (question, answer) => {
        // One tool request runs one command, and is asked about once.
        if (askedCommands.has(question.call) || asked.has(question.call)) {
          throw new Error('this tool request waits already');
        }
        askedCommands.set(question.call, { question, give: answer });
        noteCommand(question, true);
        return () => {
          askedCommands.delete(question.call);
          noteCommand(question, false);
        };
      },
    });
    const onCommand = (question: CommandQuestion): Promise<CommandDecision> =>
      commandDecisions.decide(question);
    const end = (): void => {
      over = true;
      decisions.end();
      commandDecisions.end();
    };
    // Read by the steps above only once the reply runs.
    const running: RunningReply = {
      id,
      text,
      started,
      parts: [],
      blocks: new Map(),
      waiting: () => asked.size > 0 || askedCommands.size > 0,
      answer: (call, answer) => {
        const waits = asked.get(call);
        if (waits !== undefined) {
          // An answer that is none for a change is none: the change goes on waiting.
          const known = CHANGE_ANSWERS.find((one) => one === answer);
          if (known !== undefined) {
            asked.delete(call);
            waits.give(known);
            noteChange(waits.question, false);
          }
        }
      },
      say: (call, said) => {
        const command = askedCommands.get(call);
        if (command === undefined || said === '') {
          return false;
        }
        askedCommands.delete(call);
        // Whether it is a yes is for the engine to have read.
        command.give({ typed: said });
        // Their message is shown as theirs, with the command it answered.
        noteCommand(command.question, false, said);
        return true;
      },
      asking: () => askedCommands.keys().next().value,
      modeChanged: () => {
        decisions.modeChanged();
      },
      restEnded: () => {
        decisions.restEnded();
      },
      end,
    };
    record.running = running;
    this.#tellActivity(record);
    const { blocks } = running;
    let reply = '';
    /** The parts, for a reply in which a tool was asked for. */
    const steps = (): { parts?: readonly ReplyPart[] } =>
      usedTools(running.parts) ? { parts: running.parts } : {};
    /** The note of what the reply changed in the files, kept with the turn it can be discarded by. */
    const changed = (
      turn: TurnRef | undefined,
      told: ChangedByTurn | undefined,
    ): { changes?: ChangesNote } => {
      // The engine says what the reply changed: it also knows what a command did.
      if (told === undefined || turn === undefined) {
        return {};
      }
      const { files } = told;
      if (told.only === true) {
        this.#closeEarlierChanges(record);
      }
      const key = this.#nextChanges;
      this.#nextChanges += 1;
      record.turns.set(key, turn);
      return { changes: { key, files, state: 'kept' } };
    };
    let kept: { changes?: ChangesNote } = {};
    let outcome: ChatOutcome;
    let lost = false;
    /** The time the request took, kept with the chat so that a reopened chat shows it again. */
    let elapsedMs = 0;
    const since = (from: number): number =>
      // Rounded down, like a timer: a time is never shown longer than it was.
      Math.max(0, Math.floor(this.#elapsed() - from));
    const measure = (): void => {
      elapsedMs = since(started);
    };
    // Anything late or out of order in the thinking is ignored. The core
    // measures and reports all of this with its answer. What is gathered
    // here is used only when no answer of the core arrives, as when it
    // stops in the middle of a reply.
    const onThinking = (step: ThinkingStep): void => {
      const block = blocks.get(step.block);
      if (step.step === 'start') {
        if (block === undefined) {
          // The thinking follows the tool requests asked for so far.
          const afterCall = running.parts.filter((part) => part.kind === 'tool').length;
          blocks.set(step.block, { summary: '', from: this.#elapsed(), afterCall });
          post({ type: 'thinking', id, block: step.block, step: 'start', afterCall });
        }
      } else if (block === undefined || block.elapsedMs !== undefined) {
        return;
      } else if (step.step === 'text') {
        block.summary += step.text;
        post({ type: 'thinking', id, block: step.block, step: 'text', text: step.text });
      } else {
        // The time of a stretch of thinking is the core's.
        block.elapsedMs = step.elapsedMs;
        post({
          type: 'thinking',
          id,
          block: step.block,
          step: 'end',
          elapsedMs: block.elapsedMs,
        });
      }
    };
    /** The thinking of the request, with every block that is still open ended now. */
    const thought = (): { thinking?: ThinkingNote[] } => {
      const notes = [...blocks.values()].map((block) => ({
        summary: block.summary,
        elapsedMs: block.elapsedMs ?? since(block.from),
        afterCall: block.afterCall,
      }));
      return notes.length === 0 ? {} : { thinking: notes };
    };
    let notes: { thinking?: ThinkingNote[] };
    /** What the core measured replaces what was measured here. */
    const useTiming = (told: { elapsedMs?: number; thinking?: readonly ThinkingNote[] }): void => {
      if (told.elapsedMs !== undefined) {
        elapsedMs = told.elapsedMs;
        // The core's list is in the order the blocks started, as is the one
        // here: each of its notes keeps the place its block had in the reply.
        const placed = [...blocks.values()];
        notes =
          told.thinking === undefined
            ? {}
            : {
                thinking: told.thinking.map((note, at) => {
                  const afterCall = note.afterCall ?? placed[at]?.afterCall;
                  return afterCall === undefined ? note : { ...note, afterCall };
                }),
              };
      }
    };
    try {
      let ended: ReplyEnd;
      try {
        ended = await record.line.send(
          text,
          (piece) => {
            running.parts = withText(running.parts, piece);
            reply = textOf(running.parts);
            post({ type: 'text', id, text: piece });
          },
          onThinking,
          (step) => {
            running.parts = withTool(running.parts, step);
            post({ type: 'tool', id, ...step });
          },
          onChange,
          onCommand,
          (chatId) => {
            // Known from the start of the turn, so the list shows the chat once.
            record.savedId = chatId;
          },
        );
      } finally {
        // On every way the request ends, no change waits any longer.
        end();
        // A request that was only ever written goes with the reply's end.
        running.parts = withoutDrafts(running.parts);
        reply = textOf(running.parts);
      }
      const { stopReason, context } = ended;
      record.savedId = ended.chatId ?? record.savedId;
      record.notSaved = ended.notSaved === undefined ? undefined : notSavedWords(ended.notSaved);
      record.taken ||= ended.notSaved === 'taken';
      record.rules = ended.rules;
      measure();
      notes = thought();
      useTiming(ended);
      outcome = { text: reply, stopReason };
      kept = changed(ended.turn, ended.changes);
      record.entries.push({
        kind: 'reply',
        text: reply,
        stopReason,
        elapsedMs,
        ...notes,
        ...steps(),
        ...kept,
      });
      // An old size is never kept: the model or its limit may have changed
      // since it was counted, and nothing here can tell.
      record.context =
        context === undefined ? { kind: 'unavailable' } : { kind: 'known', ...context };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The request failed.';
      measure();
      notes = thought();
      if (error instanceof ChatError) {
        useTiming(error.timing);
        record.savedId = error.chatId ?? record.savedId;
        // Only an answer of the engine says how saving stands: a failure on
        // the way, such as a core that stopped, leaves the line as it was.
        // The same holds for the rules: an answer of the engine without them says there are none.
        if (
          error.notSaved !== undefined ||
          error.chatId !== undefined ||
          error.rules !== undefined
        ) {
          record.notSaved =
            error.notSaved === undefined ? undefined : notSavedWords(error.notSaved);
          record.taken ||= error.notSaved === 'taken';
          record.rules = error.rules;
        }
      }
      outcome = { error: message };
      // A failed request leaves an estimate that can no longer be trusted,
      // for the same reason. A chat that had none still has none.
      if (record.context !== undefined) {
        record.context = { kind: 'unavailable' };
      }
      if (error instanceof ConversationLostError) {
        // Nothing was sent. The message leaves the chat and goes back to the composer.
        lost = true;
        record.lost = true;
        record.entries.pop();
        record.entries.push({ kind: 'error', text: message });
      } else {
        // What was written, thought and done before the failure stays readable.
        if (reply !== '' || notes.thinking !== undefined || usedTools(running.parts)) {
          kept =
            error instanceof ChatError
              ? changed(error.turn, error.changes)
              : changed(undefined, undefined);
          record.entries.push({ kind: 'reply', text: reply, ...notes, ...steps(), ...kept });
        }
        record.entries.push({ kind: 'error', text: message, elapsedMs });
      }
    }
    record.running = undefined;
    record.lastUsed = this.#now();
    this.#tellActivity(record);
    // The page shows the chat, or will once it reads this: it is told how the reply ended.
    const page = this.#pageShowing(record);
    const told = page !== undefined;
    if (lost) {
      // The page puts the message back into its composer and says so. A page
      // that is leaving the chat reports its composer text without it, so the
      // record keeps it apart until the chat is shown again. Without the page,
      // the record holds it as unsent text.
      if (told || [...this.#pages.values()].some((one) => one.key === record.key)) {
        record.returns.set(id, text);
      } else {
        record.draft = joinDraft(text, record.draft);
      }
    }
    if (!told) {
      return;
    }
    this.#recordOutcome(page, id, outcome);
    const known = {
      ...(record.context === undefined ? {} : { context: record.context }),
      ...(record.notSaved === undefined ? {} : { notSaved: record.notSaved }),
      ...this.#rulesOf(record),
    };
    if ('error' in outcome) {
      post(
        lost
          ? { type: 'error', id, message: outcome.error, withdraw: true, ...known }
          : {
              type: 'error',
              id,
              message: outcome.error,
              elapsedMs,
              ...notes,
              ...steps(),
              ...known,
              ...kept,
            },
      );
    } else {
      post({
        type: 'end',
        id,
        stopReason: outcome.stopReason,
        elapsedMs,
        ...notes,
        ...steps(),
        ...known,
        ...kept,
      });
    }
  }

  /** The page reports what it displayed once a request had ended. */
  /**
   * Keeps the outcome of a request until the page reports whether it displayed
   * it. A submission waits for that report only for a while: after that it is
   * settled with the outcome and no display text.
   */
  #recordOutcome(page: PageState, id: number, outcome: ChatOutcome): void {
    page.outcomes.set(id, outcome);
    if (page.tokenByRequest.has(id)) {
      page.displayTimers.set(
        id,
        setTimeout(() => {
          this.#finishDisplay(page, id, undefined);
        }, this.#displayTimeout),
      );
    }
  }

  /** The page reports what it displayed for a request, or that it displayed nothing. */
  #handleShown(page: PageState, message: Record<string, unknown>): void {
    const { id, text } = message;
    if (typeof id !== 'number') {
      return;
    }
    this.#finishDisplay(
      page,
      id,
      message.type === 'shown' && typeof text === 'string' ? text : undefined,
    );
  }

  /** Settles a submission with its outcome, and what the page displayed when it said. */
  #finishDisplay(page: PageState, id: number, shown: string | undefined): void {
    const outcome = page.outcomes.get(id);
    const token = page.tokenByRequest.get(id);
    page.outcomes.delete(id);
    page.tokenByRequest.delete(id);
    const timer = page.displayTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      page.displayTimers.delete(id);
    }
    if (outcome !== undefined && token !== undefined) {
      this.#settle(page, token, shown === undefined ? outcome : { ...outcome, shown });
    }
  }

  #settle(page: PageState, token: number, result: SubmitResult): void {
    const resolve = page.waiting.get(token);
    page.waiting.delete(token);
    resolve?.(result);
  }
}
