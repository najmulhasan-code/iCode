import type { Look, NotDrawn } from '../messages';
import type { Failure } from './live';
import { SceneRunner } from './runner';

/** What a model has to know about a scene that is not shown, to correct it. */
export function notDrawn(failure: Failure): NotDrawn {
  switch (failure.type) {
    case 'mistake': {
      const { kind, text, line } = failure.mistake;
      return { why: `${kind}: ${text}`, ...(line !== undefined && { line }) };
    }
    case 'empty':
      return { why: 'nothing that can be seen was added to the scene' };
    case 'stuck':
      return { why: 'its code took too long, as an endless loop does' };
    case 'no-graphics':
    case 'lost':
      return { why: 'there is no 3D graphics here', textIsFine: true };
  }
}

/** How large the place is where a scene is tried out, in pixels. */
const WIDTH = 320;
const HEIGHT = 240;

/** Tries a scene out of sight. Resolves with why it cannot be shown, if so. */
export function tryScene(code: string, look: Look): Promise<NotDrawn | undefined> {
  const place = document.createElement('div');
  place.className = 'scene-trial';
  place.setAttribute('aria-hidden', 'true');
  place.style.width = `${String(WIDTH)}px`;
  place.style.height = `${String(HEIGHT)}px`;
  document.body.append(place);
  return new Promise((resolve) => {
    const runner = new SceneRunner(place, code, look, ({ running, failure }) => {
      if (running || failure !== undefined) {
        runner.end();
        place.remove();
        resolve(failure && notDrawn(failure));
      }
    });
    runner.setInView(true);
  });
}
