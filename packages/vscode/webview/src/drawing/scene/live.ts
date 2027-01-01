import { baseStyles, framePage } from '../frame';
import type { Look } from '../messages';
import { type Said, type Still, type Told, type View, readSaid } from './messages';

/**
 * One 3D scene that is running, in a frame of its own.
 *
 * The code in it is written by a model, which may have read a text that wants
 * to misuse it. The frame has an origin of its own, so it reaches neither the
 * page nor any storage, and it can open no window and no dialog. No way to
 * the network is left in it, as the code itself can hold what the model read.
 * It runs apart from the page, so a scene that never comes to an end holds up
 * nothing, and is ended from here.
 */

/** The longest time for the library to load, and for the first picture of a scene. */
const LOAD_MS = 30_000;
export const START_MS = 12_000;
/** How often a running scene is asked whether it still answers, and how often it may miss. */
const ASK_MS = 1_000;
export const MOST_MISSED = 5;
/** The longest time that a picture of a scene may take. */
const PICTURE_MS = 5_000;

/** Only the script that starts the frame can make text into a script or into markup. */
const RULES = " require-trusted-types-for 'script'; trusted-types scene default;";

/**
 * Starts the library, once it comes with the port of the page. Before that, it
 * takes away what no policy covers: calls between browsers, hints that make the
 * browser look up an address, and the clipboard. Text never becomes markup, so
 * no other document that still has them can be made. A method that would clean
 * markup by itself and is asked by no policy has HTML in its name, and goes.
 *
 * The code of the scene can change every function of the browser. So what stays
 * behind here uses only functions that were taken before that code runs.
 */
const START = `{const {nonce}=document.currentScript;
const {apply}=Reflect;
const localName=Object.getOwnPropertyDescriptor(Element.prototype,'localName').get;
for(const name of ['RTCPeerConnection','webkitRTCPeerConnection','customElements','XSLTProcessor'])
Object.defineProperty(window,name,{value:undefined});
for(const kind of [Node,Element,CharacterData,DocumentType,DocumentFragment,ShadowRoot,Range,Document])
for(const owner of [kind,kind.prototype])for(const name of Object.getOwnPropertyNames(owner))
if(/HTML/.test(name)&&name!=='insertAdjacentHTML'&&Object.getOwnPropertyDescriptor(owner,name).value)delete owner[name];
for(const meta of document.querySelectorAll('meta'))meta.remove();
delete Document.prototype.execCommand;
for(const name of ['createElement','createElementNS']){const make=Document.prototype[name];
Document.prototype[name]=function(...parts){
const made=apply(make,this,parts);
const kind=apply(localName,made,[]);
if(kind==='link'||kind==='meta')throw new TypeError('A scene cannot have a link or a meta element.');
return made}}
trustedTypes.createPolicy('default',{createHTML:()=>''});
const policy=trustedTypes.createPolicy('scene',{createScript:(text)=>text});
const allow=(text)=>policy.createScript(text);
addEventListener('message',({source,data,ports})=>{
if(source!==parent)return;
window.sceneStart={port:ports[0],nonce,allow};
const script=document.createElement('script');
script.nonce=nonce;
script.textContent=allow(data);
document.head.append(script)},{once:true})}`;

/**
 * Only the scene itself is painted. Other elements could ask for so much
 * painting that every frame of the page waits for it. Nothing that the code of
 * a scene adds is stronger than the first layer.
 */
const ONLY_THE_SCENE = '@layer guard{html>:not(body),body>:not(canvas){display:none!important}}';

function scenePage({ font, ink, ground, dark, blue }: Look): string {
  return framePage({
    css: `${ONLY_THE_SCENE}
${baseStyles(font, ink, ground, dark)}
html,body{height:100%;overflow:hidden}
canvas{display:block;cursor:grab}
canvas:active{cursor:grabbing}
canvas:focus{outline:none}
canvas:focus-visible{outline:2px solid ${blue};outline-offset:-2px}`,
    script: START,
    rules: RULES,
  });
}

/** What the page shows of a scene that does not run. */
export type Failure =
  | Extract<Said, { type: 'mistake' | 'empty' | 'no-graphics' | 'lost' }>
  /** It did not start in time or stopped answering, or its code is too long. */
  | { readonly type: 'stuck' | 'long' };

export interface Order {
  readonly code: string;
  readonly look: Look;
  readonly still: boolean;
  readonly name: string;
  readonly view: View | undefined;
}

export interface LiveScene {
  readonly frame: HTMLIFrameElement;
  /** Whether it can be seen. Out of view, nothing in it is drawn. */
  show(shown: boolean): void;
  /** Its picture as it is now, or undefined when it does not answer. */
  picture(): Promise<Still | undefined>;
  /** The same as a PNG at twice its size, on the ground of the chat. */
  save(): Promise<ArrayBuffer | undefined>;
  /** Ends it and takes it off the page. */
  end(): void;
}

/** Asks for a picture. Who asks while one is on its way gets the same one, and one that is late is none. */
function question<T>(send: () => void): {
  readonly ask: () => Promise<T | undefined>;
  readonly answer: (value: T | undefined) => void;
} {
  let waiting: Promise<T | undefined> | undefined;
  let answer: (value: T | undefined) => void = () => undefined;
  return {
    ask: () =>
      (waiting ??= new Promise<T | undefined>((resolve) => {
        const late = setTimeout(() => {
          answer(undefined);
        }, PICTURE_MS);
        answer = (value) => {
          clearTimeout(late);
          waiting = undefined;
          resolve(value);
        };
        send();
      })),
    answer: (value) => {
      answer(value);
    },
  };
}

/** Starts a scene in an element of the page. */
export function startScene(
  place: HTMLElement,
  order: Order,
  tell: {
    readonly drawn: () => void;
    /** Called with a mistake also when the scene can still be seen. */
    readonly failed: (failure: Failure) => void;
    readonly answered: () => void;
    /** It has not answered for a while. Says whether it is the one that is stuck. */
    readonly silent: () => boolean;
    readonly leave: () => void;
    readonly menu: (x: number, y: number) => void;
    readonly over: (over: boolean) => void;
  },
): LiveScene {
  const { port1: port, port2 } = new MessageChannel();
  const frame = document.createElement('iframe');
  frame.title = order.name;
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.srcdoc = scenePage(order.look);
  let ended = false;
  let late: ReturnType<typeof setTimeout> | undefined;
  let asking: ReturnType<typeof setInterval> | undefined;
  let missed = 0;

  const say = (told: Told): void => {
    port.postMessage(told);
  };
  const still = question<Still>(() => {
    say({ type: 'picture' });
  });
  const png = question<ArrayBuffer>(() => {
    say({ type: 'save' });
  });
  const stuck = (): void => {
    end();
    tell.failed({ type: 'stuck' });
  };
  const waitAtMost = (ms: number): void => {
    clearTimeout(late);
    late = setTimeout(stuck, ms);
  };
  function end(): void {
    ended = true;
    clearTimeout(late);
    clearInterval(asking);
    port.close();
    frame.remove();
    still.answer(undefined);
    png.answer(undefined);
  }

  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    const said = readSaid(data);
    if (said === undefined) {
      return;
    }
    switch (said.type) {
      case 'ready':
        waitAtMost(START_MS);
        say({ type: 'start', ...order });
        break;
      case 'drawn':
        clearTimeout(late);
        asking ??= setInterval(() => {
          missed += 1;
          if (missed > MOST_MISSED && tell.silent()) {
            stuck();
          } else {
            say({ type: 'ask' });
          }
        }, ASK_MS);
        tell.drawn();
        break;
      case 'alive':
        missed = 0;
        tell.answered();
        break;
      case 'leave':
        tell.leave();
        break;
      case 'picture':
        still.answer(said.still);
        break;
      case 'saved':
        png.answer(said.png);
        break;
      case 'menu':
        tell.menu(said.x, said.y);
        break;
      case 'over':
        tell.over(said.over);
        break;
      default:
        clearTimeout(late);
        tell.failed(said);
    }
  };
  frame.addEventListener(
    'load',
    () => {
      void import('./inside/scenes?frame-script').then(({ default: script }) => {
        // The frame has no origin that could be named here. It is reached by its own window.
        frame.contentWindow?.postMessage(script, '*', [port2]);
      }, stuck);
    },
    { once: true },
  );
  waitAtMost(LOAD_MS);
  place.append(frame);

  return {
    frame,
    show(shown) {
      say({ type: 'shown', shown });
    },
    picture: () => (ended ? Promise.resolve(undefined) : still.ask()),
    save: () => (ended ? Promise.resolve(undefined) : png.ask()),
    end,
  };
}
