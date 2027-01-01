import type { Drawing, DrawingProblem } from '@icode/protocol';
import { currentLook } from './look';
import { tryScene } from './scene/check';
import type { NotDrawn } from './messages';
import { drawPicture, widthInUse } from './workroom';

/** Why a drawing cannot be drawn, if so. */
async function notDrawn({ kind, text }: Drawing): Promise<NotDrawn | undefined> {
  if (kind === 'scene') {
    return tryScene(text, currentLook());
  }
  const result = await drawPicture(kind, text, widthInUse(), currentLook());
  return 'drawn' in result ? undefined : result.notDrawn;
}

/**
 * What is wrong with the drawings of a reply that cannot be drawn. They are
 * asked for as they are shown, so most of them are drawn by now.
 */
export async function problemsOf(drawings: readonly Drawing[]): Promise<readonly DrawingProblem[]> {
  const results = await Promise.all(drawings.map(notDrawn));
  return results.flatMap((wrong, drawing) => {
    // Where this window cannot draw at all, no other text would help.
    if (wrong === undefined || wrong.textIsFine === true) {
      return [];
    }
    const { why, line } = wrong;
    return [{ drawing, problem: why, ...(line === undefined ? {} : { line }) }];
  });
}
