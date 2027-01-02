import type { StopReason } from '@icode/protocol';
import type { ChatRecord } from '../chats/chatRecord';
import type { PanelMessage } from '../panelProtocol';

// The pages of the chat panel that are open, each in the place it is in, and
// the way to send them messages.

/** How one message sent from the panel ended. */
export type ChatOutcome =
  { readonly text: string; readonly stopReason: StopReason } | { readonly error: string };

/** What a test learns about one submission: how it ended and what the page showed for it. */
export type SubmitResult = ChatOutcome & { readonly shown?: string };

/** One open page of the chat panel. */
export interface PanelPort {
  post(message: PanelMessage): void;
  /** Whether the page is seen now. Left out, it counts as seen. */
  visible?(): boolean;
  /** Loads the page again, for a page that stopped answering. */
  reload?(): void;
}

/**
 * What belongs to one open page and goes with it: the way to it, the chat it
 * shows, the switch it has not confirmed, and what waits for its reports.
 */
export interface PageState {
  readonly port: PanelPort;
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
  /** The number of the chat list it was given last. */
  list?: number;
}

/**
 * Where a chat is shown: the side view, which is always there, or a tab,
 * which is there while its page is open. A place shows one chat, and a chat
 * is shown in one place at most.
 */
export interface Place extends TabPlace {
  /** The chat the place shows, or shows once a page is open there. */
  current: ChatRecord;
  page: PageState | undefined;
  readonly side: boolean;
}

/** What is known of the tab of a place, for the editor to bring it back after a restart. */
export interface TabPlace {
  readonly type?: string | undefined;
  /** The column of the window it is in now. */
  readonly column?: (() => number | undefined) | undefined;
}

/** A `show` message that the page has not confirmed yet. */
export interface PendingShow {
  readonly seq: number;
  readonly record: ChatRecord;
  readonly carry: boolean;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: () => void;
}

/** The pages that are open, by the way to them. */
export class OpenPages extends Map<PanelPort, PageState> {
  /** The page of the side view, while it is open. */
  get side(): PageState | undefined {
    return [...this.values()].find((page) => page.place.side);
  }

  broadcast(message: PanelMessage): void {
    for (const page of this.values()) {
      page.port.post(message);
    }
  }

  /**
   * Posts a message about a chat to the page while it shows that chat, or
   * will show it once it reads the message: the page reads them in order.
   */
  postFor(record: ChatRecord, message: PanelMessage): void {
    this.pageShowing(record)?.port.post(message);
  }

  /** The page that shows a chat, or will show it once it reads what it was sent. */
  pageShowing(record: ChatRecord): PageState | undefined {
    return [...this.values()].find((page) => (page.pending?.record.key ?? page.key) === record.key);
  }
}
