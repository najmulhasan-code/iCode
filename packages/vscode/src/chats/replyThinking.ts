import type { PanelMessage, ThinkingNote } from '../panelProtocol';
import type { RunningReply } from './chatRecord';
import type { ThinkingStep } from './chatSession';

/** The model's thinking in one reply, and the time it and the whole reply took. */
export class ReplyThinking {
  readonly blocks: RunningReply['blocks'] = new Map();
  /** The time the request took, kept with the chat so that a reopened chat shows it again. */
  elapsedMs = 0;
  /** The thinking as it is kept with the reply, once its time was measured. */
  notes: { thinking?: ThinkingNote[] } = {};
  readonly #id: number;
  readonly #started: number;
  readonly #elapsed: () => number;
  readonly #post: (message: PanelMessage) => void;
  /** How many tools the reply has asked for so far. */
  readonly #calls: () => number;

  constructor(
    id: number,
    started: number,
    elapsed: () => number,
    post: (message: PanelMessage) => void,
    calls: () => number,
  ) {
    this.#id = id;
    this.#started = started;
    this.#elapsed = elapsed;
    this.#post = post;
    this.#calls = calls;
  }

  #since(from: number): number {
    // Rounded down, like a timer: a time is never shown longer than it was.
    return Math.max(0, Math.floor(this.#elapsed() - from));
  }

  /** The reply has ended: takes the time it took, and its thinking. */
  measure(): void {
    this.elapsedMs = this.#since(this.#started);
    this.notes = this.#thought();
  }

  // Anything late or out of order in the thinking is ignored. The core
  // measures and reports all of this with its answer. What is gathered
  // here is used only when no answer of the core arrives, as when it
  // stops in the middle of a reply.
  readonly hear = (step: ThinkingStep): void => {
    const block = this.blocks.get(step.block);
    if (step.step === 'start') {
      if (block === undefined) {
        const afterCall = this.#calls();
        this.blocks.set(step.block, { summary: '', from: this.#elapsed(), afterCall });
        this.#post({ type: 'thinking', id: this.#id, block: step.block, step: 'start', afterCall });
      }
    } else if (block === undefined || block.elapsedMs !== undefined) {
      return;
    } else if (step.step === 'text') {
      block.summary += step.text;
      this.#post({
        type: 'thinking',
        id: this.#id,
        block: step.block,
        step: 'text',
        text: step.text,
      });
    } else {
      // The time of a stretch of thinking is the core's.
      block.elapsedMs = step.elapsedMs;
      this.#post({
        type: 'thinking',
        id: this.#id,
        block: step.block,
        step: 'end',
        elapsedMs: block.elapsedMs,
      });
    }
  };

  /** The thinking of the request, with every block that is still open ended now. */
  #thought(): { thinking?: ThinkingNote[] } {
    const notes = [...this.blocks.values()].map((block) => ({
      summary: block.summary,
      elapsedMs: block.elapsedMs ?? this.#since(block.from),
      afterCall: block.afterCall,
    }));
    return notes.length === 0 ? {} : { thinking: notes };
  }

  /** What the core measured replaces what was measured here. */
  use(told: { elapsedMs?: number; thinking?: readonly ThinkingNote[] }): void {
    if (told.elapsedMs !== undefined) {
      this.elapsedMs = told.elapsedMs;
      // The core's list is in the order the blocks started, as is the one
      // here: each of its notes keeps the place its block had in the reply.
      const placed = [...this.blocks.values()];
      this.notes =
        told.thinking === undefined
          ? {}
          : {
              thinking: told.thinking.map((note, at) => {
                const afterCall = note.afterCall ?? placed[at]?.afterCall;
                return afterCall === undefined ? note : { ...note, afterCall };
              }),
            };
    }
  }
}
