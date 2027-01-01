import type { Look, NotDrawn } from '../messages';
import type { Failure } from './live';
import { LONGEST_CODE, SceneRunner, outcomeOf } from './runner';
import { allStarted } from './seats';

/** What a model has to know about a scene that is not shown, to correct it. */
function notDrawn(failure: Failure): NotDrawn {
  switch (failure.type) {
    case 'mistake': {
      const { kind, text, line } = failure.mistake;
      return { why: `${kind}: ${text}`, ...(line !== undefined && { line }) };
    }
    case 'empty':
      return { why: 'nothing that can be seen was added to the scene' };
    case 'stuck':
      return { why: 'its code took too long, as an endless loop does' };
    case 'long':
      return { why: `it is longer than ${String(LONGEST_CODE)} characters` };
    case 'no-graphics':
    case 'lost':
      return { why: 'there is no 3D graphics here', textIsFine: true };
  }
}

/** How large the place is where a scene is tried out, in pixels. */
const WIDTH = 320;
const HEIGHT = 240;

/**
 * Says why a scene cannot be shown, if so. Most of them run in the chat when
 * this is asked, and have told it. One that is out of view is tried here, where
 * nobody sees it.
 */
export async function tryScene(code: string, look: Look): Promise<NotDrawn | undefined> {
  await allStarted();
  const known = outcomeOf(code);
  if (known !== undefined) {
    return known.failure && notDrawn(known.failure);
  }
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
