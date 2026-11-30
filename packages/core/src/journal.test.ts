import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EMPTY_STATE,
  Journal,
  type JournalFile,
  type JournalKind,
  type JournalRecord,
  JournalRefusal,
  JournalStopped,
  JournalUnusable,
  MAX_LINE_BYTES,
  MAX_NESTING,
  advance,
  encodeLine,
  jsonSnapshot,
  readJournal,
} from './journal.js';
import { openJournalFile } from './journalFile.js';

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

/** The bytes of a journal made of the given lines, each chained to the one before. */
function fileOf(lines: readonly [JournalKind, Record<string, unknown>][], from = 0): Uint8Array {
  let sum = '';
  let out = '';
  lines.forEach(([t, body], index) => {
    const line = encodeLine({ seq: from + index, t, body }, sum);
    sum = line.sum;
    out += text(line.bytes);
  });
  return utf8(out);
}

const HEADER: [JournalKind, Record<string, unknown>] = ['header', { format: 1, sessionId: 's1' }];
const START: [JournalKind, Record<string, unknown>] = ['turn-start', { turn: 0, user: 'hi' }];
const END: [JournalKind, Record<string, unknown>] = ['turn-end', { turn: 0, kept: true }];

/**
 * A file in memory that can be told to fail. `faults` is consumed in order:
 * each entry applies to the next operation of its kind.
 */
class MemoryFile implements JournalFile {
  bytes: Uint8Array;
  /** What happened, in order, for tests that check the order of write and sync. */
  log: string[] = [];
  /** How many bytes one write takes at most. */
  chunk = Number.POSITIVE_INFINITY;
  /** How many bytes one read gives at most. */
  readChunk = Number.POSITIVE_INFINITY;
  faults: {
    write?: ({ take: number; thenFail: boolean } | undefined)[];
    sync?: boolean[];
    read?: boolean[];
    truncate?: boolean[];
    size?: boolean[];
  } = {};
  /** What was on the "disk" at the last successful sync. */
  synced: Uint8Array;

  constructor(bytes: Uint8Array = new Uint8Array()) {
    this.bytes = bytes;
    this.synced = bytes;
  }

  size(): Promise<number> {
    if (this.faults.size?.shift() === true) {
      return Promise.reject(new Error('size failed'));
    }
    return Promise.resolve(this.bytes.length);
  }

  read(position: number, length: number): Promise<Uint8Array> {
    if (this.faults.read?.shift() === true) {
      return Promise.reject(new Error('read failed'));
    }
    return Promise.resolve(this.bytes.slice(position, position + Math.min(length, this.readChunk)));
  }

  write(bytes: Uint8Array, position: number): Promise<number> {
    const fault = this.faults.write?.shift();
    const take = Math.min(bytes.length, this.chunk, fault?.take ?? Number.POSITIVE_INFINITY);
    const grown = new Uint8Array(Math.max(this.bytes.length, position + take));
    grown.set(this.bytes);
    grown.set(bytes.subarray(0, take), position);
    this.bytes = grown;
    this.log.push(`write ${String(take)}`);
    if (fault?.thenFail === true) {
      return Promise.reject(new Error('write failed'));
    }
    return Promise.resolve(take);
  }

  sync(): Promise<void> {
    if (this.faults.sync?.shift() === true) {
      this.log.push('sync failed');
      return Promise.reject(new Error('sync failed'));
    }
    this.synced = this.bytes;
    this.log.push('sync');
    return Promise.resolve();
  }

  truncate(length: number): Promise<void> {
    if (this.faults.truncate?.shift() === true) {
      return Promise.reject(new Error('truncate failed'));
    }
    this.bytes = this.bytes.slice(0, length);
    this.log.push(`truncate ${String(length)}`);
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.log.push('close');
    return Promise.resolve();
  }
}

/** Objects or lists inside one another, `depth` of them below the top. */
function nested(depth: number, kind: 'object' | 'list'): Record<string, unknown> {
  let value: unknown = 1;
  for (let level = 0; level < depth; level += 1) {
    value = kind === 'object' ? { a: value } : [value];
  }
  return { a: value };
}

async function started(file = new MemoryFile()): Promise<{ file: MemoryFile; journal: Journal }> {
  const journal = await Journal.create(file, { sessionId: 's1' });
  file.log = [];
  return { file, journal };
}

describe('a line of a journal', () => {
  it('is one JSON object ended by one line feed, with its check value as its last member', () => {
    const { bytes, sum } = encodeLine({ seq: 0, t: 'header', body: { format: 1 } }, '');
    const base = '{"seq":0,"t":"header","body":{"format":1}}';
    const expected = createHash('sha256').update(base, 'utf8').digest('hex').slice(0, 16);

    expect(sum).toBe(expected);
    expect(text(bytes)).toBe(`{"seq":0,"t":"header","body":{"format":1},"sum":"${expected}"}\n`);
  });

  it('is chained to the line before: the same line after another line has another check value', () => {
    const record: JournalRecord = { seq: 1, t: 'note', body: { key: 'a' } };
    const base = '{"seq":1,"t":"note","body":{"key":"a"}}';
    const after = createHash('sha256').update('0123456789abcdef', 'utf8').update(base, 'utf8');

    expect(encodeLine(record, '0123456789abcdef').sum).toBe(after.digest('hex').slice(0, 16));
    expect(encodeLine(record, '0123456789abcdef').sum).not.toBe(
      encodeLine(record, 'fedcba9876543210').sum,
    );
  });

  it('gives the check value of every line it read, in order', () => {
    const lines = [HEADER, START, END];
    let sum = '';
    const expected = lines.map(([t, body], seq) => {
      sum = encodeLine({ seq, t, body }, sum).sum;
      return sum;
    });

    const read = readJournal(fileOf(lines));

    expect(read.sums).toEqual(expected);
    expect(read.sums.at(-1)).toBe(read.state.sum);
    expect(readJournal(utf8('not a journal' + String.fromCharCode(10))).sums).toEqual([]);
  });

  it('has exactly these bytes and check values, computed apart from this code', () => {
    // Three lines in a chain. The second holds a letter with an accent, an
    // emoji, a line feed, a line separator, quotes and a backslash.
    const lines: [JournalKind, Record<string, unknown>][] = [
      ['header', { format: 1 }],
      ['turn-start', { turn: 0, user: 'na\u00efve \u{1F600}\nline \u2028 "q" \\' }],
      ['note', {}],
    ];
    const vectors = [
      [
        '6640c495e5500823',
        '7b22736571223a302c2274223a22686561646572222c22626f6479223a7b22666f726d6174223a317d2c2273756d223a2236363430633439356535353030383233227d0a',
      ],
      [
        'd97b9d25cb6c49c4',
        '7b22736571223a312c2274223a227475726e2d7374617274222c22626f6479223a7b227475726e223a302c2275736572223a226e61c3af766520f09f98805c6e6c696e6520e280a8205c22715c22205c5c227d2c2273756d223a2264393762396432356362366334396334227d0a',
      ],
      [
        '791a22dd24359f17',
        '7b22736571223a322c2274223a226e6f7465222c22626f6479223a7b7d2c2273756d223a2237393161323264643234333539663137227d0a',
      ],
    ];
    let sum = '';
    lines.forEach(([t, body], seq) => {
      const line = encodeLine({ seq, t, body }, sum);
      expect(line.sum).toBe(vectors[seq]?.[0]);
      expect(Buffer.from(line.bytes).toString('hex')).toBe(vectors[seq]?.[1]);
      sum = line.sum;
    });
    // And the bytes are read back as the same three records.
    const bytes = Uint8Array.from(Buffer.from(vectors.map((vector) => vector[1]).join(''), 'hex'));
    expect(readJournal(bytes)).toMatchObject({ end: 'clean', state: { next: 3, turns: 1 } });
    expect(readJournal(bytes).records.map((record) => record.body)).toEqual(
      lines.map((line) => line[1]),
    );
  });

  it('is written in UTF-8 without a byte order mark, and keeps unusual characters exactly', () => {
    const body = { user: 'naïve   😀 "quoted" \\ back\nline', empty: '' };
    const bytes = fileOf([HEADER, ['turn-start', { turn: 0, ...body }]]);

    expect(bytes[0]).toBe(0x7b);
    expect(readJournal(bytes).records[1]?.body).toEqual({ turn: 0, ...body });
  });
});

describe('reading a journal', () => {
  it('reads every line of a file that ends cleanly', () => {
    const bytes = fileOf([HEADER, START, END]);
    const reading = readJournal(bytes);

    expect(reading.end).toBe('clean');
    expect(reading.validBytes).toBe(bytes.length);
    expect(reading.records.map((record) => record.t)).toEqual(['header', 'turn-start', 'turn-end']);
    expect(reading.state).toMatchObject({ next: 3, openTurn: undefined, final: false });
  });

  it.each([
    ['an empty file', new Uint8Array()],
    ['a header that was not finished', fileOf([HEADER]).subarray(0, 20)],
    ['bytes that are not a journal and have no line feed', utf8('hello')],
  ])('finds no session in %s', (_name, bytes) => {
    expect(readJournal(bytes)).toMatchObject({ end: 'empty', records: [], validBytes: 0 });
  });

  it('knows a half-written end from damage: bytes after the valid part without a line feed', () => {
    const good = fileOf([HEADER, START]);
    const next = fileOf([HEADER, START, END]).subarray(good.length);
    for (const tail of [
      next.subarray(0, 1),
      next.subarray(0, next.length - 1),
      new Uint8Array(64),
    ]) {
      const reading = readJournal(Uint8Array.from([...good, ...tail]));

      expect(reading.end).toBe('partial');
      expect(reading.validBytes).toBe(good.length);
      expect(reading.records).toHaveLength(2);
    }
  });

  const good = fileOf([HEADER, START, END]);
  const lines = text(good).split('\n').slice(0, 3);
  const joined = (parts: string[]) => utf8(parts.map((part) => `${part}\n`).join(''));

  it.each<[string, Uint8Array, number]>([
    ['a missing line', joined([lines[0] ?? '', lines[2] ?? '']), 1],
    ['a doubled line', joined([lines[0] ?? '', lines[1] ?? '', lines[1] ?? '']), 2],
    ['lines out of order', joined([lines[0] ?? '', lines[2] ?? '', lines[1] ?? '']), 1],
    ['a line with one character changed', utf8(text(good).replace('"hi"', '"ho"')), 1],
    ['a line whose check value was changed', utf8(text(good).replace('"sum":"', '"sum":"0')), 0],
    ['a whole line of other text at the end', Uint8Array.from([...good, ...utf8('junk\n')]), 3],
    ['a whole line of zeros at the end', Uint8Array.from([...good, 0, 0, 0, 0x0a]), 3],
    ['a line that is not UTF-8', Uint8Array.from([...good, 0xff, 0xfe, 0x0a]), 3],
    ['an empty line', Uint8Array.from([...good, 0x0a]), 3],
  ])('stops at %s, and takes nothing after it', (_name, bytes, valid) => {
    const reading = readJournal(bytes);

    expect(reading.end).toBe('damaged');
    expect(reading.records).toHaveLength(valid);
    expect(reading.reason).toEqual(expect.any(String));
  });

  it('cut at any byte, is its whole lines and a half-written end, and never damage', () => {
    // Text with characters of two, three and four bytes, so that a cut can
    // fall inside a character, inside the header, and at the end of a line.
    const whole = fileOf([
      ['header', { format: 1, sessionId: 'séance' }],
      ['turn-start', { turn: 0, user: 'naïve \u2028 😀' }],
      ['turn-end', { turn: 0, text: '日本語' }],
    ]);
    const ends: number[] = [];
    whole.forEach((byte, index) => {
      if (byte === 0x0a) {
        ends.push(index + 1);
      }
    });
    for (let length = 0; length <= whole.length; length += 1) {
      const reading = readJournal(whole.subarray(0, length));
      const lines = ends.filter((end) => end <= length).length;
      const atEnd = length === 0 || ends.includes(length);

      expect(reading.records).toHaveLength(lines);
      expect(reading.validBytes).toBe(lines === 0 ? 0 : (ends[lines - 1] ?? 0));
      expect(reading.end).toBe(lines === 0 ? 'empty' : atEnd ? 'clean' : 'partial');
    }
  });

  it('does not take a whole wrong line and the half-written one after it for one half-written end', () => {
    const good = fileOf([HEADER, START]);
    const bytes = Uint8Array.from([...good, ...utf8('junk\n{"seq":3,"t":"no')]);

    expect(readJournal(bytes)).toMatchObject({ end: 'damaged', validBytes: good.length });
  });

  it('does not take a good line that follows a bad one', () => {
    const start = text(fileOf([HEADER, START])).split('\n')[1] ?? '';
    const bytes = utf8(`${lines[0] ?? ''}\njunk\n${start}\n`);

    expect(readJournal(bytes)).toMatchObject({
      end: 'damaged',
      validBytes: (lines[0] ?? '').length + 1,
    });
    expect(readJournal(bytes).records).toHaveLength(1);
  });

  it.each<[string, [JournalKind, Record<string, unknown>][]]>([
    ['a first line that is not a header', [START]],
    ['a second header', [HEADER, HEADER]],
    ['a header without a format', [['header', { sessionId: 's1' }]]],
    ['a turn that ends without having started', [HEADER, END]],
    ['an end without a number when no turn is open', [HEADER, ['turn-end', { kept: true }]]],
    ['a turn that ends twice', [HEADER, START, END, END]],
    ['a turn that starts while another is open', [HEADER, START, ['turn-start', { turn: 1 }]]],
    ['an end for another turn than the open one', [HEADER, START, ['turn-end', { turn: 9 }]]],
    ['a turn without its number', [HEADER, ['turn-start', { user: 'hi' }]]],
    ['a first turn that is not numbered zero', [HEADER, ['turn-start', { turn: 1 }]]],
    ['a second turn with the number of the first', [HEADER, START, END, START]],
    ['a turn whose number is text', [HEADER, ['turn-start', { turn: '0' }]]],
    ['a cut that does not say how many bytes', [HEADER, ['cut', {}]]],
    ['a line after the one that said saving stopped', [HEADER, ['stopped', {}], ['note', {}]]],
    ['a line after the one that sealed the file', [HEADER, ['sealed', {}], ['note', {}]]],
    ['a line of a kind that is none', [HEADER, ['later-kind' as JournalKind, {}]]],
  ])('refuses %s, though every line is well written and chained', (_name, written) => {
    const reading = readJournal(fileOf(written));

    expect(reading.end).toBe('damaged');
    expect(reading.records).toHaveLength(written.length - 1);
  });

  it('refuses a line with the wrong number, though it is chained to the line before', () => {
    // Line 0, then a line that calls itself 2. Its check value fits, so only
    // the numbering can tell that a line is missing.
    const header = encodeLine({ seq: 0, t: 'header', body: { format: 1 } }, '');
    const skipped = encodeLine({ seq: 2, t: 'note', body: {} }, header.sum);
    const again = encodeLine({ seq: 0, t: 'note', body: {} }, header.sum);

    for (const second of [skipped, again]) {
      const reading = readJournal(Uint8Array.from([...header.bytes, ...second.bytes]));
      expect(reading).toMatchObject({ end: 'damaged', validBytes: header.bytes.length });
      expect(reading.reason).toMatch(/numbered/);
    }
  });

  it('refuses bytes that are not UTF-8, also when they would read as a known character', () => {
    // A line that holds the replacement character, which is what bytes that
    // are not UTF-8 turn into when they are read leniently. Its three bytes
    // are swapped for one byte that is not UTF-8: read leniently, the line
    // would be the same text with the same check value.
    const header = encodeLine({ seq: 0, t: 'header', body: { format: 1 } }, '');
    const line = encodeLine({ seq: 1, t: 'note', body: { x: '�' } }, header.sum);
    const at = Buffer.from(line.bytes).indexOf(Buffer.from([0xef, 0xbf, 0xbd]));
    const swapped = Uint8Array.from([
      ...line.bytes.subarray(0, at),
      0xff,
      ...line.bytes.subarray(at + 3),
    ]);

    expect(at).toBeGreaterThan(0);
    expect(readJournal(Uint8Array.from([...header.bytes, ...line.bytes])).end).toBe('clean');
    expect(readJournal(Uint8Array.from([...header.bytes, ...swapped]))).toMatchObject({
      end: 'damaged',
      reason: 'a line is not UTF-8',
    });
  });

  it('refuses a line of a kind it does not know', () => {
    const header = text(fileOf([HEADER]));
    const sum = /"sum":"([0-9a-f]{16})"/.exec(header)?.[1] ?? '';
    const base = '{"seq":1,"t":"something-new","body":{}}';
    const next = createHash('sha256').update(sum, 'utf8').update(base, 'utf8').digest('hex');
    const bytes = utf8(`${header}${base.slice(0, -1)},"sum":"${next.slice(0, 16)}"}\n`);

    expect(readJournal(bytes)).toMatchObject({
      end: 'damaged',
      reason: 'a line is of an unknown kind',
    });
  });

  it('refuses a line that is good JSON but not written as this code writes it', () => {
    const header = text(fileOf([HEADER]));
    const sum = /"sum":"([0-9a-f]{16})"/.exec(header)?.[1] ?? '';
    // The members are in another order, and the check value fits these bytes.
    const base = '{"t":"note","seq":1,"body":{}}';
    const next = createHash('sha256').update(sum, 'utf8').update(base, 'utf8').digest('hex');
    const bytes = utf8(`${header}${base.slice(0, -1)},"sum":"${next.slice(0, 16)}"}\n`);

    expect(readJournal(bytes).end).toBe('damaged');
  });

  it('leaves a file of a newer format alone, and says so', () => {
    const reading = readJournal(fileOf([['header', { format: 2 }], START]));

    expect(reading).toMatchObject({ end: 'newer', records: [], validBytes: 0 });
  });

  it('accepts a line of the largest size and refuses a longer one', () => {
    const header = fileOf([HEADER]);
    const fitted = (extra: number): Uint8Array => {
      const empty = fileOf([HEADER, ['note', { pad: '' }]]).length - header.length;
      return fileOf([HEADER, ['note', { pad: 'x'.repeat(MAX_LINE_BYTES - empty + extra) }]]);
    };

    expect(readJournal(fitted(0)).end).toBe('clean');
    expect(readJournal(fitted(1))).toMatchObject({ end: 'damaged', validBytes: header.length });
  });
});

describe('the order of lines', () => {
  it('lets a turn start and end, and the next one start', () => {
    let state = EMPTY_STATE;
    const steps: [JournalKind, Record<string, unknown>][] = [
      HEADER,
      START,
      ['note', { key: 'a', value: 'b' }],
      END,
      ['turn-start', { turn: 1 }],
      ['text-only', { through: 0 }],
      ['turn-end', { turn: 1 }],
      ['stopped', { why: 'the setting' }],
    ];
    steps.forEach(([t, body], seq) => {
      const after = advance(state, { seq, t, body });
      expect(after).not.toEqual(expect.any(String));
      state = after as typeof state;
    });

    expect(state).toMatchObject({ next: 8, openTurn: undefined, final: true });
  });
});

describe('starting a journal', () => {
  it('writes the header with the format, and forces it to disk before it is done', async () => {
    const file = new MemoryFile();
    await Journal.create(file, { sessionId: 's1' });

    expect(readJournal(file.bytes).records).toEqual([
      { seq: 0, t: 'header', body: { sessionId: 's1', format: 1 } },
    ]);
    expect(file.log.at(-1)).toBe('sync');
    expect(file.synced).toEqual(file.bytes);
  });

  it('is refused in a file that already holds something, and leaves that file alone', async () => {
    const file = new MemoryFile(utf8('something'));

    await expect(Journal.create(file, {})).rejects.toBeInstanceOf(JournalRefusal);
    expect(text(file.bytes)).toBe('something');
  });
});

describe('adding a line', () => {
  it('writes all its bytes, forces them to disk, and only then is done', async () => {
    const { file, journal } = await started();
    const record = await journal.append('turn-start', { turn: 0, user: 'hi' });

    expect(record).toEqual({ seq: 1, t: 'turn-start', body: { turn: 0, user: 'hi' } });
    expect(file.log.at(-1)).toBe('sync');
    expect(file.log.filter((entry) => entry === 'sync')).toHaveLength(1);
    expect(file.log.indexOf('sync')).toBe(file.log.length - 1);
    expect(readJournal(file.synced).records).toHaveLength(2);
  });

  it('is not done while the force to disk has not returned', async () => {
    const { file, journal } = await started();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sync = file.sync.bind(file);
    file.sync = async () => {
      await held;
      return sync();
    };
    let done = false;
    let laterDone = false;
    const adding = journal.append('turn-start', { turn: 0 }).then(() => {
      done = true;
    });
    const later = journal.append('note', { key: 'a' }).then(() => {
      laterDone = true;
    });
    // Everything that can run without the force to disk has run by now.
    for (let turn = 0; turn < 5; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    expect(done).toBe(false);
    // The line behind it has not even been written.
    expect(laterDone).toBe(false);
    expect(file.log.filter((entry) => entry.startsWith('write'))).toHaveLength(1);
    release();
    await adding;
    await later;
    expect(done).toBe(true);
    expect(readJournal(file.bytes).records).toHaveLength(3);
  });

  it('writes every byte, however few the file takes at a time', async () => {
    const { file, journal } = await started();
    file.chunk = 3;
    await journal.append('turn-start', { turn: 0, user: 'a longer message' });

    expect(readJournal(file.bytes)).toMatchObject({ end: 'clean' });
    expect(readJournal(file.bytes).records).toHaveLength(2);
    expect(file.log.filter((entry) => entry.startsWith('write')).length).toBeGreaterThan(5);
  });

  it('adds lines in the order of the calls, one at a time, also when they are not awaited', async () => {
    const { file, journal } = await started();
    const added = await Promise.all([
      journal.append('turn-start', { turn: 0 }),
      journal.append('note', { key: 'a' }),
      journal.append('turn-end', { turn: 0 }),
    ]);

    expect(added.map((record) => record.seq)).toEqual([1, 2, 3]);
    expect(readJournal(file.bytes).records.map((record) => record.t)).toEqual([
      'header',
      'turn-start',
      'note',
      'turn-end',
    ]);
    // Never two writes without a force to disk between them.
    expect(file.log.join(' ')).toMatch(/^(write \d+ sync ?){3}$/);
  });

  it.each<[string, JournalKind, Record<string, unknown>]>([
    ['an end without a start', 'turn-end', { turn: 0 }],
    ['a second header', 'header', { format: 1 }],
    ['a turn without its number', 'turn-start', {}],
    ['a turn with a number that is not the next', 'turn-start', { turn: 5 }],
    ['a line that is too long', 'note', { pad: 'x'.repeat(MAX_LINE_BYTES) }],
    ['a value JSON does not keep', 'note', { when: new Date(0) }],
    ['a number JSON does not keep', 'note', { n: Number.NaN }],
  ])('refuses %s before anything is written, and goes on working', async (_name, t, body) => {
    const { file, journal } = await started();
    const before = file.bytes;

    await expect(journal.append(t, body)).rejects.toBeInstanceOf(JournalRefusal);
    expect(file.bytes).toEqual(before);
    expect(file.log).toEqual([]);
    await expect(journal.append('note', { key: 'a' })).resolves.toMatchObject({ seq: 1 });
  });

  it('refuses every line after the one that said saving stopped', async () => {
    const { journal } = await started();
    await journal.append('stopped', { why: 'the setting' });

    await expect(journal.append('note', {})).rejects.toBeInstanceOf(JournalStopped);
    expect(journal.stopped).toBe('its last line allows nothing after it');
  });
});

describe('a write or a force to disk that fails', () => {
  /** After the fault: the journal on the "disk" is whole, and the line is there once. */
  async function expectSettled(file: MemoryFile, journal: Journal, lines: number): Promise<void> {
    const reading = readJournal(file.bytes);
    expect(reading.end).toBe('clean');
    expect(reading.records).toHaveLength(lines);
    expect(file.synced).toEqual(file.bytes);
    // And the journal goes on from there.
    await expect(journal.append('note', { after: true })).resolves.toMatchObject({ seq: lines });
    expect(readJournal(file.bytes)).toMatchObject({ end: 'clean' });
  }

  it('is settled by writing the line once more when nothing of it was written', async () => {
    const { file, journal } = await started();
    file.faults.write = [{ take: 0, thenFail: true }];

    await expect(journal.append('turn-start', { turn: 0 })).resolves.toMatchObject({ seq: 1 });
    await expectSettled(file, journal, 2);
  });

  it('is settled by cutting back and writing the line once more when part of it was written', async () => {
    const { file, journal } = await started();
    const before = file.bytes.length;
    file.faults.write = [{ take: 7, thenFail: true }];

    await expect(journal.append('turn-start', { turn: 0 })).resolves.toMatchObject({ seq: 1 });
    expect(file.log).toContain(`truncate ${String(before)}`);
    // The cut is forced to disk before the line is written again.
    expect(file.log.indexOf('sync')).toBe(file.log.indexOf(`truncate ${String(before)}`) + 1);
    await expectSettled(file, journal, 2);
  });

  it('is settled when a write takes no bytes once, and ends all writing when it takes none again', async () => {
    const { file, journal } = await started();
    const write = file.write.bind(file);
    let refusals = 1;
    file.write = (bytes, position) => {
      if (refusals > 0) {
        refusals -= 1;
        return Promise.resolve(0);
      }
      return write(bytes, position);
    };
    await expect(journal.append('turn-start', { turn: 0 })).resolves.toMatchObject({ seq: 1 });
    expect(readJournal(file.bytes)).toMatchObject({ end: 'clean', state: { next: 2 } });

    refusals = 2;
    await expect(journal.append('note', {})).rejects.toBeInstanceOf(JournalStopped);
    expect(readJournal(file.bytes)).toMatchObject({ end: 'clean', state: { next: 2 } });
  });

  it('writes the line again at the place where it belongs, after the cut', async () => {
    const { file, journal } = await started();
    const at = file.bytes.length;
    file.faults.write = [{ take: 5, thenFail: true }];
    const places: number[] = [];
    const write = file.write.bind(file);
    file.write = (bytes, position) => {
      places.push(position);
      return write(bytes, position);
    };
    await journal.append('turn-start', { turn: 0 });

    // Once from the start of the line, which failed; then again from the same place.
    expect(places).toEqual([at, at]);
  });

  it('is settled without writing again when the whole line was written and only the report failed', async () => {
    const { file, journal } = await started();
    file.faults.write = [{ take: Number.POSITIVE_INFINITY, thenFail: true }];

    await expect(journal.append('turn-start', { turn: 0 })).resolves.toMatchObject({ seq: 1 });
    expect(file.log.filter((entry) => entry.startsWith('write'))).toHaveLength(1);
    expect(file.log).not.toContain(expect.stringMatching(/^truncate/));
    await expectSettled(file, journal, 2);
  });

  it('ends all writing when the force to disk fails, and does not force again', async () => {
    const { file, journal } = await started();
    // Only the first force fails. A second one would succeed, and would prove
    // nothing: a system may have dropped the bytes it could not write.
    file.faults.sync = [true];

    await expect(journal.append('turn-start', { turn: 0 })).rejects.toThrow(
      'a line could not be forced to disk',
    );
    expect(file.log).toEqual([expect.stringMatching(/^write/), 'sync failed']);
    expect(journal.state).toMatchObject({ next: 1, openTurn: undefined });
    await expect(journal.append('note', {})).rejects.toBeInstanceOf(JournalStopped);
    expect(file.log).toEqual([expect.stringMatching(/^write/), 'sync failed']);
  });

  it('forces to disk once after a failed write was settled, and ends all writing when that fails', async () => {
    const { file, journal } = await started();
    file.faults.write = [{ take: 3, thenFail: true }];
    // The force of the cut succeeds, the force of the line fails.
    file.faults.sync = [false, true];

    await expect(journal.append('turn-start', { turn: 0 })).rejects.toThrow(
      'a line could not be forced to disk',
    );
    expect(file.log.filter((entry) => entry.startsWith('sync'))).toEqual(['sync', 'sync failed']);
    expect(journal.state.next).toBe(1);
  });

  it.each<[string, (file: MemoryFile) => void]>([
    ['the force to disk fails', (file) => (file.faults.sync = [true])],
    [
      'the write fails again after the cut',
      (file) =>
        (file.faults.write = [
          { take: 3, thenFail: true },
          { take: 2, thenFail: true },
        ]),
    ],
    [
      'the cut fails',
      (file) => (
        (file.faults.write = [{ take: 3, thenFail: true }]),
        (file.faults.truncate = [true])
      ),
    ],
    [
      'the force to disk of the cut fails',
      (file) => ((file.faults.write = [{ take: 3, thenFail: true }]), (file.faults.sync = [true])),
    ],
    [
      'the force to disk after the second write fails',
      (file) => (
        (file.faults.write = [{ take: 3, thenFail: true }]),
        (file.faults.sync = [false, true])
      ),
    ],
    [
      'the place cannot be read',
      (file) => ((file.faults.write = [{ take: 3, thenFail: true }]), (file.faults.read = [true])),
    ],
    [
      'the size cannot be read',
      (file) => ((file.faults.write = [{ take: 3, thenFail: true }]), (file.faults.size = [true])),
    ],
  ])('ends all writing when %s', async (_name, arrange) => {
    const { file, journal } = await started();
    arrange(file);

    await expect(journal.append('turn-start', { turn: 0 })).rejects.toBeInstanceOf(JournalStopped);
    expect(journal.stopped).toEqual(expect.any(String));
    // Nothing more is written, whatever is asked.
    const after = file.bytes;
    file.log = [];
    await expect(journal.append('note', {})).rejects.toBeInstanceOf(JournalStopped);
    expect(file.bytes).toEqual(after);
    expect(file.log).toEqual([]);
    // What is on the disk is still a journal: its valid part, and at most a
    // half-written end. It may hold the line that was never told as added,
    // when all its bytes were written and only the force to disk failed. A
    // file may hold more than was promised, and never less.
    const left = readJournal(file.bytes);
    expect(['clean', 'partial']).toContain(left.end);
    expect([1, 2]).toContain(left.records.length);
    expect(journal.state.next).toBe(1);
  });

  it('ends all writing when other bytes stand where the line belongs, and does not write over them', async () => {
    const { file, journal } = await started();
    const at = file.bytes.length;
    const write = file.write.bind(file);
    let first = true;
    // Something else wrote here, and then the write of this process fails,
    // once. Every later write would work, so only the comparison stops it.
    file.write = async (bytes, position) => {
      if (first) {
        first = false;
        await write(utf8('OTHER'), at);
        throw new Error('write failed');
      }
      return write(bytes, position);
    };

    await expect(journal.append('turn-start', { turn: 0 })).rejects.toBeInstanceOf(JournalStopped);
    expect(text(file.bytes.subarray(at))).toBe('OTHER');
    expect(file.log).not.toContain(`truncate ${String(at)}`);
  });

  it('ends all writing when the file is longer than this process left it', async () => {
    const { file, journal } = await started();
    const at = file.bytes.length;
    const write = file.write.bind(file);
    file.write = async (bytes, position) => {
      await write(bytes, position);
      await write(utf8('MORE'), at + bytes.length);
      throw new Error('write failed');
    };

    await expect(journal.append('turn-start', { turn: 0 })).rejects.toBeInstanceOf(JournalStopped);
    // Nothing was cut and nothing was written over what is there.
    expect(text(file.bytes.subarray(-4))).toBe('MORE');
    expect(file.log.filter((entry) => entry.startsWith('truncate'))).toEqual([]);
  });

  it('does not count a line as added when it could not be settled', async () => {
    const { file, journal } = await started();
    file.faults.sync = [true, true];
    await journal.append('turn-start', { turn: 0 }).catch(() => undefined);

    expect(journal.state).toMatchObject({ next: 1, openTurn: undefined });
  });
});

describe('opening a journal to go on writing', () => {
  it('goes on where the file ends, with the chain unbroken', async () => {
    const file = new MemoryFile(fileOf([HEADER, START]));
    const journal = await Journal.open(file);

    expect(file.log).toEqual([]);
    await journal.append('turn-end', { turn: 0, kept: true });
    expect(readJournal(file.bytes)).toMatchObject({ end: 'clean', state: { next: 3 } });
  });

  it('cuts a half-written end, forces the cut to disk, and records how many bytes it cut', async () => {
    const good = fileOf([HEADER, START]);
    const file = new MemoryFile(Uint8Array.from([...good, ...utf8('{"seq":2,"t":"turn-e')]));
    const journal = await Journal.open(file);

    expect(file.log.slice(0, 2)).toEqual([`truncate ${String(good.length)}`, 'sync']);
    const reading = readJournal(file.bytes);
    expect(reading.end).toBe('clean');
    expect(reading.records.at(-1)).toEqual({ seq: 2, t: 'cut', body: { bytes: 20 } });
    // The turn that was open is still open, and can be ended.
    await expect(journal.append('turn-end', { turn: 0 })).resolves.toMatchObject({ seq: 3 });
  });

  it.each<[string, Uint8Array, string]>([
    ['is damaged', Uint8Array.from([...fileOf([HEADER, START]), ...utf8('junk\n')]), 'damaged'],
    [
      'is damaged and then half-written',
      Uint8Array.from([...fileOf([HEADER, START]), ...utf8('junk\n{"seq":3')]),
      'damaged',
    ],
    ['is of a newer format', fileOf([['header', { format: 2 }]]), 'newer'],
    [
      'is of a newer format and half-written',
      Uint8Array.from([...fileOf([['header', { format: 2 }]]), ...utf8('{"seq":1')]),
      'newer',
    ],
    ['is empty', new Uint8Array(), 'empty'],
    ['holds only a half-written header', fileOf([HEADER]).subarray(0, 12), 'empty'],
  ])('refuses a file that %s, and leaves it exactly as it is', async (_name, bytes, end) => {
    const file = new MemoryFile(bytes);
    const failure = await Journal.open(file).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(JournalUnusable);
    expect((failure as JournalUnusable).reading.end).toBe(end);
    expect(file.bytes).toEqual(bytes);
    expect(file.log).toEqual([]);
  });

  it('opens a file cut at any byte after its header, and can go on from there', async () => {
    const whole = fileOf([
      ['header', { format: 1, sessionId: 'séance' }],
      ['turn-start', { turn: 0, user: 'naïve 😀' }],
      ['turn-end', { turn: 0, text: '日本語' }],
    ]);
    const header = whole.indexOf(0x0a) + 1;
    for (let length = header; length <= whole.length; length += 1) {
      const file = new MemoryFile(whole.slice(0, length));
      const journal = await Journal.open(file);
      await journal.append('note', { after: length });
      const reading = readJournal(file.bytes);

      expect(reading.end).toBe('clean');
      expect(reading.records.at(-1)).toMatchObject({ t: 'note', body: { after: length } });
      expect(file.synced).toEqual(file.bytes);
    }
  });

  it('gives what could be read of a damaged file, for showing', async () => {
    const file = new MemoryFile(Uint8Array.from([...fileOf([HEADER, START]), ...utf8('junk\n')]));
    const failure = (await Journal.open(file).catch((error: unknown) => error)) as JournalUnusable;

    expect(failure.reading.records.map((record) => record.t)).toEqual(['header', 'turn-start']);
  });

  it.each<[string, (file: MemoryFile) => void]>([
    ['the cut fails', (file) => (file.faults.truncate = [true])],
    ['the force to disk of the cut fails', (file) => (file.faults.sync = [true])],
  ])('does not go on when %s', async (_name, arrange) => {
    const file = new MemoryFile(Uint8Array.from([...fileOf([HEADER]), ...utf8('{"seq":1')]));
    arrange(file);

    await expect(Journal.open(file)).rejects.toBeInstanceOf(JournalStopped);
    expect(file.log.filter((entry) => entry.startsWith('write'))).toEqual([]);
  });

  it('stays closed to writing when the file says saving stopped', async () => {
    const file = new MemoryFile(fileOf([HEADER, ['stopped', { why: 'the setting' }]]));
    const journal = await Journal.open(file);

    await expect(journal.append('note', {})).rejects.toBeInstanceOf(JournalStopped);
    expect(file.log).toEqual([]);
  });
});

describe('a journal that was sealed', () => {
  it('takes no line after the seal, and the file stays as it is', async () => {
    const { file, journal } = await started();
    await journal.append('turn-start', { turn: 0 });
    await journal.append('sealed', {});
    const sealed = file.bytes;

    await expect(journal.append('note', {})).rejects.toBeInstanceOf(JournalStopped);
    await expect(journal.append('turn-end', { turn: 0 })).rejects.toBeInstanceOf(JournalStopped);
    expect(journal.stopped).toBe('its last line allows nothing after it');
    expect(journal.state).toMatchObject({ final: true, openTurn: 0 });
    expect(file.bytes).toEqual(sealed);
    expect(readJournal(file.bytes).end).toBe('clean');
  });

  it('opens without a change and takes no line', async () => {
    const file = new MemoryFile(fileOf([HEADER, START, END, ['sealed', {}]]));
    const before = file.bytes;

    const journal = await Journal.open(file);

    expect(journal.stopped).toBe('its last line allows nothing after it');
    await expect(journal.append('note', {})).rejects.toBeInstanceOf(JournalStopped);
    expect(file.bytes).toEqual(before);
    expect(file.log).toEqual([]);
  });

  it('is not cut when half a line follows the seal, and no cut is recorded', async () => {
    const whole = fileOf([HEADER, ['sealed', {}]]);
    const file = new MemoryFile(utf8(`${text(whole)}{"seq":2,"t":"no`));
    const before = file.bytes;

    const journal = await Journal.open(file);

    expect(file.bytes).toEqual(before);
    expect(file.log).toEqual([]);
    await expect(journal.append('note', {})).rejects.toBeInstanceOf(JournalStopped);
    expect(readJournal(file.bytes).end).toBe('partial');
  });
});

describe('closing a journal', () => {
  it('waits for the lines being added', async () => {
    const { file, journal } = await started();
    void journal.append('turn-start', { turn: 0 });
    await journal.close();

    expect(file.log.at(-1)).toBe('close');
    expect(readJournal(file.bytes).records).toHaveLength(2);
  });
});

describe('a journal under random faults', () => {
  /** A small generator of numbers, so that a failing run can be repeated. */
  function random(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state * 1664525 + 1013904223) % 4294967296;
      return state / 4294967296;
    };
  }

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])(
    'is a whole journal after every step, and never holds a line twice (run %i)',
    async (seed) => {
      const next = random(seed);
      const file = new MemoryFile();
      const journal = await Journal.create(file, { sessionId: 's1' });
      let open = false;
      let turn = 0;
      for (let step = 0; step < 60 && journal.stopped === undefined; step += 1) {
        file.chunk = next() < 0.3 ? 1 + Math.floor(next() * 9) : Number.POSITIVE_INFINITY;
        if (next() < 0.35) {
          file.faults.write = [{ take: Math.floor(next() * 40), thenFail: true }];
        }
        if (next() < 0.25) {
          file.faults.sync = next() < 0.3 ? [true, true] : [true];
        }
        const kind: JournalKind = open ? (next() < 0.6 ? 'turn-end' : 'note') : 'turn-start';
        if (kind === 'turn-start') {
          turn += 1;
        }
        const added = await journal
          .append(kind, { turn: turn - 1, pad: 'x'.repeat(Math.floor(next() * 50)) })
          .then(
            () => true,
            () => false,
          );
        if (added && kind !== 'note') {
          open = kind === 'turn-start';
        }
        file.faults = {};
        const reading = readJournal(file.bytes);
        // Whole, or whole with a half-written end when the journal has stopped.
        expect(reading.end === 'clean' || (reading.end === 'partial' && !added)).toBe(true);
        expect(reading.records.map((record) => record.seq)).toEqual(
          reading.records.map((_record, index) => index),
        );
        // Every line that was told as added is in the valid part. The file may
        // hold one line more, whose force to disk failed: more than was
        // promised, never less.
        expect(reading.state.next - journal.state.next).toBeGreaterThanOrEqual(0);
        expect(reading.state.next - journal.state.next).toBeLessThanOrEqual(1);
        if (added) {
          expect(readJournal(file.synced).state.next).toBe(journal.state.next);
        }
      }
      // A journal that was reopened by its creator goes on, whatever happened before.
      const reopened = await Journal.open(new MemoryFile(file.bytes));
      expect(reopened.state.next).toBeGreaterThanOrEqual(journal.state.next);
      await expect(reopened.append('note', {})).resolves.toMatchObject({
        seq: reopened.state.next,
      });
    },
  );
});

describe('a journal file on the disk', () => {
  const folders: string[] = [];
  afterEach(async () => {
    for (const folder of folders.splice(0)) {
      await rm(folder, { recursive: true, force: true });
    }
  });
  async function folder(): Promise<string> {
    const made = await mkdtemp(join(tmpdir(), 'icode-journal-'));
    folders.push(made);
    return made;
  }

  it('is written, closed, opened again by its creator and gone on with', async () => {
    const path = join(await folder(), 'journal.jsonl');
    const first = await Journal.create(await openJournalFile(path, 'create'), { sessionId: 's1' });
    await first.append('turn-start', { turn: 0, user: 'naïve 😀' });
    await first.close();

    const second = await Journal.open(await openJournalFile(path, 'reopen'));
    await second.append('turn-end', { turn: 0, kept: true });
    await second.close();

    const reading = readJournal(await readFile(path));
    expect(reading.end).toBe('clean');
    expect(reading.records.map((record) => record.t)).toEqual(['header', 'turn-start', 'turn-end']);
    expect(reading.records[1]?.body).toEqual({ turn: 0, user: 'naïve 😀' });
  });

  it('cannot be created where a file already is, and leaves that file alone', async () => {
    const path = join(await folder(), 'journal.jsonl');
    await writeFile(path, 'already here');

    await expect(openJournalFile(path, 'create')).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(path, 'utf8')).toBe('already here');
  });

  it('is not started again by reopening when it has been removed', async () => {
    const path = join(await folder(), 'journal.jsonl');

    await expect(openJournalFile(path, 'reopen')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('has its half-written end cut on the disk when its creator opens it again', async () => {
    const path = join(await folder(), 'journal.jsonl');
    const good = fileOf([HEADER, START]);
    await writeFile(path, Uint8Array.from([...good, ...utf8('{"seq":2,"t":')]));

    const journal = await Journal.open(await openJournalFile(path, 'reopen'));
    await journal.close();

    const reading = readJournal(await readFile(path));
    expect(reading.end).toBe('clean');
    expect(reading.records.at(-1)).toMatchObject({ t: 'cut', body: { bytes: 13 } });
  });
});

describe('a byte order mark', () => {
  const MARK = [0xef, 0xbb, 0xbf];

  it('is refused before the header and before any later line, though a reader could skip it unseen', () => {
    const header = fileOf([HEADER]);
    const second = fileOf([HEADER, START]).subarray(header.length);

    expect(readJournal(Uint8Array.from([...MARK, ...header]))).toMatchObject({
      end: 'damaged',
      validBytes: 0,
      reason: 'a line begins with a byte order mark',
    });
    expect(readJournal(Uint8Array.from([...header, ...MARK, ...second]))).toMatchObject({
      end: 'damaged',
      validBytes: header.length,
      reason: 'a line begins with a byte order mark',
    });
  });

  it('is refused inside a line too, where it is a character that no check value covered', () => {
    const header = fileOf([HEADER]);
    const second = fileOf([HEADER, START]).subarray(header.length);
    const inside = Uint8Array.from([...second.subarray(0, 1), ...MARK, ...second.subarray(1)]);

    expect(readJournal(Uint8Array.from([...header, ...inside])).end).toBe('damaged');
  });

  it('leaves a file that begins with one exactly as it is', async () => {
    const bytes = Uint8Array.from([...MARK, ...fileOf([HEADER, START])]);
    const file = new MemoryFile(bytes);

    await expect(Journal.open(file)).rejects.toBeInstanceOf(JournalUnusable);
    expect(file.bytes).toEqual(bytes);
    expect(file.log).toEqual([]);
  });
});

describe('what is written is what was checked', () => {
  it('refuses a member that is computed when it is read, which could answer the check one way and the writer another', async () => {
    const { file, journal } = await started();
    let reads = 0;
    const body = {
      get turn() {
        reads += 1;
        return reads === 1 ? 0 : 1;
      },
    };
    const before = file.bytes;

    await expect(journal.append('turn-start', body)).rejects.toBeInstanceOf(JournalRefusal);
    expect(reads).toBe(0);
    expect(file.bytes).toEqual(before);
    expect(readJournal(file.bytes).end).toBe('clean');
  });

  it.each<[string, () => Record<string, unknown>]>([
    ['a list with a gap', () => ({ list: Object.assign([], { 0: 1, 2: 3 }) })],
    ['a list of only a gap', () => ({ list: Array.from({ length: 1 }) })],
    ['a list made with a length and nothing in it', () => ({ list: new Array<number>(1) })],
    ['an undefined in a list', () => ({ list: [1, undefined] })],
    ['an object that writes itself to JSON in its own way', () => ({ a: { toJSON: () => 'x' } })],
    ['an object of a class', () => ({ a: new URL('https://example.com') })],
    ['a map', () => ({ a: new Map() })],
    ['a function', () => ({ a: () => 1 })],
    ['a symbol', () => ({ a: Symbol('s') })],
    ['a nested number that is not a number', () => ({ a: { b: Number.NaN } })],
    ['an infinite number', () => ({ a: Number.POSITIVE_INFINITY })],
    ['a big integer', () => ({ a: 10n })],
    [
      'a nested computed member',
      () => ({ a: Object.defineProperty({}, 'b', { get: () => 1, enumerable: true }) }),
    ],
    [
      'a list that writes itself to JSON in its own way',
      () => ({ list: Object.assign([1], { toJSON: () => 'x' }) }),
    ],
    ['a list with a member beside its items', () => ({ list: Object.assign([1], { more: 2 }) })],
    [
      'a list with a member named by a symbol',
      () => ({ list: Object.assign([1], { [Symbol('s')]: 2 }) }),
    ],
    [
      'a list with a member that is not enumerable',
      () => ({ list: Object.defineProperty([1], 'more', { value: 2, enumerable: false }) }),
    ],
    [
      'what a search with a regular expression found, which holds more than its items',
      () => ({ found: /b/.exec('abc') }),
    ],
    [
      'a list with a gap and a member beside its items',
      () => ({ list: Object.assign(new Array<number>(1), { more: 2 }) }),
    ],
    [
      'a list whose length was raised',
      () => {
        const list = [1];
        list.length = 2;
        return { list };
      },
    ],
    ['a list of numbers kept as bytes', () => ({ list: new Uint8Array([1]) })],
    ['a text of a class', () => ({ a: new String('x') })],
    [
      'an object that holds itself',
      () => {
        const a: Record<string, unknown> = {};
        a.a = a;
        return a;
      },
    ],
    [
      'a list that holds itself',
      () => {
        const list: unknown[] = [];
        list.push(list);
        return { list };
      },
    ],
    ['objects nested one deeper than may be', () => nested(MAX_NESTING + 1, 'object')],
    ['lists nested one deeper than may be', () => nested(MAX_NESTING + 1, 'list')],
    ['objects nested far too deep to walk', () => nested(100_000, 'object')],
    ['a list of a class', () => ({ list: new (class extends Array<number> {})(1, 2) })],
  ])('refuses %s before anything is written', async (_name, make) => {
    const { file, journal } = await started();
    const before = file.bytes;

    await expect(journal.append('note', make())).rejects.toBeInstanceOf(JournalRefusal);
    expect(file.bytes).toEqual(before);
    expect(file.log).toEqual([]);
  });

  it.each<[string, (item: PropertyDescriptor) => Record<string, unknown>]>([
    ['at the top of a list', (item) => ({ list: Object.defineProperty([], 0, item) })],
    ['after other items', (item) => ({ list: Object.defineProperty([1, 2], 2, item) })],
    ['in a list inside a list', (item) => ({ list: [[Object.defineProperty([], 0, item)]] })],
  ])('refuses an item that is computed %s, and never reads it', async (_where, make) => {
    const { file, journal } = await started();
    let reads = 0;
    const sibling = { text: 'as given' };
    const body = {
      ...make({
        get: () => {
          reads += 1;
          sibling.text = 'changed by reading';
          void journal.close();
          return 1;
        },
        enumerable: true,
        configurable: true,
      }),
      sibling,
    };
    const before = file.bytes;

    await expect(journal.append('note', body)).rejects.toBeInstanceOf(JournalRefusal);
    expect(reads).toBe(0);
    expect(sibling.text).toBe('as given');
    expect(file.bytes).toEqual(before);
    expect(file.log).toEqual([]);
    // The journal is still open: nothing closed it.
    await expect(journal.append('note', { a: 1 })).resolves.toMatchObject({ seq: 1 });
  });

  it.each<[string, string]>([
    ['at the top', '{"__proto__":{"a":1},"b":2}'],
    ['inside an object', '{"deep":{"__proto__":{"a":1},"b":2}}'],
    ['inside a list', '{"list":[{"__proto__":[1,{"__proto__":null}]}]}'],
    ['holding text', '{"__proto__":"text"}'],
  ])('keeps a member named __proto__ %s as the data it is', async (_where, json) => {
    const { file, journal } = await started();
    const record = await journal.append('note', JSON.parse(json) as Record<string, unknown>);

    expect(JSON.stringify(record.body)).toBe(json);
    expect(Object.getPrototypeOf(record.body)).toBe(Object.prototype);
    // What a reader gives is the same, and cannot be changed either.
    const reread = readJournal(file.bytes).records.at(-1)?.body ?? {};
    expect(Object.getPrototypeOf(reread)).toBe(Object.prototype);
    expect(Object.isFrozen(reread)).toBe(true);
    const read = readJournal(file.bytes);
    expect(read.end).toBe('clean');
    expect(JSON.stringify(read.records.at(-1)?.body)).toBe(json);
    expect(text(file.bytes)).toContain(`"body":${json},"sum"`);
  });

  it.each<[string, () => unknown]>([
    ['a list', () => [1, 2]],
    ['an empty list', () => []],
    ['text', () => 'x'],
    ['a number', () => 1],
    ['nothing', () => null],
    ['a date', () => new Date(0)],
  ])('refuses a line whose content is %s, which no reader would take', async (_name, make) => {
    const { file, journal } = await started();
    const before = file.bytes;
    const body = make() as Record<string, unknown>;

    await expect(journal.append('note', body)).rejects.toThrow('not an object JSON keeps');
    expect(file.bytes).toEqual(before);
    expect(file.log).toEqual([]);

    const empty = new MemoryFile();
    await expect(Journal.create(empty, body)).rejects.toBeInstanceOf(JournalRefusal);
    expect(empty.bytes).toHaveLength(0);
    expect(empty.log).toEqual([]);
  });

  it('starts a journal without reading a computed member of what it is given', async () => {
    const file = new MemoryFile();
    let reads = 0;
    const body = {
      get sessionId() {
        reads += 1;
        return 's1';
      },
    };

    await expect(Journal.create(file, body)).rejects.toBeInstanceOf(JournalRefusal);
    expect(reads).toBe(0);
    expect(file.bytes).toHaveLength(0);
  });

  it.each(['object', 'list'] as const)(
    'takes %ss nested as deep as may be, and the reader takes them too',
    async (kind) => {
      const { file, journal } = await started();
      const body = nested(MAX_NESTING, kind);

      const record = await journal.append('note', body);

      const read = readJournal(file.bytes);
      expect(read.end).toBe('clean');
      expect(read.records.at(-1)).toEqual(record);
    },
  );

  it.each(['object', 'list'] as const)(
    'reads a line with %ss nested deeper than may be as damage, as the writer would refuse it',
    (kind) => {
      const read = readJournal(fileOf([HEADER, ['note', nested(MAX_NESTING + 1, kind)]]));

      expect(read.end).toBe('damaged');
      expect(read.reason).toBe('a line holds what a line may not hold');
      expect(read.records).toHaveLength(1);
    },
  );

  it('reads a line nested far too deep to walk as damage, without failing', () => {
    const deep = `${'{"a":'.repeat(200_000)}1${'}'.repeat(200_000)}`;
    const base = `{"seq":1,"t":"note","body":${deep}}`;
    const header = fileOf([HEADER]);
    const sum = createHash('sha256')
      .update(/"sum":"([0-9a-f]{16})"/.exec(text(header))?.[1] ?? '', 'utf8')
      .update(base, 'utf8')
      .digest('hex')
      .slice(0, 16);
    const bytes = utf8(`${text(header)}${base.slice(0, -1)},"sum":"${sum}"}\n`);

    const read = readJournal(bytes);

    expect(read.end).toBe('damaged');
    expect(read.records).toHaveLength(1);
  });

  describe('a proxy', () => {
    /** A proxy that counts every question asked of it, and closes the journal when asked. */
    function watched(target: object, journal: Journal): { proxy: object; asked: string[] } {
      const asked: string[] = [];
      const handler: ProxyHandler<object> = {};
      for (const trap of [
        'get',
        'has',
        'ownKeys',
        'getPrototypeOf',
        'getOwnPropertyDescriptor',
        'isExtensible',
      ] as const) {
        handler[trap] = (...given: unknown[]) => {
          asked.push(trap);
          void journal.close();
          return (Reflect[trap] as (...all: unknown[]) => never)(...given);
        };
      }
      return { proxy: new Proxy(target, handler), asked };
    }

    it.each<[string, (proxy: object) => unknown]>([
      ['as the content of a line', (proxy) => proxy],
      ['inside an object', (proxy) => ({ a: { b: proxy } })],
      ['inside a list', (proxy) => ({ list: [1, proxy] })],
    ])('is refused %s, and nothing is asked of it', async (_where, place) => {
      for (const target of [{ x: 1 }, [1]]) {
        const { file, journal } = await started();
        const before = file.bytes;
        const { proxy, asked } = watched(target, journal);

        const adding = journal.append('note', place(proxy) as Record<string, unknown>);
        await expect(adding).rejects.toBeInstanceOf(JournalRefusal);

        expect(asked).toEqual([]);
        expect(file.bytes).toEqual(before);
        expect(file.log).toEqual([]);
        // Nothing closed the journal: it still takes a line.
        await expect(journal.append('note', { a: 1 })).resolves.toMatchObject({ seq: 1 });
      }
    });

    it('is refused when it was revoked, as a refusal and not as a failure', async () => {
      const { file, journal } = await started();
      const made = Proxy.revocable({}, {});
      made.revoke();
      let adding: Promise<unknown> | undefined;

      expect(() => {
        adding = journal.append('note', { a: [made.proxy] });
      }).not.toThrow();
      await expect(adding).rejects.toBeInstanceOf(JournalRefusal);
      await expect(
        journal.append('note', made.proxy as Record<string, unknown>),
      ).rejects.toBeInstanceOf(JournalRefusal);
      expect(file.log).toEqual([]);
    });

    it('does not start a journal, and nothing is asked of it', async () => {
      const { journal } = await started();
      const { proxy, asked } = watched({ sessionId: 's1' }, journal);
      const empty = new MemoryFile();

      await expect(Journal.create(empty, proxy as Record<string, unknown>)).rejects.toBeInstanceOf(
        JournalRefusal,
      );
      expect(asked).toEqual([]);
      expect(empty.bytes).toHaveLength(0);
      expect(empty.log).toEqual([]);
    });
  });

  it('refuses a line that cannot be put into one text, as one that is too long', async () => {
    const { file, journal } = await started();
    const before = file.bytes;
    // What the engine does for a text longer than it can hold in one piece,
    // without building one here.
    const stringify = vi.spyOn(JSON, 'stringify').mockImplementationOnce(() => {
      throw new RangeError('Invalid string length');
    });

    const adding = journal.append('note', { a: 'long' });
    await expect(adding).rejects.toThrow('longer than a line may be');
    stringify.mockRestore();

    await expect(adding).rejects.toBeInstanceOf(JournalRefusal);
    expect(file.bytes).toEqual(before);
    await expect(journal.append('note', {})).resolves.toMatchObject({ seq: 1 });
  });

  it('keeps minus zero as zero, so that what is given back is what is read', async () => {
    const { file, journal } = await started();
    const record = await journal.append('note', { n: -0, list: [-0], deep: { n: -0 } });

    expect(Object.is(record.body.n, 0)).toBe(true);
    expect(Object.is((record.body.list as number[])[0], 0)).toBe(true);
    expect(Object.is((record.body.deep as { n: number }).n, 0)).toBe(true);
    expect(readJournal(file.bytes).records.at(-1)).toStrictEqual(record);
  });

  it('takes a line of exactly the length a line may have, and the reader takes it too', async () => {
    const { file, journal } = await started();
    const empty = encodeLine({ seq: 1, t: 'note', body: { a: '' } }, journal.state.sum);
    const body = { a: 'a'.repeat(MAX_LINE_BYTES - empty.bytes.length) };

    await expect(journal.append('note', body)).resolves.toMatchObject({ seq: 1 });
    expect(readJournal(file.bytes)).toMatchObject({ end: 'clean', state: { next: 2 } });
    await expect(journal.append('note', { a: `${body.a}a` })).rejects.toThrow(
      'longer than a line may be',
    );
  });

  it('leaves out a member that is not enumerable or is named by a symbol, and runs neither', async () => {
    const { journal } = await started();
    let runs = 0;
    const body = Object.defineProperty({ a: 1, [Symbol('s')]: () => 1 }, 'toJSON', {
      value: () => {
        runs += 1;
        return 'x';
      },
      enumerable: false,
    });

    const record = await journal.append('note', body);

    expect(JSON.stringify(record.body)).toBe('{"a":1}');
    expect(runs).toBe(0);
  });

  it('writes members named like numbers in the order a reader reads them', async () => {
    const { file, journal } = await started();
    const record = await journal.append('note', { b: 1, '2': 1, '1': 1, '01': 1, '': 1 });

    expect(readJournal(file.bytes).end).toBe('clean');
    expect(JSON.stringify(readJournal(file.bytes).records.at(-1)?.body)).toBe(
      JSON.stringify(record.body),
    );
  });

  it('takes a large flat list whole', () => {
    const list = Array.from({ length: 200_000 }, (_item, index) => index);

    const kept = jsonSnapshot({ list })?.value as { list: number[] };

    expect(kept.list).toHaveLength(200_000);
    expect(kept.list[199_999]).toBe(199_999);
    expect(Object.isFrozen(kept.list)).toBe(true);
  });

  describe('when something else changed what every object inherits', () => {
    const base = Object.prototype as unknown as Record<string, unknown>;
    const lists = Array.prototype as unknown as Record<string, unknown>;
    afterEach(() => {
      for (const key of ['turn', 'format', 'toJSON', 'get', 'set', 'value']) {
        Reflect.deleteProperty(base, key);
      }
      Reflect.deleteProperty(lists, '0');
    });

    it.each(['get', 'set'])(
      'still writes and reads when every object inherits a member named %s',
      async (name) => {
        const { file, journal } = await started();
        base[name] = () => undefined;

        const record = await journal.append('note', { a: { b: [1] } });
        const read = readJournal(file.bytes);
        Reflect.deleteProperty(base, name);

        expect(JSON.stringify(record.body)).toBe('{"a":{"b":[1]}}');
        expect(read.end).toBe('clean');
        expect(read.records).toHaveLength(2);
      },
    );

    it('refuses a computed member or item though every object inherits a value', async () => {
      const { file, journal } = await started();
      const before = file.bytes;
      let reads = 0;
      const computed = { get: () => (reads += 1), enumerable: true };
      const member = Object.defineProperty({}, 'x', computed);
      const item = { list: Object.defineProperty([], 0, computed) };
      base.value = 'from what is inherited';

      const refusals = [journal.append('note', member), journal.append('note', item)];
      await expect(refusals[0]).rejects.toBeInstanceOf(JournalRefusal);
      await expect(refusals[1]).rejects.toBeInstanceOf(JournalRefusal);
      Reflect.deleteProperty(base, 'value');

      expect(reads).toBe(0);
      expect(file.bytes).toEqual(before);
    });

    it('copies the items of a list themselves, whatever every list inherits', async () => {
      const { file, journal } = await started();
      Object.defineProperty(lists, '0', {
        get: () => 'from what is inherited',
        set: () => undefined,
        configurable: true,
      });

      const record = await journal.append('note', { list: ['real'] });
      Reflect.deleteProperty(lists, '0');

      expect(JSON.stringify(record.body)).toBe('{"list":["real"]}');
      expect(text(file.bytes)).toContain('"list":["real"]');
    });

    it('does not take the number of a turn from there', async () => {
      const { file, journal } = await started();
      const before = file.bytes;
      base.turn = 0;

      await expect(journal.append('turn-start', { user: 'x' })).rejects.toThrow(
        'a turn starts without its number',
      );
      expect(file.bytes).toEqual(before);
    });

    it('does not take the turn that ends, or the format of a file, from there', async () => {
      const { file, journal } = await started();
      await journal.append('turn-start', { turn: 0 });
      const before = file.bytes;
      base.turn = 0;
      base.format = 1;

      await expect(journal.append('turn-end', {})).rejects.toThrow('not the open one');
      expect(file.bytes).toEqual(before);
      const read = readJournal(fileOf([['header', { sessionId: 's1' }]]));
      expect(read.end).toBe('damaged');
      expect(read.reason).toBe('the header states no format');
      expect(read.records).toHaveLength(0);
    });

    it('writes no line that would not read back', async () => {
      const { file, journal } = await started();
      const before = file.bytes;
      base.toJSON = () => 'taken over';

      const adding = journal.append('note', { a: { b: 1 } });
      await expect(adding).rejects.toThrow('would not read back');
      delete base.toJSON;
      expect(file.bytes).toEqual(before);
      expect(file.log).toEqual([]);
      await expect(journal.append('note', { a: 1 })).resolves.toMatchObject({ seq: 1 });
    });
  });

  it('refuses a turn whose number exists only inside a member named __proto__', async () => {
    const { file, journal } = await started();
    const body = JSON.parse('{"__proto__":{"turn":0},"user":"hello"}') as Record<string, unknown>;
    const before = file.bytes;

    await expect(journal.append('turn-start', body)).rejects.toThrow(
      'a turn starts without its number',
    );
    expect(file.bytes).toEqual(before);
    expect(file.log).toEqual([]);

    const ended = JSON.parse('{"__proto__":{"turn":0}}') as Record<string, unknown>;
    await journal.append('turn-start', { turn: 0 });
    await expect(journal.append('turn-end', ended)).rejects.toThrow('not the open one');
    expect(readJournal(file.bytes).end).toBe('clean');
  });

  it('reads a file whose line has a member named __proto__ without taking a number from it', () => {
    const start = JSON.parse('{"__proto__":{"turn":0}}') as Record<string, unknown>;
    const read = readJournal(fileOf([HEADER, ['turn-start', start]]));

    expect(read.end).toBe('damaged');
    expect(read.reason).toBe('a turn starts without its number, which is the next');
    expect(read.records).toHaveLength(1);
  });

  it('leaves out a member that is undefined, as JSON does, and gives back what it wrote', async () => {
    const { file, journal } = await started();
    const record = await journal.append('note', {
      a: 1,
      gone: undefined,
      deep: { gone: undefined },
    });

    expect(record.body).toEqual({ a: 1, deep: {} });
    expect(Object.keys(record.body)).toEqual(['a', 'deep']);
    expect(readJournal(file.bytes).records.at(-1)).toEqual(record);
  });

  it('writes what was given at the call, whatever the caller changes while the line is forced to disk', async () => {
    const { file, journal } = await started();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sync = file.sync.bind(file);
    file.sync = async () => {
      await held;
      return sync();
    };
    const body = { turn: 0, nested: { text: 'as given' }, list: ['a'] };
    const adding = journal.append('turn-start', body);
    for (let turn = 0; turn < 5; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    body.nested.text = 'changed later';
    body.list.push('b');
    body.turn = 7;
    release();
    const record = await adding;

    const written = { turn: 0, nested: { text: 'as given' }, list: ['a'] };
    expect(record.body).toEqual(written);
    expect(record.body).not.toBe(body);
    expect(readJournal(file.bytes).records.at(-1)?.body).toEqual(written);
  });

  it('writes what was given at the call, whatever the caller changes while the line waits its turn', async () => {
    const { file, journal } = await started();
    const waiting = { key: 'as given' };
    const first = journal.append('turn-start', { turn: 0 });
    const second = journal.append('note', waiting);
    waiting.key = 'changed while waiting';
    await first;

    expect((await second).body).toEqual({ key: 'as given' });
    expect(readJournal(file.bytes).records.at(-1)?.body).toEqual({ key: 'as given' });
  });

  it('gives back a record that cannot be changed', async () => {
    const { journal } = await started();
    const record = await journal.append('note', { a: { b: [1] } });

    expect(Object.isFrozen(record.body)).toBe(true);
    expect(Object.isFrozen(record.body.a)).toBe(true);
  });
});

describe('closing a journal for good', () => {
  it('adds the lines accepted before it, closes, and accepts none after it', async () => {
    const { file, journal } = await started();
    const before = journal.append('turn-start', { turn: 0 });
    const closing = journal.close();
    const after = journal.append('note', { late: true });

    await expect(after).rejects.toBeInstanceOf(JournalStopped);
    await expect(before).resolves.toMatchObject({ seq: 1 });
    await closing;
    // The last thing that happened to the file is its closing.
    expect(file.log.at(-1)).toBe('close');
    expect(file.log.filter((entry) => entry === 'close')).toHaveLength(1);
    expect(readJournal(file.bytes).records).toHaveLength(2);
  });

  it('does nothing to the file for a line asked after it', async () => {
    const { file, journal } = await started();
    await journal.close();
    file.log = [];

    await expect(journal.append('note', {})).rejects.toBeInstanceOf(JournalStopped);
    await expect(journal.append('turn-start', { turn: 0 })).rejects.toBeInstanceOf(JournalStopped);
    expect(file.log).toEqual([]);
  });

  it('closes the file once, however often it is asked', async () => {
    const { file, journal } = await started();
    const first = journal.close();
    const second = journal.close();
    await Promise.all([first, second, journal.close()]);

    expect(second).toBe(first);
    expect(file.log.filter((entry) => entry === 'close')).toHaveLength(1);
  });

  it('closes the file of a journal that could not go on being written', async () => {
    const { file, journal } = await started();
    file.faults.sync = [true, true];
    await journal.append('turn-start', { turn: 0 }).catch(() => undefined);
    await journal.close();

    expect(file.log.at(-1)).toBe('close');
    await expect(journal.append('note', {})).rejects.toBeInstanceOf(JournalStopped);
  });

  it('stays closed when closing the file fails, and tells the same failure each time', async () => {
    const { file, journal } = await started();
    file.close = () => Promise.reject(new Error('close failed'));

    await expect(journal.close()).rejects.toThrow('close failed');
    await expect(journal.close()).rejects.toThrow('close failed');
    await expect(journal.append('note', {})).rejects.toBeInstanceOf(JournalStopped);
  });
});

describe('a file that gives fewer bytes than it is asked for', () => {
  it('is read whole when it is opened', async () => {
    const file = new MemoryFile(fileOf([HEADER, START]));
    file.readChunk = 3;
    const journal = await Journal.open(file);
    await journal.append('turn-end', { turn: 0 });

    expect(readJournal(file.bytes)).toMatchObject({ end: 'clean', state: { next: 3 } });
  });

  it('is read whole when a failed write is settled', async () => {
    const { file, journal } = await started();
    file.readChunk = 2;
    file.faults.write = [{ take: Number.POSITIVE_INFINITY, thenFail: true }];

    await expect(journal.append('turn-start', { turn: 0 })).resolves.toMatchObject({ seq: 1 });
    expect(file.log.filter((entry) => entry.startsWith('write'))).toHaveLength(1);
    expect(readJournal(file.bytes)).toMatchObject({ end: 'clean', state: { next: 2 } });
  });

  it('asks a file for no more than a bounded piece at a time', async () => {
    const file = new MemoryFile(
      fileOf([HEADER, ['note', { a: 'a'.repeat(3 * 1024 * 1024) }], ['note', {}]]),
    );
    const asked: number[] = [];
    const read = file.read.bind(file);
    file.read = (position, length) => {
      asked.push(length);
      return read(position, length);
    };

    const journal = await Journal.open(file);

    expect(journal.state.next).toBe(3);
    expect(asked.length).toBeGreaterThan(3);
    expect(Math.max(...asked)).toBeLessThanOrEqual(1024 * 1024);
  });

  it('is not opened when it cannot be read to its end', async () => {
    const bytes = fileOf([HEADER, START]);
    const file = new MemoryFile(bytes);
    // The file says how long it is and then gives only its first half.
    file.read = (position, length) =>
      Promise.resolve(bytes.slice(position, Math.min(position + length, 30)));

    await expect(Journal.open(file)).rejects.toBeInstanceOf(JournalStopped);
    expect(file.log).toEqual([]);
  });
});

describe('a failure at each kind of line', () => {
  it('settles a failed write of the header', async () => {
    for (const arrange of [
      (file: MemoryFile) => (file.faults.write = [{ take: 4, thenFail: true }]),
      (file: MemoryFile) => (file.faults.write = [{ take: 0, thenFail: true }]),
      (file: MemoryFile) =>
        (file.faults.write = [{ take: Number.POSITIVE_INFINITY, thenFail: true }]),
    ]) {
      const file = new MemoryFile();
      arrange(file);
      const journal = await Journal.create(file, { sessionId: 's1' });

      expect(readJournal(file.bytes)).toMatchObject({ end: 'clean', state: { next: 1 } });
      expect(file.synced).toEqual(file.bytes);
      await expect(journal.append('turn-start', { turn: 0 })).resolves.toMatchObject({ seq: 1 });
    }
  });

  it('starts no journal when the header cannot be forced to disk', async () => {
    const file = new MemoryFile();
    file.faults.sync = [true];

    await expect(Journal.create(file, { sessionId: 's1' })).rejects.toBeInstanceOf(JournalStopped);
    // One write, one force that failed, and nothing after the failure.
    expect(file.log).toEqual([expect.stringMatching(/^write/), 'sync failed']);
    expect(file.synced).toHaveLength(0);
  });

  it('does not tell a turn as ended when its end could not be forced to disk', async () => {
    const { file, journal } = await started();
    await journal.append('turn-start', { turn: 0 });
    file.faults.sync = [true];

    await expect(journal.append('turn-end', { turn: 0, kept: true })).rejects.toBeInstanceOf(
      JournalStopped,
    );
    expect(journal.state).toMatchObject({ next: 2, openTurn: 0 });
    // The line may be in the file all the same: its saving could not be confirmed.
    expect(readJournal(file.bytes).records).toHaveLength(3);
    expect(readJournal(file.synced).records).toHaveLength(2);
  });

  it('settles a failed write at the end of a turn, and the turn is ended once', async () => {
    for (const arrange of [
      (file: MemoryFile) => (file.faults.write = [{ take: 9, thenFail: true }]),
      (file: MemoryFile) =>
        (file.faults.write = [{ take: Number.POSITIVE_INFINITY, thenFail: true }]),
    ]) {
      const { file, journal } = await started();
      await journal.append('turn-start', { turn: 0 });
      arrange(file);
      await journal.append('turn-end', { turn: 0, kept: true });

      const reading = readJournal(file.bytes);
      expect(reading).toMatchObject({ end: 'clean', state: { next: 3, openTurn: undefined } });
      expect(reading.records.filter((record) => record.t === 'turn-end')).toHaveLength(1);
      await expect(journal.append('turn-start', { turn: 1 })).resolves.toMatchObject({ seq: 3 });
    }
  });

  it('settles a failed write while the cut of a half-written end is recorded', async () => {
    const good = fileOf([HEADER, START]);
    for (const arrange of [
      (file: MemoryFile) => (file.faults.write = [{ take: 6, thenFail: true }]),
      (file: MemoryFile) =>
        (file.faults.write = [{ take: Number.POSITIVE_INFINITY, thenFail: true }]),
    ]) {
      const file = new MemoryFile(Uint8Array.from([...good, ...utf8('{"seq":2,"t"')]));
      arrange(file);
      const journal = await Journal.open(file);

      const reading = readJournal(file.bytes);
      expect(reading.end).toBe('clean');
      expect(reading.records.filter((record) => record.t === 'cut')).toHaveLength(1);
      await expect(journal.append('turn-end', { turn: 0 })).resolves.toMatchObject({ seq: 3 });
    }
  });

  it('does not open a journal when the record of the cut cannot be forced to disk', async () => {
    const good = fileOf([HEADER, START]);
    const file = new MemoryFile(Uint8Array.from([...good, ...utf8('{"seq":2,"t"')]));
    // The first force to disk is that of the cut itself; the second is the record's.
    file.faults.sync = [false, true];

    await expect(Journal.open(file)).rejects.toBeInstanceOf(JournalStopped);
    // The cut itself was made and forced: the valid part is what it was.
    expect(
      readJournal(file.bytes)
        .records.slice(0, 2)
        .map((record) => record.t),
    ).toEqual(['header', 'turn-start']);
  });
});

describe('the lines waiting behind one that failed for good', () => {
  it('are refused without touching the file, which keeps exactly what was told as added', async () => {
    const { file, journal } = await started();
    await journal.append('turn-start', { turn: 0 });
    const told = file.bytes;
    file.faults.write = [{ take: 5, thenFail: true }];
    file.faults.truncate = [true];
    const failing = journal.append('turn-end', { turn: 0, kept: true });
    const waiting = [journal.append('turn-start', { turn: 1 }), journal.append('note', { a: 1 })];

    await expect(failing).rejects.toBeInstanceOf(JournalStopped);
    const after = file.bytes;
    file.log = [];
    for (const line of waiting) {
      await expect(line).rejects.toBeInstanceOf(JournalStopped);
    }
    // No write, cut or force to disk was done for them.
    expect(file.log).toEqual([]);
    expect(file.bytes).toEqual(after);
    // Every byte that was told as added is still there, unchanged, at the start.
    expect(file.bytes.subarray(0, told.length)).toEqual(told);
    expect(readJournal(file.bytes)).toMatchObject({ validBytes: told.length, end: 'partial' });
  });
});

describe('starting a journal with lines', () => {
  const LINES: [JournalKind, Record<string, unknown>][] = [
    ['turn-start', { turn: 0, user: 'hi' }],
    ['note', { key: 'k', value: 'v' }],
    ['turn-end', { turn: 0, kept: true }],
    ['turn-start', { turn: 1, user: 'again' }],
  ];

  it('gives the bytes that adding the same lines one by one gives', async () => {
    const one = new MemoryFile();
    const byOne = await Journal.create(one, { sessionId: 's1' });
    for (const [t, body] of LINES) {
      await byOne.append(t, body);
    }
    const file = new MemoryFile();

    const journal = await Journal.create(file, { sessionId: 's1' }, LINES);

    expect(text(file.bytes)).toBe(text(one.bytes));
    expect(journal.state).toEqual(byOne.state);
    expect(readJournal(file.bytes)).toMatchObject({
      end: 'clean',
      state: { next: 5, openTurn: 1 },
    });
  });

  it('writes everything and then forces to disk once', async () => {
    const file = new MemoryFile();
    file.chunk = 7;

    await Journal.create(file, { sessionId: 's1' }, LINES);

    expect(file.log.filter((entry) => entry === 'sync')).toHaveLength(1);
    expect(file.log.at(-1)).toBe('sync');
    // Each write begins where the one before ended: nothing is written twice or skipped.
    const taken = file.log
      .filter((entry) => entry.startsWith('write'))
      .reduce((sum, entry) => sum + Number(entry.slice(6)), 0);
    expect(taken).toBe(file.bytes.length);
    expect(file.log.filter((entry) => entry.startsWith('write')).length).toBeGreaterThan(5);
    expect(file.synced).toEqual(file.bytes);
  });

  it('goes on with the chain unbroken', async () => {
    const file = new MemoryFile();
    const journal = await Journal.create(file, { sessionId: 's1' }, LINES);

    await expect(journal.append('turn-end', { turn: 1 })).resolves.toMatchObject({ seq: 5 });

    expect(readJournal(file.bytes)).toMatchObject({ end: 'clean', state: { next: 6 } });
  });

  it('takes its own copy of the header and of every line when it is called', async () => {
    const file = new MemoryFile();
    const header = { sessionId: 's1', nested: { text: 'as given' } };
    const body = { turn: 0, nested: { text: 'as given' } };
    const starting = Journal.create(file, header, [['turn-start', body]]);
    header.nested.text = 'changed later';
    body.nested.text = 'changed later';
    await starting;
    const alone = new MemoryFile();
    const startingAlone = Journal.create(alone, header);
    header.nested.text = 'changed again';
    await startingAlone;

    expect(readJournal(file.bytes).records[0]?.body.nested).toEqual({ text: 'as given' });
    expect(readJournal(alone.bytes).records[0]?.body.nested).toEqual({ text: 'changed later' });

    expect(readJournal(file.bytes).records[1]?.body).toEqual({
      turn: 0,
      nested: { text: 'as given' },
    });
  });

  it.each<[string, [JournalKind, Record<string, unknown>][], string]>([
    [
      'a line that may not stand where it would',
      [...LINES, ['turn-start', { turn: 2 }]],
      'another is open',
    ],
    ['a second header', [['header', { format: 1 }]], 'a header is not the first line'],
    [
      'a line after a seal',
      [
        ['sealed', {}],
        ['note', {}],
      ],
      'the last line a file may have',
    ],
    ['a line that is not plain data', [['note', { a: new Date(0) }]], 'not an object JSON keeps'],
    [
      'a line that is too long',
      [['note', { a: 'a'.repeat(MAX_LINE_BYTES) }]],
      'longer than a line may be',
    ],
    ['a last line that is refused after good ones', [...LINES, ['cut', {}]], 'how many bytes'],
  ])('writes nothing when it is given %s', async (_name, lines, reason) => {
    const file = new MemoryFile();

    const starting = Journal.create(file, { sessionId: 's1' }, lines);
    await expect(starting).rejects.toBeInstanceOf(JournalRefusal);
    await expect(starting).rejects.toThrow(reason);

    expect(file.bytes).toHaveLength(0);
    expect(file.log).toEqual([]);
  });

  it('is started only in an empty file', async () => {
    const file = new MemoryFile(utf8('x'));

    await expect(Journal.create(file, { sessionId: 's1' }, LINES)).rejects.toBeInstanceOf(
      JournalRefusal,
    );
    expect(text(file.bytes)).toBe('x');
  });

  it.each<[string, (file: MemoryFile) => void, number]>([
    ['the first write fails', (file) => (file.faults.write = [{ take: 0, thenFail: true }]), 1],
    [
      'a write fails after part of it',
      (file) => (file.faults.write = [{ take: 9, thenFail: true }]),
      1,
    ],
    [
      'a later write fails',
      (file) => ((file.chunk = 20), (file.faults.write = [undefined, { take: 3, thenFail: true }])),
      2,
    ],
    [
      'the write of a later line fails',
      (file) =>
        (file.faults.write = [undefined, undefined, undefined, { take: 3, thenFail: true }]),
      4,
    ],
    [
      'a write fails though every byte was taken',
      (file) => (file.faults.write = [{ take: Number.POSITIVE_INFINITY, thenFail: true }]),
      1,
    ],
  ])(
    'is not started when %s, and does not write or force again',
    async (_name, arrange, writes) => {
      const file = new MemoryFile();
      arrange(file);

      await expect(Journal.create(file, { sessionId: 's1' }, LINES)).rejects.toBeInstanceOf(
        JournalStopped,
      );

      // Nothing was forced to disk, nothing was cut, and no write followed the failed one.
      expect(file.log.filter((entry) => !entry.startsWith('write'))).toEqual([]);
      expect(file.synced).toHaveLength(0);
      expect(file.log).toHaveLength(writes);
    },
  );

  it('is not started when the force to disk fails, and does not force again', async () => {
    const file = new MemoryFile();
    file.faults.sync = [true];

    await expect(Journal.create(file, { sessionId: 's1' }, LINES)).rejects.toThrow(
      'the journal could not be started',
    );

    expect(file.log.filter((entry) => entry.startsWith('sync'))).toEqual(['sync failed']);
    expect(file.synced).toHaveLength(0);
  });

  it('is not started when the file takes no bytes', async () => {
    const file = new MemoryFile();
    file.write = () => Promise.resolve(0);

    await expect(Journal.create(file, { sessionId: 's1' }, LINES)).rejects.toBeInstanceOf(
      JournalStopped,
    );
    expect(file.log).toEqual([]);
  });

  it('starts with a header alone as before when it is given no lines', async () => {
    const file = new MemoryFile();
    const plain = new MemoryFile();

    await Journal.create(file, { sessionId: 's1' }, []);
    await Journal.create(plain, { sessionId: 's1' });

    expect(file.bytes).toEqual(plain.bytes);
    expect(file.log).toEqual(plain.log);
  });

  it('starts a real file on the disk with its lines', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'icode-journal-'));
    const path = join(folder, 'journal.jsonl');
    const file = await openJournalFile(path, 'create');
    const journal = await Journal.create(file, { sessionId: 's1' }, LINES);
    await journal.append('turn-end', { turn: 1 });
    await journal.close();

    const read = readJournal(await readFile(path));
    await rm(folder, { recursive: true, force: true });
    expect(read).toMatchObject({ end: 'clean', state: { next: 6, openTurn: undefined } });
    expect(read.records.map((record) => record.t)).toEqual([
      'header',
      'turn-start',
      'note',
      'turn-end',
      'turn-start',
      'turn-end',
    ]);
  });
});
