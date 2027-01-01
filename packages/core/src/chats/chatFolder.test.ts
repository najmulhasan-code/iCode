import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatFile, type ChatGroup, openChatGroup } from './chatFile.js';
import { deleteChat, listChats } from './chatFolder.js';
import { ChatLocks } from './chatLock.js';

let base: string;
let group: ChatGroup;
const locks = new ChatLocks();

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'icode-chats-'));
  group = await openChatGroup(join(base, 'home'), ['/work/site']);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true, maxRetries: 10 });
});

const folder = (): string => join(base, 'home', 'chats', group.name);
const fileOf = (name: string): string => join(folder(), `${name}.jsonl`);

/** A chat that was last written at some second. */
async function chat(title: string, second = 1, at = group): Promise<string> {
  const made = await ChatFile.create(at, { at: 1_700_000_000_000, title });
  if (made.outcome !== 'done') {
    throw new Error(made.outcome);
  }
  await utimes(join(base, 'home', 'chats', at.name, `${made.value.name}.jsonl`), second, second);
  return made.value.name;
}

describe('the list of the chats', () => {
  it('is empty before the first chat', async () => {
    expect(await listChats(group, locks)).toEqual({ chats: [] });
  });

  it('has the chats of its own folders, the one that was written last first', async () => {
    const older = await chat('First', 1);
    const newer = await chat('Second', 2);
    await chat('Elsewhere', 3, await openChatGroup(join(base, 'home'), ['/work/other']));

    expect(await listChats(group, locks)).toEqual({
      chats: [
        { chatId: newer, title: 'Second', lastAt: 2000 },
        { chatId: older, title: 'First', lastAt: 1000 },
      ],
    });
  });

  it('gives a title on one line, cut short without breaking a character', async () => {
    await chat(`Fix\n  this ${'x'.repeat(188)}\u{1F600}more`);

    expect((await listChats(group, locks)).chats[0]?.title).toBe(`Fix this ${'x'.repeat(188)}`);
  });

  it('leaves out what is no chat, and keeps one whose first line cannot be read', async () => {
    const shown = await chat('Here');
    await writeFile(fileOf('2026-01-02-0304-aaaa'), '');
    await writeFile(fileOf('2026-01-02-0304-bbbb'), 'not a chat\n');
    await writeFile(join(folder(), 'notes.txt'), 'of the person');
    await mkdir(fileOf('2026-01-02-0304-cccc'));

    const { chats } = await listChats(group, locks);

    expect(chats.map(({ chatId, title }) => [chatId, title])).toEqual([
      ['2026-01-02-0304-bbbb', ''],
      [shown, 'Here'],
    ]);
  });

  it('comes in pages, each after the last chat of the one before', async () => {
    const made = [await chat('Here')];
    // The others are copies of its file: making a chat waits for the disk each time.
    const whole = await readFile(fileOf(made[0] ?? ''));
    for (let count = 1; count < 103; count += 1) {
      const letters = [count % 26, Math.floor(count / 26)].map(
        (at) => 'abcdefghijklmnopqrstuvwxyz'[at],
      );
      const name = `2026-01-02-0304-aa${letters.join('')}`;
      await writeFile(fileOf(name), whole);
      // Some were written in the same moment.
      const second = 1 + Math.floor(count / 7);
      await utimes(fileOf(name), second, second);
      made.push(name);
    }

    const first = await listChats(group, locks);
    const second = await listChats(group, locks, first.next);

    expect(first.chats).toHaveLength(100);
    expect(second.next).toBeUndefined();
    expect([...first.chats, ...second.chats].map(({ chatId }) => chatId).sort()).toEqual(
      made.sort(),
    );
  }, 20_000);

  it('says in which chat a window writes', async () => {
    const name = await chat('Here');
    const taken = await new ChatLocks().take(group, name);
    expect((await listChats(group, locks)).chats).toMatchObject([{ open: true }]);
    if (taken.outcome === 'done') {
      taken.value.letGo();
    }

    expect((await listChats(group, locks)).chats[0]).not.toHaveProperty('open');
  });
});

describe('deleting a chat', () => {
  it('removes its file and leaves the others, and a chat that is gone is deleted', async () => {
    const name = await chat('One');
    const other = await chat('Two');

    expect(await deleteChat(group, locks, name)).toBe('done');
    expect(await readdir(folder())).toEqual([`${other}.jsonl`]);
    expect(await deleteChat(group, locks, name)).toBe('done');
  });

  it('is refused while another window writes in it', async () => {
    const name = await chat('One');
    await new ChatLocks().take(group, name);

    expect(await deleteChat(group, locks, name)).toBe('held');
    expect(await readdir(folder())).toContain(`${name}.jsonl`);
  });

  it('works on a full disk, which has no room for a lock, and still not while another window writes', async () => {
    class NoRoom extends ChatLocks {
      override take(): ReturnType<ChatLocks['take']> {
        return Promise.resolve({ outcome: 'failed' });
      }
    }
    const name = await chat('One');
    const other = await chat('Two');
    await new ChatLocks().take(group, other);

    expect(await deleteChat(group, new NoRoom(), name)).toBe('done');
    expect(await deleteChat(group, new NoRoom(), other)).toBe('held');
    expect(await readdir(folder())).not.toContain(`${name}.jsonl`);
    expect(await readdir(folder())).toContain(`${other}.jsonl`);
  });

  it('removes nothing by a name that is none of a chat, and no folder in the place of one', async () => {
    await chat('One');
    await writeFile(join(base, 'home', 'keep.jsonl'), 'x');
    await mkdir(fileOf('2026-01-02-0304-cccc'));

    expect(await deleteChat(group, locks, '../../keep')).toBe('missing');
    expect(await deleteChat(group, locks, '2026-01-02-0304-cccc')).toBe('failed');
    expect(await readdir(join(base, 'home'))).toContain('keep.jsonl');
    expect(await readdir(folder())).toContain('2026-01-02-0304-cccc.jsonl');
  });

  it('follows no link that stands in the place of the folder', async () => {
    const aside = join(base, 'aside');
    await mkdir(aside);
    const name = '2026-01-02-0304-aaaa';
    await writeFile(join(aside, `${name}.jsonl`), 'x');
    await symlink(aside, folder(), 'junction');

    expect(await deleteChat(group, locks, name)).toBe('failed');
    expect(await readdir(aside)).toEqual([`${name}.jsonl`]);
  });
});
