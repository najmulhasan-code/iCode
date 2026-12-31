/**
 * Decides whether a link from a model's reply may be opened, and returns the
 * address in its canonical form, or an empty string when it may not.
 *
 * Only web and mail addresses are allowed. Plain HTTP is among them, because
 * a page that runs on the person's own computer has such an address. The
 * address must be written out in full: relative and protocol-relative addresses,
 * addresses with spaces, control characters or backslashes, and addresses
 * that carry a user name or password are all refused. The panel and the
 * extension both apply this check, so a link is checked when it is drawn and
 * again before anything is opened.
 */
export function validateLink(value: string): string {
  // Spaces, control characters and backslashes are how a scheme is disguised.
  if (value.length === 0 || value.length > 2048 || /[\s\\\p{Cc}]/u.test(value)) {
    return '';
  }
  if (!/^(?:https?:\/\/|mailto:)/i.test(value)) {
    return '';
  }
  let url: URL;
  try {
    // No base address: anything that is not complete on its own is refused.
    url = new URL(value);
  } catch {
    return '';
  }
  if (url.username !== '' || url.password !== '') {
    return '';
  }
  return url.href;
}

/** A file or a folder a link names: its path as it was written, and the line when the link names one. */
export interface FileLink {
  readonly path: string;
  readonly line?: number;
}

/** A whole path of the disk: from a drive, or from one slash. Two name a server. */
const WHOLE = /^(?:[a-z]:[\\/]|\/(?![\\/]))/i;

/** Whether a relative path stays below the folder it starts from, and is not that folder. */
function staysInside(path: string): boolean {
  let depth = 0;
  for (const name of path.split(/[\\/]/)) {
    depth += name === '..' ? -1 : name === '' || name === '.' ? 0 : 1;
    if (depth < 0) {
      return false;
    }
  }
  return depth > 0;
}

/**
 * The file a link from a model's reply names by its path, such as
 * `src/a.ts`, `src/a.ts#L12` or `src/a.ts:12`, or nothing when it names
 * none. Whether a file named by its whole path is in the workspace is looked
 * at before it is opened, not here.
 */
export function fileOfLink(value: string): FileLink | undefined {
  const [address = '', part = ''] = value.split('#', 2);
  // After a colon a number is a line only behind the end of a file's name or
  // a folder: behind a bare name it is the port of a server.
  const [, named = address, after] =
    /^(.*(?:\.[a-z]\w*|[\\/][^\\/:]+)):(\d{1,7})(?:[:-]\d+)?$/i.exec(address) ?? [];
  // The name of a heading can begin with a number too, such as `12-setup`.
  const line = /^L?(\d{1,7})(?![\w-]*[a-z]{2})/i.exec(part)?.[1] ?? after;
  let path: string;
  try {
    path = decodeURIComponent(named);
  } catch {
    return undefined;
  }
  const whole = WHOLE.test(path);
  // Past the letter of a drive, a colon belongs to a scheme or to a stream of a file.
  const unclear = /[:\p{Cc}]/u.test(path.replace(/^[a-z]:(?=[\\/])/i, ''));
  if (path.length > 1024 || unclear || (!whole && (/^[\\/]/.test(path) || !staysInside(path)))) {
    return undefined;
  }
  return { path, ...(line === undefined ? {} : { line: Number(line) }) };
}
