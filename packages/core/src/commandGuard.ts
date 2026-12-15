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

/** What the guard runs: it is given the number of the command's process. */
const GUARD = [
  "const { execFileSync } = require('node:child_process');",
  'const pid = Number(process.argv[1]);',
  'let done = false;',
  'const end = () => {',
  '  if (done) return;',
  '  done = true;',
  '  try {',
  "    if (process.platform === 'win32') {",
  "      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });",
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
    const guard = spawn(process.execPath, ['-e', GUARD, String(pid)], {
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
