import { type FrameKeeper, endProcess, keepFrames, othersAtWork } from '../process';

/**
 * How many scenes run at the same time. Each one holds a library and a part of
 * the graphics card, and a browser has room for few of them. So the scenes in
 * view run, up to a number, and the others show their last picture. They start
 * one after the other, so a reply with many of them does not slow the chat.
 */
export const MOST_RUNNING = 4;

export interface Seat {
  readonly inView: () => boolean;
  readonly start: () => void;
  /** Its scene has to make room for another one, and leaves its picture. */
  readonly giveUp: () => void;
  /** Its scene goes at once, to start again. `found` says that another one was the stuck one. */
  readonly leave: (found: boolean) => void;
}

/** Those that run, the one that came last at the end. */
let taken: Seat[] = [];
let waiting: Seat[] = [];
/** Those that were asked to make room, and still leave their picture. */
const going = new Set<Seat>();
let starting: Seat | undefined;
/** Whether no scene may start, since the frames are leaving. */
let closed = false;
let provesAll = false;
/** Those who wait until every scene that is wanted has started. */
let quiet: (() => void)[] = [];

function startNext(): void {
  if (starting !== undefined || closed) {
    return;
  }
  starting = waiting.shift();
  if (starting === undefined) {
    const told = quiet;
    quiet = [];
    for (const tell of told) {
      tell();
    }
    return;
  }
  const next = starting;
  const others = taken.filter((one) => one !== next);
  taken = [...others, next];
  const staying = others.filter((one) => !going.has(one));
  const leaves = staying.find((one) => !one.inView()) ?? staying[0];
  if (leaves !== undefined && staying.length >= MOST_RUNNING) {
    going.add(leaves);
    leaves.giveUp();
  }
  next.start();
}

/** Has a scene start as soon as it is its turn. */
export function takeSeat(seat: Seat): void {
  waiting = [...waiting.filter((one) => one !== seat), seat];
  startNext();
}

/** Its scene has started, so the next one can. */
export function started(seat: Seat): void {
  if (starting === seat) {
    starting = undefined;
    startNext();
  }
}

/** Its scene does not run any more. */
export function leaveSeat(seat: Seat): void {
  waiting = waiting.filter((one) => one !== seat);
  taken = taken.filter((one) => one !== seat);
  going.delete(seat);
  started(seat);
}

/** Resolves when no scene starts or waits to start. */
export function allStarted(): Promise<void> {
  return new Promise((resolve) => {
    quiet.push(resolve);
    startNext();
  });
}

/** Whether a scene has to answer for a while before the next one starts. */
export function hasToProve(): boolean {
  return provesAll;
}

/**
 * A scene does not answer. All of them are silent when one of them is stuck,
 * or the frame that draws pictures is. So it is known which one only when it
 * is alone, or the one that starts. If not, the picture is tried first, then
 * all start again one by one, and each has to prove itself.
 *
 * @returns Whether this one is stuck.
 */
export function isStuck(seat: Seat): boolean {
  const others = othersAtWork(keeper);
  if (!others && (starting === seat || (starting === undefined && taken.length === 1))) {
    return true;
  }
  // Without a proof, the one that starts may only be held up by one that runs.
  if (others || starting === undefined || !provesAll) {
    provesAll = true;
    endProcess();
  }
  return false;
}

/** Whether the frames leave because of a scene that is known to be stuck. */
let found = false;

/** Ends the process after a stuck scene was ended, and tells the others that it was found. */
export function endStuck(): void {
  found = true;
  endProcess();
  found = false;
}

let back: Seat[] = [];
const keeper: FrameKeeper = {
  atWork: () => taken.length > 0,
  leave: () => {
    closed = true;
    back = [...taken, ...waiting];
    waiting = [];
    for (const seat of taken) {
      seat.leave(found);
    }
    taken = [];
    going.clear();
    starting = undefined;
  },
  comeBack: () => {
    closed = false;
    waiting = [...back.filter((seat) => seat.inView()), ...waiting];
    back = [];
    startNext();
  },
};
keepFrames(keeper);
