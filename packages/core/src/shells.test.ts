import { describe, expect, it } from 'vitest';
import { findShell, posixArgs, powerShellArgs, shellName } from './shells.js';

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

  it('has the name a person knows it by', () => {
    expect(shellName(findShell('win32', env, holds(PWSH)))).toBe('PowerShell');
    expect(shellName(findShell('win32', env, holds()))).toBe('cmd');
    expect(shellName(findShell('darwin', { SHELL: '/bin/zsh' }, holds('/bin/zsh')))).toBe('zsh');
    expect(shellName(findShell('linux', {}, holds()))).toBe('sh');
  });

  it('is never found at a path that is not whole, which could point into the project', () => {
    const near = { PATH: '.;tools;\\PowerShell', SYSTEMROOT: 'Windows' };
    const all = (): boolean => true;
    expect(findShell('win32', near, all)).toBe('cmd');
  });

  it("is the person's own shell on macOS and Linux when it is bash or zsh", () => {
    const zsh = { kind: 'posix', path: '/bin/zsh', name: 'zsh' };
    expect(findShell('darwin', { SHELL: '/bin/zsh' }, holds('/bin/zsh', '/bin/bash'))).toEqual(zsh);
    expect(findShell('linux', { SHELL: '/usr/bin/zsh' }, holds('/usr/bin/zsh'))).toMatchObject({
      path: '/usr/bin/zsh',
      name: 'zsh',
    });
  });

  it('is bash else, and the system shell without bash', () => {
    const bash = { kind: 'posix', path: '/bin/bash', name: 'bash' };
    // Another shell, one at a path that is not whole, and one that is not there.
    for (const SHELL of ['/usr/bin/fish', 'zsh', 'bin/zsh', '/opt/zsh', undefined]) {
      expect(findShell('linux', { SHELL }, holds('/bin/bash')), String(SHELL)).toEqual(bash);
    }
    expect(findShell('darwin', { SHELL: '/bin/zsh' }, holds())).toBe('posix');
  });

  it('starts bash and zsh without the startup files of the person', () => {
    expect(posixArgs({ kind: 'posix', path: '/bin/bash', name: 'bash' }, 'ls')).toEqual([
      '--noprofile',
      '--norc',
      '-c',
      '--',
      'ls',
    ]);
    expect(posixArgs({ kind: 'posix', path: '/bin/zsh', name: 'zsh' }, 'ls')).toEqual([
      '-f',
      '-c',
      '--',
      'ls',
    ]);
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
