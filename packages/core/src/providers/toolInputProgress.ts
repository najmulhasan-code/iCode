// What can be told about a tool request while the model still writes it.
// The input arrives as JSON text, piece by piece, and is not whole until
// the end. It is read here as far as it goes: what the request will work
// on, how many lines of a file's content are written so far, and the last
// few of them, so that the person sees the file being written. The lines of
// a file that usually holds secrets are never taken out.

import { namesSecrets } from '../tools/workspace.js';

/** How often, at most, the progress of one request is told, in milliseconds. */
export const INPUT_PROGRESS_MS = 250;

/** The most characters of a target that are read. A longer one is cut later anyway. */
const MAX_TARGET_CHARS = 1000;

/** The most characters of the name of a field that are read. */
const MAX_FIELD_CHARS = 64;

/**
 * How many of the last lines are told, and how much of each. A fast model
 * writes well under this many lines between two tellings, so none is missed.
 */
export const TAIL = { lines: 24, chars: 160 } as const;

/** What the unfinished input of a tool request tells. */
export interface InputProgress {
  /** What the request will work on, once the model has written it whole. */
  readonly target?: string;
  /** How many lines of a file's content the model has written so far. */
  readonly lines?: number;
  /** The last few of those lines, once it is known that the file is not one of secrets. */
  readonly tail?: string;
}

/**
 * For each tool that is watched: the field that names what it works on,
 * and the field that holds the content of a file, when it has one. A tool
 * that is not here is only told as begun.
 */
const WATCHED: ReadonlyMap<string, { readonly target: string; readonly counted?: string }> =
  new Map([
    ['create_file', { target: 'path', counted: 'content' }],
    ['edit_file', { target: 'path', counted: 'new_text' }],
    ['read_file', { target: 'path' }],
    ['run_command', { target: 'command' }],
  ]);

/** A text of the input, read as far as it goes. */
interface ReadText {
  /** Its first characters, as many as were asked for. */
  readonly text: string;
  /** Its lines so far: a last line without a line end counts. */
  readonly lines: number;
  /** Where its last lines begin in the input, the last of them last. */
  readonly starts: readonly number[];
  /** Where the input goes on after it, when it was written to its end. */
  readonly end?: number;
}

function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
}

function skipSpace(raw: string, from: number): number {
  let at = from;
  while (at < raw.length && isSpace(raw.charCodeAt(at))) {
    at += 1;
  }
  return at;
}

/** What an escape of one letter stands for. Any other letter stands for itself. */
const ESCAPES: ReadonlyMap<number, number> = new Map([
  [0x6e, 0x0a], // n
  [0x72, 0x0d], // r
  [0x74, 0x09], // t
  [0x62, 0x08], // b
  [0x66, 0x0c], // f
]);

/**
 * Reads a text from just after its opening quote. An escape that is cut
 * off by the end of the input is not read: the text ends before it, and
 * is not whole.
 */
function readText(raw: string, from: number, keep: number): ReadText {
  let text = '';
  let breaks = 0;
  let any = false;
  let afterBreak = false;
  let at = from;
  const starts = [from];
  const done = (end?: number): ReadText => ({
    text,
    lines: breaks + (any && !afterBreak ? 1 : 0),
    // After a line end no line has begun yet.
    starts: any && !afterBreak ? starts : starts.slice(0, -1),
    ...(end === undefined ? {} : { end }),
  });
  while (at < raw.length) {
    let code = raw.charCodeAt(at);
    if (code === 0x22) {
      return done(at + 1);
    }
    at += 1;
    if (code === 0x5c) {
      if (at >= raw.length) {
        return done();
      }
      const letter = raw.charCodeAt(at);
      at += 1;
      if (letter === 0x75) {
        if (at + 4 > raw.length) {
          return done();
        }
        const hex = raw.slice(at, at + 4);
        at += 4;
        // What is no number of a character is left out, and the reading goes on.
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          continue;
        }
        code = Number.parseInt(hex, 16);
      } else {
        code = ESCAPES.get(letter) ?? letter;
      }
    }
    any = true;
    afterBreak = code === 0x0a;
    if (afterBreak) {
      breaks += 1;
      starts.push(at);
      if (starts.length > TAIL.lines + 1) {
        starts.shift();
      }
    }
    if (text.length < keep) {
      text += String.fromCharCode(code);
    }
  }
  return done();
}

/** The last lines of a text of the input, each cut to its first characters. */
function tailOf(raw: string, starts: readonly number[]): string {
  return starts
    .slice(-TAIL.lines)
    .map((start) => {
      // An escape takes at most six characters.
      const [line = ''] = readText(
        raw.slice(start, start + TAIL.chars * 6),
        0,
        TAIL.chars,
      ).text.split('\n');
      // Never half of a character that takes two.
      return line.replace(/\r$/, '').replace(/[\ud800-\udbff]$/, '');
    })
    .join('\n');
}

/**
 * Where the input goes on after a value that is no text: a number, a
 * word, a list or an object. Nothing when the value is not written to its
 * end yet.
 */
function skipValue(raw: string, from: number): number | undefined {
  let depth = 0;
  let at = from;
  while (at < raw.length) {
    const code = raw.charCodeAt(at);
    if (code === 0x22) {
      const { end } = readText(raw, at + 1, 0);
      if (end === undefined) {
        return undefined;
      }
      at = end;
      if (depth === 0) {
        return at;
      }
      continue;
    }
    if (code === 0x7b || code === 0x5b) {
      depth += 1;
    } else if (code === 0x7d || code === 0x5d) {
      // The end of the input itself, after a number or a word.
      if (depth === 0) {
        return at;
      }
      depth -= 1;
      if (depth === 0) {
        return at + 1;
      }
    } else if (depth === 0 && (code === 0x2c || isSpace(code))) {
      return at;
    }
    at += 1;
  }
  return undefined;
}

/**
 * What the input of a request tells so far. `raw` is the JSON text of the
 * input as far as the model has written it, and may end anywhere, or be
 * no JSON at all: what cannot be read tells nothing, and nothing is ever
 * thrown. Only the fields of the input itself are looked at, and of two
 * with the same name the first.
 */
export function inputProgress(name: string, raw: string): InputProgress {
  const watched = WATCHED.get(name);
  let at = skipSpace(raw, 0);
  if (watched === undefined || raw.charCodeAt(at) !== 0x7b) {
    return {};
  }
  at += 1;
  let target: string | undefined;
  // Named once more, as another file: which of the two counts is not known here.
  let again = false;
  let lines: number | undefined;
  let starts: readonly number[] = [];
  for (;;) {
    at = skipSpace(raw, at);
    if (raw.charCodeAt(at) === 0x2c) {
      at = skipSpace(raw, at + 1);
    }
    if (raw.charCodeAt(at) !== 0x22) {
      break;
    }
    const field = readText(raw, at + 1, MAX_FIELD_CHARS + 1);
    if (field.end === undefined) {
      break;
    }
    at = skipSpace(raw, field.end);
    if (raw.charCodeAt(at) !== 0x3a) {
      break;
    }
    at = skipSpace(raw, at + 1);
    if (raw.charCodeAt(at) !== 0x22) {
      const end = skipValue(raw, at);
      if (end === undefined) {
        break;
      }
      at = end;
      continue;
    }
    const names = field.text === watched.target;
    const value = readText(raw, at + 1, names ? MAX_TARGET_CHARS : 0);
    // Content is counted while it is written. A target is told only whole:
    // the start of a path names another file.
    if (field.text === watched.counted && lines === undefined) {
      ({ lines, starts } = value);
    }
    if (names) {
      again ||= target !== undefined;
    }
    if (value.end === undefined) {
      break;
    }
    if (names) {
      target ??= value.text;
    }
    at = value.end;
  }
  return {
    ...(target === undefined ? {} : { target }),
    ...(lines === undefined ? {} : { lines }),
    // Until the file is named, it could be one of secrets.
    // A name that was cut is not known to its end.
    ...(starts.length === 0 ||
    target === undefined ||
    again ||
    target.length >= MAX_TARGET_CHARS ||
    namesSecrets(target)
      ? {}
      : { tail: tailOf(raw, starts) }),
  };
}

/**
 * Watches the input of one request grow, and says when there is something
 * new to tell: at most once every `INPUT_PROGRESS_MS`, and only what
 * differs from what was told last. The time is counted from when the
 * request began, which is told by itself.
 */
export class InputWatch {
  readonly #name: string;
  readonly #now: () => number;
  #last: number;
  #told = '';

  constructor(name: string, now: () => number = () => performance.now()) {
    this.#name = name;
    this.#now = now;
    this.#last = now();
  }

  /** What to tell now that the input has grown, or nothing. */
  grown(raw: string): InputProgress | undefined {
    const now = this.#now();
    if (now - this.#last < INPUT_PROGRESS_MS) {
      return undefined;
    }
    // Read only when it may be told: the input can be long.
    this.#last = now;
    return this.whole(raw);
  }

  /**
   * What to tell once the input is written to its end, or nothing: the
   * last of it is told whatever the time, so the count ends right.
   */
  whole(raw: string): InputProgress | undefined {
    if (!WATCHED.has(this.#name)) {
      return undefined;
    }
    const progress = inputProgress(this.#name, raw);
    const words = `${String(progress.lines)} ${progress.target ?? ''}\n${progress.tail ?? ''}`;
    if (words === this.#told || (progress.target === undefined && progress.lines === undefined)) {
      return undefined;
    }
    this.#told = words;
    return progress;
  }
}
