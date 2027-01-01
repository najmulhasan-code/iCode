import { framePage } from './frame';
import {
  type FileOrder,
  LONGEST_TEXT,
  type Look,
  type MadeFile,
  type Order,
  type PictureKind,
  type Result,
  readAnswer,
  readFileAnswer,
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
 * without any. The next picture gets a new frame. After a while without orders the
 * frame goes, and its memory with it.
 */

/** The longest time for the libraries to load, and for one picture to be drawn. */
const LOAD_MS = 30_000;
export const DRAW_MS = 8_000;
const FILE_MS = 20_000;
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

/** One piece of work for the frame, which does one after the other. */
type Work = () => Promise<void>;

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
const queue: Work[] = [];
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

const CANNOT_MAKE: MadeFile = { notMade: 'this window cannot make files of pictures' };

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

type WantedFile = Omit<FileOrder, 'id'>;

const TOO_LONG: MadeFile = { notMade: 'it takes too long' };

/** Makes a file, and once more when all frames had to go before it was done. */
async function make(order: WantedFile): Promise<MadeFile> {
  let script: string;
  try {
    ({ default: script } = await import('./inside/pictures?frame-script'));
  } catch {
    return CANNOT_MAKE;
  }
  for (let times = 0; times < 2; times += 1) {
    while (framesAreGone()) {
      await framesAreBack();
    }
    const interrupted = new Promise<undefined>((resolve) => {
      interrupt = () => {
        resolve(undefined);
      };
    });
    const made = await Promise.race([makeOnce(order, script), interrupted]);
    interrupt = undefined;
    if (made !== undefined) {
      return made;
    }
  }
  return TOO_LONG;
}

async function makeOnce(order: WantedFile, script: string): Promise<MadeFile> {
  const opening = (room ??= openRoom(script));
  let open: Room;
  try {
    open = await opening;
  } catch {
    if (room === opening) {
      room = undefined;
    }
    return CANNOT_MAKE;
  }
  const { frame, port } = open;
  // It is laid out in a room of its own size, as on the page.
  frame.style.width = `${String(order.drawn.width)}px`;
  frame.style.height = `${String(order.drawn.height)}px`;
  lastId += 1;
  const id = lastId;
  const answer = nextMessage(port, FILE_MS);
  port.postMessage({ ...order, id } satisfies FileOrder);
  const said = await answer;
  frame.style.height = '';
  const read = readFileAnswer(said, id, order.format);
  if (read === undefined && room === opening) {
    closeRoom();
    if (said === undefined) {
      // It may still be at work, and would hold up every other frame. This one is not made again.
      interrupt = undefined;
      endProcess();
    }
  }
  return read ?? (said === undefined ? TOO_LONG : { notMade: 'it is too large' });
}

/** Makes a file of a picture that is drawn. The person waits for it, so it goes before pictures to draw. */
export function fileOf(order: Omit<FileOrder, 'id'>): Promise<MadeFile> {
  return new Promise((resolve) => {
    queue.unshift(async () => {
      resolve(await make(order));
    });
    void work();
  });
}

async function work(): Promise<void> {
  if (busy) {
    return;
  }
  busy = true;
  clearTimeout(idle);
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    await next();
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
    const wanted = { kind, text, width, look };
    const waiting = async (): Promise<void> => {
      const name = nameOf(wanted);
      const result = finished.get(name) ?? (await draw(wanted));
      finished.set(name, result);
      for (const old of [...finished.keys()].slice(0, -REMEMBERED)) {
        finished.delete(old);
      }
      resolve(result);
    };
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
