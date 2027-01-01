import { type FrameKeeper, endProcess, keepFrames, othersAtWork } from '../process';

/**
 * How many scenes run at the same time. Each one holds a library and a part of
 * the graphics card, and a browser has room for few of them. So the scenes in
 * view run, up to a number, and the others show their last picture. They start
 * one after the other, so a reply with many of them does not slow the chat.
 */
export const MOST_RUNNING = 4;
/** How often all may start again without the stuck one being found, before they run one at a time. */
const MOST_TRIES = 3;

export interface Seat {
  readonly inView: () => boolean;
  readonly start: () => void;
  /** Its scene has to make room for another one, and leaves its picture. */
  readonly giveUp: () => void;
  /** Its scene goes at once, to start again. */
  readonly leave: () => void;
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
/** How often it was not known which scene is stuck, since one was last found. */
let tries = 0;
/** The one that is more likely stuck than the others. It starts first, so that it is alone. */
let suspect: Seat | undefined;
/** Those that left so that another one is alone. They start again once the stuck one is found. */
const rested = new Set<Seat>();
/** Those who wait until every scene that is wanted has started. */
let quiet: (() => void)[] = [];

function startNext(): void {
  if (starting !== undefined || closed) {
    return;
  }
  const [first] = waiting;
  const before = taken.filter((one) => one !== first);
  if (tries >= MOST_TRIES && first !== undefined && before.length > 0) {
    // It is alone as soon as the last of them has left.
    for (const one of before.filter((one) => !going.has(one))) {
      going.add(one);
      one.giveUp();
    }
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
  going.delete(next);
  rested.delete(next);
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
  rested.delete(seat);
  if (going.delete(seat) && tries >= MOST_TRIES) {
    rested.add(seat);
  }
  if (starting === seat) {
    starting = undefined;
  }
  startNext();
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
 * is alone. If not, the picture is tried first, then all start again one by
 * one, and each has to prove itself. One that is stuck only later passes that,
 * so after a few times they run one at a time until it is found.
 *
 * @returns Whether this one is stuck.
 */
export function isStuck(seat: Seat): boolean {
  if (taken.every((one) => one === seat) && !othersAtWork(keeper)) {
    return true;
  }
  suspect = provesAll ? starting : undefined;
  provesAll = true;
  tries += 1;
  endProcess();
  return false;
}

/** Ends the process after a stuck scene was ended. The others start again. */
export function endStuck(): void {
  tries = 0;
  suspect = undefined;
  waiting.push(...[...rested].filter((seat) => seat.inView()));
  rested.clear();
  endProcess();
}

let back: Seat[] = [];
const keeper: FrameKeeper = {
  atWork: () => taken.length > 0,
  leave: () => {
    closed = true;
    back = [...new Set([...(suspect === undefined ? [] : [suspect]), ...taken, ...waiting])];
    waiting = [];
    for (const seat of taken) {
      seat.leave();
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
