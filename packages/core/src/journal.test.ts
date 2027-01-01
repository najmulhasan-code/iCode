import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EMPTY_STATE,
  type JournalKind,
  type JournalRecord,
  MAX_LINE_BYTES,
  MAX_NESTING,
  advance,
  encodeLine,
  jsonSnapshot,
  readJournal,
} from './journal.js';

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

/** Objects or lists inside one another, `depth` of them below the top. */
function nested(depth: number, kind: 'object' | 'list'): Record<string, unknown> {
  let value: unknown = 1;
  for (let level = 0; level < depth; level += 1) {
    value = kind === 'object' ? { a: value } : [value];
  }
  return { a: value };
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

  it('takes a whole line of a kind it does not know as one of a newer iCode', () => {
    const header = text(fileOf([HEADER]));
    const sum = /"sum":"([0-9a-f]{16})"/.exec(header)?.[1] ?? '';
    const base = '{"seq":1,"t":"something-new","body":{}}';
    const next = createHash('sha256').update(sum, 'utf8').update(base, 'utf8').digest('hex');
    const bytes = utf8(`${header}${base.slice(0, -1)},"sum":"${next.slice(0, 16)}"}\n`);

    expect(readJournal(bytes)).toMatchObject({
      end: 'newer',
      records: [{ t: 'header' }],
      validBytes: header.length,
    });
    // With a check value that does not fit, it is a damaged line like any other.
    bytes[bytes.length - 4] = bytes.at(-4) === 0x30 ? 0x31 : 0x30;
    expect(readJournal(bytes).end).toBe('damaged');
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
});

describe('what is written is what was checked', () => {
  it.each(['object', 'list'] as const)(
    'reads a line with %ss nested deeper than may be as damage, as the writer would refuse it',
    (kind) => {
      const read = readJournal(fileOf([HEADER, ['note', nested(MAX_NESTING + 1, kind)]]));

      expect(read.end).toBe('damaged');
      expect(read.reason).toBe('a line holds what a line may not hold');
      expect(read.records).toHaveLength(1);
    },
  );

  it('reads a file whose line has a member named __proto__ without taking a number from it', () => {
    const start = JSON.parse('{"__proto__":{"turn":0}}') as Record<string, unknown>;
    const read = readJournal(fileOf([HEADER, ['turn-start', start]]));

    expect(read.end).toBe('damaged');
    expect(read.reason).toBe('a turn starts without its number, which is the next');
    expect(read.records).toHaveLength(1);
  });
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
});

describe('the copy of what is saved', () => {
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
  ])('refuses %s', (_name, make) => {
    expect(jsonSnapshot(make())).toBeUndefined();
  });

  it.each<[string, (item: PropertyDescriptor) => Record<string, unknown>]>([
    ['a member of an object', (item) => Object.defineProperty({}, 'turn', item)],
    ['at the top of a list', (item) => ({ list: Object.defineProperty([], 0, item) })],
    ['after other items', (item) => ({ list: Object.defineProperty([1, 2], 2, item) })],
    ['in a list inside a list', (item) => ({ list: [[Object.defineProperty([], 0, item)]] })],
  ])('refuses %s that is computed when it is read, and never reads it', (_where, make) => {
    let reads = 0;
    const body = make({
      get: () => {
        reads += 1;
        return 1;
      },
      enumerable: true,
      configurable: true,
    });

    expect(jsonSnapshot(body)).toBeUndefined();
    expect(reads).toBe(0);
  });

  it.each<[string, (proxy: object) => unknown]>([
    ['as the whole value', (proxy) => proxy],
    ['inside an object', (proxy) => ({ a: { b: proxy } })],
    ['inside a list', (proxy) => ({ list: [1, proxy] })],
  ])('refuses a proxy %s, and asks it nothing', (_where, place) => {
    for (const target of [{ x: 1 }, [1]]) {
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
          return (Reflect[trap] as (...all: unknown[]) => never)(...given);
        };
      }

      expect(jsonSnapshot(place(new Proxy(target, handler)))).toBeUndefined();
      expect(asked).toEqual([]);
    }
  });

  it('refuses a proxy that was revoked, without failing', () => {
    const made = Proxy.revocable({}, {});
    made.revoke();

    expect(jsonSnapshot({ a: [made.proxy] })).toBeUndefined();
    expect(jsonSnapshot(made.proxy)).toBeUndefined();
  });

  it.each<[string, string]>([
    ['at the top', '{"__proto__":{"a":1},"b":2}'],
    ['inside an object', '{"deep":{"__proto__":{"a":1},"b":2}}'],
    ['inside a list', '{"list":[{"__proto__":[1,{"__proto__":null}]}]}'],
    ['holding text', '{"__proto__":"text"}'],
  ])('keeps a member named __proto__ %s as the data it is', (_where, json) => {
    const kept = jsonSnapshot(JSON.parse(json))?.value;

    expect(JSON.stringify(kept)).toBe(json);
    expect(Object.getPrototypeOf(kept)).toBe(Object.prototype);
  });

  it.each(['object', 'list'] as const)('keeps %ss nested as deep as may be', (kind) => {
    const body = nested(MAX_NESTING, kind);

    expect(jsonSnapshot(body)?.value).toEqual(body);
  });

  it('keeps minus zero as zero, as JSON writes it', () => {
    const kept = jsonSnapshot({ n: -0, list: [-0], deep: { n: -0 } })?.value as {
      n: number;
      list: number[];
      deep: { n: number };
    };

    expect(Object.is(kept.n, 0)).toBe(true);
    expect(Object.is(kept.list[0], 0)).toBe(true);
    expect(Object.is(kept.deep.n, 0)).toBe(true);
  });

  it('leaves out a member that is undefined, not enumerable or named by a symbol, and runs none', () => {
    let runs = 0;
    const body = Object.defineProperty({ a: 1, b: undefined, [Symbol('s')]: () => 1 }, 'toJSON', {
      value: () => {
        runs += 1;
        return 'x';
      },
      enumerable: false,
    });

    expect(JSON.stringify(jsonSnapshot(body)?.value)).toBe('{"a":1}');
    expect(runs).toBe(0);
  });

  it('gives a copy that cannot be changed, and that the value given no longer changes', () => {
    const given = { a: { b: [1] } };
    const kept = jsonSnapshot(given)?.value as { a: { b: number[] } };
    given.a.b.push(2);

    expect(kept).toEqual({ a: { b: [1] } });
    expect(Object.isFrozen(kept)).toBe(true);
    expect(Object.isFrozen(kept.a)).toBe(true);
    expect(Object.isFrozen(kept.a.b)).toBe(true);
  });

  it('gives a copy that is written and read back clean, as the same thing', () => {
    const body = jsonSnapshot(
      JSON.parse('{"b":1,"2":1,"1":1,"01":1,"":1,"__proto__":{"a":1},"n":-0}'),
    )?.value as Record<string, unknown>;

    const read = readJournal(fileOf([HEADER, ['note', body]]));

    expect(read.end).toBe('clean');
    expect(JSON.stringify(read.records.at(-1)?.body)).toBe(JSON.stringify(body));
  });

  it('takes a large flat list whole', () => {
    const list = Array.from({ length: 200_000 }, (_item, index) => index);

    const kept = jsonSnapshot({ list })?.value as { list: number[] };

    expect(kept.list).toHaveLength(200_000);
    expect(kept.list[199_999]).toBe(199_999);
  });

  describe('when something else changed what every object inherits', () => {
    const base = Object.prototype as unknown as Record<string, unknown>;
    const lists = Array.prototype as unknown as Record<string, unknown>;
    afterEach(() => {
      for (const key of ['get', 'set', 'value', 'turn', 'format']) {
        Reflect.deleteProperty(base, key);
      }
      Reflect.deleteProperty(lists, '0');
    });

    it.each(['get', 'set'])('still copies when every object inherits a member named %s', (name) => {
      base[name] = () => undefined;
      const kept = jsonSnapshot({ a: { b: [1] } })?.value;
      Reflect.deleteProperty(base, name);

      expect(JSON.stringify(kept)).toBe('{"a":{"b":[1]}}');
    });

    it('refuses a computed member or item though every object inherits a value', () => {
      let reads = 0;
      const computed = { get: () => (reads += 1), enumerable: true };
      const member = Object.defineProperty({}, 'x', computed);
      const item = { list: Object.defineProperty([], 0, computed) };
      base.value = 'from what is inherited';
      const kept = [jsonSnapshot(member), jsonSnapshot(item)];
      Reflect.deleteProperty(base, 'value');

      expect(kept).toEqual([undefined, undefined]);
      expect(reads).toBe(0);
    });

    it('takes no turn number and no format from there when a file is read', () => {
      base.turn = 0;
      base.format = 1;
      const noFormat = readJournal(fileOf([['header', { sessionId: 's1' }]]));
      const noTurn = readJournal(fileOf([HEADER, ['turn-start', { user: 'x' }]]));
      const noEnd = readJournal(fileOf([HEADER, START, ['turn-end', {}]]));
      Reflect.deleteProperty(base, 'turn');
      Reflect.deleteProperty(base, 'format');

      expect(noFormat).toMatchObject({ end: 'damaged', reason: 'the header states no format' });
      expect(noTurn.reason).toBe('a turn starts without its number, which is the next');
      expect(noEnd.reason).toBe('a turn ends that is not the open one');
    });

    it('copies the items of a list themselves, whatever every list inherits', () => {
      Object.defineProperty(lists, '0', {
        get: () => 'from what is inherited',
        set: () => undefined,
        configurable: true,
      });
      const kept = jsonSnapshot({ list: ['real'] })?.value;
      Reflect.deleteProperty(lists, '0');

      expect(JSON.stringify(kept)).toBe('{"list":["real"]}');
    });
  });
});
