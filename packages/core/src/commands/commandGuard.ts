import { type ChildProcess, spawn } from 'node:child_process';
import type { Socket } from 'node:net';
import { quietPipes } from './childPipes.js';

// A small program that ends a command that keeps running, and what it
// started, when the engine is gone without having ended it: when the
// engine was ended by force, or failed. It holds the reading end of a pipe
// from the engine; the system closes that pipe however the engine ends,
// and the guard then acts. The engine ends the guard first when the
// command ends, so that it never acts on a number that may name another
// process by then.
//
// On macOS and Linux the command leads a process group, which outlives the
// engine, and the group is ended. On Windows the engine's own runtime ends
// the shell of the command together with the engine, but not what the shell
// started. Those programs still name the shell as the process that started
// them, so the guard finds them, and theirs in turn, by that name and by a
// start after the command's, and ends them. Where PowerShell cannot be run,
// the shell and what it started are ended as long as the shell is there.

/** How long before the guard the command may have begun. */
const SINCE_MARGIN_MS = 10_000;

/**
 * What the guard runs on Windows. It ends the command's shell, what that
 * started, and what those started in turn. Only processes that began after the
 * command and before the engine was gone count: a number the system gave again
 * since then names another process. `PID`, `SINCE` and `UNTIL` (times in
 * milliseconds) are put in by the guard.
 */
const SWEEP = [
  '$since = [DateTimeOffset]::FromUnixTimeMilliseconds(SINCE).UtcDateTime',
  '$until = [DateTimeOffset]::FromUnixTimeMilliseconds(UNTIL).UtcDateTime',
  '$all = @(Get-CimInstance Win32_Process | Where-Object { $made = $_.CreationDate.ToUniversalTime(); $made -ge $since -and $made -lt $until })',
  '$found = @(PID)',
  '$next = @(PID)',
  'for ($depth = 0; $depth -lt 32 -and $next.Count -gt 0; $depth++) {',
  '  $next = @($all | Where-Object { $next -contains $_.ParentProcessId -and $found -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId })',
  '  $found += $next',
  '}',
  'foreach ($one in $found) { if ($one -eq PID -and -not ($all | Where-Object { $_.ProcessId -eq PID })) { continue }; Stop-Process -Id $one -Force -ErrorAction SilentlyContinue }',
  'exit 0',
].join('\n');

/** What the guard runs: it is given the number of the command's process, and when the command began. */
const GUARD = [
  "const { execFileSync } = require('node:child_process');",
  "const { join } = require('node:path');",
  'const pid = Number(process.argv[1]);',
  'const since = Number(process.argv[2]);',
  `const sweep = ${JSON.stringify(SWEEP)};`,
  'let done = false;',
  'const end = () => {',
  '  if (done) return;',
  '  done = true;',
  '  const until = Date.now();',
  '  try {',
  "    if (process.platform === 'win32') {",
  "      const shell = join(process.env.SystemRoot || 'C:\\\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');",
  "      const script = sweep.replaceAll('PID', String(pid)).replaceAll('SINCE', String(since)).replaceAll('UNTIL', String(until));",
  '      try {',
  "        execFileSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true, timeout: 30000 });",
  '      } catch {',
  "        execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });",
  '      }',
  '    } else {',
  "      process.kill(-pid, 'SIGKILL');",
  '    }',
  '  } catch {}',
  '  process.exit(0);',
  '};',
  "process.stdin.on('end', end);",
  "process.stdin.on('close', end);",
  "process.stdin.on('error', end);",
  'process.stdin.resume();',
].join('\n');

/**
 * Starts the guard of a command's process, or nothing when it cannot be
 * started. Ending the guard, with `kill`, lets the command be.
 */
export function startGuard(pid: number | undefined): ChildProcess | undefined {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) {
    return undefined;
  }
  try {
    // This program's own runtime: the engine runs as plain Node, also
    // inside the editor, and the guard is started the same way.
    // A little before now: the command was started just before its guard.
    const since = Date.now() - SINCE_MARGIN_MS;
    const guard = spawn(process.execPath, ['-e', GUARD, String(pid), String(since)], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      // Apart from the engine, so that whatever ends the engine leaves it.
      detached: true,
    });
    quietPipes(guard);
    guard.on('error', () => undefined);
    // The engine does not wait for it, nor for its pipe, to end.
    guard.unref();
    (guard.stdin as Socket | null)?.unref();
    return guard;
  } catch {
    return undefined;
  }
}
