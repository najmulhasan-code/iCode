import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { MAX_IMAGE_BYTES, isImageId } from '@icode/protocol';
import {
  type ChatGroup,
  TO_READ,
  checkFolders,
  codeOf,
  folderOf,
  forceFolder,
  isChatName,
  refusalOf,
  writeAtOnce,
} from './chatFile.js';
import { inside } from '../storage.js';

// The images of a saved chat: one file for each, in a folder beside the file of
// the chat, named by the hash of its bytes. The lines of the chat hold only that
// name, so a chat is opened and listed without reading an image.
//
// An image is on the disk before the line that names it is written. It is written
// under another name first: a file with the name of an image is a whole one.

const IMAGES_END = '.images';
const PART_END = '.part';
/** How often an image is put in its place, and the wait between two tries, while another program holds it. */
const PLACE_TRIES = 5;
const PLACE_WAIT_MS = 100;

const imagesOf = (group: ChatGroup, chat: string): string =>
  inside(folderOf(group), `${chat}${IMAGES_END}`);

/** Whether the folder is there, and no link to one. */
async function isThere(folder: string): Promise<boolean> {
  try {
    if (!(await lstat(folder)).isDirectory()) {
      throw new Error('the images of a chat are no folder');
    }
    return true;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/** Gives a written image its name. On Windows a scanner can hold the file for a moment. */
async function putInPlace(part: string, path: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(part, path);
      return;
    } catch (error) {
      if (attempt >= PLACE_TRIES || refusalOf(error) !== 'busy') {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, PLACE_WAIT_MS));
    }
  }
}

/**
 * Keeps an image with a chat. It is on the disk when this is done.
 *
 * @throws Error of the file system when it is not.
 */
export async function saveImage(
  group: ChatGroup,
  chat: string,
  id: string,
  bytes: Uint8Array,
): Promise<void> {
  if (!isChatName(chat) || !isImageId(id)) {
    throw new Error('this is no image of a chat');
  }
  await checkFolders(group);
  const folder = imagesOf(group, chat);
  if (!(await isThere(folder))) {
    await mkdir(folder, { mode: 0o700 });
    await forceFolder(folderOf(group));
  }
  const path = inside(folder, id);
  const there = await lstat(path).catch(() => undefined);
  if (there?.isFile() === true && there.size === bytes.length) {
    return;
  }
  const part = inside(folder, `${id}-${randomBytes(4).toString('hex')}${PART_END}`);
  try {
    const handle = await open(part, 'wx', 0o600);
    try {
      await writeAtOnce(handle, bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await putInPlace(part, path);
  } catch (error) {
    await rm(part, { force: true }).catch(() => undefined);
    throw error;
  }
  await forceFolder(folder);
}

/** The bytes of an image of a chat, or nothing when they are not there or not as they were saved. */
export async function readImage(
  group: ChatGroup,
  chat: string,
  id: string,
): Promise<Uint8Array | undefined> {
  if (!isChatName(chat) || !isImageId(id)) {
    return undefined;
  }
  try {
    await checkFolders(group);
    const folder = imagesOf(group, chat);
    const path = inside(folder, id);
    if (!(await isThere(folder)) || !(await lstat(path)).isFile()) {
      return undefined;
    }
    const handle = await open(path, TO_READ);
    try {
      if ((await handle.stat()).size > MAX_IMAGE_BYTES) {
        return undefined;
      }
      const bytes = await handle.readFile();
      return createHash('sha256').update(bytes).digest('hex') === id ? bytes : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Deletes the images of a chat that was deleted. Only files that are named as
 * images are, so whatever else stands in the folder stays, and the folder with it.
 *
 * @param only The names of those to delete. Left out, all are.
 */
export async function deleteImages(
  group: ChatGroup,
  chat: string,
  only?: readonly string[],
): Promise<void> {
  const folder = imagesOf(group, chat);
  if (!isChatName(chat) || !(await isThere(folder))) {
    return;
  }
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const { name } = entry;
    const image = name.endsWith(PART_END) ? name.split('-', 1)[0] : name;
    if (isImageId(image) && entry.isFile() && only?.includes(image) !== false) {
      // On Windows another program can hold the file for a moment. It is tried again only together with `recursive`.
      await rm(inside(folder, name), { recursive: true, maxRetries: 5, retryDelay: 50 });
    }
  }
  await rmdir(folder).catch(() => undefined);
}
