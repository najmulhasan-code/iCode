import { type ChangedByTurn, MAX_NAMED_FILES, isPathFromFolder } from '@icode/protocol';
import type { ConversationTools } from '../tools/toolSet.js';

/**
 * How long the answer to a turn waits to learn what the turn changed in
 * the files. When that takes longer, the answer says nothing of it.
 */
const CHANGES_WAIT_MS = { ended: 10_000, stopped: 2000 } as const;

/**
 * What the turn changed in the files, for its answer. The turn is over
 * for the files from here on: what it changed is worked out now.
 */
export async function changedByTurn(
  changes: ConversationTools['changes'],
  turn: string,
  signal: AbortSignal,
  waitMs: number | undefined,
  log: (text: string) => void,
): Promise<{ changes?: ChangedByTurn }> {
  if (changes === undefined) {
    return {};
  }
  try {
    changes.end(turn);
    // The answer is not held up for long by this, and never for good:
    // a turn that was stopped must end.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(
        () => {
          resolve(undefined);
        },
        waitMs ?? (signal.aborted ? CHANGES_WAIT_MS.stopped : CHANGES_WAIT_MS.ended),
      );
    });
    const kept = await Promise.race([changes.files(turn), late]);
    clearTimeout(timer);
    if (kept === undefined) {
      log('what a turn changed was not known in time for its answer');
      return {};
    }
    return kept.length === 0
      ? {}
      : {
          changes: {
            files: kept.length,
            // One a client cannot read, such as a name with a line break, is counted only.
            named: kept
              .filter(({ path }) => isPathFromFolder(path))
              .slice(0, MAX_NAMED_FILES)
              .map(({ folder, path }) => ({ root: folder, path })),
          },
        };
  } catch {
    return {};
  }
}
