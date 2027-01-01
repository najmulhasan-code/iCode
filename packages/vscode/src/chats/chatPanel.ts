import {
  type AddedState,
  type ChangedByTurn,
  type ChatTurnLinesResult,
  type ChatTurnReviewResult,
  type ChatsListResult,
  type ChatsOpenResult,
  type Drawing,
  type DrawingProblem,
  isChatDrawnParams,
  MAX_CHAT_TITLE,
  type RulesInUse,
  type SavedChatItem,
  type StopReason,
  type TurnFile,
} from '@icode/protocol';
import {
  type ChangeDecision,
  type ChangeQuestion,
  TurnChangeDecisions,
} from '../approval/changeDecisions';
import { chatListItems } from './chatList';
import {
  type AllowedCommand,
  type CommandQuestion,
  partsToAllow,
  partWords,
  TurnCommandDecisions,
  type CommandDecision,
} from '../approval/commandDecisions';
import {
  CHANGE_MODES,
  type ChangeMode,
  type ChangedLines,
  type ChangesNote,
  KEY_PROVIDERS,
  type KeyProvider,
  type KeysNote,
  type Level,
  type ModelAccess,
  OLD_KEY_PLACES,
  type OldKeyPlace,
  type ModelsNote,
  OWN_NUMBERS,
  type ReturnedText,
  type SentNote,
  type SentPart,
  type WaitingNote,
  type ChatActivity,
  type ChatEntry,
  type ContextState,
  type PanelMessage,
  type PictureAsked,
  type PickedModel,
  type ReplyPart,
  type RulesLine,
  type RunningNote,
  type ThinkingNote,
  type ToolStep,
  isLevel,
  isLevels,
  isPageNumber,
  textOf,
  usedTools,
  whyNotSent,
  withSent,
  withText,
  withTool,
  withoutDrafts,
  wordsOf,
} from '../panelProtocol';
import { KEY_PLACES, type KeyPlace, MAX_ADDRESS } from '../keys/keyRules';

/** The longest key or address a page may pass on. What is longer is no key and no address. */
const LONGEST_TYPED = MAX_ADDRESS + 64;
import {
  ChatError,
  ChatWentOnError,
  ConversationLostError,
  SavedChatInUseError,
} from './chatErrors';
import type { ChatLine, ConversationRef, ReplyEnd, ThinkingStep, TurnRef } from './chatSession';
import { validateLink } from '../links/links';
import type { SaveEnd } from '../drawing/pictureFile';
import { withRedrawn } from '../drawing/redrawn';
import { folderNames, planReview } from '../changes/reviewPlan';
import { rulesLine } from './rulesLine';
import { STILL_WRITTEN, chatEntriesOf, endedHereWords, notSavedWords } from './savedChats';

export type { ChatEntry, ChatListItem, PanelMessage } from '../panelProtocol';

/** How one message sent from the panel ended. */
export type ChatOutcome =
  { readonly text: string; readonly stopReason: StopReason } | { readonly error: string };

/** What a test learns about one submission: how it ended and what the page showed for it. */
export type SubmitResult = ChatOutcome & { readonly shown?: string };

/** One open page of the chat panel. */
export interface PanelPort {
  post(message: PanelMessage): void;
  /** Whether the page is seen now. Without it, it is. */
  visible?(): boolean;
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
  /** The levels of the model in use, or nothing when they are not known. Never rejects. */
  effortLevels?(): Promise<readonly Level[] | undefined>;
  /** Deletes a saved chat. */
  deleteSaved?(chatId: string): Promise<void>;
  /** Opens a saved chat as a conversation of the engine, without making it the current one. */
  openSaved?(
    chatId: string,
  ): Promise<{ readonly conversation: ConversationRef; readonly opened: ChatsOpenResult }>;
  /** Lets the engine go of a conversation; its saved chat stays. */
  close?(conversation: ConversationRef): Promise<void>;
  /** Which files a turn changed, by how many lines, and what is there now. */
  review?(turn: TurnRef): Promise<ChatTurnReviewResult>;
  /** What one file of a turn held before it. */
  turnFile?(turn: TurnRef, root: string, path: string): Promise<Uint8Array>;
  /** Which lines a turn changed in one of its files. */
  turnLines?(turn: TurnRef, root: string, path: string): Promise<ChatTurnLinesResult>;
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
   * Another window is in it: `working`, it writes a reply in it; `taken`,
   * it took this window's chat over.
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

/** What the controller may do in the editor on the page's behalf. */
export interface PanelActions {
  /** Puts text on the clipboard. Rejects when it could not. */
  copy(text: string): Promise<void>;
  /** Saves a file made of a picture where the person says. It looks at what the page sent. */
  savePicture?(message: Record<string, unknown>): Promise<SaveEnd>;
  /** Opens a picture large. It looks at what the page sent. */
  openPicture?(message: Record<string, unknown>): void;
  /** Opens a web or mail address that has passed the link check. */
  openLink(url: string): void;
  /** Opens a file of the workspace in the editor: a folder as the engine was given it, and the path from it. */
  openFile?(root: string, path: string): void;
  /** Opens a file by its name in a chat, at a line when one is given: a path from the first folder of the workspace, or a whole one. */
  openNamed?(path: string, line?: number): void;
  /** Tells the person something they should know, beside the chat. */
  say?(message: string): void;
  /** Shows files side by side in the editor: each before a reply, and now. */
  showChanges?(shown: ShownChanges): Promise<void>;
  /** Lets go of the earlier files shown of a reply: none is read from then on. */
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
    /** The person picked a model of the list, or typed a name. */
    pick(name: string, choice: PickedModel): void;
    /** The person left the list. */
    close(): void;
  };
}

/** What is shown side by side in the editor of the files a reply changed. */
export interface ShownChanges {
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

/** The name the earlier files of one reply are known by, which no other reply's have. */
export function reviewOwner(turn: TurnRef): string {
  return JSON.stringify([turn.generation, turn.conversationId, turn.requestId]);
}

/**
 * What the controls under the message box last showed: the model in use, the
 * level chosen for it and the levels it has. Kept between starts, so that a
 * page shows them all at once when it opens, before the engine is asked
 * again. It holds names only, never a key.
 */
export interface LastSeen {
  readonly access: ModelAccess;
}

/** Whether a value read back from storage is a {@link LastSeen}. */
function isLastSeen(value: unknown): value is LastSeen {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { access } = value as Record<string, unknown>;
  if (typeof access !== 'object' || access === null) {
    return false;
  }
  const { provider, hasKey, model, id, level, levels } = access as Record<string, unknown>;
  return (
    typeof provider === 'string' &&
    typeof hasKey === 'boolean' &&
    (model === undefined || typeof model === 'string') &&
    (id === undefined || typeof id === 'string') &&
    (level === undefined || isLevel(level)) &&
    (levels === undefined || isLevels(levels))
  );
}

/** Where {@link LastSeen} is kept between starts. */
export interface LastSeenStore {
  readonly read: () => unknown;
  readonly keep: (seen: LastSeen) => void;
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
  /** The person stopped it. What they send from then on is for the next reply. */
  stopped: boolean;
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
  /**
   * The message the person wrote while the command or the change of one tool
   * request waited for them. Gives whether it was taken as the answer: it is
   * not when that request does not wait.
   */
  readonly say: (call: number, text: string) => boolean;
  /** The tool request the person is asked about now, if any. */
  readonly asking: () => number | undefined;
  /** The engine took a message the person sent meanwhile, and knows it by this number. */
  readonly added: (item: SentItem, message: number) => void;
  /** Waits for something asked of the engine about such a message before the reply counts as ended. */
  readonly awaits: (asked: Promise<void>) => void;
  /** The person switched the mode in this chat. */
  readonly modeChanged: () => void;
  /** Nothing more is accepted for this request. */
  readonly end: () => void;
}

/** A message the person sent while a reply was written, for as long as it waits. */
interface SentItem {
  /** The number it is known by in its chat. */
  readonly key: number;
  readonly text: string;
  state: 'unread' | 'next';
  /** The number the engine knows it by, once it took it. */
  message?: number;
  /** Settles once the engine said whether it took it. */
  asked: Promise<void>;
  /** It was sent after the person stopped the reply, so it begins the next one. */
  afterStop?: true;
  /** The person asked for it back, to change it or to be rid of it. */
  leaving?: 'edit' | 'remove';
  /** They did when the model had read it already. */
  late?: true;
}

/** How a message the model read is shown in the reply. */
function sentPart({ key, text, late }: SentItem, state?: SentPart['state']): SentPart {
  return {
    kind: 'sent',
    key,
    text,
    ...(state === undefined ? {} : { state }),
    ...(late === undefined ? {} : { late }),
  };
}

/** Messages in the order they were sent. */
const inOrder = <T extends { readonly key: number }>(items: readonly T[]): readonly T[] =>
  items.toSorted((one, other) => one.key - other.key);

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
  readonly returns: Map<number, ReturnedText>;
  /** The chat's own line to the engine, with its conversation once it has one. */
  line: ChatLine;
  /** The reply that is being written, while one is. */
  running: RunningReply | undefined;
  /**
   * What the person sent while a reply is written, until the model reads it
   * or it begins a reply of its own. Empty while no reply is written.
   *
   * It is kept here and not in the page: the reply goes on without a page,
   * and so does what waits for it. It is given to the engine at once, for
   * the model to read between two steps. When the reply ends, what was not
   * read begins the next one, and after it each message the model kept for
   * later. When it is stopped or fails, all that waits goes back to the
   * composer.
   */
  sent: SentItem[];
  /** The highest number of a message that was sent so. */
  lastSent: number;
  /**
   * A reply was begun here by itself, and the page has sent nothing since
   * that began another. What it sends next can have left before it heard.
   */
  beganHere?: boolean;
  /** The chat is being deleted: nothing more begins in it. */
  leaving?: boolean;
  /** Settles when the reply that was written last has ended and been recorded. */
  done: Promise<void>;
  /** What the page and the editor were last told the chat is doing. */
  told?: ChatActivity | undefined;
  lastUsed: number;
  /** The host the last message of the chat went to. */
  sentTo?: string;
  lost: boolean;
  /** Why it cannot be continued, when that is not a restart of the engine. */
  lostWords?: string;
  /** How full the context is, once a reply has ended. */
  context: ContextState | undefined;
  /**
   * The replies that changed files, by the number their notes carry: the
   * turn in the engine, and the files as the page has them listed.
   */
  readonly changed: Map<number, { readonly turn: TurnRef; files: readonly TurnFile[] }>;
  /** A reply of it changed files: the engine keeps how they were for as long as it has the conversation. */
  changedFiles: boolean;
  /** The saved chat the engine keeps it in, once the engine said so. */
  savedId: string | undefined;
  /** Why the chat is not saved, as the engine said with its last answer, when it is not. */
  notSaved?: string | undefined;
  /** Another window took the chat over: it saves the chat from then on. */
  taken?: boolean;
  /**
   * Opened while another window wrote a reply in it. Before a message goes,
   * it is opened again, since that reply went on.
   */
  theirs?: boolean;
  /** The person was told that sending stops the reply of the other window. */
  toldTheirs?: boolean;
  /** The project rules the engine gave the model with its last answer, when there were any. */
  rules?: RulesInUse | undefined;
}

/** Said once when a message would stop a reply another window writes. */
const STOPS_THEIRS =
  'Another window is writing a reply in this chat, so your message was not sent. It is back in the message box. Send it again to stop that reply and go on here.';

/** How long the list waits for the saved chats before it shows the chats of this window alone. */
const SAVED_LIST_WAIT_MS = 2000;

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
  /** The questions about drawings the page has not answered, each with who waits for it. */
  readonly drawings: Map<number, (problems: unknown) => void>;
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

/** The unsent text of a chat, with the text of messages not yet given back to the page. */
function fullDraft(record: ChatRecord): string {
  const words = wordsOf(inOrder([...record.returns.values()]));
  return words === '' ? record.draft : joinDraft(words, record.draft);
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
 * Typed text is never lost. A message that is not sent stays in the record
 * of its chat until the page reports the text back in its composer.
 *
 * The page is not trusted. Only a well-formed request is acted on, and one
 * about a chat or a saved key only when this window knows it. A link is
 * checked again before it is opened, and a file named in a chat opens only
 * inside the folders of the workspace. The page is iCode's own, and the yes
 * of the person is taken from it.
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
  /** The size of text in chats, in pixels, once it was told. */
  #textSize: number | undefined;
  readonly #displayTimeout: number;
  #nextToken = 1;
  #access: ModelAccess | undefined;
  readonly #lastSeen: LastSeenStore | undefined;
  /** Counts the questions about the levels: only the latest answer is kept. */
  #levelsAsked = 0;
  /** The levels were to be asked while no page was open: they are asked when one opens. */
  #levelsWanted = false;
  #destination: string | undefined;
  /** The saved keys as the page lists them, once they are known. */
  #keys: KeysNote | undefined;
  /** Set when the list of keys was asked for while no page was open. */
  #keysWanted = false;
  /** The saved keys could not be read, and none is known from before. */
  #keysFailed = false;
  /** The list of models that is open, as it was shown last. */
  #models: ModelsNote | undefined;
  /** The page the list of models is shown in. */
  #modelsPage: PageState | undefined;

  readonly #records = new Map<number, ChatRecord>();
  #nextKey = 1;
  /** The number of the next note of what a reply changed. */
  #nextChanges = 1;
  #nextSeq = 1;
  /** The number of the next question about drawings. */
  #nextAsk = 1;
  /** The number of the next reply begun here, or text given back. */
  #nextOwn = OWN_NUMBERS;
  /**
   * Switches run one after another, and each waits until the page confirms
   * it. While one runs, no message is sent. The confirmation carries the
   * final unsent text of the chat the page left. Messages from one page
   * arrive in the order it sent them, so nothing older about that chat can
   * arrive later. Each message the page sends names the chat it was sent in,
   * and one that names any other chat is refused. A page that does not
   * confirm in time is loaded again. Chats can also be switched while no page
   * is open, and the next page shows the current one.
   */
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
    this.#lastSeen = options.lastSeen;
    // Shown at once to the first page; what is true now follows when it is known.
    const seen = options.lastSeen?.read();
    if (isLastSeen(seen)) {
      const { provider, hasKey, model, modelNeeded, id, level, levels } = seen.access;
      this.#access = {
        provider,
        hasKey,
        ...(model === undefined ? {} : { model }),
        ...(modelNeeded === true ? { modelNeeded } : {}),
        ...(id === undefined ? {} : { id }),
        ...(level === undefined ? {} : { level }),
        ...(levels === undefined ? {} : { levels }),
      };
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
      drawings: new Map(),
    };
    place.page = page;
    this.#pages.set(port, page);
    port.post({ type: 'mode', mode: this.#mode });
    if (this.#textSize !== undefined) {
      port.post({ type: 'textSize', px: this.#textSize });
    }
    if (this.#levelsWanted) {
      this.refreshLevels();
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
    } else if (place.side && this.#keysWanted) {
      this.#sayUnknown(page);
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
    // Nobody is left who could say whether these came out.
    for (const answer of page.drawings.values()) {
      answer([]);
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
      record.changedFiles ||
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
      (message.type === 'removeKey' ||
        message.type === 'renameKey' ||
        message.type === 'showKey') &&
      typeof message.id === 'string' &&
      message.id.length <= 64
    ) {
      // Only a key the page was told of is named by a page.
      if (this.#keys?.items.some((item) => item.id === message.id) === true) {
        if (message.type === 'removeKey') {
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
      this.#showModelsIn(page);
      this.#actions?.models?.open();
      // What the levels of the model in use are can be known by now.
      this.refreshLevels();
    } else if (message.type === 'pickModel' && typeof message.id === 'string') {
      const { key, level } = message;
      // The list stays open to show the levels of the model that was picked.
      const stay = message.stay === true;
      // Only a key the page was told of is named by a page.
      const known =
        typeof key === 'string' && this.#keys?.items.some((item) => item.id === key) === true;
      this.#showModelsIn(page);
      if (!stay) {
        this.#models = undefined;
        this.#modelsPage = undefined;
      }
      if (key === undefined || known) {
        this.#actions?.models?.pick(message.id, {
          ...(known ? { key } : {}),
          ...(level === 'default' || isLevel(level) ? { level } : {}),
          ...(stay ? { stay } : {}),
        });
      } else if (!stay) {
        // The page has closed its list. A key that is gone names no model.
        this.#actions?.models?.close();
      }
    } else if (message.type === 'modelsClosed') {
      // Not from a page whose list gave way to the one of another page.
      if (this.#modelsPage === undefined || this.#modelsPage === page) {
        this.#models = undefined;
        this.#modelsPage = undefined;
        this.#actions?.models?.close();
      }
    } else if (message.type === 'send') {
      this.#handleSend(page, message);
    } else if (message.type === 'answer') {
      this.#handleAnswer(page, message);
    } else if (message.type === 'takeBack') {
      const record =
        typeof message.chat === 'number' && message.chat === page.key
          ? this.#records.get(message.chat)
          : undefined;
      if (record !== undefined && typeof message.key === 'number') {
        this.#takeBack(record, message.key, message.edit === true ? 'edit' : 'remove');
      }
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
    } else if (message.type === 'savePicture' && typeof message.id === 'number') {
      const { id } = message;
      const saved = this.#actions?.savePicture?.(message) ?? Promise.resolve('failed' as const);
      void saved.then((end) => {
        if (this.#pages.has(port)) {
          port.post({ type: 'pictureSaved', id, end });
        }
      });
    } else if (message.type === 'openPicture') {
      this.#actions?.openPicture?.(message);
    } else if (message.type === 'openLink' && typeof message.url === 'string') {
      // The page checked the link when it drew it. It is checked again here,
      // because the page is not trusted.
      const url = validateLink(message.url);
      if (url !== '') {
        this.#actions?.openLink(url);
      }
    } else if (message.type === 'openFile' && typeof message.path === 'string') {
      // A name of a file in the chat. The page is not trusted, so what opens
      // it takes only files inside the folders of the workspace.
      const { path, line } = message;
      this.#actions?.openNamed?.(path, Number.isSafeInteger(line) ? (line as number) : undefined);
    } else if (message.type === 'openRules' && typeof message.index === 'number') {
      // A file of the rules line, by its place in the line. The page names no
      // path, so it can open only a rules file the engine named.
      const rules = place.current.rules;
      const file =
        rules === undefined ? undefined : [...rules.files, ...(rules.nested ?? [])][message.index];
      if (file !== undefined) {
        this.#actions?.openFile?.(file.root, file.path);
      }
    } else if (message.type === 'changeLines') {
      void this.#giveLines(page, message);
    } else if (message.type === 'openChange') {
      void this.#openChange(page, message);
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
    } else if (message.type === 'drawn' && typeof message.ask === 'number') {
      page.drawings.get(message.ask)?.(message.problems);
    } else if (message.type === 'rejected' && typeof message.token === 'number') {
      this.#settle(page, message.token, { error: 'The chat panel did not accept the message.' });
    }
  }

  /** The person chose something in the menu of a picture. The page that has the picture does it. */
  tellPicture(asked: PictureAsked): void {
    this.#broadcast(asked);
  }

  /** The saved keys have changed, or are known for the first time. */
  setKeys(keys: KeysNote): void {
    this.#keys = keys;
    this.#keysFailed = false;
    for (const page of this.#pages.values()) {
      const open = page.place.side && this.#keysWanted;
      page.port.post({ type: 'keys', keys, ...(open ? { open: true as const } : {}) });
    }
    if (this.#side.page !== undefined) {
      this.#keysWanted = false;
    }
  }

  /** The saved keys could not be read. Those known from before stay as they are. */
  setKeysFailed(): void {
    if (this.#keys === undefined) {
      this.#keysFailed = true;
      this.#broadcast({ type: 'keysUnknown', failed: true });
    }
  }

  /** The list opens, and says that the keys are being read, or could not be. */
  #sayUnknown(page: PageState): void {
    this.#keysWanted = false;
    page.port.post({
      type: 'keysUnknown',
      ...(this.#keysFailed ? { failed: true as const } : {}),
      open: true,
    });
  }

  /**
   * Shows the list of saved keys above the message box of the side view. A
   * page that is not open yet is shown it once it is. It opens too when the
   * keys are not known: a press of the button is never without an answer.
   */
  showKeys(): void {
    const page = this.#side.page;
    if (page === undefined) {
      this.#keysWanted = true;
    } else if (this.#keys === undefined) {
      this.#sayUnknown(page);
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

  /** The list of models is in one page at a time: another page that shows it closes it. */
  #showModelsIn(page: PageState): void {
    if (this.#modelsPage !== undefined && this.#modelsPage !== page) {
      this.#modelsPage.port.post({ type: 'modelsClosed' });
    }
    this.#modelsPage = page;
  }

  /** Whether a model can be reached has changed, or is known for the first time. */
  setAccess(access: ModelAccess): void {
    const before = this.#access;
    // The levels are the engine's to say. Another model does not have those of the one before.
    const levels =
      before?.provider === access.provider && before.id === access.id ? before.levels : undefined;
    // An answer about the levels of the model before is no longer wanted.
    this.#levelsAsked += 1;
    this.#tellAccess({ ...access, ...(levels === undefined ? {} : { levels }) });
    // Another key or model may have other levels.
    this.refreshLevels();
  }

  /** Tells every page what the controls under the message box show. */
  #tellAccess(access: ModelAccess): void {
    this.#access = access;
    this.#broadcast({ type: 'access', access });
    // Kept for the next start.
    this.#lastSeen?.keep({ access });
  }

  /**
   * Asks again which levels the model in use has: when the key or the model
   * changes, with a message, whose level hangs on what the provider says of
   * the model by then, and after its reply, during which a model can refuse
   * one. An
   * answer that a later question overtook is dropped, and one that does not
   * know leaves what was known.
   */
  refreshLevels(): void {
    if (this.#chat.effortLevels === undefined) {
      return;
    }
    // Asking starts the engine: never while nobody looks at a chat.
    if (this.#pages.size === 0) {
      this.#levelsWanted = true;
      return;
    }
    this.#levelsWanted = false;
    this.#levelsAsked += 1;
    const asked = this.#levelsAsked;
    void this.#chat.effortLevels().then((levels) => {
      const access = this.#access;
      if (
        asked === this.#levelsAsked &&
        access !== undefined &&
        levels !== undefined &&
        levels.join() !== access.levels?.join()
      ) {
        this.#tellAccess({ ...access, levels });
      }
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

  /** The size of text in chats, as VS Code has it now. */
  setTextSize(px: number): void {
    this.#textSize = px;
    this.#broadcast({ type: 'textSize', px });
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
      }
    }
    this.#broadcast({ type: 'mode', mode });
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

  /**
   * Asks the page that shows a chat which of these drawings it could not
   * draw. Without a page that is seen, nobody can say, and nothing is wrong.
   */
  #checkDrawings(
    record: ChatRecord,
    drawings: readonly Drawing[],
  ): Promise<readonly DrawingProblem[]> {
    const page = this.#pageShowing(record);
    if (page === undefined || page.port.visible?.() === false) {
      return Promise.resolve([]);
    }
    const ask = this.#nextAsk;
    this.#nextAsk += 1;
    return new Promise((resolve) => {
      page.drawings.set(ask, (problems) => {
        page.drawings.delete(ask);
        // The page is not trusted: only what the engine takes is passed on.
        const answer = { check: '', problems };
        resolve(isChatDrawnParams(answer) ? answer.problems : []);
      });
      page.port.post({ type: 'drawings', ask, drawings });
    });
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
   * Stops the reply a chat is writing. Its waiting changes are refused first.
   * Stopped again, it also holds what was sent since the first time.
   */
  #stop(record: ChatRecord): void {
    if (record.running !== undefined) {
      for (const item of record.sent) {
        delete item.afterStop;
      }
      record.running.stopped = true;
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
      try {
        return await this.#openSaved(place, key, target.savedId);
      } catch (error) {
        // What it holds here, an unsent message too, can still be read.
        this.#endsHere(target, error);
        if (target === place.current && place.page !== undefined) {
          await this.#show(place.page, target, place.page.key === key);
          return 'current';
        }
      }
    }
    return this.#showIn(place, target);
  }

  /** Says in a chat that cannot be opened again why, and how to go on. */
  #endsHere(record: ChatRecord, error: unknown): void {
    const why = error instanceof Error ? error.message : 'The chat could not be opened.';
    record.lostWords = `${why} Start a new chat to continue. Your message goes with it.`;
    if (record.entries.at(-1)?.kind === 'error') {
      record.entries.pop();
    }
    record.entries.push({ kind: 'error', text: record.lostWords });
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
   * Of a chat of this window that is opened again, the unsent text stays.
   *
   * @param ready Told the chat as it was opened, just before it is shown.
   */
  async #openSaved(
    place: Place,
    key: number,
    chatId: string,
    ready?: (record: ChatRecord) => void,
  ): Promise<OpenResult> {
    if (this.#chat.openSaved === undefined) {
      return 'gone';
    }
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
    const before = this.#records.get(key);
    const record: ChatRecord = {
      key,
      entries: chatEntriesOf(opened.entries),
      draft: before === undefined ? '' : fullDraft(before),
      returns: new Map(),
      line: this.#chat.chat(conversation),
      running: undefined,
      sent: [],
      lastSent: 0,
      done: Promise.resolve(),
      lastUsed: this.#now(),
      lost: false,
      context: opened.context === undefined ? undefined : { kind: 'known', ...opened.context },
      changed: new Map(),
      changedFiles: false,
      savedId: chatId,
      ...(opened.saving.state === 'stopped' ? { notSaved: notSavedWords(opened.saving.why) } : {}),
      ...(opened.elsewhere === true ? { theirs: true } : {}),
    };
    this.#records.set(key, record);
    this.#saved.delete(key);
    place.current = record;
    ready?.(record);
    const { page } = place;
    if (page !== undefined) {
      // A page that shows it already has its unsent text as it is now.
      await this.#show(page, record, page.key === key);
    }
    return 'opened';
  }

  /**
   * Shows a chat that went on in another window as it is now, where it is
   * shown, and says why, and what `ended` here with it. When it cannot be
   * opened, as when it was deleted there, it stays to be read, and says so.
   */
  #openAsItIs(record: ChatRecord, why: string, ended: string | undefined): Promise<void> {
    return this.#serialize(async () => {
      const place = this.#placeOf(record);
      const { savedId } = record;
      if (
        place === undefined ||
        savedId === undefined ||
        this.#records.get(record.key) !== record
      ) {
        return;
      }
      try {
        await this.#openSaved(place, record.key, savedId, (now) => {
          now.toldTheirs = now.theirs === true;
          const words = [
            now.toldTheirs ? STOPS_THEIRS : why,
            ...(ended === undefined ? [] : [ended]),
          ];
          now.entries.push({ kind: 'notice', text: words.join(' ') });
        });
      } catch (error) {
        if (ended !== undefined) {
          // Before the reason it cannot be continued, which stays the last entry.
          record.entries.splice(-1, 0, { kind: 'notice', text: ended });
        }
        await this.#staysAsItWas(place, record, error);
      }
    });
  }

  /** Shows a chat that could not be opened again as it was, and says so in it. */
  async #staysAsItWas(place: Place, record: ChatRecord, error: unknown): Promise<void> {
    this.#endsHere(record, error);
    if (place.page !== undefined) {
      await this.#show(place.page, record, place.page.key === record.key);
    }
  }

  /**
   * Sends a message in a chat that was opened while another window wrote a
   * reply in it. The chat is opened again first, as it is now. Once that
   * reply has ended, the message goes. While it is still written, the person
   * is told once what sending does, and the next message goes.
   */
  #sendAsItIs(record: ChatRecord, id: number, text: string): Promise<void> {
    const at = this.#now();
    // Kept with the chat until it goes, or is back in the message box.
    record.returns.set(id, { key: id, text });
    return this.#serialize(async () => {
      const place = this.#placeOf(record);
      const { savedId } = record;
      const { conversation } = record.line;
      if (place === undefined || savedId === undefined || conversation === undefined) {
        return;
      }
      try {
        // Nothing was said in it here, so nothing ends with it.
        await this.#chat.close?.(conversation);
        await this.#openSaved(place, record.key, savedId, (now) => {
          if (now.theirs === true && record.toldTheirs !== true) {
            now.toldTheirs = true;
            now.entries.push({ kind: 'notice', text: STOPS_THEIRS });
            return;
          }
          record.returns.delete(id);
          now.draft = fullDraft(record);
          now.theirs = false;
          const last = now.entries.at(-1);
          if (last?.kind === 'notice' && last.text === STILL_WRITTEN) {
            now.entries.pop();
            now.entries.push({ kind: 'notice', text: 'This reply was stopped to go on here.' });
          }
          this.#begin(now, id, text, at);
        });
      } catch (error) {
        record.lost = true;
        await this.#staysAsItWas(place, record, error);
      }
    });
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
      const gone = [...new Set([record, holder])].filter((one) => one !== undefined);
      for (const one of gone) {
        one.leaving = true;
        this.#stop(one);
      }
      try {
        for (const one of gone) {
          await one.done;
        }
        await this.#chat.deleteSaved(chatId);
      } catch (error) {
        // It is still there, with what waited in it as unsent text.
        for (const one of gone) {
          one.leaving = false;
        }
        throw error;
      }
      this.#saved.delete(key);
      this.#savedKeys.delete(chatId);
      // The engine's conversation ended with its chat.
      for (const one of new Set([record, holder])) {
        if (one !== undefined) {
          this.#records.delete(one.key);
          for (const { turn } of one.changed.values()) {
            this.#actions?.endReviews?.(reviewOwner(turn));
          }
        }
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
   * time. Without them it shows the chats of this window.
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
    const saved: ChatSummary[] = [...this.#saved].map(([key, item]) => ({
      key,
      text: item.title,
      lastUsed: item.lastAt,
      current: false,
      notSent: false,
      lost: false,
      ...(item.open === true ? { elsewhere: 'working' as const } : {}),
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
      sent: [],
      lastSent: 0,
      done: Promise.resolve(),
      lastUsed: this.#now(),
      lost: false,
      context: undefined,
      changed: new Map(),
      changedFiles: false,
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
        ...(record.lastSent === 0 ? {} : { waiting: this.#waitingNote(record) }),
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
      // A chat that was opened again in its place has it already.
      if (pending.carry && pending.record !== leftRecord) {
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
    if (!isPageNumber(id) || typeof text !== 'string') {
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
    const running = shown?.running;
    if (shown !== undefined && running !== undefined && trimmed !== '' && token === undefined) {
      // Also one the page sent as the first of a reply, when the next reply
      // had just begun here by itself.
      const why = whyNotSent(trimmed, shown.sent);
      if (why === undefined) {
        this.#addTo(shown, running, id, trimmed);
      } else {
        shown.lastSent = Math.max(shown.lastSent, id);
        this.#giveBack(shown, [{ key: id, text: trimmed }], { why });
      }
      return;
    }
    // The page sent it while a reply was written, which has ended meanwhile.
    const adds = message.adds === true;
    // Every request gets an answer, so the page can never wait forever. A
    // refused message was not sent, so the page puts it back into the
    // composer, and the record keeps it until the page says it has.
    const refuse = (reason: string): void => {
      if (adds) {
        if (trimmed !== '' && shown !== undefined) {
          shown.lastSent = Math.max(shown.lastSent, id);
          this.#giveBack(shown, [{ key: id, text: trimmed }], { why: reason });
        } else if (trimmed !== '') {
          port.post({ type: 'unanswered', id, text: trimmed });
        }
        return;
      }
      if (shown !== undefined && trimmed !== '') {
        shown.returns.set(id, { key: id, text: trimmed });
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
    const tooLong = whyNotSent(trimmed, []);
    if (trimmed === '') {
      refuse('The message is empty.');
    } else if (tooLong !== undefined) {
      refuse(tooLong);
    } else if (running !== undefined) {
      refuse('A reply is still being written. Wait for it or stop it first.');
    } else if (this.#switching > 0) {
      refuse('The chat is being switched. Send the message again in a moment.');
    } else if (chat !== place.current.key || chat !== page.key) {
      refuse('The chat was switched before this message arrived. Send it again.');
    } else if (place.current.lost) {
      refuse(place.current.lostWords ?? new ConversationLostError().message);
    } else if (place.current.theirs === true && !adds) {
      void this.#sendAsItIs(place.current, id, trimmed);
    } else if (adds) {
      place.current.lastSent = Math.max(place.current.lastSent, id);
      this.#beginHere(place.current, trimmed);
    } else {
      const { current } = place;
      const at = this.#now();
      if (current.beganHere === true) {
        // The page can have sent it before it heard of the reply that began
        // here and has ended since. It then has it among those that wait.
        current.beganHere = false;
        current.lastSent = Math.max(current.lastSent, id);
        this.#tellBegan(current, id, trimmed, at);
      }
      this.#begin(current, id, trimmed, at);
    }
  }

  /** Begins a reply in a chat that writes none. */
  #begin(record: ChatRecord, id: number, text: string, now: number, kept?: number): void {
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
    record.entries.push({ kind: 'user', text, at: now });
    record.lastUsed = now;
    record.done = this.#run(id, text, record, this.#elapsed(), kept).finally(() => {
      this.refreshLevels();
    });
    this.refreshLevels();
  }

  // --------------------------------------- messages sent while a reply is written

  #ownNumber(): number {
    this.#nextOwn += 1;
    return this.#nextOwn - 1;
  }

  /** The messages of a chat that wait: those kept for later above those not read yet. */
  #waitingNote({ sent, lastSent }: ChatRecord): WaitingNote {
    const items = sent
      .toSorted((one, other) =>
        one.state === other.state ? one.key - other.key : one.state === 'next' ? -1 : 1,
      )
      .map(({ key, text, state, late }): SentNote => ({
        key,
        text,
        state,
        ...(late === undefined ? {} : { late }),
      }));
    return { items, taken: lastSent };
  }

  /** Tells the page what waits in a chat, and what changed among the messages the model read. */
  #tellWaiting(record: ChatRecord, parts: readonly SentPart[] = []): void {
    const { running } = record;
    this.#postFor(record, {
      type: 'waiting',
      chat: record.key,
      waiting: this.#waitingNote(record),
      ...(running === undefined || parts.length === 0 ? {} : { read: { id: running.id, parts } }),
    });
  }

  /** The person sent a message into the reply a chat is writing. */
  #addTo(record: ChatRecord, running: RunningReply, id: number, text: string): void {
    record.lastSent = Math.max(record.lastSent + 1, id);
    record.lastUsed = this.#now();
    const item: SentItem = {
      key: record.lastSent,
      text,
      state: 'unread',
      asked: Promise.resolve(),
    };
    record.sent.push(item);
    if (running.stopped) {
      if (record.leaving !== true) {
        item.afterStop = true;
      }
    } else {
      item.asked = record.line.add(text).then((message) => {
        // Not taken when the reply has just ended: it is still here then, and begins the next.
        if (message !== undefined) {
          running.added(item, message);
        }
      });
      running.awaits(item.asked);
    }
    this.#tellWaiting(record);
  }

  /** The person asked for a message that waits, to change it or to be rid of it. */
  #takeBack(record: ChatRecord, key: number, how: 'edit' | 'remove'): void {
    const { running } = record;
    const item = record.sent.find((one) => one.key === key);
    if (running === undefined || item?.leaving !== undefined) {
      return;
    }
    if (item === undefined) {
      // The model read it just before. It stays, and that is said beside it.
      const part = running.parts.find((one) => one.kind === 'sent' && one.key === key);
      if (part?.kind === 'sent' && part.state === undefined) {
        const late: SentPart = { ...part, late: true };
        running.parts = withSent(running.parts, late);
        this.#tellWaiting(record, [late]);
      }
      return;
    }
    item.leaving = how;
    const taken = async (): Promise<void> => {
      await item.asked;
      if (item.message === undefined || (await record.line.take(item.message))) {
        this.#letGo(record, item);
      } else if (record.sent.includes(item) && item.state === 'unread') {
        // The model has it already, and is about to answer.
        item.late = true;
        this.#tellWaiting(record);
      }
    };
    running.awaits(taken());
  }

  /** A message waits no longer, because the person asked for it back. */
  #letGo(record: ChatRecord, item: SentItem): void {
    if (!record.sent.includes(item)) {
      return;
    }
    record.sent = record.sent.filter((one) => one !== item);
    this.#tellWaiting(record, this.#markTaken(record, [item]));
    if (item.leaving === 'edit') {
      this.#giveBack(record, [item], { asked: true });
    }
  }

  /** Marks messages the model had kept for later as gone back to the person, where it read them. */
  #markTaken(record: ChatRecord, items: readonly SentItem[]): readonly SentPart[] {
    const { running } = record;
    if (running === undefined) {
      return [];
    }
    const parts = items
      .filter(({ key }) => running.parts.some((part) => part.kind === 'sent' && part.key === key))
      .map((item) => sentPart(item, 'taken'));
    for (const part of parts) {
      running.parts = withSent(running.parts, part);
    }
    return parts;
  }

  /**
   * Gives messages the person had sent back to the composer of their chat,
   * as one text. The record keeps it until the page says that it has it.
   * Without a page that shows the chat, it is unsent text of the chat.
   */
  #giveBack(
    record: ChatRecord,
    messages: readonly ReturnedText[],
    more: { readonly asked?: true; readonly why?: string } = {},
  ): void {
    const id = this.#ownNumber();
    const items = inOrder(messages).map(({ key, text }): ReturnedText => ({ key, text }));
    const text = wordsOf(items);
    const page = this.#pageShowing(record);
    if (page === undefined && ![...this.#pages.values()].some((one) => one.key === record.key)) {
      record.draft = joinDraft(text, record.draft);
      return;
    }
    record.returns.set(id, { key: items[0]?.key ?? id, text });
    page?.port.post({
      type: 'back',
      chat: record.key,
      id,
      items,
      waiting: this.#waitingNote(record),
      ...more,
    });
  }

  /**
   * A reply has ended, and nothing more is asked of the engine about it.
   * What the person asked back goes, also when the engine no longer knew of
   * it. A reply that was `cut` short, by a limit or by the model's refusal,
   * did not finish its job, so what was to follow that job goes back to the
   * person. When it was stopped or failed, all that waits goes back to them,
   * but for what they sent after they had stopped it.
   */
  #release(record: ChatRecord, ended: 'well' | 'cut' | 'stopped' | 'failed'): void {
    for (const item of record.sent) {
      if (
        item.leaving === 'remove' ||
        (item.leaving === 'edit' && (ended === 'well' || ended === 'cut'))
      ) {
        this.#tellTaken(record, [item]);
        this.#letGo(record, item);
      }
    }
    const goesBack = (item: SentItem): boolean =>
      ended === 'cut' ? item.state === 'next' : ended === 'failed' || item.afterStop !== true;
    const back = ended === 'well' ? [] : record.sent.filter(goesBack);
    if (back.length > 0) {
      record.sent = record.sent.filter((item) => !back.includes(item));
      this.#tellTaken(record, back);
      this.#markTaken(record, back);
      this.#giveBack(record, back);
    }
  }

  /**
   * Tells the engine of messages kept for later that go back to the person as
   * the reply ends. After a reply that came to its own end it still has them,
   * and has the model told that they do not start. Otherwise it knows already.
   */
  #tellTaken(record: ChatRecord, items: readonly SentItem[]): void {
    for (const { state, message } of items) {
      if (state === 'next' && message !== undefined) {
        void record.line.take(message);
      }
    }
  }

  /** Begins the next reply with what waits: all that was not read, or else the first message kept for later. */
  #goOn(record: ChatRecord): void {
    const unread = record.sent.filter(({ state }) => state === 'unread');
    const first = unread.length > 0 ? unread : inOrder(record.sent).slice(0, 1);
    if (first.length > 0) {
      record.sent = record.sent.filter((item) => !first.includes(item));
      this.#beginHere(
        record,
        wordsOf(inOrder(first)),
        unread.length > 0 ? undefined : first[0]?.message,
      );
    }
  }

  /** Begins a reply no page has begun, and tells the page that shows the chat. */
  #beginHere(record: ChatRecord, text: string, kept?: number): void {
    const id = this.#ownNumber();
    const at = this.#now();
    record.beganHere = true;
    this.#tellBegan(record, id, text, at);
    this.#begin(record, id, text, at, kept);
  }

  /** Tells the page that shows a chat that a reply begins in it. */
  #tellBegan(record: ChatRecord, id: number, text: string, at: number): void {
    this.#postFor(record, {
      type: 'began',
      chat: record.key,
      id,
      text,
      at,
      waiting: this.#waitingNote(record),
    });
  }

  /**
   * The person wrote a message while a command or a change of the reply of
   * the chat the page shows waited for them: it is their answer to that, and
   * to nothing else. A message that comes when it no longer waits is no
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
  async #run(
    id: number,
    text: string,
    record: ChatRecord,
    started: number,
    kept?: number,
  ): Promise<void> {
    const post = (message: PanelMessage): void => {
      this.#postFor(record, message);
    };
    // The changes the person is asked about now, by tool request.
    const asked = new Map<
      number,
      { readonly question: ChangeQuestion; readonly give: (answer: unknown) => void }
    >();
    // The commands the person is asked about now, by tool request.
    const askedCommands = new Map<
      number,
      { readonly question: CommandQuestion; readonly give: (answer: unknown) => void }
    >();
    /** Whether a change was shown as one that waits. */
    const shown = new Set<number>();
    let over = false;
    /** Says that a request is about to run: the engine reads first whether the person asked for it. */
    const noteSoon = ({ call, name }: ChangeQuestion | CommandQuestion): void => {
      const step: ToolStep = { call, step: 'soon', name };
      running.parts = withTool(running.parts, step);
      post({ type: 'tool', id, ...step });
    };
    const noteChange = (question: ChangeQuestion, waiting: boolean, said?: string): void => {
      const step: ToolStep = {
        call: question.call,
        step: 'change',
        name: question.name,
        change: question.change,
        waiting,
        ...(said === undefined ? {} : { said, reading: true }),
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
    const onChange = async (question: ChangeQuestion): Promise<ChangeDecision> => {
      const decision = await decisions.decide(question);
      if (decision === 'read') {
        noteSoon(question);
      }
      // A change that was answered without the person is shown as well.
      if (decision !== 'read' && !shown.has(question.call) && !over) {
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
      unsaved: (root, path) => this.#changes?.unsaved(root, path) ?? false,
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
    const onCommand = async (question: CommandQuestion): Promise<CommandDecision> => {
      const decision = await commandDecisions.decide(question);
      if (decision === 'read') {
        noteSoon(question);
      }
      return decision;
    };
    const end = (): void => {
      over = true;
      decisions.end();
      commandDecisions.end();
    };
    /** What was asked of the engine about messages the person sent, and has no answer yet. */
    const open = new Set<Promise<void>>();
    /** The messages the engine took for this reply, by its numbers for them. */
    const known = new Map<number, SentItem>();
    /** What was told of a message before its number was known here: both can come together. */
    let early: { readonly message: number; readonly state: AddedState }[] = [];
    const onAdded = (message: number, state: AddedState): void => {
      const item = known.get(message) ?? record.sent.find((one) => one.message === message);
      if (item === undefined) {
        early.push({ message, state });
        return;
      }
      record.sent = record.sent.filter((one) => one !== item);
      delete item.leaving;
      if (state === 'next') {
        delete item.late;
        item.state = 'next';
        record.sent.push(item);
      }
      const part = sentPart(item, state === 'read' ? undefined : state);
      running.parts = withSent(running.parts, part);
      this.#tellWaiting(record, [part]);
    };
    // Read by the steps above only once the reply runs.
    const running: RunningReply = {
      id,
      stopped: false,
      added: (item, message) => {
        item.message = message;
        known.set(message, item);
        const now = early.filter((one) => one.message === message);
        early = early.filter((one) => one.message !== message);
        for (const { state } of now) {
          onAdded(message, state);
        }
      },
      awaits: (asked) => {
        const settled = asked
          .catch(() => undefined)
          .finally(() => {
            open.delete(settled);
          });
        open.add(settled);
      },
      text,
      started,
      parts: [],
      blocks: new Map(),
      waiting: () => asked.size > 0 || askedCommands.size > 0,
      say: (call, said) => {
        const command = askedCommands.get(call);
        const change = asked.get(call);
        if (said === '') {
          return false;
        }
        // Whether it is a yes is for the engine to have read. Their message
        // is shown as theirs, with what it answered.
        if (command !== undefined) {
          askedCommands.delete(call);
          command.give({ typed: said });
          noteCommand(command.question, false, said);
        } else if (change !== undefined) {
          asked.delete(call);
          change.give({ typed: said });
          noteChange(change.question, false, said);
        }
        return command !== undefined || change !== undefined;
      },
      asking: () => [...askedCommands.keys(), ...asked.keys()][0],
      modeChanged: () => {
        decisions.modeChanged();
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
    /** The note of what the reply changed in the files. */
    const changed = (
      told: ChangedByTurn | undefined,
      turn: TurnRef | undefined,
    ): { changes?: ChangesNote } => {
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
    };
    let made: { changes?: ChangesNote } = {};
    let outcome: ChatOutcome;
    let lost = false;
    /** The same, since the chat went on in another window. */
    let wentOn: ChatWentOnError | undefined;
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
          onAdded,
          kept,
          {
            check: (drawings) => this.#checkDrawings(record, drawings),
            redrawn: (was, now) => {
              running.parts = withRedrawn(running.parts, was, now);
              post({ type: 'redrawn', id, parts: running.parts });
            },
          },
        );
      } finally {
        // On every way the request ends, no change waits any longer.
        end();
        // The engine answers what it was asked about the messages sent
        // meanwhile. Only then is it known which of them it had read.
        while (open.size > 0) {
          await Promise.all(open);
        }
        // A request that was only ever written goes with the reply's end.
        running.parts = withoutDrafts(running.parts);
        reply = textOf(running.parts);
      }
      const { stopReason, context } = ended;
      this.#release(
        record,
        running.stopped || stopReason === 'cancelled'
          ? 'stopped'
          : stopReason === 'end'
            ? 'well'
            : 'cut',
      );
      record.savedId = ended.chatId ?? record.savedId;
      record.notSaved = ended.notSaved === undefined ? undefined : notSavedWords(ended.notSaved);
      record.taken ||= ended.notSaved === 'taken';
      record.rules = ended.rules;
      measure();
      notes = thought();
      useTiming(ended);
      outcome = { text: reply, stopReason };
      made = changed(ended.changes, ended.turn);
      record.entries.push({
        kind: 'reply',
        text: reply,
        stopReason,
        elapsedMs,
        ...notes,
        ...steps(),
        ...made,
      });
      // An old size is never kept: the model or its limit may have changed
      // since it was counted, and nothing here can tell.
      record.context =
        context === undefined ? { kind: 'unavailable' } : { kind: 'known', ...context };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The request failed.';
      this.#release(record, 'failed');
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
        wentOn = error instanceof ChatWentOnError ? error : undefined;
        record.lost = true;
        record.entries.pop();
        record.entries.push({ kind: 'error', text: message });
      } else {
        // What was written, thought and done before the failure stays readable.
        if (reply !== '' || notes.thinking !== undefined || usedTools(running.parts)) {
          const failed = error instanceof ChatError ? error : undefined;
          made = changed(failed?.changes, failed?.turn);
          record.entries.push({ kind: 'reply', text: reply, ...notes, ...steps(), ...made });
        }
        record.entries.push({ kind: 'error', text: message, elapsedMs });
      }
    }
    record.running = undefined;
    record.lastUsed = this.#now();
    if (record.sent.length === 0) {
      this.#tellActivity(record);
    }
    // The page shows the chat, or will once it reads this: it is told how the reply ended.
    const page = this.#pageShowing(record);
    const told = page !== undefined;
    if (lost) {
      // The page puts the message back into its composer and says so. A page
      // that is leaving the chat reports its composer text without it, so the
      // record keeps it apart until the chat is shown again. Without the page,
      // the record holds it as unsent text.
      if (told || [...this.#pages.values()].some((one) => one.key === record.key)) {
        // Written before all that waited for its reply.
        record.returns.set(id, { key: 0, text });
      } else {
        record.draft = joinDraft(text, record.draft);
      }
    }
    const after = (): void => {
      // Which files they are takes the engine a moment: the chat does not wait for it.
      if (made.changes?.key !== undefined) {
        void this.#listChanges(record, made.changes.key);
      }
      this.#goOn(record);
      if (wentOn !== undefined) {
        // What the engine keeps to undo changes ended with its conversation.
        const ended = endedHereWords(wentOn.stopped, record.changedFiles);
        void this.#openAsItIs(record, wentOn.message, ended);
      }
    };
    if (!told) {
      after();
      return;
    }
    this.#recordOutcome(page, id, outcome);
    const standing = {
      ...(record.context === undefined ? {} : { context: record.context }),
      ...(record.notSaved === undefined ? {} : { notSaved: record.notSaved }),
      ...this.#rulesOf(record),
    };
    if ('error' in outcome) {
      post(
        lost
          ? { type: 'error', id, message: outcome.error, withdraw: true, ...standing }
          : {
              type: 'error',
              id,
              message: outcome.error,
              elapsedMs,
              ...notes,
              ...steps(),
              ...standing,
              ...made,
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
        ...standing,
        ...made,
      });
    }
    after();
  }

  /**
   * Asks the engine which files a finished reply changed, and gives them to
   * the note of the reply. When the engine cannot say, the note stays as it
   * is: it names the first files all the same.
   */
  async #listChanges(record: ChatRecord, key: number): Promise<void> {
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
    this.#postFor(record, { type: 'changes', chat: record.key, changes });
  }

  /** The changes a page asks about: of a reply of the chat it shows, by the number of their note. */
  #changedOf(page: PageState, { chat, key }: Record<string, unknown>) {
    return typeof chat === 'number' && chat === page.key && typeof key === 'number'
      ? this.#records.get(chat)?.changed.get(key)
      : undefined;
  }

  /** The page asked for the lines a reply changed in one of its files. */
  async #giveLines(page: PageState, message: Record<string, unknown>): Promise<void> {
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
  async #openChange(page: PageState, message: Record<string, unknown>): Promise<void> {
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
