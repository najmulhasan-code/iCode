import type { ImageRef } from '@icode/protocol';
import { type PersonsMessage, isPlainYes } from '../approval/answerReader.js';
import { inOrder, keptIn } from '../loop/keptMessages.js';
import { ConversationImages } from '../images/images.js';
import { type ChatMessage, type MessagePart, messageText } from '../providers/model.js';
import { type ToolRequest, toolRequestsOf } from '../tools/tools.js';
import { bytesOf } from './shortening.js';

/**
 * The message of the person as a turn sends it: the earlier results it
 * joins, when it joins them, then each note as a text of its own followed by
 * an empty line, then what the person wrote, with their images. One function, so
 * that a turn and a reading of it make the same message.
 */
export function userMessage(
  joined: ChatMessage | undefined,
  notes: readonly string[],
  text: string,
  images: readonly ImageRef[] = [],
): ChatMessage {
  const told = notes.map((note) => ({ kind: 'text' as const, text: `${note}\n\n` }));
  const said: MessagePart = { kind: 'text', text, ...(images.length === 0 ? {} : { images }) };
  return { role: 'user', parts: [...(joined?.parts ?? []), ...told, said] };
}

/** The conversation itself stays whole. */
export interface Shortening {
  /**
   * The message of the user it was made at, by its place among the messages.
   * All before it is gone for the model, and so are the results of tools in
   * it. What the person wrote in it, then or later, is not.
   */
  readonly at: number;
  /** What stands in place of all that, as texts of one message. */
  readonly lead: readonly string[];
}

/** Whether a part is a result of a tool, or a note of iCode told after results. */
function isOfResults(part: MessagePart): boolean {
  return part.kind === 'tool-result' || (part.kind === 'text' && part.note === true);
}

function sentMessages(
  messages: readonly ChatMessage[],
  shortening: Shortening | undefined,
): readonly ChatMessage[] {
  if (shortening === undefined) {
    return messages;
  }
  const { at, lead } = shortening;
  const parts: MessagePart[] = lead.map((text) => ({ kind: 'text', text }));
  const rest = messages[at]?.parts.filter((part) => !isOfResults(part)) ?? [];
  return [{ role: 'user', parts: [...parts, ...rest] }, ...messages.slice(at + 1)];
}

/** Something the person wrote, with its place in the conversation, which no other has. */
export interface Written {
  readonly at: string;
  readonly message: PersonsMessage;
}

const NONE: ReadonlySet<number> = new Set();

/** The most characters of what the person was asked about, or read before, that stand beside their words. */
const MAX_ABOUT_CHARS = 2000;

/** What a request was about, as the person's answer to it needs it to be understood. */
function aboutOf(request: ToolRequest | undefined): NonNullable<PersonsMessage['answer']> {
  const { question, command, path } = request?.state === 'valid' ? request.input : {};
  const about = Object.entries({ question, command, file: path }).flatMap(([name, value]) =>
    typeof value === 'string' ? [[name, value.slice(0, MAX_ABOUT_CHARS)] as const] : [],
  );
  return about.length === 0 ? true : Object.fromEntries(about);
}

/**
 * What the person wrote in the messages of a conversation, in the order they
 * wrote it. Their own messages: the last text of one that is no note of
 * iCode's own, as `userMessage` puts it, and what they sent while the model
 * worked. And what they answered when they were asked about a tool request,
 * with what that was about: words alone could pass for a yes to the next. A
 * bare yes is left out, since it was for that one request alone. Once a
 * command ran well, every earlier answer about it is `done`.
 *
 * A message kept as a job of its own asks for nothing from then on: when the
 * job starts, its words come back as a message. `kept` are the numbers of
 * those just kept, which the messages may not say yet. A bare yes sent while
 * the model worked answered no question, so it is left out as well.
 *
 * With `withKept`, a message that is kept, or was and is not needed any more,
 * stands in its place all the same: what it forbids holds from the moment it
 * is written. So does an answer whose request the person stopped: it can
 * forbid, and allows nothing. Not one the person took back, `taken` being the numbers of
 * those the messages may not say yet, nor one that began.
 */
export function personsWords(
  messages: readonly ChatMessage[],
  kept: ReadonlySet<number> = NONE,
  withKept?: { readonly taken: ReadonlySet<number> },
): readonly Written[] {
  const states = keptIn(messages);
  /** Whether a message the person sent while the model worked is left out. */
  const leftOut = (part: MessagePart, number: number): boolean => {
    const state = states.get(part) ?? (kept.has(number) ? 'next' : undefined);
    return (
      state !== undefined &&
      (withKept === undefined ||
        state === 'taken' ||
        state === 'started' ||
        withKept.taken.has(number))
    );
  };
  const asked = new Map<string, ToolRequest>();
  /** The answers so far about each command, by its line. */
  const answers = new Map<string, { done?: true }[]>();
  const isTheirs = (part: MessagePart | undefined): boolean =>
    part?.kind === 'text' && part.note !== true && part.sent === undefined;
  const newest = messages.findLastIndex(
    ({ role, parts }) => role === 'user' && isTheirs(parts.at(-1)),
  );
  /** What the agent wrote before the newest message: a short one can pick from it. */
  const before = messages[newest - 1];
  const reply = before?.role === 'assistant' ? messageText(before).slice(-MAX_ABOUT_CHARS) : '';
  return messages.flatMap(({ role, parts }, index) => {
    if (role !== 'user') {
      for (const request of toolRequestsOf(parts)) {
        asked.set(request.key, request);
      }
      return [];
    }
    const last = parts.at(-1);
    return inOrder(parts).flatMap((part): Written[] => {
      const at = `${String(index)} ${String(parts.indexOf(part))}`;
      if (part.kind === 'tool-result') {
        const { said, agreed, stopped, requestKey, failed } = part.result;
        const request = asked.get(requestKey);
        const { command } = request?.state === 'valid' ? request.input : {};
        const before = typeof command === 'string' ? (answers.get(command.trim()) ?? []) : [];
        if (!failed) {
          for (const message of before) {
            message.done = true;
          }
        }
        if (
          said === undefined ||
          ((agreed === true || stopped === true) && isPlainYes(said)) ||
          (stopped === true && withKept === undefined)
        ) {
          return [];
        }
        const message: PersonsMessage & { done?: true } = {
          text: said,
          answer: aboutOf(request),
          ...(agreed === true ? { done: true } : {}),
        };
        if (typeof command === 'string') {
          answers.set(command.trim(), [...before, message]);
        }
        return [{ at, message }];
      }
      // Images alone are no words.
      if (part.kind !== 'text' || (part.images !== undefined && part.text.trim() === '')) {
        return [];
      }
      if (part.sent !== undefined) {
        return leftOut(part, part.sent) || isPlainYes(part.text)
          ? []
          : [{ at, message: { text: part.text, meanwhile: true } }];
      }
      const after = index === newest && reply.trim() !== '' ? { after: reply } : {};
      return part === last && isTheirs(part)
        ? [{ at, message: { text: part.text, ...after } }]
        : [];
    });
  });
}

/** One turn in progress: a message from the user that is waiting for its reply. */
export interface Turn {
  /** What to send to the model: the kept turns, as far as they were not shortened, and this message. */
  readonly messages: readonly ChatMessage[];
  /**
   * All kept turns and this message, however short the conversation was made
   * for the model. What the person wrote is looked for in these: the text
   * that stands in place of earlier messages is not theirs.
   */
  readonly whole: readonly ChatMessage[];
  /**
   * Makes the conversation shorter for the model, up to the last of the
   * messages the turn added until now, or up to the person's message when it
   * added none. `lead` gives what stands in place of the messages that go,
   * told all of them from the beginning and the bytes sent until now.
   * Gives what to send from now on, or nothing, and then changes nothing,
   * when that would be more than half of what was sent.
   */
  shorten(
    added: readonly ChatMessage[],
    lead: (gone: readonly ChatMessage[], sent: number) => readonly string[],
  ): { readonly messages: readonly ChatMessage[]; readonly lead: readonly string[] } | undefined;
  /**
   * Ends this turn. With a reply whose parts contain text, the user message
   * and the reply are kept. Without one, the turn leaves no trace and the
   * user message can be sent again. Only the first call has an effect, and
   * it never touches a turn that began later. Returns whether the turn was kept.
   */
  end(reply?: readonly MessagePart[]): boolean;
  /**
   * Ends this turn with everything it added after the user message: each
   * reply of the model and, after a reply that asked for tools, the message
   * with their results. `acted` says that a tool was asked for and
   * answered. A turn that acted is kept whatever came after, since what a
   * tool did cannot be taken back by forgetting it. A turn that did not is
   * kept when its last reply holds text. Only the first call of `end` or
   * `endWith` has an effect. Returns whether the turn was kept.
   */
  endWith(added: readonly ChatMessage[], acted: boolean): boolean;
  /** What the person's message holds besides their words, as a saved turn records it. */
  readonly told: {
    /** The notes told before the person's words, in order. */
    readonly notes: readonly string[];
    /** How many of them were waiting from before; the rest hold for this message alone. */
    readonly pending: number;
    /** Whether the message joins the results that ended the kept turns. */
    readonly joins: boolean;
  };
}

/**
 * The turns of one conversation, in order. A model keeps nothing between
 * requests, so every request carries all of them.
 *
 * A turn is a user message and the reply to it. It is added only when it
 * ends, and only as a whole, so the stored turns always alternate between the
 * user and the assistant, which every provider accepts.
 *
 * The history is append-only: a kept message is never changed or removed.
 * Providers bind a reply's signed thinking to everything before it, so an
 * earlier change would make later thinking invalid. Where a conversation has
 * grown too long, what the model is sent begins anew (see Shortening).
 */
export class Conversation {
  readonly #messages: ChatMessage[] = [];
  #current: Turn | undefined;
  /** Notes that model adapters keep about this conversation. */
  readonly memory = new Map<string, string>();
  readonly images = new ConversationImages();
  /**
   * The runs of tools of this conversation that were stopped and have not
   * ended yet. While one is there, no tool that changes something is started.
   */
  readonly unsettled = new Set<Promise<unknown>>();
  /** About how many tokens the kept turns take as the model is sent them, when that is known. */
  size: number | undefined;
  #shortening: Shortening | undefined;
  /** What the model is told with the next message of the user, and has not been told yet. */
  #notes: string[] = [];

  /**
   * A conversation as a reading of a saved chat gives it back: its kept
   * messages, what it remembers, and the notes not told yet.
   */
  static restore(
    messages: readonly ChatMessage[],
    pending: readonly string[] = [],
    memory: ReadonlyMap<string, string> = new Map(),
    shortening?: Shortening,
    size?: number,
  ): Conversation {
    const conversation = new Conversation();
    conversation.#shortening = shortening;
    conversation.size = size;
    conversation.#messages.push(...messages);
    conversation.#notes = [...pending];
    for (const [key, value] of memory) {
      conversation.memory.set(key, value);
    }
    return conversation;
  }

  get pending(): readonly string[] {
    return this.#notes;
  }

  /**
   * Has the model told something with the next message of the user: what
   * happened to its work between two turns. It stays to be told until a
   * turn is kept that told it.
   */
  note(text: string): void {
    this.#notes.push(text);
  }

  get busy(): boolean {
    return this.#current !== undefined;
  }

  get messages(): readonly ChatMessage[] {
    return this.#messages;
  }

  /**
   * Begins a turn with a message from the user. `once` are notes for this
   * message alone: told before what the person wrote, and not kept to be
   * told again when the turn is not kept, because they hold only for now.
   */
  begin(text: string, once: readonly string[] = [], images: readonly ImageRef[] = []): Turn {
    if (this.#current !== undefined) {
      throw new Error('a turn is already in progress');
    }
    // A turn that was stopped after a tool ran ends with the results, which
    // are a message of the user. What the person writes next joins that
    // message, after the results, so that two messages of the user never
    // follow one another.
    const before = this.#messages.at(-1);
    const joins = before?.role === 'user';
    // An empty line after each note: a model is given the texts of a message as one.
    const pending = this.#notes.length;
    const notes = [...this.#notes, ...once];
    const user = userMessage(joins ? before : undefined, notes, text, images);
    const kept = joins ? this.#messages.slice(0, -1) : this.#messages;
    const endWith = (added: readonly ChatMessage[], acted: boolean): boolean => {
      // A turn that has ended is no longer the current one, so a late or
      // repeated call cannot end the turn that followed it.
      if (this.#current !== turn) {
        return false;
      }
      this.#current = undefined;
      const last = added.at(-1);
      const said = last?.role === 'assistant' && messageText(last).trim() !== '';
      if (!acted && !said) {
        return false;
      }
      if (joins) {
        this.#messages.pop();
      }
      this.#messages.push(user, ...added);
      // Told now. A note that came while the turn ran waits for the next.
      this.#notes = this.#notes.slice(pending);
      return true;
    };
    const turn: Turn = {
      messages: sentMessages([...kept, user], this.#shortening),
      whole: [...kept, user],
      shorten: (added, lead) => {
        const all = [...kept, user, ...added];
        const at = all.length - 1;
        const results = all[at]?.parts.filter(isOfResults) ?? [];
        const sent = bytesOf(sentMessages(all, this.#shortening));
        const made: Shortening = {
          at,
          lead: lead(
            [
              ...all.slice(0, at),
              ...(results.length === 0 ? [] : [{ role: 'user' as const, parts: results }]),
            ],
            sent,
          ),
        };
        const messages = sentMessages(all, made);
        if (this.#current !== turn || bytesOf(messages) * 2 > sent) {
          return undefined;
        }
        this.#shortening = made;
        // Not known again until the model has counted it.
        this.size = undefined;
        return { messages, lead: made.lead };
      },
      end: (reply) =>
        endWith(reply === undefined ? [] : [{ role: 'assistant', parts: [...reply] }], false),
      endWith,
      told: { notes, pending, joins },
    };
    this.#current = turn;
    return turn;
  }
}
