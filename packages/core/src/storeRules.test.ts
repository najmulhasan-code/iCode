import { describe, expect, it } from 'vitest';
import {
  type JournalKind,
  type JournalLine,
  type JournalReading,
  encodeLine,
  readJournal,
} from './journal.js';
import { readSession, turnEndBody, turnStartBody } from './sessionRecords.js';
import {
  type Boundary,
  type Deletion,
  MAX_HEADER_BYTES,
  MAX_LINEAGE,
  type SeenJournal,
  type StoreHeader,
  continuable,
  continuation,
  decide,
  deletionRecord,
  isStoreId,
  readDeletion,
  readStoreHeader,
  seeJournal,
  storeHeaderBody,
} from './storeRules.js';

type Body = Readonly<Record<string, unknown>>;

/** An id that is easy to read in a failure: one letter, repeated. */
const id = (letter: string): string => letter.repeat(32);
const A = id('a');
const B = id('b');
const C = id('c');
const D = id('d');

const REQUEST = { adapter: 'scripted', builder: 1 };
const start = (turn: number, user = `question ${String(turn)}`): JournalLine => [
  'turn-start',
  turnStartBody({ turn, user, request: REQUEST }),
];
const reply = (turn: number): JournalLine => [
  'turn-end',
  turnEndBody({
    turn,
    outcome: 'reply',
    stopReason: 'end',
    text: `answer ${String(turn)}`,
    parts: [{ kind: 'text', text: `answer ${String(turn)}` }],
  }),
];
const turn = (number: number): JournalLine[] => [start(number), reply(number)];

/** The bytes of a journal with this header and these lines. */
function bytesOf(header: Body, lines: readonly JournalLine[]): Uint8Array {
  let sum = '';
  const chunks: Uint8Array[] = [];
  [['header', { ...header, format: 1 }] as JournalLine, ...lines].forEach(([t, body], seq) => {
    const line = encodeLine({ seq, t, body }, sum);
    sum = line.sum;
    chunks.push(line.bytes);
  });
  return Buffer.concat(chunks);
}

/** A journal file as it is read: a new chat with these lines after its header. */
function file(
  name: string,
  lines: readonly JournalLine[],
  header: Partial<StoreHeader> = {},
): JournalReading {
  return readJournal(
    bytesOf(storeHeaderBody({ file: name, lineage: [], start: 0, ...header }), lines),
  );
}

const seen = (name: string, lines: readonly JournalLine[], header?: Partial<StoreHeader>) =>
  seeJournal(name, file(name, lines, header));

/** The file that continues `source`, as the store would make and then read it. */
function continued(
  name: string,
  sourceName: string,
  source: JournalReading,
  more: readonly JournalLine[] = [],
): { reading: JournalReading; seen: SeenJournal } {
  const from = seeJournal(sourceName, source);
  if (from.state !== 'sound') {
    throw new Error(`the source is ${from.state}`);
  }
  const made = continuation(name, from, source);
  const reading = readJournal(bytesOf(storeHeaderBody(made.header), [...made.lines, ...more]));
  return { reading, seen: seeJournal(name, reading) };
}

const boundary = (journal: SeenJournal): Boundary => {
  if (journal.state !== 'sound') {
    throw new Error('not sound');
  }
  return { file: journal.id, ...journal.last };
};
const deletionOf = (journal: SeenJournal): Deletion => {
  if (journal.state !== 'sound') {
    throw new Error('not sound');
  }
  return { file: journal.id, lineage: journal.header.lineage };
};
const ids = (rows: readonly { id: string }[]): string[] => rows.map((row) => row.id);

describe('an id', () => {
  it.each([
    ['32 hexadecimal digits', A, true],
    ['digits and letters', '0123456789abcdef0123456789abcdef', true],
    ['31 digits', 'a'.repeat(31), false],
    ['33 digits', 'a'.repeat(33), false],
    ['capital letters', 'A'.repeat(32), false],
    ['a letter that is no digit', 'g'.repeat(32), false],
    ['a path', `../${'a'.repeat(29)}`, false],
    ['a line break at its end', `${A}\n`, false],
    ['a number', 7, false],
  ])('is %s: %s', (_name, value, valid) => {
    expect(isStoreId(value)).toBe(valid);
  });
});

describe('what the store keeps in a header', () => {
  const lineage: Boundary[] = [
    { file: B, seq: 4, sum: '0123456789abcdef' },
    { file: C, seq: 9, sum: 'fedcba9876543210' },
  ];
  const full: StoreHeader = { file: A, lineage, start: 6, app: '0.1.0', at: 1_700_000_000_000 };

  it('comes back as it was written', () => {
    expect(readStoreHeader({ ...storeHeaderBody(full), format: 1 })).toStrictEqual(full);
    const bare: StoreHeader = { file: A, lineage: [], start: 0 };
    expect(readStoreHeader({ ...storeHeaderBody(bare), format: 1 })).toStrictEqual(bare);
    expect(Object.keys(storeHeaderBody(bare))).toEqual(['file', 'lineage', 'start']);
  });

  it('reads nothing but what it knows from an entry of a lineage', () => {
    const entry = { ...lineage[0], more: 1 };
    const read = readStoreHeader({ format: 1, file: A, lineage: [entry], start: 0 });

    expect(read).toStrictEqual({ file: A, lineage: [lineage[0]], start: 0 });
  });

  it('holds nothing but what it knows', () => {
    const given = { ...full, secret: 'x', lineage: [{ ...lineage[0], more: 1 } as Boundary] };

    expect(JSON.stringify(storeHeaderBody(given))).toBe(
      `{"file":"${A}","lineage":[{"file":"${B}","seq":4,"sum":"0123456789abcdef"}],"start":6,"app":"0.1.0","at":1700000000000}`,
    );
  });

  const good = { ...storeHeaderBody(full), format: 1 };
  it.each<[string, Record<string, unknown>, string]>([
    ['another format', { ...good, format: 2 }, 'another format'],
    ['no format', { ...good, format: undefined }, 'another format'],
    ['no id', { ...good, file: undefined }, 'does not name its file'],
    ['an id that is none', { ...good, file: 'chat-1' }, 'does not name its file'],
    ['no lineage', { ...good, lineage: undefined }, 'a lineage is not a list'],
    ['a lineage that is an object', { ...good, lineage: {} }, 'a lineage is not a list'],
    ['an entry that is text', { ...good, lineage: [B] }, 'no id'],
    [
      'an entry with an id that is none',
      { ...good, lineage: [{ ...lineage[0], file: 'b' }] },
      'no id',
    ],
    [
      'an entry without a number',
      { ...good, lineage: [{ file: B, sum: lineage[0]?.sum }] },
      'where a file was continued',
    ],
    [
      'an entry with a number below zero',
      { ...good, lineage: [{ ...lineage[0], seq: -1 }] },
      'where a file was continued',
    ],
    [
      'an entry with a number that is not whole',
      { ...good, lineage: [{ ...lineage[0], seq: 1.5 }] },
      'where a file was continued',
    ],
    [
      'an entry without a check value',
      { ...good, lineage: [{ file: B, seq: 1 }] },
      'where a file was continued',
    ],
    [
      'an entry with a short check value',
      { ...good, lineage: [{ ...lineage[0], sum: 'abc' }] },
      'where a file was continued',
    ],
    [
      'an entry with a check value in capitals',
      { ...good, lineage: [{ ...lineage[0], sum: 'ABCDEF0123456789' }] },
      'where a file was continued',
    ],
    [
      'a file twice in its lineage',
      { ...good, lineage: [lineage[0], lineage[0]] },
      'twice, or the file itself',
    ],
    [
      'the file itself in its lineage',
      { ...good, lineage: [{ ...lineage[0], file: A }] },
      'twice, or the file itself',
    ],
    [
      'no count of its first lines',
      { ...good, start: undefined },
      'how many lines belong to its making',
    ],
    ['a count below zero', { ...good, start: -1 }, 'how many lines belong to its making'],
    ['a version that is a number', { ...good, app: 1 }, 'the version in the header is not text'],
    ['a time that is text', { ...good, at: 'now' }, 'a time is not a count'],
  ])('decides nothing with %s', (_name, body, reason) => {
    expect(readStoreHeader(body)).toContain(reason);
  });

  it('takes a lineage as long as one may be, and no longer', () => {
    const entry = (index: number): Boundary => ({
      file: index.toString(16).padStart(32, '0'),
      seq: index,
      sum: '0123456789abcdef',
    });
    const longest = Array.from({ length: MAX_LINEAGE }, (_item, index) => entry(index + 1));

    expect(readStoreHeader({ format: 1, file: A, lineage: longest, start: 0 })).toMatchObject({
      file: A,
    });
    expect(
      readStoreHeader({
        format: 1,
        file: A,
        lineage: [...longest, entry(MAX_LINEAGE + 1)],
        start: 0,
      }),
    ).toBe('a lineage is longer than a lineage may be');
  });

  it('takes a header as long as one may be, and no longer', () => {
    const body = (app: string) => ({ format: 1, file: A, lineage: [], start: 0, app });
    const room = MAX_HEADER_BYTES - new TextEncoder().encode(JSON.stringify(body(''))).length;

    expect(readStoreHeader(body('a'.repeat(room)))).toMatchObject({ file: A });
    expect(readStoreHeader(body('a'.repeat(room + 1)))).toBe(
      'the header is longer than a header may be',
    );
  });

  it('is not written when it would not be read back', () => {
    expect(() => storeHeaderBody({ file: 'not an id', lineage: [], start: 0 })).toThrow(
      'does not name its file',
    );
  });
});

describe('the record of a deletion', () => {
  const deletion: Deletion = {
    file: A,
    lineage: [{ file: B, seq: 4, sum: '0123456789abcdef' }],
    at: 5,
  };

  it('comes back as it was written', () => {
    expect(readDeletion(deletionRecord(deletion))).toStrictEqual(deletion);
    expect(readDeletion(JSON.parse(JSON.stringify(deletionRecord(deletion))))).toStrictEqual(
      deletion,
    );
    expect(Object.keys(deletionRecord({ file: A, lineage: [] }))).toEqual([
      'format',
      'file',
      'lineage',
    ]);
  });

  const good = deletionRecord(deletion);
  it.each<[string, unknown, string]>([
    ['text', 'deleted', 'another format'],
    ['nothing', null, 'another format'],
    ['a list', [], 'another format'],
    ['another format', { ...good, format: 2 }, 'another format'],
    ['no chat', { ...good, file: undefined }, 'does not name its chat'],
    ['a chat that is no id', { ...good, file: '../x' }, 'does not name its chat'],
    ['no lineage', { ...good, lineage: undefined }, 'a lineage is not a list'],
    [
      'its own chat in its lineage',
      { ...good, lineage: [{ file: A, seq: 1, sum: '0123456789abcdef' }] },
      'twice, or the file itself',
    ],
    ['a time that is text', { ...good, at: 'now' }, 'a time is not a count'],
    [
      'more bytes than one may have',
      { ...good, more: 'a'.repeat(MAX_HEADER_BYTES) },
      'longer than a deletion may be',
    ],
  ])('decides nothing when it is %s', (_name, value, reason) => {
    expect(readDeletion(value)).toContain(reason);
  });

  it('is not written when it would not be read back', () => {
    expect(() => deletionRecord({ file: 'x', lineage: [] })).toThrow('does not name its chat');
  });
});

describe('what a reading of a journal folder finds', () => {
  it('a sound journal, with its last line, and whether it is sealed or stopped', () => {
    const open = seen(A, [...turn(0), start(1)]);
    const sealed = seen(A, [...turn(0), ['sealed', {}]]);
    const stopped = seen(A, [...turn(0), ['stopped', { why: 'setting' }]]);
    const reading = file(A, turn(0));

    expect(open).toMatchObject({ state: 'sound', sealed: false, stopped: false });
    expect(open.state === 'sound' && open.last.seq).toBe(3);
    expect(sealed).toMatchObject({ state: 'sound', sealed: true, stopped: false });
    expect(stopped).toMatchObject({ state: 'sound', sealed: false, stopped: true });
    // The last line is the line before a seal, and the saving-stopped line itself.
    expect(sealed.state === 'sound' && sealed.last).toEqual({ seq: 2, sum: reading.sums[2] });
    expect(stopped.state === 'sound' && stopped.last.seq).toBe(3);
  });

  it('a half-written end is no damage', () => {
    const bytes = bytesOf(storeHeaderBody({ file: A, lineage: [], start: 0 }), turn(0));
    const reading = readJournal(Buffer.concat([bytes, Buffer.from('{"seq":3,"t":"no')]));

    expect(reading.end).toBe('partial');
    expect(seeJournal(A, reading)).toMatchObject({ state: 'sound', last: { seq: 2 } });
  });

  it('a header alone is a sound journal that ends at its header', () => {
    expect(seen(A, [])).toMatchObject({ state: 'sound', last: { seq: 0 } });
  });

  it('a newer journal, of which nothing is read', () => {
    const reading = readJournal(bytesOf({ file: A, lineage: [], start: 0, format: 2 }, []));
    const newer = readJournal(
      Buffer.from(
        new TextDecoder().decode(
          encodeLine({ seq: 0, t: 'header', body: { format: 2, file: A } }, '').bytes,
        ),
      ),
    );

    expect(reading.end).not.toBe('newer');
    expect(newer.end).toBe('newer');
    expect(seeJournal(A, newer)).toStrictEqual({ id: A, state: 'newer' });
  });

  it.each<[string, () => JournalReading, string, boolean]>([
    ['an empty file', () => readJournal(new Uint8Array()), 'the file holds no journal', false],
    [
      'a file that is no journal',
      () => readJournal(Buffer.from('not a journal\n')),
      'no check value',
      false,
    ],
    [
      'a header the store does not know',
      () => readJournal(bytesOf({ file: 'chat' }, [])),
      'does not name its file',
      false,
    ],
    [
      'a header that names another file than its folder',
      () => file(B, turn(0)),
      'another file than its folder',
      false,
    ],
    [
      'a bad line after good ones',
      () => {
        const bytes = bytesOf(storeHeaderBody({ file: A, lineage: [], start: 0 }), turn(0));
        return readJournal(Buffer.concat([bytes, Buffer.from('{"seq":3,"t":"note","body":{}}\n')]));
      },
      'no check value',
      true,
    ],
    [
      'fewer lines than belong to its making',
      () => file(A, [start(0)], { start: 2 }),
      'fewer lines than belong to its making',
      true,
    ],
    [
      'a good chain with a line that does not hold what its kind must hold',
      () => file(A, [...turn(0), ['turn-start', { turn: 1 }]]),
      'a turn starts without its text',
      true,
    ],
    [
      'such a line among the lines of its making',
      () => file(A, [['turn-start', { turn: 0 }]], { start: 1 }),
      'a turn starts without its text',
      true,
    ],
  ])('a damaged journal: %s', (_name, read, reason, hasHeader) => {
    const found = seeJournal(A, read());

    expect(found.state).toBe('damaged');
    expect(found.state === 'damaged' && found.reason).toContain(reason);
    expect('header' in found).toBe(hasHeader);
    expect('last' in found).toBe(hasHeader);
  });
});

describe('the list', () => {
  it('holds a chat that has a turn, with what a row shows', () => {
    const journal = seen(A, [
      [
        'turn-start',
        turnStartBody({ turn: 0, user: 'The first message', request: REQUEST, at: 100 }),
      ],
      reply(0),
      ['turn-start', turnStartBody({ turn: 1, user: 'second', request: REQUEST, at: 300 })],
    ]);

    expect(decide([journal], []).rows).toStrictEqual([
      {
        id: A,
        kind: 'chat',
        first: 'The first message',
        turns: 2,
        lastAt: 300,
        continuation: false,
      },
    ]);
  });

  it('says how a chat ends, and says only what is known', () => {
    const rows = decide(
      [
        seen(A, [...turn(0), ['sealed', {}]]),
        seen(B, [...turn(0), ['stopped', { why: 'too-large' }]]),
        seen(C, turn(0)),
      ],
      [],
    ).rows;

    expect(rows.map((row) => (row.kind === 'chat' ? row.end : 'x'))).toEqual([
      'sealed',
      'stopped',
      undefined,
    ]);
    expect(Object.keys(rows[2] ?? {})).toEqual(['id', 'kind', 'first', 'turns', 'continuation']);
  });

  it('holds no chat without a turn', () => {
    expect(decide([seen(A, []), seen(B, [['note', { key: 'k', value: 'v' }]])], []).rows).toEqual(
      [],
    );
  });

  it('keeps the order the journals were given in', () => {
    expect(ids(decide([seen(C, turn(0)), seen(A, turn(0)), seen(B, turn(0))], []).rows)).toEqual([
      C,
      A,
      B,
    ]);
  });

  it('holds a damaged or newer journal apart, as a file that cannot be used', () => {
    const damaged = seeJournal(A, readJournal(Buffer.from('not a journal\n')));
    const newer: SeenJournal = { id: B, state: 'newer' };

    expect(decide([damaged, newer, seen(C, turn(0))], []).rows).toStrictEqual([
      { id: A, kind: 'unusable', why: 'damaged' },
      { id: B, kind: 'unusable', why: 'newer' },
      { id: C, kind: 'chat', first: 'question 0', turns: 1, continuation: false },
    ]);
  });
});

describe('a chat that is continued in another file', () => {
  it('is out of the list, and the file that continues it is in, labelled as a continuation', () => {
    const source = file(A, [...turn(0), ['sealed', {}]]);
    const next = continued(B, A, source, turn(1));
    const decided = decide([seeJournal(A, source), next.seen], []);

    expect(decided.rows).toStrictEqual([
      { id: B, kind: 'chat', first: 'question 0', turns: 2, continuation: true },
    ]);
    expect(decided.continued).toEqual(new Map([[A, [B]]]));
    expect(decided.removable.size).toBe(0);
  });

  it('is continued at the line before its seal, also when the seal came after the copy', () => {
    const unsealed = file(A, turn(0));
    const next = continued(B, A, unsealed);
    const sealedLater = seen(A, [...turn(0), ['sealed', {}]]);

    expect(ids(decide([sealedLater, next.seen], []).rows)).toEqual([B]);
  });

  it('appears again when it has grown, and both are chats', () => {
    const next = continued(B, A, file(A, turn(0)));
    const grown = seen(A, [...turn(0), ...turn(1)]);

    const decided = decide([grown, next.seen], []);

    expect(ids(decided.rows)).toEqual([A, B]);
    expect(decided.continued.size).toBe(0);
  });

  it('is out again when it is continued once more at its new last line', () => {
    const first = continued(B, A, file(A, turn(0)));
    const grownFile = file(A, [...turn(0), ...turn(1)]);
    const second = continued(C, A, grownFile);

    const decided = decide([seeJournal(A, grownFile), first.seen, second.seen], []);

    expect(ids(decided.rows)).toEqual([B, C]);
    expect(decided.continued).toEqual(new Map([[A, [C]]]));
  });

  it('gives the same answer in whatever order the files were read', () => {
    const first = continued(B, A, file(A, turn(0)));
    const grownFile = file(A, [...turn(0), ...turn(1)]);
    const second = continued(C, A, grownFile);
    const all = [seeJournal(A, grownFile), first.seen, second.seen];
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];

    for (const order of orders) {
      const decided = decide(
        order.flatMap((index) => all.slice(index, index + 1)),
        [],
      );
      expect(new Set(ids(decided.rows))).toEqual(new Set([B, C]));
    }
  });

  it('by two windows at once has two continuations, and both are chats', () => {
    const source = file(A, turn(0));
    const one = continued(B, A, source, turn(1));
    const two = continued(C, A, source);

    const decided = decide([seeJournal(A, source), one.seen, two.seen], []);

    expect(ids(decided.rows)).toEqual([B, C]);
    expect(decided.continued.get(A)).toEqual([B, C]);
  });

  it('through a chain: only the last file is in the list', () => {
    const a = file(A, [...turn(0), ['sealed', {}]]);
    const b = continued(B, A, a, [...turn(1), ['sealed', {}]]);
    const c = continued(C, B, b.reading, turn(2));

    const decided = decide([seeJournal(A, a), b.seen, c.seen], []);

    expect(ids(decided.rows)).toEqual([C]);
    expect(c.seen.state === 'sound' && c.seen.header.lineage.map((entry) => entry.file)).toEqual([
      A,
      B,
    ]);
  });

  it.each<[string, (child: JournalReading, header: StoreHeader) => SeenJournal]>([
    [
      'damaged after the lines of its making',
      (child) => seeJournal(B, { ...child, end: 'damaged', reason: 'a bad line' }),
    ],
    [
      'damaged by a line that does not hold what its kind must hold',
      (_child, header) =>
        seeJournal(
          B,
          readJournal(bytesOf(storeHeaderBody(header), [...turn(0), ['turn-start', { turn: 1 }]])),
        ),
    ],
    [
      'short of the lines of its making',
      (_child, header) => seeJournal(B, readJournal(bytesOf(storeHeaderBody(header), [start(0)]))),
    ],
    ['of a newer format', () => ({ id: B, state: 'newer' })],
  ])('is not hidden by a file that is %s', (_name, spoil) => {
    const source = file(A, turn(0));
    const good = continued(B, A, source);
    if (good.seen.state !== 'sound') {
      throw new Error('the continuation is not sound');
    }
    const child = spoil(good.reading, good.seen.header);
    expect(child.state).not.toBe('sound');

    const decided = decide([seeJournal(A, source), child], []);

    expect(decided.rows[0]).toMatchObject({ id: A, kind: 'chat' });
    expect(decided.rows[1]).toMatchObject({ id: B, kind: 'unusable' });
    expect(decided.continued.size).toBe(0);
    expect(decided.removable.size).toBe(0);
  });

  it('is not hidden by a lineage that names another line of it', () => {
    const source = seen(A, turn(0));
    const other = (entry: Partial<Boundary>) =>
      seen(B, turn(0), { lineage: [{ ...boundary(source), ...entry }] });

    expect(ids(decide([source, other({ seq: 1 })], []).rows)).toEqual([A, B]);
    expect(ids(decide([source, other({ sum: '0000000000000000' })], []).rows)).toEqual([A, B]);
    // Another file that happens to end at a line with the same number and check value.
    expect(ids(decide([source, other({ file: D })], []).rows)).toEqual([A, B]);
    expect(ids(decide([source, other({})], []).rows)).toEqual([B]);
  });

  it('leaves out a damaged file that a sound journal continues as far as it can be read', () => {
    const source = file(A, turn(0));
    const next = continued(B, A, source);
    const damagedLater = seeJournal(A, {
      ...file(A, turn(0)),
      end: 'damaged',
      reason: 'a bad line',
    });

    expect(damagedLater.state).toBe('damaged');
    expect(ids(decide([damagedLater, next.seen], []).rows)).toEqual([B]);
  });
});

describe('deleting a chat', () => {
  it('takes it out of the list, and it may be removed when it is sealed', () => {
    const open = seen(A, turn(0));
    const sealed = seen(B, [...turn(0), ['sealed', {}]]);

    const decided = decide(
      [open, sealed, seen(C, turn(0))],
      [deletionOf(open), deletionOf(sealed)],
    );

    expect(ids(decided.rows)).toEqual([C]);
    expect(decided.deleted).toEqual(new Set([A, B]));
    // A file that is not sealed may still be written by its maker.
    expect(decided.removable).toEqual(new Set([B]));
  });

  it('deletes a copy that appears later, whatever it has gained', () => {
    const chosen = file(B, turn(0));
    const deletion = deletionOf(seeJournal(B, chosen));
    const late = continued(C, B, chosen, turn(1));
    const later = continued(D, C, late.reading);

    const decided = decide([late.seen, later.seen], [deletion]);

    expect(decided.rows).toEqual([]);
    expect(decided.deleted).toEqual(new Set([C, D]));
  });

  it('keeps the older files out of the list while they end where they were continued', () => {
    const a = file(A, [...turn(0), ['sealed', {}]]);
    const b = continued(B, A, a, turn(1));

    const decided = decide([seeJournal(A, a)], [deletionOf(b.seen)]);

    expect(decided.rows).toEqual([]);
    expect(decided.deleted.size).toBe(0);
    // Sealed, and continued by the deletion: nothing of it is anywhere else that is wanted.
    expect(decided.removable).toEqual(new Set([A]));
  });

  it('does not touch an older file that has gained a turn since: it is a chat of its own', () => {
    const b = continued(B, A, file(A, turn(0)), turn(1));
    const grown = seen(A, [
      ...turn(0),

      start(1, 'written in another window'),
      reply(1),
      ['sealed', {}],
    ]);

    const decided = decide([grown, b.seen], [deletionOf(b.seen)]);

    expect(decided.rows).toMatchObject([{ id: A, kind: 'chat', turns: 2 }]);
    expect(decided.deleted).toEqual(new Set([B]));
    expect(decided.removable.has(A)).toBe(false);
  });

  it('leaves a chat that another window continued from the same older file', () => {
    const a = file(A, [...turn(0), ['sealed', {}]]);
    const chosen = continued(B, A, a, turn(1));
    const sibling = continued(C, A, a, turn(1));

    const decided = decide(
      [seeJournal(A, a), chosen.seen, sibling.seen],
      [deletionOf(chosen.seen)],
    );

    expect(ids(decided.rows)).toEqual([C]);
    expect(decided.deleted).toEqual(new Set([B]));
  });

  it('does not allow the removal of an older file that is not sealed, or is damaged', () => {
    const b = continued(B, A, file(A, turn(0)));
    const unsealed = seen(A, turn(0));
    const damaged = seeJournal(A, {
      ...file(A, [...turn(0), ['sealed', {}]]),
      end: 'damaged',
      reason: 'x',
    });

    expect(decide([unsealed], [deletionOf(b.seen)]).removable.size).toBe(0);
    expect(decide([damaged], [deletionOf(b.seen)]).removable.size).toBe(0);
    expect(decide([damaged], [deletionOf(b.seen)]).rows).toEqual([]);
  });

  it('counts all deletions together, and the same one twice changes nothing', () => {
    const a = seen(A, turn(0));
    const b = seen(B, turn(0));
    const once = decide([a, b, seen(C, turn(0))], [deletionOf(a), deletionOf(b)]);
    const twice = decide([a, b, seen(C, turn(0))], [deletionOf(b), deletionOf(a), deletionOf(a)]);

    expect(ids(once.rows)).toEqual([C]);
    expect(twice).toEqual(once);
  });

  it('takes a damaged or newer file out of the list when it is named', () => {
    const damaged = seeJournal(A, readJournal(Buffer.from('not a journal\n')));
    const newer: SeenJournal = { id: B, state: 'newer' };

    const decided = decide(
      [damaged, newer],
      [
        { file: A, lineage: [] },
        { file: B, lineage: [] },
      ],
    );

    expect(decided.rows).toEqual([]);
    expect(decided.removable.size).toBe(0);
  });

  it('of a chat that is not there deletes nothing else', () => {
    const decided = decide([seen(A, turn(0))], [{ file: D, lineage: [] }]);

    expect(ids(decided.rows)).toEqual([A]);
    expect(decided.deleted.size).toBe(0);
  });
});

describe('whether a chat can be continued', () => {
  it('a chat in the list can, and the answer is its journal', () => {
    const journal = seen(A, turn(0));

    expect(continuable(A, [journal], [])).toBe(journal);
    expect(continuable(A, [seen(A, [...turn(0), ['sealed', {}]])], [])).toMatchObject({
      state: 'sound',
    });
    expect(continuable(A, [seen(A, [...turn(0), start(1)])], [])).toMatchObject({ state: 'sound' });
  });

  it.each<[string, () => [SeenJournal[], Deletion[]], unknown]>([
    ['one that is not there', () => [[seen(B, turn(0))], []], { why: 'not-found' }],
    [
      'a damaged one',
      () => [[seeJournal(A, readJournal(Buffer.from('x\n')))], []],
      { why: 'damaged' },
    ],
    ['a newer one', () => [[{ id: A, state: 'newer' }], []], { why: 'newer' }],
    ['a deleted one', () => [[seen(A, turn(0))], [{ file: A, lineage: [] }]], { why: 'deleted' }],
    [
      'a damaged one that is deleted',
      () => [[seeJournal(A, readJournal(Buffer.from('x\n')))], [{ file: A, lineage: [] }]],
      { why: 'deleted' },
    ],
    [
      'one whose saving stopped',
      () => [[seen(A, [...turn(0), ['stopped', { why: 'setting' }]])], []],
      { why: 'stopped' },
    ],
    [
      'one at the limit of its lineage',
      () => [
        [
          seen(A, turn(0), {
            lineage: Array.from({ length: MAX_LINEAGE }, (_item, index) => ({
              file: (index + 1).toString(16).padStart(32, '0'),
              seq: 1,
              sum: '0123456789abcdef',
            })),
          }),
        ],
        [],
      ],
      { why: 'lineage-full' },
    ],
  ])('%s cannot', (_name, given, refusal) => {
    const [journals, deletions] = given();

    expect(continuable(A, journals, deletions)).toStrictEqual(refusal);
  });

  it('one that was continued elsewhere cannot, and the answer names the chats that continue it', () => {
    const source = file(A, turn(0));
    const one = continued(B, A, source);
    const two = continued(C, A, source);
    const journals = [seeJournal(A, source), one.seen, two.seen];

    expect(continuable(A, journals, [])).toStrictEqual({ why: 'continued', by: [B, C] });
    // One of them was deleted since: it is not offered.
    expect(continuable(A, journals, [deletionOf(one.seen)])).toStrictEqual({
      why: 'continued',
      by: [C],
    });
  });

  it('one that was continued and has grown since can', () => {
    const next = continued(B, A, file(A, turn(0)));
    const grown = seen(A, [...turn(0), ...turn(1)]);

    expect(continuable(A, [grown, next.seen], [])).toBe(grown);
  });
});

describe('the file that continues a chat', () => {
  const kinds = (lines: readonly JournalLine[]): JournalKind[] => lines.map(([t]) => t);

  it('carries the lines as they were read, without the seal and the records of cuts', () => {
    const lines: JournalLine[] = [
      start(0),
      ['note', { key: 'k', value: 'v' }],
      ['cut', { bytes: 9 }],
      reply(0),
      ['text-only', { through: 0 }],
      ['sealed', {}],
    ];
    const reading = file(A, lines);
    const source = seeJournal(A, reading);
    if (source.state !== 'sound') {
      throw new Error('not sound');
    }

    const made = continuation(B, source, reading, { app: '0.1.0', at: 7 });

    expect(kinds(made.lines)).toEqual(['turn-start', 'note', 'turn-end', 'text-only']);
    expect(made.lines.map(([, body]) => body)).toEqual([
      lines[0]?.[1],
      lines[1]?.[1],
      lines[3]?.[1],
      lines[4]?.[1],
    ]);
    expect(made.lines[0]?.[1]).toBe(reading.records[1]?.body);
    expect(made.header).toStrictEqual({
      file: B,
      lineage: [{ file: A, seq: 5, sum: reading.sums[5] }],
      start: 4,
      app: '0.1.0',
      at: 7,
    });
  });

  it('has the boundary at a cut that ends the source, though the cut is not carried', () => {
    const reading = file(A, [...turn(0), ['cut', { bytes: 3 }]]);
    const source = seeJournal(A, reading);
    if (source.state !== 'sound') {
      throw new Error('not sound');
    }

    const made = continuation(B, source, reading);

    expect(kinds(made.lines)).toEqual(['turn-start', 'turn-end']);
    expect(made.header.lineage).toEqual([{ file: A, seq: 3, sum: reading.sums[3] }]);
    // The source ends at that cut now, so it is continued.
    const child = seeJournal(B, readJournal(bytesOf(storeHeaderBody(made.header), made.lines)));
    expect(ids(decide([source, child], []).rows)).toEqual([B]);
  });

  it.each([
    ['sealed, as interrupted by a stopped core', true, 'core-stopped', 'interrupted'],
    [
      'not sealed, as copied, since its writer may still be running it',
      false,
      'copied',
      'outcome-unknown',
    ],
  ])('closes a turn that is open in a source that is %s', (_name, sealed, why, notice) => {
    const reading = file(A, [
      ...turn(0),
      start(1),
      ...(sealed ? [['sealed', {}] as JournalLine] : []),
    ]);
    const source = seeJournal(A, reading);
    if (source.state !== 'sound') {
      throw new Error('not sound');
    }

    const made = continuation(B, source, reading);

    expect(made.lines.at(-1)).toEqual(['turn-end', { turn: 1, outcome: 'interrupted', why }]);
    expect(made.header.start).toBe(4);
    const child = readJournal(bytesOf(storeHeaderBody(made.header), made.lines));
    const session = readSession(child.records);
    expect(typeof session === 'object' && session.open).toBeUndefined();
    expect(typeof session === 'object' && session.display.at(-1)).toEqual({
      kind: 'notice',
      turn: 1,
      notice,
    });
    // The boundary is the open turn's start, the last line that was read.
    expect(made.header.lineage.at(-1)?.seq).toBe(3);
  });

  it('adds nothing when no turn is open, and the copy holds the same conversation', () => {
    const reading = file(A, [...turn(0), ...turn(1)]);
    const next = continued(B, A, reading);
    const before = readSession(reading.records);
    const after = readSession(next.reading.records);

    expect(next.seen.state === 'sound' && next.seen.header.start).toBe(4);
    expect(typeof after === 'object' && typeof before === 'object' && after.messages).toEqual(
      typeof before === 'object' && before.messages,
    );
    expect(typeof after === 'object' && typeof before === 'object' && after.display).toEqual(
      typeof before === 'object' && before.display,
    );
  });

  it('keeps the whole descent, oldest first', () => {
    const a = file(A, turn(0));
    const b = continued(B, A, a, turn(1));
    const c = continued(C, B, b.reading, turn(2));
    const d = continued(D, C, c.reading);

    expect(d.seen.state === 'sound' && d.seen.header.lineage.map((entry) => entry.file)).toEqual([
      A,
      B,
      C,
    ]);
    expect(d.seen.state === 'sound' && d.seen.header.lineage[1]).toEqual(boundary(b.seen));
    expect(d.seen.state === 'sound' && d.seen.session.turns).toHaveLength(3);
  });
});
