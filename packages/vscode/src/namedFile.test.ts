import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { namedFile } from './namedFile';

describe('a file named in a chat', () => {
  it('is found from the first folder, or by its whole path in any of them', () => {
    const folders = ['/work/app', '/work/site'];
    expect(namedFile('src/a.ts', folders, path.posix)).toBe('/work/app/src/a.ts');
    expect(namedFile('/work/site/b.ts', folders, path.posix)).toBe('/work/site/b.ts');
    expect(namedFile('src\\a.ts', ['C:\\app'], path.win32)).toBe('C:\\app\\src\\a.ts');
  });

  it.each([
    '../secret',
    '/etc/passwd',
    'src/../../other/a.ts',
    '/work/app',
    '',
    'a\0.ts',
    '/work/apple/a.ts',
  ])('is nothing outside the folders: %j', (name) => {
    expect(namedFile(name, ['/work/app'], path.posix)).toBeUndefined();
  });

  it.each(['D:\\a.ts', '\\\\server\\share\\a.ts', '..\\a.ts'])(
    'is nothing on another drive or computer: %j',
    (name) => {
      expect(namedFile(name, ['C:\\app'], path.win32)).toBeUndefined();
    },
  );

  it('is nothing without an open folder', () => {
    expect(namedFile('a.ts', [], path.posix)).toBeUndefined();
  });
});
