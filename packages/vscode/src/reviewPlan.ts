import { MAX_REVIEW_FILE_BYTES, type TurnFile, type TurnReview } from '@icode/protocol';

/** One file shown side by side: what it was before the reply, and what it is now. */
export interface ReviewRow {
  readonly root: string;
  readonly path: string;
  /** The name the person reads, with its folder when there are several. */
  readonly name: string;
  /** The size of what it held before, when it was there. */
  readonly before: number | undefined;
  /** Whether it is there now, on the disk or open with unsaved changes. */
  readonly now: boolean;
}

/** What a review shows, and a line for each file it does not show, with the reason. */
export interface ReviewPlan {
  readonly rows: readonly ReviewRow[];
  readonly skipped: readonly string[];
}

const NOT_TEXT = 'it is not text';
const TOO_LARGE = 'it is larger than a review shows';
const NOWHERE = 'it is there neither before the reply nor now';

/** The name of a file the person reads: with its folder, where there are several. */
export function nameInFolder({ root, path }: TurnFile, several: boolean): string {
  return several ? `${root.split(/[\\/]/).filter(Boolean).at(-1) ?? root}: ${path}` : path;
}

/**
 * Which files of a turn are shown side by side, from what the engine said
 * of each. A file is left out, with its reason, when its earlier content is
 * not to be had, what is there now may not be looked at, either side is not
 * text, or what is there now is too large. A file open with unsaved changes
 * counts as there now, whatever the disk says.
 */
export function planReview(
  review: TurnReview,
  unsaved: (root: string, path: string) => boolean,
): ReviewPlan {
  const several = new Set(review.files.map((file) => file.root)).size > 1;
  const rows: ReviewRow[] = [];
  const skipped: string[] = [];
  for (const file of review.files) {
    const name = nameInFolder(file, several);
    const { before, now } = file;
    const open = unsaved(file.root, file.path);
    const why =
      before.state === 'unavailable'
        ? before.why
        : now.state === 'unsafe'
          ? now.why
          : (before.state === 'file' && !before.text) || (now.state === 'file' && !now.text)
            ? NOT_TEXT
            : now.state === 'file' && now.size > MAX_REVIEW_FILE_BYTES
              ? TOO_LARGE
              : before.state === 'absent' && now.state === 'absent' && !open
                ? NOWHERE
                : undefined;
    if (why !== undefined) {
      skipped.push(`${name}: ${why}`);
      continue;
    }
    rows.push({
      root: file.root,
      path: file.path,
      name,
      before: before.state === 'file' ? before.size : undefined,
      now: now.state === 'file' || open,
    });
  }
  if (review.more > 0) {
    skipped.push(
      review.more === 1
        ? '1 more file is not shown'
        : `${String(review.more)} more files are not shown`,
    );
  }
  return { rows, skipped };
}
