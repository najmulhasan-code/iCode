import type { ApprovalAnswer, ProposedChange } from '@icode/protocol';
import type { ChangeAnswer, ChangeMode } from './panelProtocol';

export { CHANGE_MODES, type ChangeMode } from './panelProtocol';

/** A change the engine wants to make, as it asks the client about it. */
export interface ChangeQuestion {
  /** The number of the tool call within its reply. */
  readonly call: number;
  /** The tool that would make the change. */
  readonly name: string;
  readonly change: ProposedChange;
  /** Whether the engine holds that the person must be asked, whatever they chose. */
  readonly mustAsk: boolean;
  /**
   * What the engine read in the person's own messages: that they ask for
   * this change, or that they do not. Left out: not read yet.
   */
  readonly wanted?: boolean | undefined;
}

/**
 * What the person said about a change they were shown. `rest` accepts it
 * like `accept`. Said about an ordinary change whose file is saved, it
 * also accepts the ordinary changes of the same turn, those that wait and
 * those that follow, until the mode is switched or the turn ends.
 */
export type PersonAnswer = ChangeAnswer;

/**
 * Whether a change is the person's to accept unless they asked for it: the engine marks it,
 * or it cannot be taken back, or it is to a file through which a change
 * runs by itself. Judged here as well, so that this does not rest on the
 * engine's word alone.
 */
export function alwaysAsked(question: ChangeQuestion): boolean {
  return question.mustAsk || !question.change.undoable || question.change.guarded;
}

/** What the decisions need from the editor and the panel. */
export interface ChangeDecisionDependencies {
  /** The mode the person has chosen, as it is now. */
  readonly mode: () => ChangeMode;
  /** Whether a file is open in the editor with changes that are not saved. */
  readonly unsaved: (root: string, path: string) => boolean;
  /**
   * Shows a change to the person. `answer` is called with what they said,
   * in the moment they say it. Anything said that is none of the answers
   * counts as a refusal. Returns the way to take the question away from
   * them, which is called at most once, when the question was answered in
   * their place: the turn ended, or the mode they switched to answers it,
   * or they accepted the rest of the turn with another change. Only the
   * first answer to a question counts, whoever gives it: what the person
   * says after the question was taken away changes nothing.
   */
  readonly showPerson: (question: ChangeQuestion, answer: (answer: unknown) => void) => () => void;
}

interface Waiting {
  /** Whether the person must be asked whatever they chose. */
  readonly marked: boolean;
  /** Ends the wait with an answer. */
  readonly settle: (answer: PersonAnswer) => void;
  /** Takes the question away from the person, once showing it has returned the way. */
  stop: (() => void) | undefined;
  /** The question was answered in the place of the person. */
  taken: boolean;
}

/**
 * Decides for one turn of a chat what the engine is answered about each
 * change. Its user makes one for every turn and calls `end` on every way
 * the turn ends: with a reply, a failure, a stop, a closed panel. The
 * person's mode is the client's to keep and is read from it each time: the
 * engine knows only which changes must be asked about whatever the mode.
 *
 * A change to a file that is open with changes that are not saved is not
 * accepted: this is looked at when the change arrives, before the person
 * would be asked, and again in the moment of their answer. What is typed
 * after the answer is beyond what is seen here. A change the engine marks,
 * or that cannot be taken back, or that is to a file through which a
 * change runs by itself, is the person's to accept: in the mode `auto` the
 * engine first reads whether they asked for it, and then it is accepted, as
 * long as the mode stays. Any other
 * change is accepted at once in the mode `auto`, and in the mode `ask`
 * once the person has accepted the rest of the turn. A switch of mode
 * that is told with `modeChanged` counts for every change that is not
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
    const { root, path } = question.change;
    if (this.#ended) {
      return 'refuse';
    }
    if (unsaved(root, path)) {
      return 'unsaved';
    }
    const marked = alwaysAsked(question);
    if (!marked && (mode() === 'auto' || this.#rest)) {
      return 'accept';
    }
    if (marked && question.wanted !== false && mode() === 'auto') {
      return question.wanted === true ? 'accept' : 'read';
    }
    let settle!: (answer: PersonAnswer) => void;
    const settled = new Promise<PersonAnswer>((resolve) => {
      settle = resolve;
    });
    const waiting: Waiting = { marked, settle, stop: undefined, taken: false };
    this.#waiting.add(waiting);
    let answer: PersonAnswer;
    try {
      const stop = showPerson(question, (said) => {
        // Only the first answer counts, and it counts in this very moment.
        if (!this.#waiting.delete(waiting)) {
          return;
        }
        // Only a plain yes is a yes.
        const heard = said === 'accept' || said === 'rest' ? said : 'refuse';
        settle(heard);
        // The rest of the turn is accepted only with an ordinary change
        // that is itself made: a change that is always theirs to accept
        // is answered for itself alone. Given now, so that a switch of
        // mode that follows the answer ends it.
        if (heard === 'rest' && !marked && !this.#ended && !unsaved(root, path)) {
          this.#rest = true;
          this.#letOrdinaryThrough();
        }
      });
      if (waiting.taken) {
        // Answered in their place while it was being shown: taken away now.
        try {
          stop();
        } catch {
          // The panel may be gone. The answer stands.
        }
      } else {
        waiting.stop = stop;
      }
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

  /**
   * Says that the mode was switched for another chat or by the settings:
   * an acceptance of the rest of the turn ends, and nothing that waits is
   * let through.
   */
  restEnded(): void {
    this.#rest = false;
  }

  /** Says that the turn has ended or was stopped: nothing more is accepted for it. */
  end(): void {
    this.#ended = true;
    for (const waiting of [...this.#waiting]) {
      this.#answerFor(waiting, 'refuse');
    }
  }

  /**
   * Ends the wait of every ordinary change. Each is then accepted, unless
   * the turn has ended or its file is not saved by then.
   */
  #letOrdinaryThrough(): void {
    for (const waiting of [...this.#waiting]) {
      if (!waiting.marked) {
        this.#answerFor(waiting, 'accept');
      }
    }
  }

  /**
   * Answers a question that still waits in the place of the person, and
   * takes it away from them. Answered first, so that nothing the taking
   * away does can answer it otherwise; and a taking away that fails stops
   * nothing else. A question that was answered already is left alone.
   */
  #answerFor(waiting: Waiting, answer: 'accept' | 'refuse'): void {
    if (!this.#waiting.delete(waiting)) {
      return;
    }
    waiting.settle(answer);
    waiting.taken = true;
    try {
      waiting.stop?.();
    } catch {
      // The panel may be gone. The answer stands.
    }
  }
}
