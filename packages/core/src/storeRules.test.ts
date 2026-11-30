import { describe, expect, it } from 'vitest';
import {
  type JournalKind,
  type JournalLine,
  Journal,
  type JournalFile,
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
  type SoundJournal,
  type StoreHeader,
  continuable,
  continuation,
  decide,
  deletionOf,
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
const E = id('e');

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
const SEAL: JournalLine = ['sealed', {}];

/** The bytes of a journal with this header and these lines. */
function bytesOf(header: Body, lines: readonly JournalLine[]): Uint8Array {
  let sum = '';
  const chunks: Uint8Array[] = [];
  [['header', { format: 1, ...header }] as JournalLine, ...lines].forEach(([t, body], seq) => {
    const line = encodeLine({ seq, t, body }, sum);
    sum = line.sum;
    chunks.push(line.bytes);
  });
  return Buffer.concat(chunks);
}

/** A journal file as it is read: these lines after a header of the store. */
function file(
  name: string,
  lines: readonly JournalLine[],
  header: Partial<StoreHeader> = {},
): JournalReading {
  return readJournal(
    bytesOf(storeHeaderBody({ file: name, lineage: [], start: 0, ...header }), lines),
  );
}

function sound(journal: SeenJournal): SoundJournal {
  if (journal.state !== 'sound') {
    throw new Error(`the journal is ${journal.state}`);
  }
  return journal;
}

const seen = (name: string, lines: readonly JournalLine[], header?: Partial<StoreHeader>) =>
  seeJournal(name, file(name, lines, header));

/** The file that continues `source`, as the store would make and then read it, with more lines. */
function continued(
  name: string,
  sourceName: string,
  source: JournalReading,
  more: readonly JournalLine[] = [],
): { reading: JournalReading; seen: SoundJournal } {
  const made = continuation(name, sourceName, source);
  if ('why' in made) {
    throw new Error(`the source is ${made.why}`);
  }
  const reading = readJournal(bytesOf(storeHeaderBody(made.header), [...made.lines, ...more]));
  return { reading, seen: sound(seeJournal(name, reading)) };
}

/**
 * A file that says by hand where it continues another: nothing of it comes
 * from the code that makes continuations, so the rule that compares is
 * tested apart from the rule that writes.
 */
function claiming(
  name: string,
  lineage: readonly Boundary[],
  lines: readonly JournalLine[] = turn(0),
): SeenJournal {
  return seen(name, lines, { lineage, start: 0 });
}

/** The line of `reading` at `seq`, as a boundary of the file `name`. */
const at = (name: string, reading: JournalReading, seq: number): Boundary => ({
  file: name,
  seq,
  sum: reading.sums[seq] ?? '',
});

const deleting = (name: string, journals: readonly SeenJournal[], before: Deletion[] = []) => {
  const deletion = deletionOf(name, journals, before);
  if (deletion === undefined) {
    throw new Error('the chat is not in the list');
  }
  return deletion;
};
const ids = (rows: readonly { id: string }[]): string[] => rows.map((row) => row.id);
const plain = (file: string): Deletion => ({ file, lineage: [], keeps: [] });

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

  it('reads a number of minus zero as the zero that is written', () => {
    const read = readStoreHeader({
      format: 1,
      file: A,
      lineage: [{ file: B, seq: -0, sum: '0123456789abcdef' }],
      start: 0,
    });

    expect(typeof read === 'object' && Object.is(read.lineage[0]?.seq, 0)).toBe(true);
  });

  it('holds nothing but what it knows', () => {
    const given = { ...full, secret: 'x', lineage: [{ ...lineage[0], more: 1 } as Boundary] };

    expect(JSON.stringify(storeHeaderBody(given))).toBe(
      `{"file":"${A}","lineage":[{"file":"${B}","seq":4,"sum":"0123456789abcdef"}],"start":6,"app":"0.1.0","at":1700000000000}`,
    );
  });

  const good = { ...storeHeaderBody(full), format: 1 };
  const first = lineage[0];
  it.each<[string, Record<string, unknown>, string]>([
    ['another format', { ...good, format: 2 }, 'another format'],
    ['no format', { ...good, format: undefined }, 'another format'],
    ['no id', { ...good, file: undefined }, 'does not name its file'],
    ['an id that is none', { ...good, file: 'chat-1' }, 'does not name its file'],
    ['no lineage', { ...good, lineage: undefined }, 'a lineage is not a list'],
    ['a lineage that is an object', { ...good, lineage: {} }, 'a lineage is not a list'],
    ['an entry that is text', { ...good, lineage: [B] }, 'no id'],
    ['an entry with an id that is none', { ...good, lineage: [{ ...first, file: 'b' }] }, 'no id'],
    [
      'an entry without a number',
      { ...good, lineage: [{ file: B, sum: first?.sum }] },
      'where a file was continued',
    ],
    [
      'an entry with a number below zero',
      { ...good, lineage: [{ ...first, seq: -1 }] },
      'where a file was continued',
    ],
    [
      'an entry with a number that is not whole',
      { ...good, lineage: [{ ...first, seq: 1.5 }] },
      'where a file was continued',
    ],
    [
      'an entry without a check value',
      { ...good, lineage: [{ file: B, seq: 1 }] },
      'where a file was continued',
    ],
    [
      'an entry with a short check value',
      { ...good, lineage: [{ ...first, sum: 'abc' }] },
      'where a file was continued',
    ],
    [
      'an entry with a check value in capitals',
      { ...good, lineage: [{ ...first, sum: 'ABCDEF0123456789' }] },
      'where a file was continued',
    ],
    [
      'a file twice in its lineage',
      { ...good, lineage: [first, first] },
      'twice, or the file itself',
    ],
    [
      'the file itself in its lineage',
      { ...good, lineage: [{ ...first, file: A }] },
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
    const header = (entries: Boundary[]) => ({ format: 1, file: A, lineage: entries, start: 0 });

    expect(readStoreHeader(header(longest))).toMatchObject({ file: A });
    expect(readStoreHeader(header([...longest, entry(MAX_LINEAGE + 1)]))).toBe(
      'a lineage is longer than a lineage may be',
    );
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
    keeps: [C, D],
    at: 5,
  };

  it('comes back as it was written', () => {
    expect(readDeletion(deletionRecord(deletion))).toStrictEqual(deletion);
    expect(readDeletion(JSON.parse(JSON.stringify(deletionRecord(deletion))))).toStrictEqual(
      deletion,
    );
    expect(Object.keys(deletionRecord(plain(A)))).toEqual(['format', 'file', 'lineage', 'keeps']);
  });

  const good = deletionRecord(deletion);
  const KEEPS = 'a deletion keeps a chat twice, or one it deletes or descends from';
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
    ['no chats to keep', { ...good, keeps: undefined }, 'which chats it keeps'],
    ['chats to keep that are an object', { ...good, keeps: {} }, 'which chats it keeps'],
    ['a chat to keep that is no id', { ...good, keeps: [C, 'x'] }, 'which chats it keeps'],
    ['a chat to keep twice', { ...good, keeps: [C, C] }, KEEPS],
    ['the deleted chat among those to keep', { ...good, keeps: [A] }, KEEPS],
    ['a file it descends from among those to keep', { ...good, keeps: [B] }, KEEPS],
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
    expect(() => deletionRecord(plain('x'))).toThrow('does not name its chat');
  });
});

describe('what a reading of a journal folder finds', () => {
  it('a sound journal, with what a list needs of it and none of its turns', () => {
    const journal = seen(A, [
      [
        'turn-start',
        turnStartBody({ turn: 0, user: 'The first message', request: REQUEST, at: 100 }),
      ],
      reply(0),
      ['turn-start', turnStartBody({ turn: 1, user: 'second', request: REQUEST, at: 300 })],
    ]);

    expect(journal).toMatchObject({ first: 'The first message', turns: 2, lastAt: 300, open: 1 });
    expect(journal).not.toHaveProperty('session');
    expect(Object.keys(seen(A, []))).toEqual([
      'id',
      'state',
      'header',
      'last',
      'sealed',
      'stopped',
      'turns',
    ]);
  });

  it('a sound journal, and whether it is sealed or stopped', () => {
    expect(seen(A, [...turn(0), start(1)])).toMatchObject({
      state: 'sound',
      sealed: false,
      stopped: false,
    });
    expect(seen(A, [...turn(0), SEAL])).toMatchObject({
      state: 'sound',
      sealed: true,
      stopped: false,
    });
    expect(seen(A, [...turn(0), ['stopped', { why: 'setting' }]])).toMatchObject({
      state: 'sound',
      sealed: false,
      stopped: true,
    });
  });

  it.each<[string, JournalLine[], number]>([
    ['its last line, when that is a line of the chat', [...turn(0), start(1)], 3],
    ['the line before a seal', [...turn(0), SEAL], 2],
    ['the line before the record of a cut', [...turn(0), ['cut', { bytes: 3 }]], 2],
    ['the line before a cut and a seal', [...turn(0), ['cut', { bytes: 3 }], SEAL], 2],
    ['the line before several cuts', [...turn(0), ['cut', { bytes: 3 }], ['cut', { bytes: 1 }]], 2],
    ['a line after a cut', [start(0), ['cut', { bytes: 3 }], reply(0)], 3],
    ['a note', [...turn(0), ['note', { key: 'k', value: 'v' }]], 3],
    ['the line that says saving stopped', [...turn(0), ['stopped', { why: 'setting' }]], 3],
    [
      'its header, when nothing follows that a continuation would carry',
      [['cut', { bytes: 3 }], SEAL],
      0,
    ],
    ['its header, when nothing follows at all', [], 0],
  ])('the boundary of a sound journal is %s', (_name, lines, seq) => {
    const reading = file(A, lines);

    expect(sound(seeJournal(A, reading)).last).toStrictEqual({ seq, sum: reading.sums[seq] });
  });

  it('a half-written end is no damage', () => {
    const bytes = bytesOf(storeHeaderBody({ file: A, lineage: [], start: 0 }), turn(0));
    const reading = readJournal(Buffer.concat([bytes, Buffer.from('{"seq":3,"t":"no')]));

    expect(reading.end).toBe('partial');
    expect(seeJournal(A, reading)).toMatchObject({ state: 'sound', last: { seq: 2 } });
  });

  it('a newer journal, of which nothing is read', () => {
    const newer = readJournal(
      bytesOf({ ...storeHeaderBody({ file: A, lineage: [], start: 0 }), format: 2 }, turn(0)),
    );

    expect(newer.end).toBe('newer');
    expect(newer.records).toHaveLength(0);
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
    // Nothing of a damaged file says where it ends.
    expect(found).not.toHaveProperty('last');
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
        seen(A, [...turn(0), SEAL]),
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
    const source = file(A, [...turn(0), SEAL]);
    const next = continued(B, A, source, turn(1));
    const decided = decide([seeJournal(A, source), next.seen], []);

    expect(decided.rows).toStrictEqual([
      { id: B, kind: 'chat', first: 'question 0', turns: 2, continuation: true },
    ]);
    expect(decided.continued).toEqual(new Set([A]));
    expect(decided.removable.size).toBe(0);
  });

  it.each<[string, JournalLine[], number]>([
    ['its last line', turn(0), 2],
    ['the line before its seal', [...turn(0), SEAL], 2],
    ['the line before a cut at its end', [...turn(0), ['cut', { bytes: 3 }]], 2],
    ['the start of a turn that is open', [...turn(0), start(1)], 3],
    ['a note at its end', [...turn(0), ['note', { key: 'k', value: 'v' }]], 3],
  ])(
    'is out of the list when a file says by hand that it continues it at %s',
    (_name, lines, seq) => {
      const reading = file(A, lines);
      const source = seeJournal(A, reading);

      expect(ids(decide([source, claiming(B, [at(A, reading, seq)])], []).rows)).toEqual([B]);
      // One line earlier, and it is not continued.
      expect(ids(decide([source, claiming(B, [at(A, reading, seq - 1)])], []).rows)).toEqual([
        A,
        B,
      ]);
    },
  );

  it('is not hidden by a lineage that names another line, another check value or another file', () => {
    const reading = file(A, turn(0));
    const source = seeJournal(A, reading);
    const exact = at(A, reading, 2);

    expect(
      ids(decide([source, claiming(B, [{ ...exact, sum: '0000000000000000' }])], []).rows),
    ).toEqual([A, B]);
    expect(ids(decide([source, claiming(B, [{ ...exact, file: D }])], []).rows)).toEqual([A, B]);
    expect(ids(decide([source, claiming(B, [{ ...exact, seq: exact.seq + 1 }])], []).rows)).toEqual(
      [A, B],
    );
    expect(ids(decide([source, claiming(B, [exact])], []).rows)).toEqual([B]);
  });

  it('stays out of the list when its writer seals it, or cuts a half-written end, after the copy', () => {
    const next = continued(B, A, file(A, turn(0)));

    for (const later of [
      [SEAL],
      [['cut', { bytes: 4 }] as JournalLine],
      [['cut', { bytes: 4 }] as JournalLine, SEAL],
    ]) {
      expect(ids(decide([seen(A, [...turn(0), ...later]), next.seen], []).rows)).toEqual([B]);
    }
  });

  it('appears again when it has grown, and both are chats', () => {
    const next = continued(B, A, file(A, turn(0)));
    const grown = seen(A, [...turn(0), ...turn(1)]);

    const decided = decide([grown, next.seen], []);

    expect(ids(decided.rows)).toEqual([A, B]);
    expect(decided.continued.size).toBe(0);
  });

  it('appears again when it has gained a note only', () => {
    const next = continued(B, A, file(A, turn(0)));

    expect(
      ids(decide([seen(A, [...turn(0), ['note', { key: 'k', value: 'v' }]]), next.seen], []).rows),
    ).toEqual([A, B]);
  });

  it('is out again when it is continued once more at its new last line', () => {
    const first = continued(B, A, file(A, turn(0)));
    const grownFile = file(A, [...turn(0), ...turn(1)]);
    const second = continued(C, A, grownFile);

    const decided = decide([seeJournal(A, grownFile), first.seen, second.seen], []);

    expect(ids(decided.rows)).toEqual([B, C]);
    expect(decided.continued).toEqual(new Set([A]));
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
      expect(decided.continued).toEqual(new Set([A]));
    }
  });

  it('by two windows at once has two continuations, and both are chats', () => {
    const source = file(A, turn(0));
    const one = continued(B, A, source, turn(1));
    const two = continued(C, A, source);

    const decided = decide([seeJournal(A, source), one.seen, two.seen], []);

    expect(ids(decided.rows)).toEqual([B, C]);
    expect(decided.continued).toEqual(new Set([A]));
  });

  it('through a chain: only the last file is in the list', () => {
    const a = file(A, [...turn(0), SEAL]);
    const b = continued(B, A, a, [...turn(1), SEAL]);
    const c = continued(C, B, b.reading, turn(2));

    const decided = decide([seeJournal(A, a), b.seen, c.seen], []);

    expect(ids(decided.rows)).toEqual([C]);
    expect(decided.continued).toEqual(new Set([A, B]));
    expect(c.seen.header.lineage.map((entry) => entry.file)).toEqual([A, B]);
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
    const child = spoil(good.reading, good.seen.header);
    expect(child.state).not.toBe('sound');

    const decided = decide([seeJournal(A, source), child], []);

    expect(decided.rows[0]).toMatchObject({ id: A, kind: 'chat' });
    expect(decided.rows[1]).toMatchObject({ id: B, kind: 'unusable' });
    expect(decided.continued.size).toBe(0);
    expect(decided.removable.size).toBe(0);
  });

  it('is not hidden by a file that holds no turn, whatever that file says', () => {
    const reading = file(A, turn(0));
    const empty = claiming(B, [at(A, reading, 2)], []);
    const notes = claiming(C, [at(A, reading, 2)], [['note', { key: 'k', value: 'v' }]]);

    expect(empty.state).toBe('sound');
    expect(decide([seeJournal(A, reading), empty, notes], []).rows).toMatchObject([
      { id: A, kind: 'chat' },
    ]);
  });

  it('is shown as a file that cannot be used when it is damaged, though another file continues it', () => {
    const source = file(A, turn(0));
    const next = continued(B, A, source);
    // Its writer went on after the copy, and what it added was damaged: a
    // turn may be in there that is nowhere else.
    const damagedLater = seeJournal(A, {
      ...file(A, turn(0)),
      end: 'damaged',
      reason: 'a bad line',
    });

    const decided = decide([damagedLater, next.seen], []);

    expect(decided.rows).toMatchObject([
      { id: A, kind: 'unusable', why: 'damaged' },
      { id: B, kind: 'chat' },
    ]);
    expect(decided.continued.size).toBe(0);
  });
});

describe('deleting a chat', () => {
  it('takes it out of the list, and it may be removed when it is sealed', () => {
    const open = seen(A, turn(0));
    const sealed = seen(B, [...turn(0), SEAL]);
    const journals = [open, sealed, seen(C, turn(0))];

    const decided = decide(journals, [deleting(A, journals), deleting(B, journals)]);

    expect(ids(decided.rows)).toEqual([C]);
    expect(decided.deleted).toEqual(new Set([A, B]));
    // A file that is not sealed may still be written by its maker.
    expect(decided.removable).toEqual(new Set([B]));
  });

  it('gives no record for a chat that is not in the list', () => {
    const source = file(A, turn(0));
    const next = continued(B, A, source);
    const journals = [seeJournal(A, source), next.seen];

    expect(deletionOf(A, journals, [])).toBeUndefined();
    expect(deletionOf(D, journals, [])).toBeUndefined();
    expect(deletionOf(B, journals, [deleting(B, journals)])).toBeUndefined();
    expect(deletionOf(B, journals, [], 9)).toStrictEqual({
      file: B,
      lineage: next.seen.header.lineage,
      keeps: [],
      at: 9,
    });
  });

  it('deletes a copy that appears later, whatever it has gained, and what continues that copy', () => {
    const chosen = file(B, turn(0));
    const deletion = deleting(B, [seeJournal(B, chosen)]);
    const late = continued(C, B, chosen, turn(1));
    const later = continued(D, C, late.reading, turn(2));

    const decided = decide([late.seen, later.seen], [deletion]);

    expect(decided.rows).toEqual([]);
    expect(decided.deleted).toEqual(new Set([C, D]));
  });

  it('keeps a chat that another window had continued from it before, with all that continues that chat', () => {
    // B was continued as C in another window. Both went on, so both are in
    // the list. D continues C later. Then the person deletes B.
    const b = file(B, turn(0));
    const c = continued(C, B, b, [start(1, 'only in C'), reply(1), SEAL]);
    const bGrown = file(B, [...turn(0), start(1, 'only in B'), reply(1), SEAL]);
    const before = [seeJournal(B, bGrown), c.seen, seen(A, turn(0))];
    expect(ids(decide(before, []).rows)).toEqual([B, C, A]);

    const deletion = deleting(B, before);
    const d = continued(D, C, c.reading, turn(2));
    const late = continued(E, B, bGrown);
    const decided = decide([...before, d.seen, late.seen], [deletion]);

    // The chat that descends from it is kept, and no chat that does not.
    expect(deletion.keeps).toEqual([C]);
    expect(decided.deleted).toEqual(new Set([B, E]));
    expect(ids(decided.rows)).toEqual([A, D]);
    expect(decided.removable).toEqual(new Set([B]));
    expect(decided.removable.has(C)).toBe(false);
  });

  it('keeps a file that descends from the chat and is out of the list, with the turns it gains later', () => {
    // Window 2 continued B as C. Window 3 continued C as D, so C is out of
    // the list. Window 1 went on in B. Then the person deletes B, and after
    // that window 2, which still holds C, adds a turn to it.
    const b = file(B, turn(0));
    const c = continued(C, B, b, [start(1, 'only in C'), reply(1)]);
    const d = continued(D, C, c.reading, turn(2));
    const bGrown = seen(B, [...turn(0), start(1, 'only in B'), reply(1)]);
    const journals = [bGrown, c.seen, d.seen];
    expect(ids(decide(journals, []).rows)).toEqual([B, D]);

    const deletion = deleting(B, journals);
    const cLater = sound(
      seeJournal(
        C,
        readJournal(
          bytesOf(storeHeaderBody(c.seen.header), [
            ...turn(0),
            start(1, 'only in C'),
            reply(1),
            start(2, 'typed in window 2 after the deletion'),
            reply(2),
            SEAL,
          ]),
        ),
      ),
    );
    const decided = decide([bGrown, cLater, d.seen], [deletion]);

    // C is named, and D is kept through it: D descends from C.
    expect(deletion.keeps).toEqual([C]);
    expect(decided.deleted).toEqual(new Set([B]));
    expect(ids(decided.rows)).toEqual([C, D]);
    expect(decided.removable.size).toBe(0);
  });

  it('keeps a continuation of a kept file that appears after the deletion', () => {
    const b = file(B, turn(0));
    const c = continued(C, B, b, turn(1));
    const d = continued(D, C, c.reading, turn(2));
    const bGrown = seen(B, [...turn(0), start(1, 'only in B'), reply(1)]);
    const journals = [bGrown, c.seen, d.seen];
    const deletion = deleting(B, journals);
    // Another window had read C while it was in the list, and continues it now.
    const e = continued(E, C, c.reading, [start(2, 'another way on'), reply(2), SEAL]);

    const decided = decide([...journals, e.seen], [deletion]);

    expect(ids(decided.rows)).toEqual([D, E]);
    expect(decided.deleted).toEqual(new Set([B]));
    expect(decided.removable.size).toBe(0);
    expect(continuable(E, [...journals, e.seen], [deletion])).toMatchObject({ state: 'sound' });
  });

  it('keeps a file that had no turn yet when the chat was deleted', () => {
    const b = file(B, turn(0));
    const empty = claiming(C, [at(B, b, 2)], []);
    const bGrown = seen(B, [...turn(0), ...turn(1)]);

    const deletion = deleting(B, [bGrown, empty]);
    const withTurn = claiming(C, [at(B, b, 2)], turn(0));

    expect(deletion.keeps).toEqual([C]);
    expect(ids(decide([bGrown, withTurn], [deletion]).rows)).toEqual([C]);
  });

  it('deletes a late copy made from an older line of the chat than it had when it was deleted', () => {
    const early = file(B, turn(0));
    const bGrown = seen(B, [...turn(0), ...turn(1)]);
    const deletion = deleting(B, [bGrown]);
    // A window that read the chat long before finishes its copy now.
    const late = continued(C, B, early, turn(1));

    const decided = decide([bGrown, late.seen], [deletion]);

    expect(decided.rows).toEqual([]);
    expect(decided.deleted).toEqual(new Set([B, C]));
  });

  it('deletes a chat that was kept by one deletion when it is deleted itself, and its late copies', () => {
    const a = file(A, [...turn(0), SEAL]);
    const b = continued(B, A, a, turn(1));
    const c = continued(C, B, b.reading, [start(2, 'only in C'), reply(2)]);
    const bGrown = sound(
      seeJournal(
        B,
        readJournal(
          bytesOf(storeHeaderBody(b.seen.header), [
            ...turn(0),
            ...turn(1),
            start(2, 'only in B'),
            reply(2),
          ]),
        ),
      ),
    );
    const journals = [seeJournal(A, a), bGrown, c.seen];
    const first = deleting(B, journals);
    const second = deleting(C, journals, [first]);
    const lateB = continued(D, B, b.reading, turn(2));
    const lateC = continued(E, C, c.reading);

    for (const deletions of [
      [first, second],
      [second, first],
    ]) {
      const decided = decide([...journals, lateB.seen, lateC.seen], deletions);
      expect(decided.rows).toEqual([]);
      expect(decided.deleted).toEqual(new Set([B, C, D, E]));
      // A is out of the list by the deletions, and may go when it is sealed.
      expect(decided.continued.has(A)).toBe(true);
      expect(decided.removable).toEqual(new Set([A]));
    }
  });

  it('is not hidden again, as an older file, by a late copy of a deleted chat', () => {
    // P was continued by X. X was damaged, so P is in the list again. The
    // person deletes the row of X. Then a copy of X appears that a window
    // made from an earlier, sound reading of it.
    const p = file(A, [...turn(0), SEAL]);
    const x = continued(B, A, p, turn(1));
    const xDamaged = seeJournal(B, { ...x.reading, end: 'damaged', reason: 'a bad line' });
    const journals = [seeJournal(A, p), xDamaged];
    expect(decide(journals, []).rows).toMatchObject([
      { id: A, kind: 'chat' },
      { id: B, kind: 'unusable' },
    ]);

    const deletion = deleting(B, journals);
    const late = continued(C, B, x.reading, turn(2));
    const decided = decide([...journals, late.seen], [deletion]);

    expect(decided.deleted).toEqual(new Set([B, C]));
    expect(decided.rows).toMatchObject([{ id: A, kind: 'chat' }]);
    expect(decided.removable.size).toBe(0);
  });

  it('keeps a damaged file that descends from the chat, since what it holds is not known', () => {
    const b = file(B, turn(0));
    const c = continued(C, B, b, turn(1));
    const cDamaged = seeJournal(C, { ...c.reading, end: 'damaged', reason: 'a bad line' });
    const bGrown = seen(B, [...turn(0), ...turn(1)]);
    const journals = [bGrown, cDamaged];

    const deletion = deleting(B, journals);

    expect(deletion.keeps).toEqual([C]);
    expect(decide(journals, [deletion]).rows).toStrictEqual([
      { id: C, kind: 'unusable', why: 'damaged' },
    ]);

    // And deleting the file that cannot be used keeps what descends from it.
    const d = continued(D, C, c.reading, turn(2));
    const all = [bGrown, cDamaged, d.seen];
    const ofDamaged = deleting(C, all);
    expect(ofDamaged).toStrictEqual({ file: C, lineage: [], keeps: [D] });
    expect(ids(decide(all, [ofDamaged]).rows)).toEqual([B, D]);
  });

  it('keeps such a chat also when an older file stands before both', () => {
    const a = file(A, [...turn(0), SEAL]);
    const b = continued(B, A, a);
    const c = continued(C, B, b.reading, [start(1, 'only in C'), reply(1)]);
    const bGrown = sound(
      seeJournal(
        B,
        readJournal(
          bytesOf(storeHeaderBody(b.seen.header), [
            ...turn(0),
            start(1, 'only in B'),
            reply(1),
            SEAL,
          ]),
        ),
      ),
    );
    const journals = [seeJournal(A, a), bGrown, c.seen];
    expect(ids(decide(journals, []).rows)).toEqual([B, C]);

    const decided = decide(journals, [deleting(B, journals)]);

    expect(ids(decided.rows)).toEqual([C]);
    expect(decided.deleted).toEqual(new Set([B]));
    // A is sealed and ends where the deleted chat continued it. C, which
    // stays, holds its own copy of what A holds, so A may go.
    expect(decided.removable).toEqual(new Set([A, B]));
    expect(decided.removable.has(C)).toBe(false);
  });

  it('keeps the older files out of the list while they end where they were continued', () => {
    const a = file(A, [...turn(0), SEAL]);
    const b = continued(B, A, a, turn(1));
    const deletion = deleting(B, [seeJournal(A, a), b.seen]);

    const decided = decide([seeJournal(A, a)], [deletion]);

    expect(decided.rows).toEqual([]);
    expect(decided.deleted.size).toBe(0);
    expect(decided.continued).toEqual(new Set([A]));
    // Sealed, and continued by the deletion: nothing of it is wanted anywhere.
    expect(decided.removable).toEqual(new Set([A]));
  });

  it('keeps the older files out of the list by the header of the deleted chat, whatever its record holds', () => {
    const a = file(A, [...turn(0), SEAL]);
    const b = continued(B, A, a, [...turn(1), SEAL]);
    const c = continued(C, B, b.reading, [...turn(2), SEAL]);
    const journals = [seeJournal(A, a), b.seen, c.seen];

    // A record without the lineage, as a mistaken writer might leave it.
    const decided = decide(journals, [plain(C)]);

    expect(decided.rows).toEqual([]);
    expect(decided.removable).toEqual(new Set([A, B, C]));
    expect(continuable(B, journals, [plain(C)])).toStrictEqual({ why: 'deleted' });
  });

  it('does not take the lineage from a record while the chat itself is there to say it', () => {
    const lonely = seen(A, [...turn(0), SEAL]);
    const chosen = seen(B, [...turn(0), SEAL]);
    // A record that claims, wrongly, that its chat continued A where A ends.
    const wrong: Deletion = { file: B, lineage: [{ file: A, ...sound(lonely).last }], keeps: [] };

    const decided = decide([lonely, chosen], [wrong]);

    expect(ids(decided.rows)).toEqual([A]);
    expect(decided.removable).toEqual(new Set([B]));
    // With the chat gone, the record is all there is, and it is relied on.
    expect(decide([lonely], [wrong]).rows).toEqual([]);
  });

  it('does not touch an older file that has gained a turn since: it is a chat of its own', () => {
    const b = continued(B, A, file(A, turn(0)), turn(1));
    const grown = seen(A, [...turn(0), start(1, 'written in another window'), reply(1), SEAL]);
    const journals = [grown, b.seen];

    const decided = decide(journals, [deleting(B, journals)]);

    expect(decided.rows).toMatchObject([{ id: A, kind: 'chat', turns: 2 }]);
    expect(decided.deleted).toEqual(new Set([B]));
    expect(decided.removable.has(A)).toBe(false);
  });

  it('leaves a chat that another window continued from the same older file', () => {
    const a = file(A, [...turn(0), SEAL]);
    const chosen = continued(B, A, a, turn(1));
    const sibling = continued(C, A, a, turn(1));
    const journals = [seeJournal(A, a), chosen.seen, sibling.seen];

    const decided = decide(journals, [deleting(B, journals)]);

    expect(ids(decided.rows)).toEqual([C]);
    expect(decided.deleted).toEqual(new Set([B]));
  });

  it('does not allow the removal of an older file that is not sealed, or is damaged', () => {
    const b = continued(B, A, file(A, turn(0)));
    const deletion = deleting(B, [seen(A, turn(0)), b.seen]);
    const damaged = seeJournal(A, { ...file(A, [...turn(0), SEAL]), end: 'damaged', reason: 'x' });

    expect(decide([seen(A, turn(0))], [deletion]).removable.size).toBe(0);
    expect(decide([damaged], [deletion]).removable.size).toBe(0);
    // A damaged older file is not hidden either: what is in it is not known.
    expect(decide([damaged], [deletion]).rows).toMatchObject([{ id: A, kind: 'unusable' }]);
  });

  it('keeps what either of two deletions of one chat keeps', () => {
    // Two windows delete B at the same moment. One of them had read the
    // chat C that descends from it, the other had not.
    const b = file(B, turn(0));
    const c = continued(C, B, b, [start(1, 'only in C'), reply(1)]);
    const bGrown = seen(B, [...turn(0), ...turn(1)]);
    const saw = deleting(B, [bGrown, c.seen]);
    const sawNot = deleting(B, [bGrown]);
    expect(saw.keeps).toEqual([C]);
    expect(sawNot.keeps).toEqual([]);

    for (const deletions of [
      [saw, sawNot],
      [sawNot, saw],
    ]) {
      expect(ids(decide([bGrown, c.seen], deletions).rows)).toEqual([C]);
    }
    // With the one that had not seen it alone, C counts as a late copy.
    expect(decide([bGrown, c.seen], [sawNot]).rows).toEqual([]);
  });

  it('deletes the chat a record names, whatever that record says it keeps', () => {
    const journals = [seen(A, turn(0)), seen(B, turn(0))];
    // A record as only a mistaken writer leaves it: it keeps its own chat.
    const wrong: Deletion = { file: A, lineage: [], keeps: [A] };

    expect(ids(decide(journals, [wrong]).rows)).toEqual([B]);
  });

  it('counts all deletions together, and the same one twice changes nothing', () => {
    const journals = [seen(A, turn(0)), seen(B, turn(0)), seen(C, turn(0))];
    const once = decide(journals, [deleting(A, journals), deleting(B, journals)]);
    const twice = decide(journals, [
      deleting(B, journals),
      deleting(A, journals),
      deleting(A, journals),
    ]);

    expect(ids(once.rows)).toEqual([C]);
    expect(twice).toEqual(once);
  });

  it('takes a damaged or newer file out of the list when it is named, and a damaged copy of a deleted chat too', () => {
    const damaged = seeJournal(A, readJournal(Buffer.from('not a journal\n')));
    const newer: SeenJournal = { id: B, state: 'newer' };
    const journals = [damaged, newer];
    const chosen = file(C, turn(0));
    const late = continued(D, C, chosen);
    const lateDamaged = seeJournal(D, { ...late.reading, end: 'damaged', reason: 'x' });

    // A file whose descent cannot be read is kept by every deletion of another chat.
    expect(deleting(A, journals)).toStrictEqual({ file: A, lineage: [], keeps: [B] });
    expect(deleting(B, journals)).toStrictEqual({ file: B, lineage: [], keeps: [A] });
    const decided = decide(
      [...journals, lateDamaged],
      [deleting(A, journals), deleting(B, journals), plain(C)],
    );

    expect(decided.rows).toEqual([]);
    expect(decided.deleted).toEqual(new Set([A, B, D]));
    expect(decided.removable.size).toBe(0);
  });

  it('keeps a file of a newer format and one without a readable header, whose descent is not known', () => {
    const chosen = seen(A, turn(0));
    const newer: SeenJournal = { id: B, state: 'newer' };
    const headless = seeJournal(C, readJournal(Buffer.from('not a journal')));
    const damagedWithHeader = seeJournal(D, { ...file(D, turn(0)), end: 'damaged', reason: 'x' });
    const journals = [chosen, newer, headless, damagedWithHeader];

    const deletion = deleting(A, journals);

    // The damaged file with a good header says what it descends from, and that is not A.
    expect(deletion.keeps).toEqual([B, C]);
    expect(decide(journals, [deletion]).rows).toStrictEqual([
      { id: B, kind: 'unusable', why: 'newer' },
      { id: C, kind: 'unusable', why: 'damaged' },
      { id: D, kind: 'unusable', why: 'damaged' },
    ]);
  });

  it('relies on the record for the older files when the deleted chat is there and damaged', () => {
    // P was continued by Y. The person deleted Y, and then Y was damaged.
    const p = file(A, [...turn(0), SEAL]);
    const y = continued(B, A, p, turn(1));
    const deletion = deleting(B, [seeJournal(A, p), y.seen]);
    const yDamaged = seeJournal(B, { ...y.reading, end: 'damaged', reason: 'a bad line' });

    const decided = decide([seeJournal(A, p), yDamaged], [deletion]);

    expect(deletion.lineage).toHaveLength(1);
    expect(decided.rows).toEqual([]);
    expect(decided.continued).toEqual(new Set([A]));
    expect(decided.removable).toEqual(new Set([A]));
  });

  it('of a chat that is not there deletes nothing else', () => {
    const decided = decide([seen(A, turn(0))], [plain(D)]);

    expect(ids(decided.rows)).toEqual([A]);
    expect(decided.deleted.size).toBe(0);
  });
});

describe('whether a chat can be continued', () => {
  it('a chat in the list can, and the answer is its journal', () => {
    const journal = seen(A, turn(0));

    expect(continuable(A, [journal], [])).toBe(journal);
    expect(continuable(A, [seen(A, [...turn(0), SEAL])], [])).toMatchObject({ state: 'sound' });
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
    ['a deleted one', () => [[seen(A, turn(0))], [plain(A)]], { why: 'deleted' }],
    [
      'a damaged one that is deleted',
      () => [[seeJournal(A, readJournal(Buffer.from('x\n')))], [plain(A)]],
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

  it('one that was continued elsewhere cannot, and the answer names the chats in the list that descend from it', () => {
    const a = file(A, [...turn(0), SEAL]);
    const b = continued(B, A, a, [...turn(1), SEAL]);
    const c = continued(C, B, b.reading, turn(2));
    const fork = continued(D, A, a, turn(1));
    const journals = [seeJournal(A, a), b.seen, c.seen, fork.seen];

    // B is itself continued and not in the list, so it is not offered.
    expect(continuable(A, journals, [])).toStrictEqual({ why: 'continued', by: [C, D] });
    expect(continuable(B, journals, [])).toStrictEqual({ why: 'continued', by: [C] });
    expect(continuable(A, journals, [deleting(D, journals)])).toStrictEqual({
      why: 'continued',
      by: [C],
    });
  });

  it('one that was continued elsewhere is not offered a chat that continued it earlier and holds less', () => {
    const early = file(A, turn(0));
    const fork = continued(C, A, early, turn(1));
    const grown = file(A, [...turn(0), start(1, 'only in A'), reply(1), SEAL]);
    const next = continued(B, A, grown, turn(2));
    const journals = [seeJournal(A, grown), fork.seen, next.seen];

    expect(continuable(A, journals, [])).toStrictEqual({ why: 'continued', by: [B] });
    // B is deleted: no chat is left that holds all of A.
    expect(continuable(A, journals, [deleting(B, journals)])).toStrictEqual({ why: 'deleted' });
  });

  it('one that was continued elsewhere is not offered a file that cannot be used', () => {
    const p = file(A, [...turn(0), SEAL]);
    const y = continued(B, A, p, turn(1));
    const j = continued(C, A, p, turn(1));
    const jDamaged = seeJournal(C, { ...j.reading, end: 'damaged', reason: 'a bad line' });
    const s2 = continued(D, A, p, turn(1));
    const journals = [seeJournal(A, p), y.seen, jDamaged];

    expect(continuable(A, journals, [])).toStrictEqual({ why: 'continued', by: [B] });
    expect(continuable(A, [...journals, s2.seen], [])).toStrictEqual({
      why: 'continued',
      by: [B, D],
    });
    expect(continuable(A, journals, [deleting(B, journals)])).toStrictEqual({ why: 'deleted' });
  });

  it('one whose only continuation was deleted cannot: it went with that chat', () => {
    const a = file(A, [...turn(0), SEAL]);
    const b = continued(B, A, a, turn(1));
    const journals = [seeJournal(A, a), b.seen];
    const deletion = deleting(B, journals);

    expect(continuable(A, journals, [deletion])).toStrictEqual({ why: 'deleted' });
    expect(continuable(A, [seeJournal(A, a)], [deletion])).toStrictEqual({ why: 'deleted' });
  });

  it('one that was continued and has grown since can', () => {
    const next = continued(B, A, file(A, turn(0)));
    const grown = seen(A, [...turn(0), ...turn(1)]);

    expect(continuable(A, [grown, next.seen], [])).toBe(grown);
  });
});

describe('the file that continues a chat', () => {
  const kinds = (lines: readonly JournalLine[]): JournalKind[] => lines.map(([t]) => t);
  const made = (reading: JournalReading, more?: { app?: string; at?: number }) => {
    const result = continuation(B, A, reading, more);
    if ('why' in result) {
      throw new Error(result.why);
    }
    return result;
  };

  it('carries the lines as they were read, without the seal and the records of cuts', () => {
    const lines: JournalLine[] = [
      start(0),
      ['note', { key: 'k', value: 'v' }],
      ['cut', { bytes: 9 }],
      reply(0),
      ['text-only', { through: 0 }],
      SEAL,
    ];
    const reading = file(A, lines);

    const result = made(reading, { app: '0.1.0', at: 7 });

    expect(kinds(result.lines)).toEqual(['turn-start', 'note', 'turn-end', 'text-only']);
    expect(result.lines.map(([, body]) => body)).toEqual([
      lines[0]?.[1],
      lines[1]?.[1],
      lines[3]?.[1],
      lines[4]?.[1],
    ]);
    expect(result.lines[0]?.[1]).toBe(reading.records[1]?.body);
    expect(result.header).toStrictEqual({
      file: B,
      lineage: [{ file: A, seq: 5, sum: reading.sums[5] }],
      start: 4,
      app: '0.1.0',
      at: 7,
    });
  });

  it('takes of what it is told about its making only when and by what version', () => {
    const more = { app: '0.1.0', at: 7, file: C, start: 99 };

    expect(made(file(A, turn(0)), more).header).toMatchObject({ file: B, start: 2 });
    expect(Object.keys(made(file(A, turn(0))).header)).toEqual(['file', 'lineage', 'start']);
  });

  it('has its boundary at the last line it carries, not at a cut or a seal after it', () => {
    const reading = file(A, [...turn(0), ['cut', { bytes: 3 }], SEAL]);

    const result = made(reading);

    expect(kinds(result.lines)).toEqual(['turn-start', 'turn-end']);
    expect(result.header.lineage).toEqual([{ file: A, seq: 2, sum: reading.sums[2] }]);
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
    const reading = file(A, [...turn(0), start(1), ...(sealed ? [SEAL] : [])]);

    const result = made(reading);

    expect(result.lines.at(-1)).toEqual(['turn-end', { turn: 1, outcome: 'interrupted', why }]);
    expect(result.header.start).toBe(4);
    const child = readJournal(bytesOf(storeHeaderBody(result.header), result.lines));
    const session = readSession(child.records);
    expect(typeof session === 'object' && session.open).toBeUndefined();
    expect(typeof session === 'object' && session.display.at(-1)).toEqual({
      kind: 'notice',
      turn: 1,
      notice,
    });
    // The boundary is the open turn's start, the last line that was read.
    expect(result.header.lineage.at(-1)?.seq).toBe(3);
  });

  it('adds nothing when no turn is open, and the copy holds the same conversation', () => {
    const reading = file(A, [...turn(0), ...turn(1)]);
    const next = continued(B, A, reading);
    const before = readSession(reading.records);
    const after = readSession(next.reading.records);

    expect(next.seen.header.start).toBe(4);
    expect(typeof before).toBe('object');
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

    expect(d.seen.header.lineage.map((entry) => entry.file)).toEqual([A, B, C]);
    expect(d.seen.header.lineage[1]).toEqual({ file: B, ...b.seen.last });
    expect(d.seen.turns).toBe(3);
  });

  it('judges the source from the reading it copies, by the name of its folder', () => {
    // The reading of another file than the one named.
    expect(continuation(B, A, file(C, turn(0)))).toStrictEqual({ why: 'damaged' });
  });

  it.each<[string, () => JournalReading, string]>([
    ['is damaged', () => ({ ...file(A, turn(0)), end: 'damaged', reason: 'x' }), 'damaged'],
    ['is of a newer format', () => readJournal(bytesOf({ file: A, format: 2 }, [])), 'newer'],
    [
      'ends with the line that says saving stopped',
      () => file(A, [...turn(0), ['stopped', { why: 'setting' }]]),
      'stopped',
    ],
    [
      'ends so with a turn open',
      () => file(A, [...turn(0), start(1), ['stopped', { why: 'too-large' }]]),
      'stopped',
    ],
    [
      'is at the limit of its lineage',
      () =>
        file(A, turn(0), {
          lineage: Array.from({ length: MAX_LINEAGE }, (_item, index) => ({
            file: (index + 1).toString(16).padStart(32, '0'),
            seq: 1,
            sum: '0123456789abcdef',
          })),
        }),
      'lineage-full',
    ],
  ])('is not made when the source %s', (_name, read, why) => {
    expect(continuation(B, A, read())).toStrictEqual({ why });
  });
});

/** A file in memory that a journal can be started in. */
class MemoryFile implements JournalFile {
  bytes = new Uint8Array();
  size(): Promise<number> {
    return Promise.resolve(this.bytes.length);
  }
  read(position: number, length: number): Promise<Uint8Array> {
    return Promise.resolve(this.bytes.slice(position, position + length));
  }
  write(bytes: Uint8Array, position: number): Promise<number> {
    const grown = new Uint8Array(Math.max(this.bytes.length, position + bytes.length));
    grown.set(this.bytes);
    grown.set(bytes, position);
    this.bytes = grown;
    return Promise.resolve(bytes.length);
  }
  sync(): Promise<void> {
    return Promise.resolve();
  }
  truncate(length: number): Promise<void> {
    this.bytes = this.bytes.slice(0, length);
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

describe('a continuation started as a real journal', () => {
  it.each<[string, JournalLine[]]>([
    ['finished turns', [...turn(0), ...turn(1)]],
    ['a turn open and a seal', [...turn(0), start(1), SEAL]],
    ['a turn open and no seal', [...turn(0), start(1)]],
    [
      'a line that says turns go as text, and a note',
      [...turn(0), ['text-only', { through: 0 }], ['note', { key: 'k', value: 'v' }]],
    ],
    [
      'a line that says turns go as text while a turn is open',
      [...turn(0), start(1), ['text-only', { through: 0 }]],
    ],
    [
      'cuts between its lines and at its end',
      [start(0), ['cut', { bytes: 2 }], reply(0), ['cut', { bytes: 5 }], SEAL],
    ],
    ['no line at all', []],
    ['only the record of a cut', [['cut', { bytes: 2 }]]],
  ])('is taken by the journal and read back sound, from a source with %s', async (_name, lines) => {
    const source = file(A, lines);
    const made = continuation(B, A, source, { at: 5 });
    if ('why' in made) {
      throw new Error(made.why);
    }
    const memory = new MemoryFile();

    const journal = await Journal.create(memory, storeHeaderBody(made.header), made.lines);
    const reading = readJournal(memory.bytes);
    const child = sound(seeJournal(B, reading));

    expect(reading.end).toBe('clean');
    expect(child.header).toStrictEqual(made.header);
    expect(child).not.toHaveProperty('open');
    expect(child.turns).toBe(sound(seeJournal(A, source)).turns);
    // The source is out of the list exactly when the new file holds a turn.
    const rows = ids(decide([seeJournal(A, source), child], []).rows);
    expect(rows).toEqual(child.turns > 0 ? [B] : []);
    // And the new file goes on as any journal does.
    const next = child.turns;
    await expect(journal.append('turn-start', start(next)[1])).resolves.toMatchObject({
      t: 'turn-start',
    });
  });
});

describe('many chats', () => {
  it('are decided rightly together: every fifth one deleted, every other one continued', () => {
    const name = (index: number): string => index.toString(16).padStart(32, '0');
    const journals: SeenJournal[] = [];
    const deletions: Deletion[] = [];
    for (let index = 1; index <= 400; index += 2) {
      const source = file(name(index), [...turn(0), SEAL]);
      const next = continued(name(index + 1), name(index), source, turn(1));
      journals.push(seeJournal(name(index), source), next.seen);
    }
    for (let index = 10; index <= 400; index += 10) {
      deletions.push(deleting(name(index), journals, deletions));
    }

    const decided = decide(journals, deletions);

    // Two hundred chats, each in two files; forty of them deleted.
    expect(decided.rows).toHaveLength(160);
    expect(decided.deleted.size).toBe(40);
    expect(decided.continued.size).toBe(200);
    // Of a deleted chat the older file may go, and the chosen one when it is sealed, which here it is not.
    expect(decided.removable.size).toBe(40);
    expect(decided.rows.every((row) => row.kind === 'chat' && row.turns === 2)).toBe(true);
  });
});
