import type { GivenImage } from '@icode/protocol';
import { OWN_NUMBERS } from '../panelProtocol';
import type { OpenPages } from '../views/openPages';
import { type ChatRecord, type RunningReply, type SentItem, inOrder, sentPart } from './chatRecord';
import { type SentPart, withSent } from './replyParts';
import {
  type ReturnedText,
  type Said,
  type SentNote,
  type WaitingNote,
  allOf,
  joinDraft,
  said,
} from './shownWaiting';

/**
 * The messages a person sends while a reply is written. They wait in their
 * chat until the model reads them, they begin the next reply, or they go
 * back to the composer.
 */
export class WaitingMessages {
  readonly #pages: OpenPages;
  readonly #now: () => number;
  /** Begins a reply in a chat that writes none. */
  readonly #begin: (
    record: ChatRecord,
    id: number,
    message: Said,
    now: number,
    kept?: number,
  ) => void;
  /** Gives the bytes of the images of a message. */
  readonly #given: (message: Said) => readonly GivenImage[];
  /** The number of the next reply begun here, or text given back. */
  #nextOwn = OWN_NUMBERS;

  constructor(
    pages: OpenPages,
    now: () => number,
    begin: (record: ChatRecord, id: number, message: Said, now: number, kept?: number) => void,
    given: (message: Said) => readonly GivenImage[],
  ) {
    this.#pages = pages;
    this.#now = now;
    this.#begin = begin;
    this.#given = given;
  }

  #ownNumber(): number {
    this.#nextOwn += 1;
    return this.#nextOwn - 1;
  }

  /** The messages of a chat that wait: those kept for later above those not read yet. */
  note({ sent, lastSent }: ChatRecord): WaitingNote {
    const items = sent
      .toSorted((one, other) =>
        one.state === other.state ? one.key - other.key : one.state === 'next' ? -1 : 1,
      )
      .map(({ key, text, images, state, late }): SentNote => ({
        key,
        ...said(text, images),
        state,
        ...(late === undefined ? {} : { late }),
      }));
    return { items, taken: lastSent };
  }

  /** Tells the page what waits in a chat, and what changed among the messages the model read. */
  tell(record: ChatRecord, parts: readonly SentPart[] = []): void {
    const { running } = record;
    this.#pages.postFor(record, {
      type: 'waiting',
      chat: record.key,
      waiting: this.note(record),
      ...(running === undefined || parts.length === 0 ? {} : { read: { id: running.id, parts } }),
    });
  }

  /** The person sent a message into the reply a chat is writing. */
  add(record: ChatRecord, running: RunningReply, id: number, message: Said): void {
    record.lastSent = Math.max(record.lastSent + 1, id);
    record.lastUsed = this.#now();
    const item: SentItem = {
      key: record.lastSent,
      ...message,
      state: 'unread',
      asked: Promise.resolve(),
    };
    record.sent.push(item);
    if (running.stopped) {
      if (record.leaving !== true) {
        item.afterStop = true;
      }
    } else {
      const ask = async (): Promise<void> => {
        const number = await record.line.add(message.text, this.#given(message));
        // Not taken when the reply has just ended: it is still here then, and begins the next.
        if (number !== undefined) {
          running.added(item, number);
        }
      };
      // An image that is gone is told when the message begins the next reply.
      item.asked = ask().catch(() => undefined);
      running.awaits(item.asked);
    }
    this.tell(record);
  }

  /** The person asked for a message that waits, to change it or to be rid of it. */
  takeBack(record: ChatRecord, key: number, how: 'edit' | 'remove'): void {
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
        this.tell(record, [late]);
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
        this.tell(record);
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
    this.tell(record, this.#markTaken(record, [item]));
    if (item.leaving === 'edit') {
      this.giveBack(record, [item], { asked: true });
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
  giveBack(
    record: ChatRecord,
    messages: readonly ReturnedText[],
    more: { readonly asked?: true; readonly why?: string } = {},
  ): void {
    const id = this.#ownNumber();
    const items = inOrder(messages).map(({ key, text, images }): ReturnedText => ({
      key,
      ...said(text, images),
    }));
    const all = allOf(items);
    const page = this.#pages.pageShowing(record);
    if (page === undefined && ![...this.#pages.values()].some((one) => one.key === record.key)) {
      record.draft = joinDraft(all, record.draft);
      return;
    }
    record.returns.set(id, { key: items[0]?.key ?? id, ...all });
    page?.port.post({
      type: 'back',
      chat: record.key,
      id,
      items,
      waiting: this.note(record),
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
  release(record: ChatRecord, ended: 'well' | 'cut' | 'stopped' | 'failed'): void {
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
      this.giveBack(record, back);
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
  goOn(record: ChatRecord): void {
    const unread = record.sent.filter(({ state }) => state === 'unread');
    const first = unread.length > 0 ? unread : inOrder(record.sent).slice(0, 1);
    if (first.length > 0) {
      record.sent = record.sent.filter((item) => !first.includes(item));
      this.beginHere(
        record,
        allOf(inOrder(first)),
        unread.length > 0 ? undefined : first[0]?.message,
      );
    }
  }

  /** Begins a reply no page has begun, and tells the page that shows the chat. */
  beginHere(record: ChatRecord, message: Said, kept?: number): void {
    const id = this.#ownNumber();
    const at = this.#now();
    record.beganHere = true;
    this.tellBegan(record, id, message, at);
    this.#begin(record, id, message, at, kept);
  }

  tellBegan(record: ChatRecord, id: number, message: Said, at: number): void {
    this.#pages.postFor(record, {
      type: 'began',
      chat: record.key,
      id,
      ...message,
      at,
      waiting: this.note(record),
    });
  }
}
