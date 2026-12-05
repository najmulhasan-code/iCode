import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findSearchProgram, workspaceConfig } from './workspaceConfig';

describe('the workspace the core is given', () => {
  it('holds the folders on this disk, in their order, and the search program', () => {
    expect(
      workspaceConfig(
        [
          { scheme: 'file', fsPath: '/work/one' },
          { scheme: 'vscode-remote', fsPath: '/elsewhere' },
          { scheme: 'file', fsPath: '/work/two' },
        ],
        '/app/rg',
      ),
    ).toEqual({ folders: ['/work/one', '/work/two'], searchProgram: '/app/rg' });
  });

  it('leaves out a search program that was not found', () => {
    expect(workspaceConfig([{ scheme: 'file', fsPath: '/work' }], undefined)).toEqual({
      folders: ['/work'],
    });
  });

  it('is nothing when no folder on this disk is open', () => {
    expect(workspaceConfig([], '/app/rg')).toBeUndefined();
    expect(workspaceConfig([{ scheme: 'untitled', fsPath: '/x' }], '/app/rg')).toBeUndefined();
  });
});

describe('the search program of the editor', () => {
  const root = join('/', 'app');
  const newest = join(
    root,
    'node_modules.asar.unpacked',
    '@vscode',
    'ripgrep-universal',
    'bin',
    'linux-x64',
    'rg',
  );
  const older = join(root, 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg');

  it('is found in the place the editor keeps it for this platform', () => {
    expect(findSearchProgram(root, (path) => path === newest, 'linux', 'x64')).toBe(newest);
    expect(findSearchProgram(root, (path) => path === older, 'linux', 'x64')).toBe(older);
    // The newest place is taken first.
    expect(findSearchProgram(root, () => true, 'linux', 'x64')).toBe(newest);
  });

  it('has the ending of a program on Windows', () => {
    expect(findSearchProgram(root, () => true, 'win32', 'x64')).toMatch(/win32-x64.rg\.exe$/);
  });

  it('is nothing when it is in none of the places known', () => {
    expect(findSearchProgram(root, () => false, 'linux', 'x64')).toBeUndefined();
    // One for another platform is not taken.
    expect(findSearchProgram(root, (path) => path === newest, 'linux', 'arm64')).toBeUndefined();
  });
});
