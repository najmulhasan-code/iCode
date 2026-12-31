/**
 * The process that all closed-off frames of the page share.
 *
 * A browser runs them apart from the page, but together. So one that never
 * comes to an end silences the others as well, and new ones too. The process
 * ends only when no frame is left in it. For that, everyone who keeps such
 * frames takes them off the page for a moment.
 */

/** How long the page is without frames. */
const EMPTY_MS = 200;

export interface FrameKeeper {
  /** Takes its frames off the page. */
  readonly leave: () => void;
  readonly comeBack: () => void;
}

const keepers = new Set<FrameKeeper>();
let emptying = false;

/** Has a keeper told when all frames have to go. Returns how to end that. */
export function keepFrames(keeper: FrameKeeper): () => void {
  keepers.add(keeper);
  return () => {
    keepers.delete(keeper);
  };
}

/** Ends the process that is stuck, and with it every frame. */
export function endProcess(): void {
  if (emptying) {
    return;
  }
  emptying = true;
  const all = [...keepers];
  for (const keeper of all) {
    keeper.leave();
  }
  setTimeout(() => {
    emptying = false;
    for (const keeper of all.filter((one) => keepers.has(one))) {
      keeper.comeBack();
    }
  }, EMPTY_MS);
}
