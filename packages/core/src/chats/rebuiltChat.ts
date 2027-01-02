import {
  type ContextSize,
  type ImageRef,
  type StopReason,
  codeBlocks,
  withBlockReplaced,
} from '@icode/protocol';
import { type Shortening, userMessage } from '../context/conversation.js';
import { SHORTEN_STEP } from '../context/shortening.js';
import { withoutBlocks } from '../loop/drawings.js';
import { type KeptState, keptIn } from '../loop/keptMessages.js';
import {
  type ChatMessage,
  type MessagePart,
  messageText,
  textMessage,
} from '../providers/model.js';
import { NOT_KNOWN_RESULT, toolRequestsOf } from '../tools/tools.js';
import { EMPTY_STATE, JOURNAL_FORMAT, type JournalRecord, advance } from './journal.js';
import {
  type Measured,
  type Redrawn,
  SAVING_STOPPED,
  type SavingStopped,
  type Step,
  type Timed,
  type ToolFact,
  type TurnEnd,
  type TurnStart,
  known,
  readShortened,
  readStep,
  readTurnEnd,
  readTurnStart,
} from './sessionRecords.js';

// Rebuilds a chat from the lines of its journal. Two things are rebuilt: the
// conversation the model gets, which holds only the turns that were kept, and
// what a person is shown, which holds every turn. Only the second may leave
// the core: the provider's blocks stay in it.
//
// Nothing here reads or writes a file.

/**
 * Puts the drawings a reply corrected in their places in what is shown of its
 * turn, and gives the words of that reply that stand beside them.
 *
 * @param earlier The texts of the replies of the turn before this one.
 * @param shown What is shown of the turn. The texts in it are changed.
 */
function placeRedrawn(
  redrawn: readonly Redrawn[],
  text: string,
  earlier: readonly string[],
  shown: DisplayEntry[],
): string {
  const before = earlier.flatMap(codeBlocks);
  const blocks = codeBlocks(text);
  const placed = redrawn.flatMap(({ from, to }) => {
    const was = before[from];
    const now = blocks[to];
    if (was === undefined || now === undefined) {
      return [];
    }
    for (const [at, entry] of shown.entries()) {
      const changed = entry.kind === 'reply' ? withBlockReplaced(entry.text, was, now) : undefined;
      if (entry.kind === 'reply' && changed !== undefined) {
        shown[at] = { ...entry, text: changed };
        return [now];
      }
    }
    return [];
  });
  return withoutBlocks(text, placed);
}

function later(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined || b === undefined ? (a ?? b) : Math.max(a, b);
}

/** One thing a session shows, in order. Every turn is shown, kept or not. */
export type DisplayEntry =
  | ({
      readonly kind: 'user';
      readonly turn: number;
      readonly text: string;
      readonly images?: readonly ImageRef[];
    } & Timed)
  /** What the model wrote. Without a stop reason it is what was written before the turn broke off. */
  | ({
      readonly kind: 'reply';
      readonly turn: number;
      readonly text: string;
      readonly stopReason?: StopReason;
    } & Measured)
  /** A failure, by its kind. Whoever shows it finds the words. */
  | {
      readonly kind: 'error';
      readonly turn: number;
      readonly failure: string;
      readonly elapsedMs?: number;
    }
  /**
   * `interrupted`: the core stopped while the turn ran; a reply may have been
   * produced and charged, and was not saved. `outcome-unknown`: the turn was
   * open in the file this one continues, whose writer may still be running
   * it. `open`: the turn has no end in this file, and the file does not say
   * why. Its writer may be running it now, or may have stopped without a
   * word; whoever knows which says so. `images-refused`: the provider refused
   * images, and the reply before was written without them.
   */
  | {
      readonly kind: 'notice';
      readonly turn: number;
      readonly notice: 'interrupted' | 'outcome-unknown' | 'open' | 'images-refused';
      /** How long the turn had run, when the line that ended it says. */
      readonly elapsedMs?: number;
    }
  /** The outcome of the turn was not saved, because saving had stopped for this reason. */
  | {
      readonly kind: 'notice';
      readonly turn: number;
      readonly notice: 'not-saved';
      readonly why: SavingStopped;
    }
  /** What the person sent while the model worked, where the model read it. */
  | {
      readonly kind: 'sent';
      readonly turn: number;
      readonly text: string;
      readonly images?: readonly ImageRef[];
      /** What became of it, when the model kept it as a job of its own. */
      readonly state?: KeptState;
    }
  /** A tool the model asked for in a step, as the person was shown it. */
  | ({ readonly kind: 'tool'; readonly turn: number } & ToolFact);

/** How a file ends, when its last line says so. */
export type SessionEnd =
  /** Its writer will not write to this file again. It says nothing about the chat. */
  | { readonly kind: 'sealed' }
  /** Nothing after this line was saved, so the chat is not known to its end. */
  | { readonly kind: 'stopped'; readonly why: SavingStopped };

export interface SessionReading {
  /** The identity of the file, from its header. */
  readonly file: string;
  /** The conversation the model gets: the kept turns, in order, as they were stored. */
  readonly messages: readonly ChatMessage[];
  /** The number of the turn each message came from, one for each message. */
  readonly turnOf: readonly number[];
  /** The notes to tell the model with the next message of the person, in order. */
  readonly pending: readonly string[];
  /** What the adapters remember about the conversation, each key as last written. */
  readonly memory: ReadonlyMap<string, string>;
  /** Where the conversation was last made shorter for the model. */
  readonly shortening?: Shortening;
  /** The turns up to this one go to the model as their text only. */
  readonly textOnlyThrough?: number;
  readonly display: readonly DisplayEntry[];
  /** Every turn as it was recorded, so that nothing recorded is out of reach. */
  readonly turns: readonly {
    readonly start: TurnStart;
    readonly steps: readonly Step[];
    readonly end?: TurnEnd;
  }[];
  /** A turn that started and has no end in the file. */
  readonly open?: TurnStart;
  /**
   * The size of the conversation after the last turn, when that turn gave
   * one. `unavailable` when a reply gave none, and when a turn after a known
   * size failed, broke off or has not ended: an old size is not kept.
   * Absent when no reply was recorded and no size was ever known.
   */
  readonly context?: ContextSize | 'unavailable';
  /** The latest of the times the lines state. */
  readonly lastAt?: number;
  readonly end?: SessionEnd;
  /**
   * Why reading stopped before the last line, when it did: a line that does
   * not hold what its kind must hold, or stands where it may not. Everything
   * else in the reading is what came before that line.
   */
  readonly damage?: string;
}

/**
 * Rebuilds a session from the lines of its journal. A line that does not
 * hold what its kind must hold ends the reading there, as a line that is
 * not well written ends the reading of a journal: what came before it is
 * given, with the reason. The answer is only a reason when there is no
 * header to name the file.
 *
 * The lines may come from anywhere, so the order a journal keeps is checked
 * here again.
 */
export function readSession(records: readonly JournalRecord[]): SessionReading | string {
  const messages: ChatMessage[] = [];
  const turnOf: number[] = [];
  const pending: string[] = [];
  const memory = new Map<string, string>();
  const display: DisplayEntry[] = [];
  /** Where each message sent during a turn stands among what is shown. */
  const sentAt = new Map<MessagePart, number>();
  const turns: { start: TurnStart; steps: Step[]; end?: TurnEnd }[] = [];
  let file: string | undefined;
  let textOnlyThrough: number | undefined;
  let shortening: Shortening | undefined;
  let open: TurnStart | undefined;
  let end: SessionEnd | undefined;
  let context: ContextSize | 'unavailable' | undefined;
  let lastAt: number | undefined;
  let damage: string | undefined;
  let state = EMPTY_STATE;

  /**
   * Keeps a turn that wrote steps: the person's message as the turn sent
   * it, then its first `count` steps. A turn that joined the results before
   * it takes their place.
   */
  const keepSteps = (
    start: TurnStart,
    steps: readonly Step[],
    count: number,
  ): string | undefined => {
    const added = steps.slice(0, count).map((step) => step.message);
    const last = added.at(-1);
    if (last?.role === 'assistant' && toolRequestsOf(last.parts).length > 0) {
      return 'the kept steps of a turn end with requests that have no results';
    }
    const before = messages.at(-1);
    if (start.joins === true && before?.role !== 'user') {
      return 'a turn joins results that are not there';
    }
    // A conversation joins the results it ends with, every time: two
    // messages of the person in a row are never sent.
    if (start.joins !== true && before?.role === 'user') {
      return 'a turn does not join the results before it';
    }
    const told = start.pending ?? 0;
    const notes = start.notes ?? [];
    if (notes.slice(0, told).some((note, place) => note !== pending[place])) {
      return 'a turn tells waiting notes that were not waiting';
    }
    pending.splice(0, told);
    if (start.joins === true) {
      messages.pop();
      turnOf.pop();
    }
    const user = userMessage(
      start.joins === true ? before : undefined,
      notes,
      start.user,
      start.images,
    );
    for (const message of [user, ...added]) {
      messages.push(message);
      turnOf.push(start.turn);
    }
    return undefined;
  };

  /**
   * The steps of a turn whose end does not say what was kept: a turn that
   * acted is kept whole, and a request that has no results is answered as
   * one whose outcome is not known.
   */
  const keepWhatActed = (start: TurnStart, steps: readonly Step[]): string | undefined => {
    const last = steps.at(-1)?.message;
    const asked = last?.role === 'assistant' ? toolRequestsOf(last.parts) : [];
    const acted = asked.length > 0 || steps.some((step) => step.message.role === 'user');
    if (!acted) {
      return undefined;
    }
    const answered: Step[] = [...steps];
    if (asked.length > 0) {
      answered.push({
        turn: start.turn,
        index: steps.length,
        message: {
          role: 'user',
          parts: asked.map((request) => ({
            kind: 'tool-result' as const,
            result: { requestKey: request.key, content: NOT_KNOWN_RESULT, failed: true },
          })),
        },
      });
    }
    return keepSteps(start, answered, answered.length);
  };

  const take = ({ t, body }: JournalRecord): string | undefined => {
    if (t === 'header') {
      // The lines may come from anywhere, so the format is asked for here too.
      if (body.format !== JOURNAL_FORMAT) {
        return 'the header states another format than this code reads';
      }
      // What else a header holds, such as its title, belongs to the store that
      // creates and lists files.
      if (typeof body.file !== 'string' || body.file === '') {
        return 'the header does not name its file';
      }
      file = body.file;
    } else if (t === 'turn-start') {
      const start = readTurnStart(body);
      if (typeof start === 'string') {
        return start;
      }
      open = start;
      turns.push({ start, steps: [] });
      display.push(
        known({
          kind: 'user' as const,
          turn: start.turn,
          text: start.user,
          images: start.images,
          at: start.at,
        }),
      );
      lastAt = later(lastAt, start.at);
    } else if (t === 'turn-end') {
      const ended = readTurnEnd(body);
      if (typeof ended === 'string') {
        return ended;
      }
      const last = turns.at(-1);
      if (open === undefined || last === undefined) {
        return 'a turn ends that did not start';
      }
      last.end = ended;
      const started = open;
      open = undefined;
      const { steps } = last;
      if (ended.outcome !== 'not-saved' && (ended.kept !== undefined || steps.length > 0)) {
        if (ended.kept !== undefined && ended.kept > steps.length) {
          return 'a turn says it kept more steps than it wrote';
        }
        if (ended.kept === undefined && ended.outcome !== 'interrupted') {
          return 'a turn that wrote steps does not say how many were kept';
        }
        const kept =
          ended.kept === undefined
            ? keepWhatActed(started, steps)
            : ended.kept > 0
              ? keepSteps(started, steps, ended.kept)
              : undefined;
        if (kept !== undefined) {
          return kept;
        }
      }
      if (ended.outcome === 'not-saved' && steps.length > 0) {
        // Saving stopped inside the turn: what acted of it is kept, as of a
        // turn that never ended, since what a tool did stays done.
        const kept = keepWhatActed(started, steps);
        if (kept !== undefined) {
          return kept;
        }
      }
      if (ended.outcome === 'not-saved') {
        display.push({ kind: 'notice', turn: ended.turn, notice: 'not-saved', why: ended.why });
      } else {
        lastAt = later(lastAt, ended.at);
        const { elapsedMs, thinking } = ended;
        const lastStep = steps.at(-1)?.message;
        // Whether the reply the end speaks of was shown as a step already.
        const shownAsStep =
          lastStep?.role === 'assistant' &&
          toolRequestsOf(lastStep.parts).length === 0 &&
          display.at(-1)?.kind === 'reply' &&
          display.at(-1)?.turn === ended.turn;
        if (ended.outcome === 'reply' && shownAsStep) {
          // The steps were shown as they came: the end tells how the last one stopped.
          const shown = display.pop();
          if (shown?.kind === 'reply') {
            display.push(known({ ...shown, stopReason: ended.stopReason, elapsedMs }));
          }
        } else if (ended.outcome === 'reply') {
          if (ended.parts !== undefined) {
            if (
              started.notes !== undefined ||
              started.pending !== undefined ||
              started.joins !== undefined
            ) {
              return 'a turn kept whole by its reply tells notes or joins results';
            }
            if (messages.at(-1)?.role === 'user') {
              return 'a turn does not join the results before it';
            }
            messages.push(userMessage(undefined, [], started.user, started.images), {
              role: 'assistant',
              parts: ended.parts,
            });
            turnOf.push(ended.turn, ended.turn);
          }
          display.push(
            known({
              kind: 'reply' as const,
              turn: ended.turn,
              text: ended.text,
              stopReason: ended.stopReason,
              elapsedMs,
              thinking,
            }),
          );
        } else {
          // What was written and thought before the turn broke off stays readable.
          const text = ended.text ?? '';
          const thought = thinking !== undefined && thinking.length > 0;
          if (!shownAsStep && (text !== '' || thought)) {
            display.push(
              known({
                kind: 'reply' as const,
                turn: ended.turn,
                text,
                thinking: thought ? thinking : undefined,
              }),
            );
          }
          display.push(
            ended.outcome === 'failed'
              ? known({ kind: 'error' as const, turn: ended.turn, failure: ended.kind, elapsedMs })
              : known({
                  kind: 'notice' as const,
                  turn: ended.turn,
                  notice:
                    ended.why === 'copied'
                      ? ('outcome-unknown' as const)
                      : ('interrupted' as const),
                  elapsedMs,
                }),
          );
        }
      }
      if (ended.outcome === 'reply' && ended.imagesRefused === true) {
        display.push({ kind: 'notice', turn: ended.turn, notice: 'images-refused' });
      }
      // An old size is never kept past a turn that gave none: the model or
      // its limit may have changed since it was counted.
      if (ended.outcome === 'reply') {
        context = ended.context ?? 'unavailable';
      } else if (context !== undefined) {
        context = 'unavailable';
      }
    } else if (t === 'step') {
      const step = readStep(body);
      if (typeof step === 'string') {
        return step;
      }
      const turn = turns.at(-1);
      if (open === undefined || turn === undefined || step.turn !== open.turn) {
        return 'a step stands outside the turn it belongs to';
      }
      if (step.index !== turn.steps.length) {
        return 'a step does not follow the one before it';
      }
      const before = turn.steps.at(-1)?.message;
      if (step.message.role !== (before?.role === 'assistant' ? 'user' : 'assistant')) {
        return 'the steps of a turn do not take turns between the model and the results';
      }
      if (step.message.role === 'assistant') {
        const keys = toolRequestsOf(step.message.parts).map((request) => request.key);
        if (new Set(keys).size !== keys.length) {
          return 'a reply asks for two tools under one name';
        }
      }
      if (before !== undefined) {
        const asked = before.role === 'assistant' ? toolRequestsOf(before.parts) : [];
        // A reply that asked for nothing is followed only by a note of iCode.
        if (
          before.role === 'assistant' &&
          asked.length === 0 &&
          !step.message.parts.every((part) => part.kind === 'text')
        ) {
          return 'a step follows a reply that asked for no tool';
        }
        const answered = step.message.parts.flatMap((part) =>
          part.kind === 'tool-result' ? [part.result.requestKey] : [],
        );
        if (
          step.message.role === 'user' &&
          (answered.length !== asked.length ||
            answered.some((key, place) => key !== asked[place]?.key))
        ) {
          return 'a step of results does not answer the requests before it, in their order';
        }
      }
      turn.steps.push(step);
      lastAt = later(lastAt, step.at);
      if (step.message.role === 'assistant') {
        let text = messageText(step.message);
        if (step.redrawn !== undefined) {
          const first = display.findIndex((entry) => entry.turn === step.turn);
          const shown = display.splice(first);
          text = placeRedrawn(
            step.redrawn,
            text,
            turn.steps.flatMap(({ message }) =>
              message.role === 'assistant' && message !== step.message
                ? [messageText(message)]
                : [],
            ),
            shown,
          );
          display.push(...shown);
        }
        const thought = step.thinking !== undefined && step.thinking.length > 0;
        if (text !== '' || thought) {
          display.push(
            known({
              kind: 'reply' as const,
              turn: step.turn,
              text,
              thinking: thought ? step.thinking : undefined,
            }),
          );
        }
      }
      for (const fact of step.tools ?? []) {
        display.push({ kind: 'tool', turn: step.turn, ...fact });
      }
      for (const part of step.message.parts) {
        if (part.kind === 'text' && part.sent !== undefined) {
          sentAt.set(part, display.length);
          display.push(
            known({
              kind: 'sent' as const,
              turn: step.turn,
              text: part.text,
              images: part.images,
            }),
          );
        }
      }
    } else if (t === 'shortened') {
      const read = readShortened(body);
      if (typeof read === 'string') {
        return read;
      }
      const steps = turns.at(-1)?.steps ?? [];
      if (open === undefined || steps.at(-1)?.message.role === 'assistant') {
        return 'a conversation is made shorter where no request can follow';
      }
      // The person's message, which takes the place of results it joins, and
      // the steps after it: where they will stand once the turn is kept.
      shortening = {
        at: messages.length - (open.joins === true ? 1 : 0) + steps.length,
        lead: read.lead,
      };
      display.push({
        kind: 'tool',
        turn: read.turn,
        key: SHORTEN_STEP,
        name: SHORTEN_STEP,
        state: 'succeeded',
      });
    } else if (t === 'pending') {
      if (typeof body.text !== 'string' || body.text === '') {
        return 'a note to tell holds no text';
      }
      pending.push(body.text);
    } else if (t === 'note') {
      // A note is something an adapter remembers, and nothing else. A value
      // of nothing takes the note away.
      if (typeof body.key !== 'string' || body.key === '') {
        return 'a note has no key';
      }
      if (body.value === null) {
        memory.delete(body.key);
      } else if (typeof body.value === 'string') {
        memory.set(body.key, body.value);
      } else {
        return 'a note has no value';
      }
    } else if (t === 'text-only') {
      // It names the last turn that has ended, and so every reply so far.
      // Thinking is bound to all that came before it, so replies cannot go
      // as text up to some earlier turn while later ones keep their blocks.
      const ended = turns.length - (open === undefined ? 1 : 2);
      if (ended < 0 || body.through !== ended) {
        return 'a line sends turns as text and does not name the last turn that ended';
      }
      textOnlyThrough = ended;
    } else if (t === 'stopped') {
      if (!(SAVING_STOPPED as readonly unknown[]).includes(body.why)) {
        return 'a line says saving stopped and not why';
      }
      end = { kind: 'stopped', why: body.why as SavingStopped };
    } else if (t === 'sealed') {
      end = { kind: 'sealed' };
    }
    // A cut is the journal's own record and holds nothing of the session.
    return undefined;
  };

  for (const record of records) {
    const after = advance(state, record);
    damage = typeof after === 'string' ? after : take(record);
    if (damage !== undefined || typeof after === 'string') {
      break;
    }
    state = after;
  }
  if (file === undefined) {
    return damage ?? 'there is no header';
  }
  // What became of the messages that were kept, also in what came after them.
  const whole = turns.flatMap(({ start, steps }) => [
    userMessage(undefined, start.notes ?? [], start.user, start.images),
    ...steps.map((step) => step.message),
  ]);
  const waiting = userMessage(undefined, pending, '');
  for (const [part, state] of keptIn([...whole, waiting])) {
    const at = sentAt.get(part);
    const shown = at === undefined ? undefined : display[at];
    if (at !== undefined && shown?.kind === 'sent') {
      display[at] = { ...shown, state };
    }
  }
  const unended = open;
  const ending = end;
  if (unended !== undefined && context !== undefined) {
    context = 'unavailable';
  }
  if (unended !== undefined && damage === undefined) {
    // What it did is not taken back by its having no end: a turn that acted
    // is given to the model with every request answered.
    const steps = turns.at(-1)?.steps ?? [];
    damage = keepWhatActed(unended, steps);
  }
  if (shortening !== undefined && shortening.at > messages.length) {
    damage ??= 'a conversation was made shorter after steps that were not kept';
  }
  if (unended !== undefined) {
    // A turn with no end. After a line that said saving stopped, its outcome
    // was not saved. Otherwise the file does not say what became of it.
    display.push(
      ending?.kind === 'stopped'
        ? { kind: 'notice', turn: unended.turn, notice: 'not-saved', why: ending.why }
        : { kind: 'notice', turn: unended.turn, notice: 'open' },
    );
  }
  return known({
    file,
    messages,
    turnOf,
    pending,
    memory,
    shortening,
    textOnlyThrough,
    display,
    turns,
    open: unended,
    context,
    lastAt,
    end: ending,
    damage,
  });
}

/**
 * The conversation as it goes to the model: the kept turns, with the replies
 * of the turns up to `textOnlyThrough` reduced to their text. Nothing in the
 * session is changed by this; it shapes one request.
 */
export function messagesForRequest(reading: SessionReading): readonly ChatMessage[] {
  const through = reading.textOnlyThrough;
  if (through === undefined) {
    return reading.messages;
  }
  return reading.messages.map((message, index) => {
    const turn = reading.turnOf[index];
    return message.role === 'assistant' && turn !== undefined && turn <= through
      ? asText(message)
      : message;
  });
}

/**
 * A reply as its text, for a model that did not write it: the text in one
 * part, then its tool requests, each without the provider's own block, so
 * that every result that follows still has its request. Blocks only one
 * provider reads, such as its thinking, are left out.
 */
function asText(message: ChatMessage): ChatMessage {
  const requests = toolRequestsOf(message.parts);
  if (requests.length === 0) {
    return textMessage('assistant', messageText(message));
  }
  const text = messageText(message);
  return {
    role: 'assistant',
    parts: [
      ...(text === '' ? [] : [{ kind: 'text' as const, text }]),
      ...requests.map((request) => ({ kind: 'tool-request' as const, request })),
    ],
  };
}
