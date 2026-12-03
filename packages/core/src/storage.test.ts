import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OWNER_FILE,
  STORE_FOLDER,
  type StorageRefusal,
  StorageRefused,
  openStore,
} from './storage.js';
import { diskFiles } from './storeFiles.js';
import { MemoryFiles } from './testing/memoryFiles.js';

const ROOT = '/given';
const HOME = `${ROOT}/${STORE_FOLDER}`;
const OWNER = `${HOME}/${OWNER_FILE}`;
const WORKSPACE = 'a'.repeat(64);
const RECORD = new TextEncoder().encode('{"format":1}\n');

const open = (files: MemoryFiles, root = ROOT, platform = 'linux') =>
  openStore({ files, root, workspace: WORKSPACE, platform, pause: () => Promise.resolve() });

/** The reason a refusal gives. */
async function refusal(opening: Promise<unknown>): Promise<StorageRefusal | undefined> {
  try {
    await opening;
    return undefined;
  } catch (error) {
    if (error instanceof StorageRefused) {
      return error.why;
    }
    throw error;
  }
}

describe('opening the store of saved chats', () => {
  it('makes its own folder inside the given one, with the record that says whose it is', async () => {
    const files = new MemoryFiles(ROOT);

    const store = await open(files);

    expect(files.paths()).toEqual([`${ROOT}/`, `${HOME}/`, OWNER]);
    expect(new TextDecoder().decode(files.bytes(OWNER))).toBe('{"format":1}\n');
    // Written, read back as any later start reads it, and then forced
    // with the folders it is in, before the store is given.
    expect(files.log.slice(-6)).toEqual([
      `writeNew ${OWNER}`,
      `kind ${OWNER}`,
      `read ${OWNER}`,
      `forceFile ${OWNER}`,
      `forceFolder ${HOME}`,
      `forceFolder ${ROOT}`,
    ]);
    // The store works inside that folder.
    const { ref, journal } = await store.create();
    await journal.close();
    expect(files.paths()).toContain(`${HOME}/1/${WORKSPACE}/journals/${ref.id}/ready`);
  });

  it('uses a folder that holds the record, and writes nothing there', async () => {
    const files = new MemoryFiles(ROOT, HOME, `${HOME}/3`);
    files.put(OWNER, RECORD);

    const store = await open(files);

    expect(await store.generation()).toBe(3);
    expect(
      files.log.filter((step) => /^(writeNew|remove|makeFolder \/given\/saved-chats\/)/.test(step)),
    ).toEqual([]);
  });

  it('forces a record that another engine wrote and has not forced yet, before it gives the store', async () => {
    const files = new MemoryFiles(ROOT, HOME);
    // Written by an engine that is still in the middle of forcing it: the
    // bytes can be read, and a power cut would still take them away.
    files.put(OWNER, RECORD);
    const entry = files.entries.get(OWNER);
    if (entry?.kind !== 'file') {
      throw new Error('no file');
    }
    entry.forced = new Uint8Array();

    await open(files);

    expect(entry.forced).toEqual(RECORD);
    expect(files.log.slice(-3)).toEqual([
      `forceFile ${OWNER}`,
      `forceFolder ${HOME}`,
      `forceFolder ${ROOT}`,
    ]);
  });

  it.each([`forceFile ${OWNER}`, `forceFolder ${HOME}`, `forceFolder ${ROOT}`])(
    'gives no store when %s fails, so that no chat rests on a record that is not forced',
    async (failing) => {
      const files = new MemoryFiles(ROOT, HOME);
      files.put(OWNER, RECORD);
      files.before = (step) => {
        if (step === failing) {
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
      };

      const failed = await open(files).catch((error: unknown) => error);

      expect(failed).toMatchObject({ why: 'failed', code: 'EIO' });
      expect(files.log.filter((step) => step.startsWith('makeFolder'))).toEqual([
        `makeFolder ${HOME}`,
      ]);
    },
  );

  it('takes an empty folder as a start that stopped before the record, and writes it', async () => {
    const files = new MemoryFiles(ROOT, HOME);

    await open(files);

    expect(files.paths()).toContain(OWNER);
  });

  it('refuses a folder that holds something and no record, and touches nothing in it', async () => {
    // What a mistaken folder could hold: folders that look like generations.
    const files = new MemoryFiles(ROOT, HOME, `${HOME}/1`, `${HOME}/1/archive`, `${HOME}/2`);
    files.put(`${HOME}/1/archive/precious`, new Uint8Array());
    const before = files.paths();

    expect(await refusal(open(files))).toBe('store-not-ours');

    expect(files.paths()).toEqual(before);
    expect(
      files.log.filter((step) =>
        /^(writeNew|remove|removeFolder|makeFolder \/given\/saved-chats\/)/.test(step),
      ),
    ).toEqual([]);
    expect(files.log.filter((step) => step.startsWith('list'))).toEqual(
      Array.from({ length: 6 }, () => `list ${HOME}`),
    );
  });

  it.each([
    ['not whole', '{"format":'],
    ['of another format', '{"format":2}'],
    ['no object', '1'],
  ])('refuses a folder whose record is %s', async (_name, text) => {
    const files = new MemoryFiles(ROOT, HOME);
    files.put(OWNER, new TextEncoder().encode(text));

    expect(await refusal(open(files))).toBe('store-not-ours');
  });

  it('goes on when another engine makes the folder and writes the record at the same moment', async () => {
    const files = new MemoryFiles(ROOT);
    files.before = (step) => {
      if (step === `makeFolder ${HOME}`) {
        files.entries.set(HOME, { kind: 'folder' });
      }
      if (step === `writeNew ${OWNER}`) {
        files.put(OWNER, RECORD);
      }
    };

    await open(files);

    expect(files.paths()).toEqual([`${ROOT}/`, `${HOME}/`, OWNER]);
  });

  it('waits for a record that another engine is in the middle of writing', async () => {
    const files = new MemoryFiles(ROOT, HOME);
    files.put(OWNER, new TextEncoder().encode('{"for'));
    let pauses = 0;

    await openStore({
      files,
      root: ROOT,
      workspace: WORKSPACE,
      platform: 'linux',
      pause: () => {
        pauses += 1;
        if (pauses === 2) {
          files.put(OWNER, RECORD);
        }
        return Promise.resolve();
      },
    });

    expect(pauses).toBe(2);
  });

  it.each([
    ['nothing is there', (files: MemoryFiles) => files.entries.delete(ROOT)],
    ['a file is there', (files: MemoryFiles) => files.entries.set(ROOT, { kind: 'link' })],
  ])('refuses a given folder where %s, and makes nothing', async (_name, arrange) => {
    const files = new MemoryFiles(ROOT);
    arrange(files);
    const before = files.paths();

    expect(await refusal(open(files))).toBe('root-not-a-folder');
    expect(files.paths()).toEqual(before);
  });

  it('refuses a link or a file where the folder of the store must be', async () => {
    const files = new MemoryFiles(ROOT);
    files.entries.set(HOME, { kind: 'link' });

    expect(await refusal(open(files))).toBe('store-not-a-folder');
  });

  it.each([
    ['', 'linux', 'root-not-absolute'],
    ['relative/path', 'linux', 'root-not-absolute'],
    ['D:\\data', 'linux', 'root-not-absolute'],
    ['/given\0', 'linux', 'root-not-absolute'],
    ['relative\\path', 'win32', 'root-not-absolute'],
    ['C:relative', 'win32', 'root-not-absolute'],
    ['\\rooted-on-some-drive', 'win32', 'root-not-absolute'],
    ['/given', 'win32', 'root-not-absolute'],
    ['\\\\server\\share\\x', 'win32', 'root-network'],
    ['//server/share/x', 'win32', 'root-network'],
    ['\\\\?\\C:\\x', 'win32', 'root-network'],
  ] as const)(
    'refuses the given folder %j on %s, and asks the disk nothing',
    async (root, platform, why) => {
      const files = new MemoryFiles(ROOT);

      expect(await refusal(open(files, root, platform))).toBe(why);
      expect(files.log).toEqual([]);
    },
  );

  it('refuses a given folder that is no text', async () => {
    const files = new MemoryFiles(ROOT);
    const disguised = { toString: () => ROOT } as unknown as string;

    expect(await refusal(open(files, disguised))).toBe('root-not-absolute');
  });

  it.each([
    ['D:\\', 'win32', 'D:/'],
    ['D:/', 'win32', 'D:/'],
    ['/', 'linux', '/'],
  ])(
    'keeps the root of a drive or of the system %j as a whole path',
    async (given, platform, root) => {
      // The disk in memory finds the folder a name is in by cutting the
      // name off, so it knows this root in both forms.
      const files = new MemoryFiles(root, root.slice(0, -1));

      await open(files, given, platform);

      const home = `${root}${STORE_FOLDER}`;
      expect(files.paths()).toContain(`${home}/`);
      expect(files.paths()).toContain(`${home}/${OWNER_FILE}`);
      // Every step is on a whole path: the root itself, or something inside it.
      for (const step of files.log) {
        expect(step.slice(step.indexOf(' ') + 1).startsWith(root), step).toBe(true);
      }
      expect(files.log).toContain(`kind ${root}`);
      expect(files.log).toContain(`forceFolder ${root}`);
    },
  );

  it('takes a path of Windows with either separator, and one with a separator at its end', async () => {
    const files = new MemoryFiles('D:/data/storage');

    await open(files, 'D:\\data\\storage\\', 'win32');

    expect(files.paths()).toContain(`D:/data/storage/${STORE_FOLDER}/${OWNER_FILE}`);
  });

  it('refuses a workspace that is not named by a hash, and asks the disk nothing', async () => {
    const files = new MemoryFiles(ROOT);

    expect(
      await refusal(openStore({ files, root: ROOT, workspace: '../outside', platform: 'linux' })),
    ).toBe('workspace');
    expect(files.log).toEqual([]);
  });

  it('tells a failure of the disk by its code, and never with a path', async () => {
    const files = new MemoryFiles(ROOT);
    files.before = (step) => {
      if (step === `makeFolder ${HOME}`) {
        throw Object.assign(new Error(`EACCES: permission denied, mkdir '${HOME}'`), {
          code: 'EACCES',
        });
      }
    };

    const failed = await open(files).catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(StorageRefused);
    expect(failed).toMatchObject({ why: 'failed', code: 'EACCES' });
    expect((failed as Error).message).not.toContain('given');
  });
});

describe('opening the store on a real disk', () => {
  const folders: string[] = [];
  afterEach(async () => {
    for (const folder of folders.splice(0)) {
      await rm(folder, { recursive: true, force: true });
    }
  });
  async function temporary(): Promise<string> {
    const made = await mkdtemp(join(tmpdir(), 'icode-storage-'));
    folders.push(made);
    return made;
  }

  it('makes the folder and the record, and finds them again', async () => {
    const root = await temporary();

    const store = await openStore({ files: diskFiles, root, workspace: WORKSPACE });
    const { journal } = await store.create();
    await journal.close();

    expect((await readdir(join(root, STORE_FOLDER))).sort()).toEqual(['1', OWNER_FILE]);
    expect(await readFile(join(root, STORE_FOLDER, OWNER_FILE), 'utf8')).toBe('{"format":1}\n');
    const again = await openStore({ files: diskFiles, root, workspace: WORKSPACE });
    expect(await again.generation()).toBe(1);
  });

  it('removes nothing from a folder of that name that is not marked as its own', async () => {
    const root = await temporary();
    await mkdir(join(root, STORE_FOLDER, '1', 'archive'), { recursive: true });
    await mkdir(join(root, STORE_FOLDER, '2'));
    await writeFile(join(root, STORE_FOLDER, '1', 'archive', 'precious'), 'kept');

    await expect(
      openStore({ files: diskFiles, root, workspace: WORKSPACE, pause: () => Promise.resolve() }),
    ).rejects.toMatchObject({ why: 'store-not-ours' });

    expect(await readFile(join(root, STORE_FOLDER, '1', 'archive', 'precious'), 'utf8')).toBe(
      'kept',
    );
    expect((await readdir(join(root, STORE_FOLDER))).sort()).toEqual(['1', '2']);
  });
});
