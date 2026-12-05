import type { ApprovalAnswer, ProposedChange } from '@icode/protocol';

/** How the person wants changes to their files made. */
export const CHANGE_MODES = ['auto', 'ask'] as const;
export type ChangeMode = (typeof CHANGE_MODES)[number];

/** A change the engine wants to make, as it asks the client about it. */
export interface ChangeQuestion {
  /** The number of the tool call within its reply. */
  readonly call: number;
  /** The tool that would make the change. */
  readonly name: string;
  readonly change: ProposedChange;
  /** Whether the engine holds that the person must be asked, whatever they chose. */
  readonly mustAsk: boolean;
}

/**
 * What the person said about a change they were shown: `rest` accepts it
 * and the ordinary changes that follow in the same turn.
 */
export type PersonAnswer = 'accept' | 'rest' | 'refuse';

/** What the decisions need from the editor and the panel. */
export interface ChangeDecisionDependencies {
  /** The mode the person has chosen, as it is now. */
  readonly mode: () => ChangeMode;
  /** Whether a file is open in the editor with changes that are not saved. */
  readonly unsaved: (root: string, path: string) => boolean;
  /**
   * Shows a change to the person. `answer` is called with what they said,
   * in the moment they say it. Returns the way to take the question away
   * from them, which is called when it is no longer theirs to answer: the
   * turn ended, or the mode they switched to answers it. Only the first
   * answer to a question counts, whoever gives it: what the person says
   * after the question was taken away changes nothing.
   */
  readonly showPerson: (
    question: ChangeQuestion,
    answer: (answer: PersonAnswer) => void,
  ) => () => void;
}

interface Waiting {
  /** Whether the person must be asked whatever they chose. */
  readonly marked: boolean;
  /** Ends the wait with an answer. Only the first call counts. */
  readonly settle: (answer: PersonAnswer) => void;
  /** Takes the question away from the person. */
  stop: () => void;
}

/**
 * Decides for one turn of a chat what the engine is answered about each
 * change. One of these is made for every turn, and `end` is called on
 * every way a turn ends: with a reply, a failure, a stop, a closed panel.
 * The person's mode is held here, in the client: the engine knows only
 * which changes must be asked about whatever the mode.
 *
 * A file that is open with changes that are not saved is never changed and
 * never asked about. A change the engine marks, or that cannot be taken
 * back, or that is to a file through which a change runs by itself, is
 * always the person's to accept. Any other change is made at once in the
 * mode `auto`, and in the mode `ask` once the person has accepted the rest
 * of the turn. A switch of mode counts for every change that is not
 * answered yet: to `auto`, the ordinary changes that wait are let through;
 * to anything, an acceptance of the rest of the turn ends.
 */
export class TurnChangeDecisions {
  readonly #dependencies: ChangeDecisionDependencies;
  readonly #waiting = new Set<Waiting>();
  #rest = false;
  #ended = false;

  constructor(dependencies: ChangeDecisionDependencies) {
    this.#dependencies = dependencies;
  }

  /** What the engine is answered about a change. */
  async decide(question: ChangeQuestion): Promise<ApprovalAnswer> {
    const { mode, unsaved, showPerson } = this.#dependencies;
    const { root, path, undoable, guarded } = question.change;
    if (this.#ended) {
      return 'refuse';
    }
    if (unsaved(root, path)) {
      return 'unsaved';
    }
    // Judged here as well, so that this does not rest on the engine's word alone.
    const marked = question.mustAsk || !undoable || guarded;
    if (!marked && (mode() === 'auto' || this.#rest)) {
      return 'accept';
    }
    let settle!: (answer: PersonAnswer) => void;
    const settled = new Promise<PersonAnswer>((resolve) => {
      settle = resolve;
    });
    const waiting: Waiting = { marked, settle, stop: () => undefined };
    this.#waiting.add(waiting);
    let answer: PersonAnswer;
    try {
      waiting.stop = showPerson(question, settle);
      answer = await settled;
    } finally {
      this.#waiting.delete(waiting);
    }
    if (this.#hasEnded() || answer === 'refuse') {
      return 'refuse';
    }
    // Looked at again: the person may have typed into the file while they read the change.
    if (unsaved(root, path)) {
      return 'unsaved';
    }
    // The rest of the turn is accepted only with an ordinary change: a
    // change that is always theirs to accept is answered for itself alone.
    if (answer === 'rest' && !marked) {
      this.#rest = true;
      this.#letOrdinaryThrough();
    }
    return 'accept';
  }

  /**
   * Whether the turn has ended. Read through a method because it changes
   * while `decide` waits, which the type checker cannot see.
   */
  #hasEnded(): boolean {
    return this.#ended;
  }

  /** Says that the person switched the mode. To be said on every switch. */
  modeChanged(): void {
    this.#rest = false;
    if (this.#dependencies.mode() === 'auto') {
      this.#letOrdinaryThrough();
    }
  }

  /** Says that the turn has ended or was stopped: nothing more is accepted for it. */
  end(): void {
    this.#ended = true;
    for (const waiting of [...this.#waiting]) {
      this.#answerFor(waiting, 'refuse');
    }
  }

  /** Ends the wait of every ordinary change, as accepted. */
  #letOrdinaryThrough(): void {
    for (const waiting of [...this.#waiting]) {
      if (!waiting.marked) {
        this.#answerFor(waiting, 'accept');
      }
    }
  }

  /**
   * Answers a question in the place of the person, and takes it away from
   * them. Answered first, so that nothing the taking away does can answer
   * it otherwise; and a taking away that fails stops nothing else.
   */
  #answerFor(waiting: Waiting, answer: 'accept' | 'refuse'): void {
    waiting.settle(answer);
    this.#waiting.delete(waiting);
    try {
      waiting.stop();
    } catch {
      // The panel may be gone. The answer stands.
    }
  }
}
