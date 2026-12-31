import type { Drawing, DrawingProblem } from '@icode/protocol';
import { currentLook } from './look';
import { drawPicture, widthInUse } from './workroom';

/**
 * What is wrong with the drawings of a reply that cannot be drawn. They are
 * asked for as they are shown, so most of them are drawn by now.
 */
export async function problemsOf(drawings: readonly Drawing[]): Promise<readonly DrawingProblem[]> {
  const results = await Promise.all(
    drawings.map(({ kind, text }) => drawPicture(kind, text, widthInUse(), currentLook())),
  );
  return results.flatMap((result, drawing) => {
    // Where this window cannot draw at all, no other text would help.
    if ('drawn' in result || result.notDrawn.textIsFine === true) {
      return [];
    }
    const { why, line } = result.notDrawn;
    return [{ drawing, problem: why, ...(line === undefined ? {} : { line }) }];
  });
}
