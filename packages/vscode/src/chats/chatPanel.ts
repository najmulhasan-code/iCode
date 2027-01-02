import {
  type AddedState,
  type ChatsCursor,
  type ChatsListResult,
  type Drawing,
  type DrawingProblem,
  isChatDrawnParams,
  type ImageRef,
  MAX_CHAT_TITLE,
  type SavedChatItem,
  isImageId,
  isImageRefs,
} from '@icode/protocol';
import { type ChatSummary, chatListItems } from './chatList';
import type { ChangesNote } from '../changes/shownChanges';
import type { KeysNote } from '../keys/shownKeys';
import {
  CHANGE_MODES,
  type ChangeMode,
  type ChatActivity,
  type ChatEntry,
  type OlderChats,
  type PanelMessage,
  type PictureAsked,
  type RulesLine,
  type RunningNote,
  isPageNumber,
} from '../panelProtocol';
import {
  ChatError,
  ChatWentOnError,
  ConversationLostError,
  SavedChatInUseError,
} from './chatErrors';
import type { ReplyEnd } from './chatSession';
import { HeldImages } from './heldImages';
import { validateLink } from '../links/links';
import { withRedrawn } from '../drawing/redrawn';
import {
  type ReplyPart,
  type ToolStep,
  textOf,
  usedTools,
  withSent,
  withText,
  withTool,
  withoutDrafts,
} from './replyParts';
import { rulesLine } from './rulesLine';
import { ReplyThinking } from './replyThinking';
import { replyQuestions } from '../approval/replyQuestions';
import { ReplyChanges, reviewOwner } from '../changes/replyChanges';
import type { ModelAccess, ModelsNote } from '../providers/pickList';
import { type LastSeenStore, ProviderChoice } from '../providers/providerChoice';
import { KeyList } from '../keys/keyList';
import { DisplayReports } from '../views/displayReports';
import type { ChangeSettings, ChatBackend, PanelActions } from './panelInterfaces';
import {
  type ChatOutcome,
  OpenPages,
  type PageState,
  type PanelPort,
  type Place,
  type TabPlace,
  type SubmitResult,
} from '../views/openPages';
import {
  type ChatRecord,
  type RunningReply,
  type SentItem,
  NO_DRAFT,
  applyDraft,
  firstMessage,
  foldReturns,
  fullDraft,
  sentPart,
} from './chatRecord';
import { type KeptChat, type KeptChatsStore, KeptChatsWriter, keptOf, readKept } from './keptChats';
import {
  IMAGES_REFUSED,
  STILL_WRITTEN,
  chatEntriesOf,
  endedHereWords,
  notSavedWords,
} from './savedChats';
import { type Said, isNothing, joinDraft, nameOf, said, whyNotSent } from './shownWaiting';
import { WaitingMessages } from './waitingMessages';

export type { ChatEntry, ChatListItem, PanelMessage } from '../panelProtocol';

/** What starting a new chat did. `empty`: the current chat was empty, so nothing changed. */
export type NewChatResult = 'started' | 'empty';

/** What opening a chat from the list did. `elsewhere`: it is shown in another place, which was brought forward. */
export type OpenResult = 'opened' | 'current' | 'gone' | 'elsewhere';

/** The most text a page may ask to copy at once. */
const MAX_COPY_LENGTH = 1_000_000;

/** How long a page has to confirm a switch before it is loaded again. */
const CONFIRM_TIMEOUT_MS = 10_000;

/** How long after a tab was closed the window counts as staying open without it. */
const AFTER_CLOSE_MS = 2_000;

/** Said once when a message would stop a reply another window writes. */
const STOPS_THEIRS =
  'Another window is writing a reply in this chat, so your message was not sent. It is back in the message box. Send it again to stop that reply and go on here.';

/** Said below a reply that was being written when the window ended. */
const ENDED_WITH_WINDOW = 'This reply was stopped when the window was closed or loaded again.';

/** Said once below a chat whose unsent words came back without their images. */
const IMAGES_LEFT: ChatEntry = {
  kind: 'notice',
  text: 'The images you had not sent were not kept when the window was closed or loaded again. Add them again.',
};

/** How long the list waits for the saved chats before it shows the chats of this window alone, for now. */
const SAVED_LIST_WAIT_MS = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The images a page names. */
function readImages(value: unknown): readonly ImageRef[] {
  return isImageRefs(value) ? value : [];
}

/** Saved chats that are not chats of this window, by the key of their row. */
type SavedRows = ReadonlyMap<number, SavedChatItem>;

/** Told a page of the saved chats, what is still to come, and the time of the last chat of a page before others. */
type OnSavedPage = (saved: SavedRows, more?: OlderChats, until?: number) => boolean;

const savedSummaries = (saved: SavedRows): ChatSummary[] =>
  [...saved].map(([key, item]) => ({
    key,
    text: item.title,
    lastUsed: item.lastAt,
    current: false,
    notSent: false,
    lost: false,
    ...(item.open === true ? { elsewhere: 'working' as const } : {}),
    deletable: true,
  }));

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
 * of its chat until the page reports the text back in its composer. What is
 * unsent, and which chat each place shows, is kept for the next start of the
 * window too. It then shows the same chats with the same words, and sends
 * nothing by itself.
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
 * waits only in the chat it shows. A question that waits is never answered
 * for the person, also while no page shows its chat.
 */
export class ChatPanelController {
  readonly #chat: ChatBackend;
  readonly #now: () => number;
  readonly #elapsed: () => number;
  readonly #confirmTimeout: number;
  readonly #actions: PanelActions | undefined;
  readonly #pages = new OpenPages();
  readonly #side: Place;
  /** The tabs whose page is open. */
  readonly #tabs = new Set<Place>();
  readonly #changes: ChangeSettings | undefined;
  readonly #replyChanges: ReplyChanges;
  #mode: ChangeMode;
  /** The size of text in chats, in pixels, once it was told. */
  #textSize: number | undefined;
  readonly #reports: DisplayReports;
  #destination: string | undefined;
  readonly #keyList: KeyList;
  readonly #choice: ProviderChoice;

  readonly #records = new Map<number, ChatRecord>();
  #nextKey = 1;
  #nextSeq = 1;
  /** The number of the next question about drawings. */
  #nextAsk = 1;
  readonly #waiting: WaitingMessages;
  readonly #images = new HeldImages();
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
  /** The saved chats a list gave that are not chats of this window, by the key of their row. */
  readonly #saved = new Map<number, SavedChatItem>();
  /** The key of each saved chat's row, kept for as long as the window is open. */
  readonly #savedKeys = new Map<string, number>();
  readonly #writer: KeptChatsWriter | undefined;
  /** What was kept of saved chats before this start and is not open yet, by the saved chat. */
  readonly #kept = new Map<string, KeptChat>();
  /** The saved chat the side view showed before this start, until its page opens. */
  #sideChat: string | undefined;
  /** The tabs from before this start that are not back yet, by their type: their chats and columns. */
  readonly #keptTabs = new Map<string, { readonly key?: number; readonly column?: number }>();
  #nextList = 1;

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
      readonly keptChats?: KeptChatsStore;
    } = {},
  ) {
    this.#chat = chat;
    this.#now = options.now ?? Date.now;
    this.#elapsed = options.elapsed ?? (() => performance.now());
    this.#confirmTimeout = options.confirmTimeout ?? CONFIRM_TIMEOUT_MS;
    this.#reports = new DisplayReports(options.displayTimeout);
    this.#actions = options.actions;
    this.#changes = options.changes;
    this.#replyChanges = new ReplyChanges(
      this.#pages,
      this.#records,
      chat,
      options.actions,
      options.changes,
    );
    this.#keyList = new KeyList(this.#pages, options.actions);
    this.#mode = options.changes?.mode() ?? 'ask';
    this.#choice = new ProviderChoice(
      this.#pages,
      chat,
      this.#keyList,
      options.actions,
      options.lastSeen,
    );
    this.#waiting = new WaitingMessages(
      this.#pages,
      this.#now,
      (...reply) => {
        this.#begin(...reply);
      },
      (message) => this.#images.given(message),
    );
    this.#side = { current: this.#create(), page: undefined, side: true };
    this.#writer =
      options.keptChats === undefined ? undefined : new KeptChatsWriter(options.keptChats);
    this.#takeKept(options.keptChats?.read());
  }

  /** Takes over what was kept before this start. A saved chat is opened once it is looked at. */
  #takeKept(value: unknown): void {
    const kept = readKept(value);
    if (kept === undefined) {
      return;
    }
    const keyOf = (one: KeptChat, record?: ChatRecord): number | undefined => {
      const { chatId, text, images, lastUsed } = one;
      if (chatId !== undefined) {
        this.#kept.set(chatId, one);
        return this.#rowOf(one, chatId);
      }
      if (text === undefined) {
        return undefined;
      }
      // Nothing is left of a chat that was not saved but these words.
      const now = record ?? this.#create();
      now.draft = { text };
      if (images === true) {
        now.entries.push(IMAGES_LEFT);
      }
      now.lastUsed = lastUsed;
      return now.key;
    };
    keyOf(kept.side, this.#side.current);
    this.#sideChat = kept.side.chatId;
    for (const tab of kept.tabs) {
      const key = keyOf(tab);
      const { type, column } = tab;
      this.#keptTabs.set(type, {
        ...(key === undefined ? {} : { key }),
        ...(column === undefined ? {} : { column }),
      });
    }
    for (const one of kept.others) {
      keyOf(one);
    }
  }

  /** The row in the list of a saved chat that was kept, until the engine lists it. */
  #rowOf({ title = '', lastUsed }: KeptChat, chatId: string): number {
    let key = this.#savedKeys.get(chatId);
    if (key === undefined) {
      key = this.#nextKey;
      this.#nextKey += 1;
      this.#savedKeys.set(chatId, key);
    }
    this.#saved.set(key, { chatId, title, lastAt: lastUsed });
    return key;
  }

  /** The chat of a tab the editor brought back, by the type of the tab. */
  keptTab(type: string): number | undefined {
    return this.#keptTabs.get(type)?.key;
  }

  /**
   * Lets go of the tabs of the last start that the window has no more, whose
   * unsent words stay with their chats. Gives the columns they stood in.
   */
  tabsLost(open: readonly string[]): number[] {
    const columns: number[] = [];
    for (const [type, { column }] of [...this.#keptTabs]) {
      if (!open.includes(type)) {
        this.#keptTabs.delete(type);
        columns.push(...(column === undefined ? [] : [column]));
      }
    }
    return columns;
  }

  /** A tab came into another column, or in front. */
  tabMoved(): void {
    this.#keep();
  }

  /** Notes what the next start of the window is to know. It is written a moment later. */
  #keep(): void {
    if (this.#writer === undefined) {
      return;
    }
    const sideChat = this.#sideChat;
    const tabs = [...this.#tabs].filter((tab) => tab.type !== undefined);
    const shown = new Set([this.#side, ...tabs].map((place) => place.current));
    const waiting = [...this.#kept].filter(([chatId]) => chatId !== sideChat);
    // A chat without a place, such as one of a tab that is not back yet, keeps its words here.
    const others = [...this.#records.values()].filter((record) => !shown.has(record)).map(keptOf);
    this.#writer.note({
      side:
        (sideChat === undefined ? undefined : this.#kept.get(sideChat)) ??
        keptOf(this.#side.current),
      tabs: [
        ...tabs.map(({ type = '', column, current }) => ({
          type,
          column: column?.(),
          ...keptOf(current),
        })),
        ...[...this.#keptTabs].map(([type, { key = 0, column }]) => {
          const record = this.#records.get(key);
          const one =
            record === undefined
              ? this.#kept.get(this.#saved.get(key)?.chatId ?? '')
              : keptOf(record);
          return { type, column, ...(one ?? { lastUsed: 0 }) };
        }),
      ],
      others: [...others, ...waiting.map(([, one]) => one)].filter(
        ({ text, running }) => text !== undefined || running === true,
      ),
    });
  }

  /** Writes what is kept for the last time, as the window closes. */
  async close(): Promise<void> {
    await this.#writer?.close();
  }

  /**
   * Opens the saved chat of the last start in the side view. When it cannot
   * be opened, its unsent words are in the new chat that is shown.
   */
  async #comeBack(place: Place, chatId: string): Promise<void> {
    const before = place.current;
    const key = this.#savedKeys.get(chatId);
    if (key !== undefined) {
      await this.#openKept(place, key, chatId);
    }
    this.#sideChat = undefined;
    if (place.current !== before && isNothing(fullDraft(before))) {
      this.#records.delete(before.key);
    }
  }

  /** Opens a saved chat as a page opens. A chat that cannot be opened leaves its unsent words in the new one. */
  async #openKept(place: Place, key: number, chatId: string): Promise<void> {
    const empty = place.current;
    try {
      await this.#openSaved(place, key, chatId);
    } catch (error) {
      if (error instanceof ChatError) {
        this.#actions?.say?.(error.message);
      }
    }
    const { text, images } = this.#kept.get(chatId) ?? {};
    if (place.current === empty && text !== undefined) {
      this.#kept.delete(chatId);
      empty.draft = joinDraft({ text }, empty.draft);
      if (images === true) {
        empty.entries.push(IMAGES_LEFT);
      }
    }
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

  /**
   * A page has opened. Without `tab`, it is the page of the side view, and a
   * page that was open there before is let go. With `tab`, it is a tab, of a
   * new chat or of the chat it names: a chat the side view shows moves to the
   * tab, and the side view shows a new chat. A saved chat is opened in the
   * tab. A chat shown in another tab, or one that is not known, gives a new
   * chat in the tab. Each page is shown its chat with the reply that chat is
   * writing, if any.
   */
  attach(port: PanelPort, tab?: TabPlace & { readonly chat?: number }): void {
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
      place = {
        current: free ? record : this.#create(),
        page: undefined,
        side: false,
        type: tab.type,
        column: tab.column,
      };
      this.#tabs.add(place);
      if (tab.type !== undefined) {
        this.#keptTabs.delete(tab.type);
      }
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
    this.#choice.askWantedLevels();
    if (!place.side) {
      port.post({ type: 'inTab' });
    }
    this.#choice.showAccessTo(page);
    this.#keyList.showTo(page);
    this.#choice.showListTo(page);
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
        await this.#openKept(place, chat, saved.chatId);
        if (place.current !== empty && this.#records.get(empty.key) === empty) {
          this.#records.delete(empty.key);
        }
      }
      if (place.side && this.#sideChat !== undefined && this.#pages.get(port) === page) {
        await this.#comeBack(place, this.#sideChat);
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
    this.#choice.leave(page);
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
        isNothing(fullDraft(left))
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
    this.#reports.close(page);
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
    // Not at once: the tabs of a window that closes end too, and are to come back.
    setTimeout(() => {
      this.#keep();
    }, AFTER_CLOSE_MS);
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
      !isNothing(fullDraft(record))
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
      const first = firstMessage(record);
      this.#saved.set(record.key, {
        chatId: savedId,
        title: first?.slice(0, MAX_CHAT_TITLE) ?? '',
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
    this.#handle(port, message);
    this.#keep();
  }

  #handle(port: PanelPort, message: unknown): void {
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
    } else if (
      message.type === 'models' ||
      message.type === 'pickModel' ||
      message.type === 'modelsClosed'
    ) {
      this.#choice.handle(page, message);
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
        this.#waiting.takeBack(record, message.key, message.edit === true ? 'edit' : 'remove');
      }
    } else if (message.type === 'draft') {
      this.#handleDraft(page, message);
    } else if (message.type === 'image') {
      this.#images.add(message.data);
    } else if (message.type === 'imageWanted') {
      void this.#giveImage(page, message);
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
      void this.#replyChanges.giveLines(page, message);
    } else if (message.type === 'openChange') {
      void this.#replyChanges.open(page, message);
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
      this.#reports.handleShown(page, message);
    } else if (message.type === 'drawn' && typeof message.ask === 'number') {
      page.drawings.get(message.ask)?.(message.problems);
    } else if (message.type === 'rejected' && typeof message.token === 'number') {
      this.#reports.settle(page, message.token, {
        error: 'The chat panel did not accept the message.',
      });
    } else {
      // The rest is about the saved keys.
      this.#keyList.handle(message);
    }
  }

  /** The person chose something in the menu of a picture. The page that has the picture does it. */
  tellPicture(asked: PictureAsked): void {
    this.#pages.broadcast(asked);
  }

  setKeys(keys: KeysNote): void {
    this.#keyList.setKeys(keys);
  }

  setKeysFailed(): void {
    this.#keyList.setKeysFailed();
  }

  showKeys(): void {
    this.#keyList.showKeys();
  }

  showModels(models: ModelsNote): void {
    this.#choice.showModels(models);
  }

  setAccess(access: ModelAccess): void {
    this.#choice.setAccess(access);
  }

  refreshLevels(): void {
    this.#choice.refreshLevels();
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
    this.#pages.broadcast({ type: 'textSize', px });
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
    this.#pages.broadcast({ type: 'mode', mode });
  }

  /**
   * Asks the page that shows a chat which of these drawings it could not
   * draw. Without a page that is seen, nobody can say, and nothing is wrong.
   */
  #checkDrawings(
    record: ChatRecord,
    drawings: readonly Drawing[],
  ): Promise<readonly DrawingProblem[]> {
    const page = this.#pages.pageShowing(record);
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
    this.#keep();
    this.#pages.broadcast({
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
      if (place.side) {
        // No page has opened yet to show the chat of the last start.
        this.#sideChat = undefined;
      }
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
        previous.draft = NO_DRAFT;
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
    return this.#serialize(() => {
      this.#sideChat = undefined;
      return this.#open(this.#side, key);
    });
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
    const kept = this.#kept.get(chatId);
    this.#kept.delete(chatId);
    const lastSent = opened.entries.findLast((entry) => entry.kind === 'user');
    const record: ChatRecord = {
      key,
      entries: chatEntriesOf(opened.entries),
      draft: before === undefined ? { text: kept?.text ?? '' } : fullDraft(before),
      returns: new Map(),
      line: this.#chat.chat(conversation),
      running: undefined,
      sent: [],
      lastSent: 0,
      done: Promise.resolve(),
      // Opening a chat does not count. What another window wrote in it since does.
      lastUsed: Math.max(this.#saved.get(key)?.lastAt ?? before?.lastUsed ?? 0, lastSent?.at ?? 0),
      lost: false,
      context: opened.context === undefined ? undefined : { kind: 'known', ...opened.context },
      changed: new Map(),
      changedFiles: false,
      savedId: chatId,
      ...(opened.saving.state === 'stopped' ? { notSaved: notSavedWords(opened.saving.why) } : {}),
      ...(opened.elsewhere === true ? { theirs: true } : {}),
    };
    const last = record.entries.at(-1);
    if (kept?.running === true && last?.kind === 'reply' && last.stopReason === 'cancelled') {
      record.entries.push({ kind: 'notice', text: ENDED_WITH_WINDOW });
    }
    if (kept?.images === true) {
      record.entries.push(IMAGES_LEFT);
    }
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
  #sendAsItIs(record: ChatRecord, id: number, message: Said): Promise<void> {
    const at = this.#now();
    // Kept with the chat until it goes, or is back in the message box.
    record.returns.set(id, { key: id, ...message });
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
          this.#begin(now, id, message, at);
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
      this.#kept.delete(chatId);
      this.#keep();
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
   * Posts the chat list with the latest saved chats, and then the older ones
   * as the engine gives them, each time after those the page has: a row that
   * is there never moves. A chat of this window comes with the saved ones of
   * its time. When the engine takes long, the chats of this window are shown
   * first, alone. A list that is asked for again takes the place of this one.
   */
  async #postHistory(page: PageState): Promise<void> {
    const list = this.#nextList;
    this.#nextList += 1;
    page.list = list;
    /** The rows the page has, once it was given any. */
    let given: Set<number> | undefined;
    /** Gives whether the page still wants more of this list. */
    const post: OnSavedPage = (saved, more, until = -Infinity) => {
      if (this.#pages.get(page.port) !== page || page.list !== list) {
        return false;
      }
      const chats = this.chats(page.place.side ? undefined : page.port, saved).filter(
        (chat) => given?.has(chat.key) !== true && chat.lastUsed >= until,
      );
      page.port.post({
        type: given === undefined ? 'history' : 'olderChats',
        items: chatListItems(chats, this.#now()),
        ...(more === undefined ? {} : { more }),
      });
      given = new Set([...(given ?? []), ...chats.map((chat) => chat.key)]);
      return true;
    };
    const late = setTimeout(() => {
      post(new Map(), 'coming');
    }, SAVED_LIST_WAIT_MS);
    await this.refreshSaved((...read) => {
      clearTimeout(late);
      return post(...read);
    });
  }

  /**
   * Asks the engine for all saved chats, the latest first, and keeps those
   * that are not chats of this window for the list. They come in pages, so
   * that the first is there at once however many there are. When one cannot
   * be read, those before it stay; when the first cannot, none do.
   *
   * @param onPage Told each page. No more are asked for once it gives false.
   */
  async refreshSaved(onPage: OnSavedPage = () => true): Promise<void> {
    /** What an earlier list gave and this one has not. */
    const unseen = new Set(this.#saved.keys());
    /** @param all The whole list was read, so a chat that is not in it was deleted. */
    const forgetUnseen = (all: boolean): void => {
      const awaited = new Set([...this.#keptTabs.values()].map(({ key }) => key));
      for (const key of unseen) {
        const chatId = this.#saved.get(key)?.chatId ?? '';
        // Unsent words go only with their chat. A place that is still to show
        // the chat takes them over then.
        if (this.#kept.has(chatId) && (!all || chatId === this.#sideChat || awaited.has(key))) {
          continue;
        }
        this.#saved.delete(key);
        this.#kept.delete(chatId);
      }
      this.#keep();
    };
    let after: ChatsCursor | undefined;
    do {
      let listed: ChatsListResult | undefined;
      try {
        listed = await this.#chat.listSaved?.(after);
      } catch {
        if (after === undefined) {
          forgetUnseen(false);
        }
        onPage(new Map(), 'failed');
        return;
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
        this.#saved.set(key, item);
        unseen.delete(key);
      }
      after = listed?.next;
      if (after === undefined) {
        forgetUnseen(listed !== undefined);
      }
      if (!onPage(saved, after === undefined ? undefined : 'coming', after?.lastAt)) {
        return;
      }
    } while (after !== undefined);
  }

  /**
   * The chats of this window that hold anything, and the saved chats that
   * are not among them, the most recently used first, as the list of a place
   * shows them: that of the side view, or of the tab of a page.
   */
  chats(port?: PanelPort, saved: SavedRows = this.#saved): ChatSummary[] {
    const place = (port === undefined ? undefined : this.#pages.get(port)?.place) ?? this.#side;
    return (
      [...this.#records.values()]
        .filter((record) => firstMessage(record) !== undefined || !isNothing(fullDraft(record)))
        .map((record): ChatSummary => {
          const first = firstMessage(record);
          const state = this.#activityOf(record);
          return {
            key: record.key,
            text: first ?? nameOf(fullDraft(record)),
            lastUsed: record.lastUsed,
            current: record === place.current,
            notSent: first === undefined,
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
        .concat(savedSummaries(saved))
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
    if (text.trim() === '') {
      return { error: 'The message is empty.' };
    }
    return this.#reports.submit(page, text);
  }

  #create(): ChatRecord {
    const record: ChatRecord = {
      key: this.#nextKey,
      entries: [],
      draft: NO_DRAFT,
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
        draft: record.draft.text,
        ...(record.draft.images === undefined ? {} : { draftImages: record.draft.images }),
        carry,
        ...(record.context === undefined ? {} : { context: record.context }),
        ...(record.notSaved === undefined ? {} : { notSaved: record.notSaved }),
        ...this.#rulesOf(record),
        ...(running === undefined ? {} : { running }),
        ...(record.lastSent === 0 ? {} : { waiting: this.#waiting.note(record) }),
        ...(leftRunning === undefined ? {} : { leftRunning }),
      });
    });
  }

  /** What a reply being written has come to, for a page that shows its chat. */
  #runningNote(running: RunningReply): RunningNote {
    return {
      id: running.id,
      ...said(running.text, running.images),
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
      applyDraft(leftRecord, left.draft, readImages(left.images), left.returned);
      // A chat that was opened again in its place has it already.
      if (pending.carry && pending.record !== leftRecord) {
        // The page kept its composer text for the new chat.
        pending.record.draft = fullDraft(leftRecord);
        leftRecord.draft = NO_DRAFT;
        leftRecord.returns.clear();
      }
      // A chat left with nothing in it is not kept.
      if (
        this.#placeOf(leftRecord) === undefined &&
        leftRecord.entries.length === 0 &&
        isNothing(fullDraft(leftRecord))
      ) {
        this.#records.delete(leftRecord.key);
      }
    }
    page.key = pending.record.key;
    pending.resolve();
  }

  #handleDraft(page: PageState, message: Record<string, unknown>): void {
    const { chat, text, returned } = message;
    if (typeof chat === 'number' && chat === page.key && typeof text === 'string') {
      const record = this.#records.get(chat);
      if (record !== undefined) {
        applyDraft(record, text, readImages(message.images), returned);
      }
    }
  }

  /** Gives a page an image of the chat it shows, from here or from the engine. */
  async #giveImage(page: PageState, { chat, image }: Record<string, unknown>): Promise<void> {
    if (!isImageId(image)) {
      return;
    }
    let data = this.#images.dataOf(image);
    const conversation =
      typeof chat === 'number' ? this.#records.get(chat)?.line.conversation : undefined;
    if (data === undefined && conversation !== undefined) {
      data = await this.#chat.image?.(conversation, image);
    }
    if (this.#pages.get(page.port) === page) {
      page.port.post({ type: 'image', image, ...(data === undefined ? {} : { data }) });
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
    const sent = said(text.trim(), readImages(message.images));
    const nothing = isNothing(sent);
    // A send also says what the composer holds after it.
    const shown =
      typeof chat === 'number' && chat === page.key ? this.#records.get(chat) : undefined;
    if (shown !== undefined && typeof draft === 'string') {
      shown.draft = said(draft, readImages(message.draftImages));
    }
    const running = shown?.running;
    if (shown !== undefined && running !== undefined && !nothing && token === undefined) {
      // Also one the page sent as the first of a reply, when the next reply
      // had just begun here by itself.
      const why = whyNotSent(sent, shown.sent);
      if (why === undefined) {
        this.#waiting.add(shown, running, id, sent);
      } else {
        shown.lastSent = Math.max(shown.lastSent, id);
        this.#waiting.giveBack(shown, [{ key: id, ...sent }], { why });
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
        if (!nothing && shown !== undefined) {
          shown.lastSent = Math.max(shown.lastSent, id);
          this.#waiting.giveBack(shown, [{ key: id, ...sent }], { why: reason });
        } else if (!nothing) {
          port.post({ type: 'unanswered', id, ...sent });
        }
        return;
      }
      if (shown !== undefined && !nothing) {
        shown.returns.set(id, { key: id, ...sent });
      }
      this.#reports.recordOutcome(page, id, { error: reason });
      const refused: PanelMessage = { type: 'error', id, message: reason, withdraw: true };
      // Not after a show of another chat: that show took the message back, and
      // a reply of that chat may run with the same number.
      if (shown === undefined) {
        port.post(refused);
      } else {
        this.#pages.postFor(shown, refused);
      }
    };
    const tooLong = whyNotSent(sent, []) ?? this.#images.whyNotGiven(sent);
    if (nothing) {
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
      void this.#sendAsItIs(place.current, id, sent);
    } else if (adds) {
      place.current.lastSent = Math.max(place.current.lastSent, id);
      this.#waiting.beginHere(place.current, sent);
    } else {
      const { current } = place;
      const at = this.#now();
      if (current.beganHere === true) {
        // The page can have sent it before it heard of the reply that began
        // here and has ended since. It then has it among those that wait.
        current.beganHere = false;
        current.lastSent = Math.max(current.lastSent, id);
        this.#waiting.tellBegan(current, id, sent, at);
      }
      this.#begin(current, id, sent, at);
    }
  }

  /** Begins a reply in a chat that writes none. */
  #begin(record: ChatRecord, id: number, message: Said, now: number, kept?: number): void {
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
    record.entries.push({ kind: 'user', ...message, at: now });
    record.lastUsed = now;
    record.done = this.#run(id, message, record, this.#elapsed(), kept).finally(() => {
      this.refreshLevels();
    });
    this.refreshLevels();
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
    const words = text.trim();
    const running =
      typeof chat === 'number' && chat === page.key ? this.#records.get(chat)?.running : undefined;
    const taken =
      words !== '' && running?.id === id && typeof call === 'number' && running.say(call, words);
    if (!taken && words !== '') {
      page.port.post({ type: 'unanswered', id, text: words });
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
    message: Said,
    record: ChatRecord,
    started: number,
    kept?: number,
  ): Promise<void> {
    const post = (message: PanelMessage): void => {
      this.#pages.postFor(record, message);
    };
    const note = (step: ToolStep): void => {
      running.parts = withTool(running.parts, step);
      post({ type: 'tool', id, ...step });
    };
    const questions = replyQuestions({
      mode: () => this.#mode,
      changes: this.#changes,
      note,
      asksChanged: () => {
        this.#tellActivity(record);
      },
    });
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
      this.#waiting.tell(record, [part]);
    };
    const thinking = new ReplyThinking(
      id,
      started,
      this.#elapsed,
      post,
      () =>
        // The thinking follows the tool requests asked for so far.
        running.parts.filter((part) => part.kind === 'tool').length,
    );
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
      ...message,
      started,
      parts: [],
      blocks: thinking.blocks,
      waiting: questions.waiting,
      say: questions.say,
      asking: questions.asking,
      modeChanged: questions.modeChanged,
      end: questions.end,
    };
    record.running = running;
    this.#tellActivity(record);
    let reply = '';
    /** The parts, for a reply in which a tool was asked for. */
    const steps = (): { parts?: readonly ReplyPart[] } =>
      usedTools(running.parts) ? { parts: running.parts } : {};
    let made: { changes?: ChangesNote } = {};
    let notice: { notice?: string } = {};
    let outcome: ChatOutcome;
    let lost = false;
    /** Set when nothing came of the message: it goes back to the person, to be sent again. */
    let comesBack = false;
    /** Set when it was lost because the chat went on in another window. */
    let wentOn: ChatWentOnError | undefined;
    try {
      let ended: ReplyEnd;
      try {
        // Before anything is sent: a message goes with all its images or not at all.
        const images = this.#images.given(message);
        ended = await record.line.send(
          message.text,
          (piece) => {
            running.parts = withText(running.parts, piece);
            reply = textOf(running.parts);
            post({ type: 'text', id, text: piece });
          },
          thinking.hear,
          note,
          questions.onChange,
          questions.onCommand,
          (chatId) => {
            // Known from the start of the turn, so the list shows the chat once.
            record.savedId = chatId;
            running.saved = true;
            this.#keep();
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
          images,
        );
      } finally {
        // On every way the request ends, no change waits any longer.
        questions.end();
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
      this.#waiting.release(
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
      thinking.measure();
      thinking.use(ended);
      outcome = { text: reply, stopReason };
      made = this.#replyChanges.noteOf(record, ended.changes, ended.turn);
      record.entries.push({
        kind: 'reply',
        text: reply,
        stopReason,
        elapsedMs: thinking.elapsedMs,
        ...thinking.notes,
        ...steps(),
        ...made,
      });
      if (ended.imagesRefused === true) {
        notice = { notice: IMAGES_REFUSED };
        record.entries.push({ kind: 'notice', text: IMAGES_REFUSED });
      }
      // An old size is never kept: the model or its limit may have changed
      // since it was counted, and nothing here can tell.
      record.context =
        context === undefined ? { kind: 'unavailable' } : { kind: 'known', ...context };
    } catch (error) {
      const why = error instanceof Error ? error.message : 'The request failed.';
      this.#waiting.release(record, 'failed');
      thinking.measure();
      if (error instanceof ChatError) {
        thinking.use(error.timing);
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
      outcome = { error: why };
      // A failed request leaves an estimate that can no longer be trusted,
      // for the same reason. A chat that had none still has none.
      if (record.context !== undefined) {
        record.context = { kind: 'unavailable' };
      }
      if (error instanceof ConversationLostError) {
        lost = true;
        comesBack = true;
        wentOn = error instanceof ChatWentOnError ? error : undefined;
        record.lost = true;
        record.entries.pop();
        record.entries.push({ kind: 'error', text: why });
      } else if (running.parts.length === 0 && thinking.notes.thinking === undefined) {
        // No key, no network, a limit: the engine keeps nothing of such a
        // message, so it leaves the chat and can be sent again as it is.
        comesBack = true;
        record.entries.pop();
        record.entries.push({ kind: 'error', text: why, elapsedMs: thinking.elapsedMs });
      } else {
        // What was written, thought and done before the failure stays readable.
        if (reply !== '' || thinking.notes.thinking !== undefined || usedTools(running.parts)) {
          const failed = error instanceof ChatError ? error : undefined;
          made = this.#replyChanges.noteOf(record, failed?.changes, failed?.turn);
          record.entries.push({
            kind: 'reply',
            text: reply,
            ...thinking.notes,
            ...steps(),
            ...made,
          });
        }
        record.entries.push({ kind: 'error', text: why, elapsedMs: thinking.elapsedMs });
      }
    }
    record.running = undefined;
    record.lastUsed = this.#now();
    if (record.sent.length === 0) {
      this.#tellActivity(record);
    }
    // The page shows the chat, or will once it reads this: it is told how the reply ended.
    const page = this.#pages.pageShowing(record);
    const told = page !== undefined;
    if (comesBack) {
      // The page puts the message back into its composer and says so. A page
      // that is leaving the chat reports its composer text without it, so the
      // record keeps it apart until the chat is shown again. Without the page,
      // the record holds it as unsent text.
      if (told || [...this.#pages.values()].some((one) => one.key === record.key)) {
        // Written before all that waited for its reply.
        record.returns.set(id, { key: 0, ...message });
      } else {
        record.draft = joinDraft(message, record.draft);
      }
    }
    const after = (): void => {
      // Which files they are takes the engine a moment: the chat does not wait for it.
      if (made.changes?.key !== undefined) {
        void this.#replyChanges.list(record, made.changes.key);
      }
      this.#waiting.goOn(record);
      this.#keep();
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
    this.#reports.recordOutcome(page, id, outcome);
    const standing = {
      ...(record.context === undefined ? {} : { context: record.context }),
      ...(record.notSaved === undefined ? {} : { notSaved: record.notSaved }),
      ...this.#rulesOf(record),
    };
    if ('error' in outcome) {
      post(
        comesBack
          ? {
              type: 'error',
              id,
              message: outcome.error,
              withdraw: true,
              ...(lost ? {} : { elapsedMs: thinking.elapsedMs }),
              ...standing,
            }
          : {
              type: 'error',
              id,
              message: outcome.error,
              elapsedMs: thinking.elapsedMs,
              ...thinking.notes,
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
        elapsedMs: thinking.elapsedMs,
        ...thinking.notes,
        ...steps(),
        ...standing,
        ...made,
        ...notice,
      });
    }
    after();
  }
}
