/**
 * Saves a picture of a chat as a file, where the person says.
 *
 * The file is made in the page, and the page is not trusted: what comes from
 * it is looked at before the person is asked anything. Nothing is written
 * without the window that asks where, and only to the very path it gives:
 * that window has asked about a file that is there already, and a name
 * changed after it would lead to a file that nobody was asked about.
 */

export const PICTURE_FORMATS = ['png', 'svg'] as const;
export type PictureFormat = (typeof PICTURE_FORMATS)[number];

/** A file made of a picture, that has been looked at. */
export interface PictureFile {
  readonly format: PictureFormat;
  readonly bytes: Uint8Array;
  /** The name proposed for it, with its ending. */
  readonly fileName: string;
}

/** The largest file of a picture that is taken from a page, in bytes. */
export const LARGEST_PICTURE = 64 * 1024 * 1024;

const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Names that Windows keeps for devices, whatever ending they have. */
const DEVICES = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** A name for the file of a picture that every system takes, made from what the picture is called. */
export function fileNameFor(name: string, format: PictureFormat): string {
  const short = name
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return `${short === '' || DEVICES.test(short) ? 'picture' : short}.${format}`;
}

function bytesOf(data: unknown): Uint8Array | undefined {
  return data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : data instanceof Uint8Array
      ? data
      : undefined;
}

/** What runs, loads, leads elsewhere or changes other parts. */
const NOT_IN_SVG =
  /(^|:)(script|a|iframe|object|embed|link|meta|base|image|img|video|audio|source|style|handler|listener|set|animate\w*)$/i;

/**
 * Whether the text of an SVG stands alone and does nothing. The page has
 * taken out what does not belong there; one with any of it left was not made
 * by the page, and is refused.
 */
export function isPlainSvg(text: string): boolean {
  if (!text.startsWith('<svg ') || !text.endsWith('</svg>') || /<[!?]/.test(text)) {
    return false;
  }
  // Only what is written as strictly as this counts as a tag, so that nothing is read another way later.
  const tags = /<\/?([^\s/<>"'=]+)((?:\s+[^\s/<>"'=]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*\/?>/g;
  if (text.replace(tags, '').includes('<')) {
    return false;
  }
  for (const [, name = '', attributes = ''] of text.matchAll(tags)) {
    if (NOT_IN_SVG.test(name)) {
      return false;
    }
    for (const [, attribute = '', value = ''] of attributes.matchAll(
      /([^\s"'=]+)\s*=\s*("[^"]*"|'[^']*')/g,
    )) {
      const inside = value
        .slice(1, -1)
        .replace(/&#(x?)([\da-f]+);/gi, (_, hex: string, code: string) => {
          const number = Number.parseInt(code, hex === '' ? 10 : 16);
          return number > 0x10ffff ? '\\' : String.fromCodePoint(number);
        })
        .trim();
      const leads =
        /(^|:)(href|src|srcset|srcdoc|action|formaction|data|background|poster|ping|cite|longdesc|lowsrc)$/i.test(
          attribute,
        ) && !inside.startsWith('#');
      const calls = /url\(|@import|image-set\(|\\/i.test(
        inside.replace(/url\((?:&quot;|["'])?#[^)"'&]*(?:&quot;|["'])?\)/gi, ''),
      );
      const styled = /^(style|fill|stroke|filter|mask|clip-path|marker.*|cursor)$/i.test(attribute);
      if (/^on/i.test(attribute) || leads || (styled && calls)) {
        return false;
      }
    }
  }
  return true;
}

/** Looks at what a page sent to be saved. Gives nothing when it is not a picture. */
export function readPictureFile(message: Record<string, unknown>): PictureFile | undefined {
  const { format, data, name } = message;
  if (typeof name !== 'string' || name.length > 200) {
    return undefined;
  }
  if (format === 'png') {
    const bytes = bytesOf(data);
    return bytes !== undefined &&
      bytes.length <= LARGEST_PICTURE &&
      PNG_START.every((byte, at) => bytes[at] === byte)
      ? { format, bytes, fileName: fileNameFor(name, format) }
      : undefined;
  }
  if (format === 'svg' && typeof data === 'string' && data.length <= LARGEST_PICTURE) {
    const bytes = new TextEncoder().encode(data);
    return bytes.length <= LARGEST_PICTURE && isPlainSvg(data)
      ? { format, bytes, fileName: fileNameFor(name, format) }
      : undefined;
  }
  return undefined;
}

/** How saving a picture ended. `left`: the person closed the window that asks where. */
export type SaveEnd = 'saved' | 'left' | 'failed';

/** What saving needs of the editor. */
export interface SaveWays<Place> {
  /** Shows the window that asks where to save, and gives what the person chose. */
  readonly ask: (file: PictureFile) => Promise<Place | undefined>;
  /** Whether a file that is there already may be replaced, where that window does not ask. */
  readonly mayReplace?: (place: Place) => Promise<boolean>;
  readonly write: (place: Place, bytes: Uint8Array) => Promise<void>;
  /** Tells the person why there is no file. */
  readonly say: (words: string) => void;
}

/** Saves what a page made of a picture. */
export async function savePicture<Place>(
  message: Record<string, unknown>,
  { ask, mayReplace, write, say }: SaveWays<Place>,
): Promise<SaveEnd> {
  const file = readPictureFile(message);
  if (file === undefined) {
    say('iCode did not save the picture: what the chat made of it is not a picture file.');
    return 'failed';
  }
  try {
    const place = await ask(file);
    if (place === undefined || (await mayReplace?.(place)) === false) {
      return 'left';
    }
    await write(place, file.bytes);
    return 'saved';
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    say(`iCode could not save the picture. ${why}`);
    return 'failed';
  }
}
