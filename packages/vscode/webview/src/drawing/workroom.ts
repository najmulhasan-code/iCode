import { framePage } from './frame';
import {
  LONGEST_TEXT,
  type Look,
  type Order,
  type PictureKind,
  type Result,
  readAnswer,
} from './messages';
import {
  type FrameKeeper,
  endProcess,
  framesAreBack,
  framesAreGone,
  keepFrames,
  othersAtWork,
} from './process';

/**
 * Where pictures are drawn: a closed-off frame that nobody sees. It holds the
 * libraries, takes one order at a time and answers with a still picture.
 *
 * It is opened for the first picture, so a chat without pictures loads no
 * library. A picture that is not done in time ends with its frame, which runs
 * apart from the page and so cannot hold it up. When a scene runs as well, it
 * can be the scene that holds up the picture, so the picture is tried once more
 * without any. The next picture gets a new frame. After a while without orders the frame goes, and its memory with it.
 */

/** The longest time for the libraries to load, and for one picture to be drawn. */
const LOAD_MS = 30_000;
export const DRAW_MS = 8_000;
/** How long a frame without orders stays. */
const IDLE_MS = 60_000;
/** How many pictures are remembered. */
const REMEMBERED = 200;

/** Runs the text it is sent, once, and hands it the port that came with it. */
const START = `const {nonce}=document.currentScript;
addEventListener('message',({source,data,ports})=>{
if(source!==parent)return;
window.workroomPort=ports[0];
const script=document.createElement('script');
script.nonce=nonce;
script.textContent=data;
document.head.append(script)},{once:true})`;

interface Room {
  readonly frame: HTMLIFrameElement;
  readonly port: MessagePort;
}

/** The frame of the room, also while it is still loading. */
let frameOfRoom: HTMLIFrameElement | undefined;

type Wanted = Omit<Order, 'id'>;

interface Waiting {
  readonly wanted: Wanted;
  readonly done: (result: Result) => void;
}

let room: Promise<Room> | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let lastId = 0;
/** The width the last picture was asked for in, and before the first one that of a usual panel. */
let lastWidth = 320;
let busy = false;
/** Tells the picture that is drawn that its frame had to go. */
let interrupt: (() => void) | undefined;
/** Lets a picture that was interrupted be drawn again, and resolves when that is over. */
let again: (() => Promise<void>) | undefined;
const queue: Waiting[] = [];
/** What came of each picture, by what was asked for. */
const finished = new Map<string, Result>();

/** Resolves with the first message of a port, or undefined after a time. */
function nextMessage(port: MessagePort, ms: number): Promise<unknown> {
  return new Promise((resolve) => {
    const late = setTimeout(() => {
      resolve(undefined);
    }, ms);
    port.onmessage = ({ data }: MessageEvent<unknown>) => {
      clearTimeout(late);
      resolve(data);
    };
  });
}

async function openRoom(script: string): Promise<Room> {
  const frame = document.createElement('iframe');
  frameOfRoom = frame;
  frame.className = 'workroom';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  // A picture is also painted on trial there, as an image made of its own text.
  frame.srcdoc = framePage({ css: '', script: START, rules: ' img-src data:;' });
  const { port1, port2 } = new MessageChannel();
  const loaded = new Promise((resolve) => {
    frame.addEventListener('load', resolve, { once: true });
  });
  document.body.append(frame);
  await loaded;
  const ready = nextMessage(port1, LOAD_MS);
  // The frame has no origin that could be named here. It is reached by its own window.
  frame.contentWindow?.postMessage(script, '*', [port2]);
  if ((await ready) === undefined) {
    frame.remove();
    throw new Error('The libraries for pictures did not load.');
  }
  return { frame, port: port1 };
}

function closeRoom(): void {
  frameOfRoom?.remove();
  frameOfRoom = undefined;
  void room?.then(
    ({ port }) => {
      port.close();
    },
    () => undefined,
  );
  room = undefined;
}

const none = (why: string): Result => ({ notDrawn: { why } });

export function widthInUse(): number {
  return lastWidth;
}

const keeper: FrameKeeper = {
  leave: () => {
    closeRoom();
    interrupt?.();
  },
  comeBack: () => undefined,
  atWork: () => busy,
  prove: () => again?.() ?? Promise.resolve(),
};
keepFrames(keeper);

const CANNOT_DRAW: Result = {
  notDrawn: { why: 'Pictures cannot be drawn in this window.', textIsFine: true },
};

/** Draws a picture, and once more when all frames had to go before it was done. */
async function draw(wanted: Wanted): Promise<Result> {
  let script: string;
  try {
    ({ default: script } = await import('./inside/pictures?frame-script'));
  } catch {
    return CANNOT_DRAW;
  }
  while (framesAreGone()) {
    await framesAreBack();
  }
  const interrupted = new Promise<undefined>((resolve) => {
    interrupt = () => {
      resolve(undefined);
    };
  });
  const turn = new Promise<() => void>((resolve) => {
    again = () =>
      new Promise((over) => {
        resolve(over);
      });
  });
  const result = await Promise.race([drawOnce(wanted, script), interrupted]);
  interrupt = undefined;
  if (result !== undefined) {
    again = undefined;
    return result;
  }
  const over = await turn;
  again = undefined;
  const second = await drawOnce(wanted, script);
  over();
  return second;
}

async function drawOnce(wanted: Wanted, script: string): Promise<Result> {
  const opening = (room ??= openRoom(script));
  let open: Room;
  try {
    open = await opening;
  } catch {
    if (room === opening) {
      room = undefined;
    }
    return CANNOT_DRAW;
  }
  const { frame, port } = open;
  frame.style.width = `${String(wanted.width)}px`;
  lastId += 1;
  const id = lastId;
  const answer = nextMessage(port, DRAW_MS);
  port.postMessage({ ...wanted, id } satisfies Order);
  const said = await answer;
  const read = readAnswer(said);
  if (read?.id === id) {
    return read.result;
  }
  if (said === undefined && room === opening && othersAtWork(keeper)) {
    // It is not known which one is stuck. This picture is interrupted here, and drawn again.
    endProcess();
  } else if (room === opening) {
    // A frame that is late may still be at work, and one that says anything else is not trusted again.
    closeRoom();
    interrupt = undefined;
    if (said === undefined) {
      endProcess();
    }
  }
  return none(
    said === undefined
      ? `it took longer than ${String(DRAW_MS / 1_000)} seconds to draw`
      : 'the picture is too large to show',
  );
}

async function work(): Promise<void> {
  if (busy) {
    return;
  }
  busy = true;
  clearTimeout(idle);
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const name = nameOf(next.wanted);
    const result = finished.get(name) ?? (await draw(next.wanted));
    finished.set(name, result);
    for (const old of [...finished.keys()].slice(0, -REMEMBERED)) {
      finished.delete(old);
    }
    next.done(result);
  }
  busy = false;
  idle = setTimeout(closeRoom, IDLE_MS);
}

function nameOf({ kind, text, width, look }: Wanted): string {
  return JSON.stringify([kind, width, look, text]);
}

/** What came of a picture that was asked for before in the same way. */
export function resultBefore(
  kind: PictureKind,
  text: string,
  width: number,
  look: Look,
): Result | undefined {
  return finished.get(nameOf({ kind, text, width, look }));
}

/**
 * Has a picture drawn, in its turn. One that is no longer wanted when its turn
 * comes is left out, and its promise stays open.
 */
export function drawPicture(
  kind: PictureKind,
  text: string,
  width: number,
  look: Look,
  unwanted?: AbortSignal,
): Promise<Result> {
  if (text.trim() === '') {
    return Promise.resolve(none('the picture is empty'));
  }
  if (text.length > LONGEST_TEXT) {
    return Promise.resolve(none(`it is longer than ${String(LONGEST_TEXT)} characters`));
  }
  lastWidth = width;
  return new Promise((resolve) => {
    const waiting = { wanted: { kind, text, width, look }, done: resolve };
    queue.push(waiting);
    unwanted?.addEventListener('abort', () => {
      const at = queue.indexOf(waiting);
      if (at >= 0) {
        queue.splice(at, 1);
      }
    });
    void work();
  });
}
