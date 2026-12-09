import { describe, expect, it } from 'vitest';
import { type StorageRefusal, StorageRefused, checkedRoot, inside, itself } from './storage.js';

/** The reason a refusal gives. */
function refusal(check: () => unknown): StorageRefusal | undefined {
  try {
    check();
    return undefined;
  } catch (error) {
    if (error instanceof StorageRefused) {
      return error.why;
    }
    throw error;
  }
}

describe('the folder the saved chats are given', () => {
  it('refuses a folder that is no text, empty, or holds a zero byte', () => {
    const disguised = { toString: () => '/given' } as unknown;

    expect(refusal(() => checkedRoot(disguised, 'linux'))).toBe('root-not-absolute');
    expect(refusal(() => checkedRoot('', 'linux'))).toBe('root-not-absolute');
    expect(refusal(() => checkedRoot('/given\0', 'linux'))).toBe('root-not-absolute');
  });

  it.each([
    ['relative/path', 'linux'],
    ['relative\\path', 'win32'],
    ['\\data', 'win32'],
    ['D:data', 'win32'],
  ])('refuses %j, which is no whole path on %s', (root, platform) => {
    expect(refusal(() => checkedRoot(root, platform))).toBe('root-not-absolute');
  });

  it.each(['\\\\server\\share', '//server/share', '\\\\?\\D:\\data'])(
    'refuses %j, which leads to another machine or a device',
    (root) => {
      expect(refusal(() => checkedRoot(root, 'win32'))).toBe('root-network');
    },
  );

  it('takes a path of Windows with either separator, and one with a separator at its end', () => {
    expect(checkedRoot('D:\\data\\storage\\', 'win32')).toBe('D:/data/storage');
    expect(checkedRoot('D:/data/storage', 'win32')).toBe('D:/data/storage');
    expect(checkedRoot('/data/storage/', 'linux')).toBe('/data/storage');
  });

  it.each([
    ['D:\\', 'win32', 'D:/'],
    ['D:/', 'win32', 'D:/'],
    ['/', 'linux', '/'],
  ])('keeps the root of a drive or of the system %j as a whole path', (given, platform, root) => {
    const checked = checkedRoot(given, platform);

    expect(itself(checked)).toBe(root);
    expect(inside(checked, 'saved-chats')).toBe(`${root}saved-chats`);
  });
});
