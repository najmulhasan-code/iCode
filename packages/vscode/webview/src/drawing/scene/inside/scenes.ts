import type { Said, Told } from '../messages';
import { type Clock, takeClock } from './clock';
import { CodeMistake, mistakeOf, runCode, withoutImports } from './code';
import { listen } from './keys';
import { type Setting, makeSetting } from './setting';

/**
 * The script of the frame that shows a 3D scene. It holds the library, runs
 * the code of one scene and lives as long as that scene is shown.
 */
declare global {
  interface Window {
    /** Left by the script that started this one. */
    sceneStart?: {
      readonly port: MessagePort;
      readonly nonce: string;
      readonly allow: (script: string) => string;
    };
  }
}

const HELP =
  'Drag or use the arrow keys to turn it. Plus and minus bring it nearer or further away. ' +
  'Home goes back to the first view. The space bar stops and starts its movement. ' +
  'Escape goes back to the chat.';

const start = window.sceneStart;
delete window.sceneStart;
if (start !== undefined) {
  const { port, nonce, allow } = start;
  const say = (said: Said, moved: Transferable[] = []): void => {
    port.postMessage(said, moved);
  };
  let clock: Clock | undefined;
  let setting: Setting | undefined;

  const show = ({ code, look, still, name, view }: Told & { type: 'start' }): void => {
    let ended = false;
    let ran = false;
    const failed = (error: unknown, event?: ErrorEvent): void => {
      if (!ended) {
        ended = true;
        clock?.end();
        const mistake =
          error instanceof CodeMistake ? error.mistake : mistakeOf(error, code, ran, event);
        say({ type: 'mistake', mistake });
      }
    };
    window.addEventListener('error', (event) => {
      failed(event.error ?? event.message, event);
    });
    window.addEventListener('unhandledrejection', ({ reason }) => {
      failed(reason);
    });
    const time = takeClock({
      turn: (seconds, resting) => made.turn(seconds, resting),
      draw: () => {
        made.draw();
      },
      failed,
    });
    clock = time;
    let made: Setting;
    try {
      made = makeSetting(
        look,
        () => time,
        (text) => {
          failed(Object.assign(new Error(text), { name: 'ShaderError' }));
        },
      );
    } catch {
      say({ type: 'no-graphics' });
      return;
    }
    setting = made;
    const { canvas, names } = made;
    canvas.addEventListener('webglcontextlost', () => {
      time.end();
      say({ type: 'lost' });
    });
    for (const [given, value] of Object.entries(names)) {
      Object.defineProperty(window, given, { value, configurable: true, writable: true });
    }
    let resting = still;
    /** Says why there is nothing to see. A mistake was told when it happened. */
    const settled = (): boolean => {
      if (ended) {
        return false;
      }
      const seen = made.settle(view);
      if (!seen) {
        say({ type: 'empty' });
      }
      return seen;
    };
    const drawn = (): void => {
      ran = true;
      if (!time.begin(settled)) {
        return;
      }
      time.rest(resting);
      const pause = (): void => {
        resting = !resting;
        time.rest(resting);
      };
      const hearsClicks = made.hearsClicks();
      listen(canvas, made.controls, {
        pause,
        // Where something in the scene can be clicked, a click is meant for that.
        clicked: () => {
          if (resting || !hearsClicks) {
            pause();
          }
        },
        leave: () => {
          say({ type: 'leave' });
        },
        menu: (x, y) => {
          say({ type: 'menu', x, y });
        },
        over: (over) => {
          say({ type: 'over', over });
        },
      });
      const words = made.words().join(', ');
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', name);
      canvas.setAttribute(
        'aria-description',
        `${words === '' ? '' : `Words in it: ${words}. `}${HELP}`,
      );
      say({ type: 'drawn' });
    };
    try {
      runCode(withoutImports(code, names.THREE as object), allow, nonce, drawn);
    } catch (error) {
      failed(error);
    }
  };

  port.onmessage = ({ data: told }: MessageEvent<Told>) => {
    const made = setting;
    switch (told.type) {
      case 'start':
        show(told);
        break;
      case 'shown':
        clock?.show(told.shown);
        break;
      case 'ask':
        say({ type: 'alive' });
        break;
      case 'picture':
        made?.onceSized(() => {
          const still = made.picture();
          say({ type: 'picture', still }, [still.pixels]);
        });
        break;
      case 'save':
        made?.onceSized(() => {
          void made.save().then(
            (png) => {
              say({ type: 'saved', png }, [png]);
            },
            // Without an answer, the page knows that there is none.
            () => undefined,
          );
        });
        break;
    }
  };
  say({ type: 'ready' });
}
