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

/** A file a link names: its path as it was written, and the line when the link names one. */
export interface FileLink {
  readonly path: string;
  readonly line?: number;
}

/**
 * The file a link from a model's reply names by a relative path, such as
 * `src/a.ts` or `src/a.ts#L12`, or nothing when it names none. Whether the
 * file is in the workspace is looked at before it is opened, not here.
 */
export function fileOfLink(value: string): FileLink | undefined {
  const [address = '', part = ''] = value.split('#', 2);
  // The line stands in the part after the path, or after a colon behind the end of a file's name.
  const [, named = address, after] = /^(.*\.[a-z]\w*):(\d{1,7})(?::\d+)?$/i.exec(address) ?? [];
  const line = /^L(\d{1,7})\b/i.exec(part)?.[1] ?? after;
  let path: string;
  try {
    path = decodeURIComponent(named);
  } catch {
    return undefined;
  }
  // A colon belongs to a scheme or a drive, and a slash at the start to a server or the whole disk.
  if (path.trim() === '' || path.length > 1024 || /^[\\/]|[:\p{Cc}]/u.test(path)) {
    return undefined;
  }
  return { path, ...(line === undefined ? {} : { line: Number(line) }) };
}
