import { describe, expect, it } from 'vitest';
import { isOpenUnsaved } from './unsavedFiles';

describe('a file that is open with changes that are not saved', () => {
  it('is found by its folder and its path from it', () => {
    expect(isOpenUnsaved(['/work/src/a.ts'], '/work', 'src/a.ts', 'linux')).toBe(true);
    expect(isOpenUnsaved(['/work/src/b.ts'], '/work', 'src/a.ts', 'linux')).toBe(false);
    expect(isOpenUnsaved([], '/work', 'src/a.ts', 'linux')).toBe(false);
  });

  it('is found on Windows whatever the case and the slashes', () => {
    expect(isOpenUnsaved(['c:\\Work\\src\\A.ts'], 'C:\\work', 'src/a.ts', 'win32')).toBe(true);
    expect(isOpenUnsaved(['C:/work/src/a.ts'], 'C:\\work\\', 'src/a.ts', 'win32')).toBe(true);
    expect(isOpenUnsaved(['C:\\work\\src\\b.ts'], 'C:\\work', 'src/a.ts', 'win32')).toBe(false);
  });

  it('is found on macOS whatever the case, and on Linux only in its own case', () => {
    expect(isOpenUnsaved(['/Work/src/A.ts'], '/work', 'src/a.ts', 'darwin')).toBe(true);
    expect(isOpenUnsaved(['/Work/src/A.ts'], '/work', 'src/a.ts', 'linux')).toBe(false);
  });
});
