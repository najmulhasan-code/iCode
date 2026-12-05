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
  readonly ask: boolean;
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
   * Shows a change to the person and resolves with what they said. `stop`
   * is called when the question is no longer theirs to answer, because the
   * turn ended or the mode they switched to answers it.
   */
  readonly askPerson: (
    question: ChangeQuestion,
    onStop: (stop: () => void) => void,
  ) => Promise<PersonAnswer>;
}

interface Waiting {
  readonly question: ChangeQuestion;
  /** Ends the wait with an answer that is not the person's. */
  readonly settle: (answer: 'accept' | 'refuse') => void;
  /** Takes the question away from the person. */
  stop: () => void;
}

/**
 * Decides for one turn of a chat what the engine is answered about each
 * change. The person's mode is held here, in the client: the engine knows
 * only which changes must be asked about whatever the mode.
 *
 * A file that is open with changes that are not saved is never changed and
 * never asked about. A change the engine marks is always the person's to
 * decide. Any other change is made at once in the mode `auto`, and in the
 * mode `ask` once the person has accepted the rest of the turn. A switch
 * of mode counts for every change that is not decided yet: to `auto`, the
 * ordinary changes that wait are let through; to anything, an acceptance
 * of the rest of the turn ends.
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
    const { mode, unsaved, askPerson } = this.#dependencies;
    const { root, path } = question.change;
    if (this.#ended) {
      return 'refuse';
    }
    if (unsaved(root, path)) {
      return 'unsaved';
    }
    const ordinary = !question.ask;
    if (ordinary && (mode() === 'auto' || this.#rest)) {
      return 'accept';
    }
    let settle!: (answer: 'accept' | 'refuse') => void;
    const settled = new Promise<PersonAnswer>((resolve) => {
      settle = resolve;
    });
    const waiting: Waiting = { question, settle, stop: () => undefined };
    this.#waiting.add(waiting);
    let answer: PersonAnswer;
    try {
      answer = await Promise.race([
        askPerson(question, (stop) => {
          waiting.stop = stop;
        }),
        settled,
      ]);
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
    // change the engine marked is answered for itself alone.
    if (answer === 'rest' && ordinary) {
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

  /** Says that the person switched the mode. */
  modeChanged(): void {
    this.#rest = false;
    if (this.#dependencies.mode() === 'auto') {
      this.#letOrdinaryThrough();
    }
  }

  /** Says that the turn has ended or was stopped: nothing more is accepted for it. */
  end(): void {
    this.#ended = true;
    this.#rest = false;
    for (const waiting of [...this.#waiting]) {
      waiting.stop();
      waiting.settle('refuse');
    }
  }

  /** Ends the wait of every change the engine did not mark, as accepted. */
  #letOrdinaryThrough(): void {
    for (const waiting of [...this.#waiting]) {
      if (!waiting.question.ask) {
        waiting.stop();
        waiting.settle('accept');
      }
    }
  }
}
