import type { PersonsMessage } from './answerReader.js';
import { type ChatMessage, type MessagePart, messageText } from './model.js';

/**
 * The message of the person as a turn sends it: the earlier results it
 * joins, when it joins them, then each note as a text of its own followed by
 * an empty line, then what the person wrote. One function, so that a turn
 * and a reading of it make the same message.
 */
export function userMessage(
  joined: ChatMessage | undefined,
  notes: readonly string[],
  text: string,
): ChatMessage {
  const said: MessagePart[] = [...notes.map((note) => `${note}\n\n`), text].map((part) => ({
    kind: 'text',
    text: part,
  }));
  return { role: 'user', parts: [...(joined?.parts ?? []), ...said] };
}

/**
 * What the person wrote in the messages of a conversation, in order. Their
 * own messages: the last text of one that is no note of iCode's own, as
 * `userMessage` puts it. And what they answered when they were asked about a
 * tool request, unless it was a yes: that was for this one request alone,
 * and could pass for a yes to the next.
 */
export function personsWords(messages: readonly ChatMessage[]): readonly PersonsMessage[] {
  return messages.flatMap((message) => {
    if (message.role !== 'user') {
      return [];
    }
    const answers = message.parts.flatMap((part) =>
      part.kind === 'tool-result' && part.result.said !== undefined && part.result.agreed !== true
        ? [{ text: part.result.said, answer: true as const }]
        : [],
    );
    const last = message.parts.at(-1);
    return last?.kind === 'text' && last.note !== true
      ? [...answers, { text: last.text }]
      : answers;
  });
}

/** One turn in progress: a message from the user that is waiting for its reply. */
export interface Turn {
  /** What to send to the model: the kept turns followed by this message. */
  readonly messages: readonly ChatMessage[];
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
 * earlier change would make later thinking invalid.
 */
export class Conversation {
  readonly #messages: ChatMessage[] = [];
  #current: Turn | undefined;
  /** Notes that model adapters keep about this conversation. */
  readonly memory = new Map<string, string>();
  /**
   * The runs of tools of this conversation that were stopped and have not
   * ended yet. While one is there, no tool that changes something is started.
   */
  readonly unsettled = new Set<Promise<unknown>>();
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
  ): Conversation {
    const conversation = new Conversation();
    conversation.#messages.push(...messages);
    conversation.#notes = [...pending];
    for (const [key, value] of memory) {
      conversation.memory.set(key, value);
    }
    return conversation;
  }

  /** The notes waiting to be told with the next message of the user. */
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

  /** Whether a turn has begun and not yet ended. */
  get busy(): boolean {
    return this.#current !== undefined;
  }

  /** The turns that have been kept so far. */
  get messages(): readonly ChatMessage[] {
    return this.#messages;
  }

  /**
   * Begins a turn with a message from the user. `once` are notes for this
   * message alone: told before what the person wrote, and not kept to be
   * told again when the turn is not kept, because they hold only for now.
   */
  begin(text: string, once: readonly string[] = []): Turn {
    if (this.#current !== undefined) {
      throw new Error('a turn is already in progress');
    }
    // A turn that was stopped after a tool ran ends with the results, which
    // are a message of the user. What the person writes next joins that
    // message, after the results, so that two messages of the user never
    // follow one another.
    const before = this.#messages.at(-1);
    const joins = before?.role === 'user';
    // Notes come before what the person wrote, each as a text of its own.
    // An empty line after each: a model is given the texts of a message as one.
    const pending = this.#notes.length;
    const notes = [...this.#notes, ...once];
    const user = userMessage(joins ? before : undefined, notes, text);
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
      messages: [...kept, user],
      end: (reply) =>
        endWith(reply === undefined ? [] : [{ role: 'assistant', parts: [...reply] }], false),
      endWith,
      told: { notes, pending, joins },
    };
    this.#current = turn;
    return turn;
  }
}
