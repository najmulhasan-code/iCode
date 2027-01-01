import { remarkOf } from '../../../../src/drawing/pictureName';
import { wantsStillness } from '../../display/motion';
import type { Look } from '../messages';
import { type Failure, type LiveScene, startScene } from './live';
import type { Still, View } from './messages';
import { type Seat, endStuck, hasToProve, isStuck, leaveSeat, started, takeSeat } from './seats';
import { pngOf } from './still';

/** A scene that is out of view for this long is ended. Its picture stays. */
const AWAY_MS = 20_000;
/** How many answers prove that a scene goes on. */
const PROOF = 3;
/** How often a scene starts again when it is not found which one was stuck. */
const MOST_STARTS = 3;
/** The longest code that is run, in characters. */
export const LONGEST_CODE = 100_000;

/** What there is to see of a scene. */
export interface SceneState {
  /** Whether it runs and can be turned. */
  readonly running: boolean;
  /** Its last picture, for when it does not run. */
  readonly still?: Still;
  readonly failure?: Failure;
}

/** What a scene is called: the remark that its code starts with. */
export function nameOf(code: string): string {
  const remark = remarkOf(code);
  return remark === '' ? '3D scene' : `3D scene: ${remark.slice(0, 200)}`;
}

/**
 * The last picture of each code that ran. A reply that folds away out of sight
 * makes its parts of the page anew, and its scene goes on from there.
 */
const pictures = new Map<string, Still>();
/** How many are kept. One takes about a megabyte. */
const PICTURES = 12;
/** When the first one is taken. Just after the start, the graphics card still has work to do. */
const FIRST_PICTURE_MS = 3_000;
/** How often a scene that has to end is asked for its picture, when there is none yet. */
const MOST_ASKED = 4;

/** What there is to see of a scene before it runs. */
export function stateBefore(code: string): SceneState {
  const still = pictures.get(code);
  return { running: false, ...(still && { still }) };
}

/** What came of the code of each scene that ran: how it failed, or nothing when it did not. */
const outcomes = new Map<string, Failure | undefined>();
const REMEMBERED = 50;

/** What came of this code when it ran last, or undefined when it did not run yet. */
export function outcomeOf(code: string): { readonly failure: Failure | undefined } | undefined {
  return outcomes.has(code) ? { failure: outcomes.get(code) } : undefined;
}

/**
 * Decides when one scene runs: it starts when it comes into view, gives way
 * when others need the room, starts again as it was left, and starts anew in
 * another theme while the one that is there stays until the new one is drawn.
 */
export class SceneRunner {
  readonly #place: HTMLElement;
  readonly #code: string;
  readonly #tell: (state: SceneState) => void;
  readonly #seat: Seat = {
    inView: () => this.#inView,
    start: () => {
      this.#begin();
    },
    giveUp: () => {
      void this.#stop(true);
    },
    leave: (found) => {
      this.#live?.end();
      this.#coming?.end();
      this.#live = undefined;
      this.#coming = undefined;
      this.#starts = found ? 0 : this.#starts + 1;
      this.#show({
        ...stateBefore(this.#code),
        ...(this.#starts >= MOST_STARTS && { failure: { type: 'stuck' } }),
      });
    },
  };
  readonly #elsewhere = ({ target }: Event): void => {
    if (!this.#place.contains(target as Node)) {
      this.#over(false);
    }
  };
  #look: Look;
  #state: SceneState;
  #live: LiveScene | undefined;
  /** The one that takes its place once it is drawn. */
  #coming: LiveScene | undefined;
  #view: View | undefined;
  #inView = false;
  #away: ReturnType<typeof setTimeout> | undefined;
  #first: ReturnType<typeof setTimeout> | undefined;
  #ended = false;
  #lost = false;
  #starts = 0;

  constructor(place: HTMLElement, code: string, look: Look, tell: (state: SceneState) => void) {
    this.#place = place;
    this.#code = code;
    this.#look = look;
    this.#tell = tell;
    this.#state = stateBefore(code);
    this.#view = this.#state.still?.view;
  }

  setInView(inView: boolean): void {
    this.#inView = inView;
    clearTimeout(this.#away);
    this.#live?.show(inView);
    if (inView) {
      this.wake();
    } else if (this.#live === undefined && this.#coming === undefined) {
      // It was passed over before its turn came.
      leaveSeat(this.#seat);
    } else {
      this.#away = setTimeout(() => {
        void this.#stop(false);
      }, AWAY_MS);
    }
  }

  setLook(look: Look): void {
    if (look === this.#look) {
      return;
    }
    this.#look = look;
    if (this.#live !== undefined || this.#coming !== undefined) {
      void this.#restart();
    } else if (this.#inView) {
      this.wake();
    }
  }

  /** Has it run, also when another one has to make room. */
  wake(): void {
    const { failure } = this.#state;
    if (this.#live !== undefined || this.#coming !== undefined || failure !== undefined) {
      return;
    }
    if (this.#code.length > LONGEST_CODE) {
      this.#show({ running: false, failure: { type: 'long' } });
    } else {
      takeSeat(this.#seat);
    }
  }

  /** Keeps the picture of now, for when the scene is made anew. */
  remember(): void {
    void this.#picture();
  }

  async #picture(): Promise<Still | undefined> {
    const still = await this.#live?.picture();
    if (still !== undefined) {
      pictures.delete(this.#code);
      pictures.set(this.#code, still);
      for (const old of [...pictures.keys()].slice(0, -PICTURES)) {
        pictures.delete(old);
      }
    }
    return still;
  }

  /**
   * The scene as it is shown now, as a PNG. One that does not run gives its last
   * picture. Undefined when there is none, or when the scene does not answer.
   */
  save(): Promise<ArrayBuffer | undefined> {
    const { still } = this.#state;
    return (
      this.#live?.save() ??
      (still === undefined ? Promise.resolve(undefined) : pngOf(still, this.#look.ground))
    );
  }

  end(): void {
    this.#ended = true;
    clearTimeout(this.#away);
    clearTimeout(this.#first);
    this.#endFrames();
  }

  /**
   * Marks the scene while the pointer is over it. The page does not always hear
   * that the pointer went into a frame, so the frame says it. When the pointer is
   * seen anywhere else on the page, it has left.
   */
  #over(over: boolean): void {
    this.#place.toggleAttribute('data-over', over);
    if (over) {
      document.addEventListener('pointermove', this.#elsewhere);
    } else {
      document.removeEventListener('pointermove', this.#elsewhere);
    }
  }

  #endFrames(): void {
    this.#over(false);
    this.#coming?.end();
    this.#live?.end();
    this.#coming = undefined;
    this.#live = undefined;
    leaveSeat(this.#seat);
  }

  #show(state: SceneState): void {
    this.#state = state;
    if (state.running || state.failure !== undefined) {
      outcomes.delete(this.#code);
      outcomes.set(this.#code, state.failure);
      for (const old of [...outcomes.keys()].slice(0, -REMEMBERED)) {
        outcomes.delete(old);
      }
    }
    if (!this.#ended) {
      this.#tell(state);
    }
  }

  #begin(): void {
    if (this.#state.failure?.type === 'stuck') {
      leaveSeat(this.#seat);
      return;
    }
    this.#coming?.end();
    const order = {
      code: this.#code,
      look: this.#look,
      still: wantsStillness(),
      name: nameOf(this.#code),
      view: this.#view,
    };
    let answers = 0;
    const coming = startScene(this.#place, order, {
      drawn: () => {
        // Who was in this scene with the keyboard stays in it.
        const focused = [this.#place, this.#live?.frame].includes(
          document.activeElement as HTMLElement,
        );
        this.#live?.end();
        this.#live = coming;
        this.#coming = undefined;
        coming.frame.classList.add('scene-drawn');
        // The new frame says so itself when the pointer is over it.
        this.#over(false);
        if (focused) {
          coming.frame.focus();
        }
        coming.show(this.#inView);
        this.#show({ running: true });
        clearTimeout(this.#first);
        this.#first = setTimeout(() => {
          this.remember();
        }, FIRST_PICTURE_MS);
        if (!hasToProve()) {
          started(this.#seat);
        }
      },
      answered: () => {
        answers += 1;
        if (answers === PROOF) {
          started(this.#seat);
        }
      },
      silent: () => isStuck(this.#seat),
      failed: (failure) => {
        this.#fail(failure);
      },
      leave: () => {
        this.#place.focus();
      },
      menu: (x, y) => {
        // The page hears nothing of a click in a frame, so it is made here once more.
        const { left, top } = coming.frame.getBoundingClientRect();
        const at = { clientX: left + x, clientY: top + y };
        this.#place.dispatchEvent(
          new MouseEvent('contextmenu', { ...at, bubbles: true, cancelable: true, button: 2 }),
        );
      },
      over: (over) => {
        this.#over(over);
      },
    });
    this.#coming = coming;
  }

  #fail(failure: Failure): void {
    // The graphics card can go away for a moment, as after sleep.
    if (failure.type === 'lost' && !this.#lost) {
      this.#lost = true;
      this.#endFrames();
      takeSeat(this.#seat);
      return;
    }
    if (failure.type === 'mistake' && this.#live !== undefined && this.#coming === undefined) {
      // It was drawn before, and can still be turned.
      this.#show({ running: true, failure });
      return;
    }
    this.#endFrames();
    this.#show({ running: false, failure });
    if (failure.type === 'stuck') {
      endStuck();
    }
  }

  async #restart(): Promise<void> {
    this.#view = (await this.#picture())?.view ?? this.#view;
    if (!this.#ended) {
      takeSeat(this.#seat);
    }
  }

  /** Ends the scene and leaves its picture. One that no other needs the room of goes on when it is seen again. */
  async #stop(makesRoom: boolean): Promise<void> {
    const live = this.#live;
    const wasAway = !this.#inView;
    let still: Still | undefined;
    // On a busy computer a picture can be late. Without any, nothing would be left to see,
    // so it is asked for again.
    for (let asked = 0; still === undefined && asked < MOST_ASKED; asked += 1) {
      still = (await this.#picture()) ?? stateBefore(this.#code).still;
      if (this.#ended || this.#live !== live || (this.#inView && !makesRoom)) {
        return;
      }
    }
    this.#endFrames();
    this.#view = still?.view ?? this.#view;
    const shown = still ?? this.#state.still;
    const { failure } = this.#state;
    this.#show({ running: false, ...(shown && { still: shown }), ...(failure && { failure }) });
    if (wasAway && this.#inView) {
      this.wake();
    }
  }
}
