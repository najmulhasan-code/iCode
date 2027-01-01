import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_FILE_LIMITS,
  ChatFile,
  type ChatFileOutcome,
  type ChatFileSizes,
  type ChatGroup,
  groupName,
  openChatGroup,
} from './chatFile.js';
import { type JournalKind, type JournalLine, MAX_LINE_BYTES, encodeLine } from './journal.js';
import { textMessage } from '../providers/model.js';
import {
  pendingBody,
  shortenedBody,
  stepBody,
  turnEndBody,
  turnStartBody,
} from './sessionRecords.js';
import { StorageRefused } from '../storage.js';

// Real files in a folder of the test. The calls to the disk go through
// here, so that a test can make one of them fail at a chosen moment.

type Disk = typeof import('node:fs/promises');
type Handle = Awaited<ReturnType<Disk['open']>>;

const hooks = vi.hoisted(() => ({
  /** Called with each file or folder that is opened, before anything is done with it. */
  opened: undefined as ((path: string, handle: Handle) => void) | undefined,
  /** The letters of the next new names, in place of random ones. */
  letters: '',
}));

vi.mock('node:fs/promises', async (original) => {
  const real = await original<Disk>();
  return {
    ...real,
    open: async (...given: Parameters<Disk['open']>) => {
      const handle = await real.open(...given);
      hooks.opened?.(String(given[0]), handle);
      return handle;
    },
  };
});

vi.mock('node:crypto', async (original) => {
  const real = await original<typeof import('node:crypto')>();
  return {
    ...real,
    randomInt: (max: number) => {
      const [letter] = hooks.letters;
      hooks.letters = hooks.letters.slice(1);
      return letter === undefined ? real.randomInt(max) : letter.charCodeAt(0) - 97;
    },
  };
});

const AT = new Date(2026, 0, 2, 3, 4).getTime();
const REQUEST = { adapter: 'a', endpoint: 'https://example.com', model: 'm', builder: 1 };
const start = (turn: number, user = `question ${String(turn)}`): JournalLine => [
  'turn-start',
  turnStartBody({ turn, user, request: REQUEST, at: AT + turn }),
];
const step = (turn: number, text = 'an answer'): JournalLine => [
  'step',
  stepBody({ turn, index: 0, message: textMessage('assistant', text), at: AT }),
];
const end = (turn: number): JournalLine => [
  'turn-end',
  turnEndBody({ turn, outcome: 'interrupted', why: 'core-stopped' }),
];
const NOTE: JournalLine = ['note', { key: 'k', value: 'v' }];

let base: string;
let group: ChatGroup;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'icode-chat-file-'));
  group = await openChatGroup(join(base, 'home'), ['/work/site']);
});

afterEach(async () => {
  hooks.opened = undefined;
  hooks.letters = '';
  await rm(base, { recursive: true, force: true });
});

const folder = (): string => join(base, 'home', 'chats', group.name);
const fileOf = (chat: { readonly name: string }): string => join(folder(), `${chat.name}.jsonl`);

function done<T>(answer: ChatFileOutcome<T>): T {
  if (answer.outcome !== 'done') {
    throw new Error(`answered ${answer.outcome}`);
  }
  return answer.value;
}

/** A new chat whose first turn is open. */
const begun = async (sizes?: ChatFileSizes): Promise<ChatFile> =>
  done(await ChatFile.create(group, { at: AT, title: 'question 0', lines: [start(0)] }, sizes));

const reopened = async (chat: ChatFile): Promise<ChatFile> =>
  done(await ChatFile.open(group, chat.name));

/** Does something once, directly before the next such call on a file. */
function during(call: 'write' | 'datasync', work: () => Promise<void>): void {
  hooks.opened = (_path, handle) => {
    const real = handle[call].bind(handle) as (...given: unknown[]) => Promise<unknown>;
    Object.assign(handle, {
      [call]: async (...given: unknown[]) => {
        hooks.opened = undefined;
        Object.assign(handle, { [call]: real });
        await work();
        return real(...given);
      },
    });
  };
}

const kinds = (chat: ChatFile): string => chat.records.map(({ t }) => t).join(' ');

describe('the name of the group of some folders', () => {
  it('is the name of the first folder and a part of a hash of all, in any order', () => {
    expect(groupName(['/work/site', '/work/api'])).toMatch(/^api-[0-9a-f]{8}$/);
    expect(groupName(['/work/site', '/work/api'])).toBe(groupName(['/work/api', '/work/site']));
    expect(groupName(['/a/site'])).not.toBe(groupName(['/b/site']));
    expect(groupName([])).toBe('no-folder');
  });

  it.each([
    ['C:\\Users\\me\\My site (new).', 'My-site-new'],
    ['/work/con', 'con'],
    ['/work/..name..', 'name'],
    ['/work/\u8a2d\u8a08', '\u8a2d\u8a08'],
    ['/work/Cafe\u0301', 'Caf\u00e9'],
    ['/work/\u09ac\u09be\u0982\u09b2\u09be', '\u09ac\u09be\u0982\u09b2\u09be'],
    ['/work/***', 'folder'],
    ['/', 'folder'],
    ['C:\\', 'C'],
    [`/work/${'x'.repeat(300)}`, 'x'.repeat(CHAT_FILE_LIMITS.groupName)],
    [`/work/${'\u{20000}'.repeat(60)}`, '\u{20000}'.repeat(CHAT_FILE_LIMITS.groupName)],
  ])('makes %j safe for every system', (path, readable) => {
    expect(groupName([path]).slice(0, -9)).toBe(readable);
    expect(groupName([path]).slice(-9)).toMatch(/^-[0-9a-f]{8}$/);
  });
});

describe('the place of the chats', () => {
  it('is made when it is not there, and taken as it is when it is', async () => {
    const root = join(base, 'new');
    const first = await openChatGroup(root, ['/work/site']);

    expect(await readdir(root)).toEqual(['chats']);
    expect(await openChatGroup(root, ['/work/site'])).toEqual(first);
  });

  it('is where a link leads that the person left in its place', async () => {
    const elsewhere = join(base, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, join(base, 'link'), 'junction');

    const linked = await openChatGroup(join(base, 'link'), ['/work/site']);
    const chat = done(await ChatFile.create(linked, { at: AT }));

    expect(await readdir(join(elsewhere, 'chats', linked.name))).toEqual([`${chat.name}.jsonl`]);
    expect((await ChatFile.open(linked, chat.name)).outcome).toBe('done');
  });

  it.each([
    ['a path that is not whole', () => 'home', 'root-not-absolute'],
    ['a file', () => join(base, 'file'), 'root-not-a-folder'],
    ['a link that leads nowhere', () => join(base, 'link'), 'root-not-a-folder'],
    ['a link to a file', () => join(base, 'to-file'), 'root-not-a-folder'],
    ['a folder in one that is not there', () => join(base, 'none', 'home'), 'failed'],
  ])('is refused in %s', async (_name, root, why) => {
    await writeFile(join(base, 'file'), '');
    await symlink(join(base, 'nowhere'), join(base, 'link'), 'junction');
    await symlink(join(base, 'file'), join(base, 'to-file'), 'junction');

    const refused: unknown = await openChatGroup(root(), []).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(StorageRefused);
    expect((refused as StorageRefused).why).toBe(why);
  });
});

describe('a new chat', () => {
  it('is one file named by when it began, with its folders and its title in the first line', async () => {
    const chat = await begun();

    expect(chat.name).toMatch(/^2026-01-02-0304-[a-z]{4}$/);
    expect(await readdir(folder())).toEqual([`${chat.name}.jsonl`]);
    const read = await reopened(chat);
    expect(kinds(read)).toBe('header turn-start');
    expect(read.records[0]?.body).toEqual({
      format: 1,
      file: chat.name,
      at: AT,
      folders: ['/work/site'],
      title: 'question 0',
    });
    expect(read.reading.open?.user).toBe('question 0');
    expect(read.damage).toBeUndefined();
    expect(read.bytes).toBe((await stat(fileOf(chat))).size);
  });

  it('gets another name when one of the same minute has its letters', async () => {
    hooks.letters = 'abcdabcdefgh';
    const one = await begun();
    const other = await begun();

    expect([one.name, other.name]).toEqual(['2026-01-02-0304-abcd', '2026-01-02-0304-efgh']);
    expect(kinds(await reopened(one))).toBe('header turn-start');
  });

  it('keeps the beginning of a long title, never half a character', async () => {
    const title = `${'x'.repeat(CHAT_FILE_LIMITS.title - 1)}\u{1f600}`;
    const chat = done(await ChatFile.create(group, { at: AT, title }));

    expect(chat.records[0]?.body.title).toBe('x'.repeat(CHAT_FILE_LIMITS.title - 1));
  });

  it('leaves no file when it could not be written whole', async () => {
    hooks.opened = (path, handle) => {
      if (path.endsWith('.jsonl')) {
        handle.sync = () => Promise.reject(Object.assign(new Error('no'), { code: 'ENOSPC' }));
      }
    };

    expect(await ChatFile.create(group, { at: AT, lines: [start(0)] })).toEqual({
      outcome: 'full',
    });
    expect(await readdir(folder())).toEqual([]);
  });

  it('is not made in a folder that is a link', async () => {
    const elsewhere = join(base, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, folder(), 'junction');

    expect(await ChatFile.create(group, { at: AT })).toEqual({ outcome: 'failed' });
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'is only for this person, and its name is forced to the disk',
    async () => {
      const forced: string[] = [];
      hooks.opened = (path, handle) => {
        const sync = handle.sync.bind(handle);
        handle.sync = () => {
          forced.push(path);
          return sync();
        };
      };
      const chat = await begun();

      expect(forced).toEqual([join(base, 'home', 'chats'), fileOf(chat), folder()]);
      expect((await stat(join(base, 'home'))).mode & 0o777).toBe(0o700);
      expect((await stat(folder())).mode & 0o777).toBe(0o700);
      expect((await stat(fileOf(chat))).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['EINVAL', 'done'],
    ['EIO', 'failed'],
  ])(
    'is made when the folder answers %s to being forced to the disk: %s',
    async (code, outcome) => {
      hooks.opened = (path, handle) => {
        if (path === folder()) {
          handle.sync = () => Promise.reject(Object.assign(new Error('no'), { code }));
        }
      };

      expect((await ChatFile.create(group, { at: AT, lines: [start(0)] })).outcome).toBe(outcome);
    },
  );
});

describe('adding to a chat', () => {
  it('writes lines that belong together in one write, and forces them to the disk', async () => {
    const chat = await begun();
    const calls: string[] = [];
    hooks.opened = (_path, handle) => {
      const write = handle.write.bind(handle) as (...given: unknown[]) => Promise<unknown>;
      const datasync = handle.datasync.bind(handle);
      handle.write = ((...given: unknown[]) => {
        calls.push('write');
        return write(...given);
      }) as Handle['write'];
      handle.datasync = () => {
        calls.push('force');
        return datasync();
      };
    };

    expect((await chat.append([step(0), NOTE])).outcome).toBe('done');

    expect(calls).toEqual(['write', 'force']);
    expect(kinds(chat)).toBe('header turn-start step note');
    expect((await reopened(chat)).records).toEqual(chat.records);
  });

  it('does writes asked for together one after the other', async () => {
    const chat = await begun();
    const answers = await Promise.all([
      chat.append([step(0)]),
      chat.append([end(0)]),
      chat.append([start(1)]),
    ]);

    expect(answers.map(({ outcome }) => outcome)).toEqual(['done', 'done', 'done']);
    expect(kinds(await reopened(chat))).toBe('header turn-start step turn-end turn-start');
  });

  it('refuses lines the chat may not have next, and writes nothing', async () => {
    const chat = await begun();
    const before = await readFile(fileOf(chat));

    expect(await chat.append([start(1)])).toEqual({ outcome: 'invalid' });
    expect(await chat.append([['step', { turn: 0, index: 7 }]])).toEqual({ outcome: 'invalid' });
    expect(await chat.append([])).toEqual({ outcome: 'invalid' });
    expect(await readFile(fileOf(chat))).toEqual(before);
    expect((await chat.append([step(0)])).outcome).toBe('done');
  });

  it('writes nothing after something else wrote to the file', async () => {
    const chat = await begun();
    const other = await reopened(chat);
    done(await other.append([step(0, 'from the other')]));
    const before = await readFile(fileOf(chat));

    expect(await chat.append([step(0, 'mine')])).toEqual({ outcome: 'conflict' });
    expect(await chat.append([end(0)])).toEqual({ outcome: 'conflict' });
    expect(await readFile(fileOf(chat))).toEqual(before);
    expect(done(await other.append([end(0)])).damage).toBeUndefined();
  });

  it('takes the line that came first when two are written at the same moment', async () => {
    const chat = await begun();
    const other = await reopened(chat);
    during('write', async () => {
      done(await other.append([step(0, 'first')]));
    });

    expect(await chat.append([step(0, 'second')])).toEqual({ outcome: 'conflict' });
    done(await other.append([end(0)]));
    const read = await reopened(chat);
    expect([read.damage, read.tail]).toEqual([undefined, undefined]);
    expect(read.records).toEqual(other.records);
    expect(await readFile(fileOf(chat), 'utf8')).toContain('second');
  });

  it('passes over several lines of one write that came second, also when they are the last', async () => {
    const chat = await begun();
    const other = await reopened(chat);
    during('write', async () => {
      done(await other.append([step(0, 'first')]));
    });

    expect(await chat.append([end(0), start(1), step(1)])).toEqual({ outcome: 'conflict' });
    const read = await reopened(chat);
    expect([read.damage, read.tail]).toEqual([undefined, undefined]);
    expect(kinds(read)).toBe('header turn-start step');
    expect((await read.append([end(0)])).outcome).toBe('done');
  });

  it('passes over a part of several lines that came second, when the next are written', async () => {
    const chat = await begun();
    const other = await reopened(chat);
    hooks.opened = (_path, handle) => {
      hooks.opened = undefined;
      const write = handle.write.bind(handle) as (...given: unknown[]) => Promise<unknown>;
      handle.write = (async (bytes: Uint8Array) => {
        done(await other.append([end(0)]));
        // All but the end of the third line.
        return write(bytes, 0, bytes.length - 30, null);
      }) as unknown as Handle['write'];
    };
    expect(await chat.append([step(0), end(0), start(1)])).toEqual({ outcome: 'conflict' });

    done(await (await reopened(chat)).append([start(1)]));
    const read = await reopened(chat);
    expect(read.damage).toBeUndefined();
    expect(kinds(read)).toBe('header turn-start turn-end turn-start');
    done(await read.append([end(1)]));
  });

  it('tells only one of two windows that the same words were saved', async () => {
    const chat = await begun();
    done(await chat.append([end(0)]));
    const [one, other] = [await reopened(chat), await reopened(chat)];
    during('write', async () => {
      done(await other.append([start(1, 'go on')]));
    });

    expect(await one.append([start(1, 'go on')])).toEqual({ outcome: 'conflict' });
  });

  it('is done when another window wrote after it, and the next write finds that', async () => {
    const chat = await begun();
    during('datasync', async () => {
      done(await (await reopened(chat)).append([end(0)]));
    });

    expect((await chat.append([step(0)])).outcome).toBe('done');
    expect(await chat.append([end(0)])).toEqual({ outcome: 'conflict' });
    expect(kinds(await reopened(chat))).toBe('header turn-start step turn-end');
  });

  it('is done when what came between is no line', async () => {
    const chat = await begun();
    during('write', () => appendFile(fileOf(chat), 'something else\n'));

    done(await chat.append([step(0)]));
    done(await chat.append([end(0)]));
    expect(kinds(await reopened(chat))).toBe('header turn-start step turn-end');
  });

  it('is not done when it was written into the half line of another window', async () => {
    const chat = await begun();
    during('write', () => appendFile(fileOf(chat), '{"seq":2,"t":"st'));
    expect(await chat.append([step(0)])).toEqual({ outcome: 'conflict' });

    // Several lines begin on a line of their own, so none of them is lost in it.
    const read = await reopened(chat);
    during('write', () => appendFile(fileOf(chat), '{"seq":2,"t":"st'));
    done(await read.append([step(0), end(0)]));
    expect(kinds(await reopened(chat))).toBe('header turn-start step turn-end');
  });

  it('says that the file is gone when it was moved', async () => {
    const chat = await begun();
    await rename(fileOf(chat), join(base, 'moved'));

    expect(await chat.append([step(0)])).toEqual({ outcome: 'missing' });
    expect(await ChatFile.open(group, chat.name)).toEqual({ outcome: 'missing' });
    expect(await readdir(folder())).toEqual([]);
  });

  it('can go on after a moment in which another program held the file', async () => {
    const chat = await begun();
    hooks.opened = (_path, handle) => {
      hooks.opened = undefined;
      void handle.close();
      throw Object.assign(new Error('held'), { code: 'EBUSY' });
    };

    const outcome = process.platform === 'win32' ? 'busy' : 'failed';
    expect(await chat.append([step(0)])).toEqual({ outcome });
    expect((await chat.append([step(0)])).outcome).toBe('done');
  });
});

describe('a write that fails', () => {
  /** Lets only the first bytes of the next write reach the file, or all of them, and then fails. */
  const failing = (bytes: number | undefined, how: 'short' | 'sync'): void => {
    hooks.opened = (_path, handle) => {
      hooks.opened = undefined;
      const write = handle.write.bind(handle) as (
        from: Uint8Array,
        at: number,
        length: number,
        place: null,
      ) => Promise<{ bytesWritten: number }>;
      if (how === 'short') {
        handle.write = ((from: Uint8Array, at: number, length: number) =>
          write(from, at, bytes ?? length, null)) as unknown as Handle['write'];
      } else {
        handle.datasync = () => Promise.reject(Object.assign(new Error('no'), { code: 'EIO' }));
      }
    };
  };

  it('leaves half a line when the disk is full, and the turn can still be ended after it', async () => {
    const chat = await begun();
    const before = await readFile(fileOf(chat), 'utf8');
    failing(30, 'short');

    expect(await chat.append([step(0), NOTE])).toEqual({ outcome: 'full' });

    expect(kinds(chat)).toBe('header turn-start');
    expect((await chat.append([end(0), ['stopped', { why: 'full' }]])).outcome).toBe('done');
    const read = await reopened(chat);
    expect([read.damage, read.reading.end]).toEqual([undefined, { kind: 'stopped', why: 'full' }]);
    expect((await readFile(fileOf(chat), 'utf8')).startsWith(before)).toBe(true);
  });

  it('is the last write when its lines could not be forced to the disk', async () => {
    const chat = await begun();
    failing(undefined, 'sync');

    expect(await chat.append([step(0)])).toEqual({ outcome: 'failed' });
    const left = await readFile(fileOf(chat));
    expect(await chat.append([end(0)])).toEqual({ outcome: 'failed' });
    expect(await readFile(fileOf(chat))).toEqual(left);
  });

  it('keeps the first of several lines when only that one arrived', async () => {
    const chat = await begun();
    const [first] = [step(0)];
    const body = { ...first[1], by: '0'.repeat(8) };
    const size = encodeLine({ seq: 2, t: first[0], body }, '').bytes.length;
    failing(size + 10, 'short');

    expect(await chat.append([first, NOTE])).toEqual({ outcome: 'full' });
    expect(kinds(chat)).toBe('header turn-start step');
    done(await chat.append([end(0)]));
    expect((await reopened(chat)).records).toEqual(chat.records);
  });
});

describe('a chat after a crash in the middle of a write', () => {
  it('is read without what was not finished, and the file is not changed by that', async () => {
    const chat = await begun();
    await appendFile(fileOf(chat), '{"seq":2,"t":"st');
    const before = await readFile(fileOf(chat));

    const read = await reopened(chat);

    expect(read.damage).toBeUndefined();
    expect(kinds(read)).toBe('header turn-start');
    expect(await readFile(fileOf(chat))).toEqual(before);
  });

  it('goes on after what was not finished, however long that is', async () => {
    const chat = await begun();
    await appendFile(fileOf(chat), 'x'.repeat(5000));
    const read = await reopened(chat);
    expect(read.tail).toBe('unfinished');

    done(await read.append([step(0)]));
    done(await read.append([end(0)]));

    expect(read.tail).toBeUndefined();
    const again = await reopened(chat);
    expect(kinds(again)).toBe('header turn-start step turn-end');
    expect(again.bytes).toBe((await stat(fileOf(chat))).size);
  });

  it('is not written by a window that read it before another went on', async () => {
    const chat = await begun();
    done(await (await reopened(chat)).append([end(0)]));
    const whole = await readFile(fileOf(chat));
    // The same line, and a part of it that never arrived: both files are of one length.
    await writeFile(fileOf(chat), Buffer.from(whole).fill(0, chat.bytes + 20, whole.length - 1));
    const late = await reopened(chat);
    done(await (await reopened(chat)).append([end(0)]));

    expect(await late.append([step(0)])).toEqual({ outcome: 'conflict' });
    expect(kinds(await reopened(chat))).toBe('header turn-start turn-end');
  });

  it('takes a line that lacked only its line feed as the next, once another is written', async () => {
    const chat = await begun();
    const before = await reopened(chat);
    done(await chat.append([step(0)]));
    await truncate(fileOf(chat), chat.bytes - 1);
    expect(kinds(await reopened(chat))).toBe('header turn-start');

    expect(await before.append([end(0)])).toEqual({ outcome: 'conflict' });
    expect(kinds(await reopened(chat))).toBe('header turn-start step');
  });

  it('is a last line a part of which never reached the disk, and the chat goes on', async () => {
    const chat = await begun();
    const good = chat.bytes;
    done(await chat.append([step(0, 'a long answer '.repeat(1000))]));
    const bytes = await readFile(fileOf(chat));
    await writeFile(fileOf(chat), bytes.fill(0, good + 500, good + 5000));

    const read = await reopened(chat);
    expect([read.damage, read.tail]).toEqual([undefined, 'unfinished']);
    done(await read.append([end(0)]));
    expect(kinds(await reopened(chat))).toBe('header turn-start turn-end');
  });

  // Every write of several lines that a chat gets, ended after each of its
  // lines and in the middle of each: what is left is a chat that goes on.
  const stopped: JournalLine = ['stopped', { why: 'full' }];
  const notSaved: JournalLine = [
    'turn-end',
    turnEndBody({ turn: 0, outcome: 'not-saved', why: 'full' }),
  ];
  const waits: JournalLine = ['pending', pendingBody('a note')];
  it.each<[string, JournalLine[], JournalLine[], (left: number) => JournalLine[]]>([
    ['a step and its notes', [], [step(0), NOTE, NOTE], () => [end(0)]],
    [
      'the end of an interrupted turn and the start of the next',
      [],
      [end(0), start(1)],
      (left) => (left === 0 ? [end(0), start(1)] : [start(1)]),
    ],
    [
      'the end of a turn that was not saved, and why saving stopped',
      [],
      [notSaved, stopped],
      (left) => (left === 0 ? [end(0)] : [start(1)]),
    ],
    ['notes between turns', [end(0)], [waits, waits], () => [start(1)]],
    [
      'a line that the chat was made shorter',
      [],
      [['shortened', shortenedBody(0, ['x'])]],
      () => [end(0)],
    ],
  ])('goes on after a part of %s', async (_name, first, lines, next) => {
    const chat = await begun();
    if (first.length > 0) {
      done(await chat.append(first));
    }
    const from = chat.bytes;
    const before = chat.records.length;
    done(await chat.append(lines));
    const whole = await readFile(fileOf(chat));
    // Several lines begin with a line feed.
    let place = from + (lines.length > 1 ? 1 : 0);
    for (let left = 0; left < lines.length; left += 1) {
      const feed = whole.indexOf(0x0a, place) + 1;
      // The line before whole, and half of this one.
      for (const size of [place, Math.floor((place + feed) / 2)]) {
        await writeFile(fileOf(chat), whole.subarray(0, size));
        const read = await reopened(chat);
        expect([read.damage, read.records.length]).toEqual([undefined, before + left]);
        expect((await read.append(next(left))).outcome).toBe('done');
        expect((await reopened(chat)).damage).toBeUndefined();
      }
      place = feed;
    }
  });
});

describe('a file that is no whole chat of this version', () => {
  it('is read up to a damaged line before its end, and takes no more', async () => {
    const chat = await begun();
    done(await chat.append([end(0)]));
    const good = chat.bytes;
    done(await chat.append([start(1, 'spoilt')]));
    done(await chat.append([end(1)]));
    const bytes = await readFile(fileOf(chat), 'utf8');
    const spoilt = bytes.replace('spoilt', 'spoiled');
    await writeFile(fileOf(chat), spoilt);

    const read = await reopened(chat);

    expect(read.damage).toBeDefined();
    expect(kinds(read)).toBe('header turn-start turn-end');
    expect(read.bytes).toBe(good);
    expect(await read.append([start(1)])).toEqual({ outcome: 'damaged' });
    expect(await readFile(fileOf(chat), 'utf8')).toBe(spoilt);
  });

  it('is told to end in a damaged line, and goes on after it', async () => {
    const chat = await begun();
    done(await chat.append([step(0, 'spoilt')]));
    const bytes = await readFile(fileOf(chat), 'utf8');
    await writeFile(fileOf(chat), bytes.replace('spoilt', 'spoiled'));

    const read = await reopened(chat);
    expect([read.damage, read.tail]).toEqual([undefined, 'damaged']);
    done(await read.append([end(0)]));
    expect(kinds(await reopened(chat))).toBe('header turn-start turn-end');
    expect(await readFile(fileOf(chat), 'utf8')).toContain('spoiled');
  });

  it('is told as made by a newer iCode, never as damaged', async () => {
    const chat = await begun();
    const header = encodeLine(
      { seq: 0, t: 'header', body: { format: 2, file: chat.name, more: true } },
      '',
    );
    await writeFile(fileOf(chat), header.bytes);
    await appendFile(fileOf(chat), 'something of its own\n');

    expect(await ChatFile.open(group, chat.name)).toEqual({ outcome: 'newer' });
  });

  it('is read up to a line that a newer iCode added, and takes no more', async () => {
    const chat = await begun();
    const later = encodeLine(
      { seq: chat.state.next, t: 'later-kind' as JournalKind, body: { more: true } },
      chat.state.sum,
    );
    await appendFile(fileOf(chat), later.bytes);
    const held = await readFile(fileOf(chat));

    // A window that had the chat open before writes nothing after it.
    expect(await chat.append([end(0)])).toEqual({ outcome: 'conflict' });
    const read = await reopened(chat);
    expect([kinds(read), read.newer, read.damage]).toEqual(['header turn-start', true, undefined]);
    expect(await read.append([end(0)])).toEqual({ outcome: 'newer' });
    expect(await readFile(fileOf(chat))).toEqual(held);
  });

  it('goes on past a line of an unknown kind that came second', async () => {
    const chat = await begun();
    const second = encodeLine(
      { seq: chat.state.next, t: 'later-kind' as JournalKind, body: {} },
      chat.state.sum,
    );
    done(await chat.append([step(0, 'first')]));
    await appendFile(fileOf(chat), second.bytes);

    const read = await reopened(chat);
    expect([read.damage, read.tail]).toEqual([undefined, undefined]);
    done(await read.append([end(0)]));
    expect(kinds(await reopened(chat))).toBe('header turn-start step turn-end');
  });

  it.each([
    ['nothing', ''],
    ['half a first line', '{"seq":0,"t":"head'],
    ['a first line that is none', 'hello\n'],
  ])('is no chat when it holds %s', async (_name, text) => {
    const chat = await begun();
    await writeFile(fileOf(chat), text);

    expect(await ChatFile.open(group, chat.name)).toEqual({ outcome: 'empty' });
  });

  it('is not read by a name that is none of a chat', async () => {
    await writeFile(join(base, 'home', 'chats', 'other.jsonl'), 'x');

    expect(await ChatFile.open(group, '../other')).toEqual({ outcome: 'missing' });
  });

  it('is not read or written where a folder or a link is in its place', async () => {
    const chat = await begun();
    const aside = join(base, 'aside');
    await rename(folder(), aside);
    await symlink(aside, folder(), 'junction');

    expect(await ChatFile.open(group, chat.name)).toEqual({ outcome: 'failed' });
    expect(await chat.append([end(0)])).toEqual({ outcome: 'failed' });
    expect((await stat(join(aside, `${chat.name}.jsonl`))).size).toBe(chat.bytes);

    await rm(folder());
    await rename(aside, folder());
    await rm(fileOf(chat));
    await symlink(aside, fileOf(chat), 'junction');
    expect(await ChatFile.open(group, chat.name)).toEqual({ outcome: 'failed' });
  });
});

describe('the size of a chat', () => {
  it('leaves room to end a turn, and to say why saving stopped', async () => {
    const chat = await begun({ maxChatBytes: 3000, endBytes: 1000 });
    const before = chat.bytes;

    expect(await chat.append([step(0, 'x'.repeat(2000 - before))])).toEqual({
      outcome: 'too-large',
    });
    expect((await stat(fileOf(chat))).size).toBe(before);
    done(await chat.append([step(0, 'x'.repeat(1800 - before))]));
    // Taking a turn over starts one, so it gets none of the room.
    const over: JournalLine[] = [end(0), start(1, 'y'.repeat(400))];
    expect(await chat.append(over)).toEqual({ outcome: 'too-large' });
    const ending = turnEndBody({ turn: 0, outcome: 'not-saved', why: 'too-large' });
    done(
      await chat.append([
        ['turn-end', ending],
        ['stopped', { why: 'too-large' }],
      ]),
    );
  });

  it('is looked at before a chat is read', async () => {
    const chat = await begun();
    await truncate(fileOf(chat), 9000);

    expect(await ChatFile.open(group, chat.name, { maxChatBytes: 4000 })).toEqual({
      outcome: 'too-large',
    });
  });

  it('can be more than one window may write, when two wrote at the same moment', async () => {
    const sizes = { maxChatBytes: 8000, endBytes: 1000 };
    const chat = await begun(sizes);
    const other = done(await ChatFile.open(group, chat.name, sizes));
    during('write', async () => {
      done(await other.append([step(0, 'x'.repeat(5000))]));
    });
    expect(await chat.append([step(0, 'y'.repeat(5000))])).toEqual({ outcome: 'conflict' });
    expect((await stat(fileOf(chat))).size).toBeGreaterThan(sizes.maxChatBytes);

    const read = done(await ChatFile.open(group, chat.name, sizes));
    expect(read.records).toEqual(other.records);
    expect(await read.append([end(0)])).toEqual({ outcome: 'too-large' });
  });

  it('has no line that is longer than a line may be', async () => {
    const chat = await begun();

    expect(await chat.append([step(0, 'x'.repeat(MAX_LINE_BYTES))])).toEqual({
      outcome: 'too-large',
    });
  });
});
