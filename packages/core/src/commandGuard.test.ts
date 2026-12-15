import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { startGuard } from './commandGuard.js';
import { type CommandResult, startCommand } from './commandRunner.js';

const folder = mkdtempSync(join(tmpdir(), 'icode-guard-'));
afterAll(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

writeFileSync(join(folder, 'stays.js'), "console.log('up'); setInterval(() => undefined, 1000);");

/** A command that keeps running, let go of its time limit as a background one is. */
function stays() {
  let seen = '';
  const started = startCommand({
    command: `"${process.execPath}" stays.js`,
    cwd: folder,
    env: process.env,
    timeoutMs: 60_000,
    maxOutputBytes: 64_000,
    signal: new AbortController().signal,
    onOutput: (soFar) => {
      seen = soFar();
    },
  });
  started.detach();
  return { started, seen: () => seen };
}

const later = (ms: number) =>
  new Promise<'still running'>((resolve) =>
    setTimeout(() => {
      resolve('still running');
    }, ms),
  );

describe('the guard of a command that keeps running', { timeout: 30_000 }, () => {
  it('ends the command when the engine is gone, with the shell of this system', async () => {
    const { started, seen } = stays();
    await expect.poll(seen, { timeout: 10_000 }).toContain('up');
    const guard = startGuard(started.pid);
    expect(guard).toBeDefined();

    // The pipe from the engine closes, as it does however the engine ends.
    guard?.stdin?.end();
    const ended: CommandResult | 'still running' = await Promise.race([
      started.ended,
      later(15_000),
    ]);

    // Ended from outside: it did not end by itself with a code of its own, and was not stopped.
    expect(ended).not.toBe('still running');
    expect(ended).toMatchObject({ ended: 'exited' });
    expect((ended as CommandResult).exitCode ?? 1).not.toBe(0);
  });

  it('lets the command be once the guard was ended, as when the command ended first', async () => {
    const { started, seen } = stays();
    await expect.poll(seen, { timeout: 10_000 }).toContain('up');
    const guard = startGuard(started.pid);

    guard?.kill();
    const ended = await Promise.race([started.ended, later(2000)]);

    expect(ended).toBe('still running');
    started.stop();
    expect(await started.ended).toMatchObject({ ended: 'stopped' });
  });

  it('ends what a command started once the engine was ended by force, with the shell of this system', async () => {
    // The engine as built, which the tests are run after: a stand-in starts it in a process of its own.
    const built = fileURLToPath(new URL('../dist/backgroundCommands.js', import.meta.url));
    const pidFile = join(folder, 'started.pid');
    writeFileSync(
      join(folder, 'started.js'),
      "require('node:fs').writeFileSync('started.pid', String(process.pid)); setInterval(() => undefined, 1000);",
    );
    writeFileSync(
      join(folder, 'engine.mjs'),
      [
        `const { BackgroundCommands } = await import(${JSON.stringify(new URL(`file:///${built.replace(/\\/g, '/')}`).href)});`,
        'new BackgroundCommands().start({}, {',
        `  command: ${JSON.stringify(`"${process.execPath}" started.js`)},`,
        `  cwd: ${JSON.stringify(folder)},`,
        '  env: process.env,',
        '  maxOutputBytes: 64000,',
        '});',
        'setInterval(() => undefined, 1000);',
      ].join('\n'),
    );
    const engine = spawn(process.execPath, ['engine.mjs'], {
      cwd: folder,
      stdio: 'ignore',
      windowsHide: true,
    });
    await expect.poll(() => existsSync(pidFile), { timeout: 15_000 }).toBe(true);
    const started = Number(readFileSync(pidFile, 'utf8'));
    const alive = (): boolean => {
      try {
        process.kill(started, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true);

    try {
      // Ended by force: it ends nothing itself.
      engine.kill('SIGKILL');

      await expect.poll(alive, { timeout: 15_000, interval: 200 }).toBe(false);
    } finally {
      // Should the guard have failed, nothing of the test runs on.
      if (alive()) {
        process.kill(started);
      }
    }
  });
});
