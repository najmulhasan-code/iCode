import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';

/**
 * Turns a scene from the keyboard, and keeps the wheel for the chat. Only the
 * keys named here are taken, and only while the scene has the focus, so Tab
 * goes on as everywhere.
 */

const TURN = Math.PI / 24;
const NEARER = 0.9;
/** Less than this is a click, and not a turn. */
const CLICK_PIXELS = 4;

/** What the code of a scene listens for when something in it can be clicked. */
const CLICKS = new Set(['click', 'pointerdown', 'mousedown', 'mouseup']);

/**
 * Notes whether the code of a scene listens for clicks while it runs. Returns
 * how to end that, which says what was found.
 */
export function noteClicks(canvas: HTMLCanvasElement): {
  /** Runs something whose own listeners do not count. */
  readonly without: <T>(run: () => T) => T;
  readonly end: () => boolean;
} {
  const target = EventTarget.prototype;
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const add = target.addEventListener;
  let counts = true;
  let heard = false;
  target.addEventListener = function (this: EventTarget, ...parts: Parameters<typeof add>) {
    heard ||= counts && CLICKS.has(parts[0]);
    add.apply(this, parts);
  };
  return {
    without: (run) => {
      counts = false;
      try {
        return run();
      } finally {
        counts = true;
      }
    },
    end: () => {
      target.addEventListener = add;
      return (
        heard ||
        [canvas, document, window].some(
          (one) => (one.onclick ?? one.onpointerdown ?? one.onmousedown) !== null,
        )
      );
    },
  };
}

export function listen(
  canvas: HTMLCanvasElement,
  controls: () => OrbitControls,
  tell: {
    /** Stops the movement, or lets it go on. */
    readonly pause: () => void;
    readonly clicked: () => void;
    readonly leave: () => void;
    readonly menu: (x: number, y: number) => void;
    /** The pointer has come over the scene, or has left it. */
    readonly over: (over: boolean) => void;
  },
): void {
  const keys: Readonly<Record<string, () => void>> = {
    ArrowLeft: () => {
      controls().rotateLeft(-TURN);
    },
    ArrowRight: () => {
      controls().rotateLeft(TURN);
    },
    ArrowUp: () => {
      controls().rotateUp(-TURN);
    },
    ArrowDown: () => {
      controls().rotateUp(TURN);
    },
    '+': () => {
      controls().dollyIn(NEARER);
    },
    '=': () => {
      controls().dollyIn(NEARER);
    },
    '-': () => {
      controls().dollyOut(NEARER);
    },
    Home: () => {
      controls().reset();
    },
    ' ': tell.pause,
    Escape: tell.leave,
  };
  canvas.tabIndex = 0;
  let pressed = false;
  window.addEventListener('pointerdown', () => {
    pressed = true;
  });
  for (const over of ['pointerup', 'pointercancel']) {
    window.addEventListener(over, () => {
      pressed = false;
    });
  }
  // From the keyboard, the page can only give the focus to the frame as a whole.
  window.addEventListener('focus', () => {
    if (!pressed) {
      canvas.focus();
    }
  });
  // The browser can send keys here while nothing in the frame has the focus. The
  // body then gets them. What the scene itself put on the page keeps its own keys.
  window.addEventListener('keydown', (event) => {
    const ours = event.target === canvas || event.target === document.body;
    // A key that the code of the scene has answered is its own.
    const act = ours && !event.defaultPrevented ? keys[event.key] : undefined;
    if (act !== undefined && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      act();
    }
  });
  // The wheel alone scrolls the chat. With Ctrl or Command, as when two fingers
  // are spread on a touchpad, it brings the scene nearer.
  window.addEventListener(
    'wheel',
    (event) => {
      if (!event.ctrlKey && !event.metaKey) {
        event.stopImmediatePropagation();
      }
    },
    { capture: true, passive: true },
  );
  for (const [type, over] of [
    ['pointerenter', true],
    ['pointerleave', false],
  ] as const) {
    document.documentElement.addEventListener(type, () => {
      tell.over(over);
    });
  }
  // A right click asks for the menu of the page. Dragging with Shift moves the view.
  window.addEventListener(
    'contextmenu',
    (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      tell.menu(event.clientX, event.clientY);
    },
    true,
  );
  let from: { readonly x: number; readonly y: number } | undefined;
  canvas.addEventListener('pointerdown', ({ x, y }) => {
    from = { x, y };
  });
  canvas.addEventListener('click', ({ x, y, defaultPrevented }) => {
    const moved = from === undefined ? 0 : Math.hypot(x - from.x, y - from.y);
    if (!defaultPrevented && moved < CLICK_PIXELS) {
      tell.clicked();
    }
  });
  canvas.addEventListener('dblclick', () => {
    controls().reset();
  });
}
