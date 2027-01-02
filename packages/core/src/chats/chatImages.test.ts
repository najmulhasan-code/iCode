import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatFile, type ChatGroup, openChatGroup } from './chatFile.js';
import { ChatList, deleteChat } from './chatFolder.js';
import { readImage, saveImage } from './chatImages.js';
import { ChatLocks } from './chatLock.js';
import { imageOf } from '../images/images.js';
import { picture } from '../testing/pictures.js';

/** How many more times another program holds a file that is renamed. */
const disk = vi.hoisted(() => ({ held: 0 }));

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      if (disk.held > 0) {
        disk.held -= 1;
        throw Object.assign(new Error('held'), { code: 'EPERM' });
      }
      await real.rename(from, to);
    },
  };
});

const bytes = picture('one');
const id = imageOf(bytes)?.id ?? '';
let root: string;
let group: ChatGroup;
let chat: string;
/** The folder of the group, as the system spells it. */
let folder: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'icode-images-'));
  group = await openChatGroup(root, ['/work/site']);
  folder = join(root, 'chats', group.name);
  const made = await ChatFile.create(group, { at: 0, title: 'Look' });
  chat = made.outcome === 'done' ? made.value.name : '';
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('the images of a saved chat', () => {
  it('are kept once under the hash of their bytes, and are no chats in the list', async () => {
    await saveImage(group, chat, id, bytes);
    await saveImage(group, chat, id, bytes);

    expect(await readdir(join(folder, `${chat}.images`))).toEqual([id]);
    expect(await readImage(group, chat, id)).toEqual(bytes);
    expect((await new ChatList(group, new ChatLocks()).page()).chats).toHaveLength(1);
  });

  it.runIf(process.platform === 'win32')(
    'are saved also when another program holds the file for a moment',
    async () => {
      disk.held = 2;
      await saveImage(group, chat, id, bytes);

      expect(disk.held).toBe(0);
      expect(await readdir(join(folder, `${chat}.images`))).toEqual([id]);
    },
  );

  it('are not given when they are gone, or not as they were saved', async () => {
    expect(await readImage(group, chat, id)).toBeUndefined();
    await saveImage(group, chat, id, bytes);
    await writeFile(join(folder, `${chat}.images`, id), picture('two'));

    expect(await readImage(group, chat, id)).toBeUndefined();
    expect(await readImage(group, chat, '../secret')).toBeUndefined();
    expect(await readImage(group, '../other', id)).toBeUndefined();
  });

  it('are deleted with the chat, and nothing else that stands beside them is', async () => {
    await saveImage(group, chat, id, bytes);
    await writeFile(join(folder, `${chat}.images`, `${id}-0a1b2c3d.part`), 'a part');
    expect(await deleteChat(group, new ChatLocks(), chat)).toBe('done');
    expect(await readdir(folder)).toEqual([]);

    await mkdir(join(folder, `${chat}.images`));
    await writeFile(join(folder, `${chat}.images`, 'notes.txt'), 'mine');
    await writeFile(join(folder, `${chat}.images`, id), bytes);
    expect(await deleteChat(group, new ChatLocks(), chat)).toBe('done');
    expect(await readdir(join(folder, `${chat}.images`))).toEqual(['notes.txt']);
  });
});
