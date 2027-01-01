import type { DrawingKind } from '@icode/protocol';
import { framePage } from './frame';
import {
  type FileOrder,
  LONGEST_TEXT,
  type Look,
  type MadeFile,
  type Order,
  type Result,
  readAnswer,
  readFileAnswer,
} from './messages';

/**
 * Where pictures are drawn: a closed-off frame that nobody sees. It holds the
 * libraries, takes one order at a time and answers with a still picture.
 *
 * It is opened for the first picture, so a chat without pictures loads no
 * library. A picture that is not done in time ends with its frame, which runs
 * apart from the page and so cannot hold it up. The next picture gets a new
 * one. After a while without orders the frame goes, and its memory with it.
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

type Wanted = Omit<Order, 'id'>;

/** One piece of work for the frame, which does one after the other. */
type Work = () => Promise<void>;

let room: Promise<Room> | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let lastId = 0;
/** The width the last picture was asked for in, and before the first one that of a usual panel. */
let lastWidth = 320;
let busy = false;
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

async function openRoom(): Promise<Room> {
  const { default: script } = await import('./inside/pictures?frame-script');
  const frame = document.createElement('iframe');
  frame.className = 'workroom';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.srcdoc = framePage({ css: '', script: START });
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
  void room?.then(
    ({ frame, port }) => {
      port.close();
      frame.remove();
    },
    () => undefined,
  );
  room = undefined;
}

const none = (why: string): Result => ({ notDrawn: { why } });

export function widthInUse(): number {
  return lastWidth;
}

async function draw(wanted: Wanted): Promise<Result> {
  let open: Room;
  try {
    room ??= openRoom();
    open = await room;
  } catch {
    room = undefined;
    return { notDrawn: { why: 'Pictures cannot be drawn in this window.', textIsFine: true } };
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
  // A frame that is late may still be at work, and one that says anything else is not trusted again.
  closeRoom();
  return none(
    said === undefined
      ? `it took longer than ${String(DRAW_MS / 1_000)} seconds to draw`
      : 'the picture is too large to show',
  );
}

async function make(order: Omit<FileOrder, 'id'>): Promise<MadeFile> {
  let open: Room;
  try {
    room ??= openRoom();
    open = await room;
  } catch {
    room = undefined;
    return { notMade: 'this window cannot make files of pictures' };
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
  if (read === undefined) {
    closeRoom();
    return { notMade: said === undefined ? 'it takes too long' : 'it is too large' };
  }
  return read;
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
  kind: DrawingKind,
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
  kind: DrawingKind,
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
