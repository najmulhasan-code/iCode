/**
 * The process that all closed-off frames of the page share.
 *
 * A browser runs them apart from the page, but together. So one that never
 * comes to an end silences the others as well, and new ones too. The process
 * ends only when no frame is left in it, also none that is still. For that,
 * everyone who keeps such frames takes them off the page for a moment.
 */

/** How long the page is without frames, and how much longer each time that was not enough. */
const EMPTY_MS = 200;
/** How long an empty frame may take to load. In a process that is stuck, it never does. */
const LOAD_MS = 1_000;
const MOST_TRIES = 10;

export interface FrameKeeper {
  /** Takes its frames off the page. */
  readonly leave: () => void;
  readonly comeBack: () => void;
  /** Whether something runs in its frames that could be what never ends. */
  readonly atWork?: () => boolean;
  /** Does again what it was at, before the others come back. So it is known whether that is stuck. */
  readonly prove?: () => Promise<void>;
}

const keepers = new Set<FrameKeeper>();
/** Set while the frames are gone. */
let empty: Promise<void> | undefined;

/** Has a keeper told when all frames have to go. Returns how to end that. */
export function keepFrames(keeper: FrameKeeper): () => void {
  keepers.add(keeper);
  return () => {
    keepers.delete(keeper);
  };
}

/** Has a part of the page told when its frame has to go, and when it can be there again. */
export function watchFrames(changed: () => void): () => void {
  return keepFrames({ leave: changed, comeBack: changed });
}

export function framesAreGone(): boolean {
  return empty !== undefined;
}

/** Resolves when frames can be made. */
export function framesAreBack(): Promise<void> {
  return empty ?? Promise.resolve();
}

/** Whether another keeper has something at work that could be what is stuck. */
export function othersAtWork(keeper: FrameKeeper): boolean {
  return [...keepers].some((one) => one !== keeper && one.atWork?.() === true);
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Whether frames load again. A browser keeps a process for a moment, and gives it to the next frame. */
async function framesLoad(): Promise<boolean> {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.hidden = true;
  const loaded = new Promise<boolean>((resolve) => {
    frame.addEventListener('load', () => {
      resolve(true);
    });
  });
  frame.srcdoc = '<!doctype html>';
  document.body.append(frame);
  const answer = await Promise.race([loaded, pause(LOAD_MS).then(() => false)]);
  frame.remove();
  return answer;
}

/** Ends the process that is stuck, and with it every frame. */
export function endProcess(): void {
  if (empty !== undefined) {
    return;
  }
  const renew = async (): Promise<void> => {
    for (let tries = 1; tries <= MOST_TRIES; tries += 1) {
      await pause(EMPTY_MS * tries);
      if (await framesLoad()) {
        break;
      }
    }
    for (const keeper of [...keepers]) {
      await keeper.prove?.();
    }
    empty = undefined;
    for (const keeper of [...keepers]) {
      keeper.comeBack();
    }
  };
  empty = renew();
  for (const keeper of [...keepers]) {
    keeper.leave();
  }
}
