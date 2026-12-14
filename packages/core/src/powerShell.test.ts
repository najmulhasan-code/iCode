import { describe, expect, it } from 'vitest';
import { findShell, powerShellArgs } from './powerShell.js';

const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const DESKTOP = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

/** A system that holds only the given files. */
const holds =
  (...files: string[]) =>
  (path: string): boolean =>
    files.includes(path);

describe('the shell commands run in', () => {
  const env = {
    Path: 'C:\\Windows\\system32;"C:\\Program Files\\PowerShell\\7";C:\\tools',
    SystemRoot: 'C:\\Windows',
  };

  it('is PowerShell 7 on Windows when the search path holds it', () => {
    expect(findShell('win32', env, holds(PWSH, DESKTOP))).toEqual({
      kind: 'powershell',
      path: PWSH,
      edition: 'core',
    });
  });

  it('is PowerShell 7 from its own folder when the search path does not name it', () => {
    const away = { ...env, Path: 'C:\\Windows\\system32', ProgramFiles: 'C:\\Program Files' };
    expect(findShell('win32', away, holds(PWSH, DESKTOP))).toMatchObject({ path: PWSH });
  });

  it('is Windows PowerShell 5.1 without it, and the Windows command shell without both', () => {
    expect(findShell('win32', env, holds(DESKTOP))).toEqual({
      kind: 'powershell',
      path: DESKTOP,
      edition: 'desktop',
    });
    expect(findShell('win32', env, holds())).toBe('cmd');
  });

  it('is never found at a path that is not whole, which could point into the project', () => {
    const near = { PATH: '.;tools;\\PowerShell', SYSTEMROOT: 'Windows' };
    const all = (): boolean => true;
    expect(findShell('win32', near, all)).toBe('cmd');
  });

  it('is a POSIX shell everywhere else', () => {
    expect(findShell('linux', env, holds(PWSH))).toBe('posix');
    expect(findShell('darwin', env, holds(PWSH))).toBe('posix');
  });

  it('is started without a profile or questions, with the command between the setup and its exit code', () => {
    const args = powerShellArgs('npm test');
    expect(args.slice(0, 6)).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
    ]);
    const lines = (args[6] ?? '').split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('[Console]::OutputEncoding = [Text.Encoding]::UTF8');
    expect(lines[1]).toBe('npm test');
    expect(lines[2]).toBe('');
    expect(lines[3]).toContain('exit $LASTEXITCODE');
  });
});
