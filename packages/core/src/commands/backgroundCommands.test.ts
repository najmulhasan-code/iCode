import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND, BackgroundCommands } from './backgroundCommands.js';
import { type CommandResult, type RunningCommand, startCommand } from './commandRunner.js';

const folder = mkdtempSync(join(tmpdir(), 'icode-background-'));
afterAll(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

writeFileSync(join(folder, 'stays.js'), 'setTimeout(() => undefined, 60_000);');
const STAYS = `"${process.execPath}" stays.js`;

describe('commands that keep running', () => {
  it('run on until their conversation ends, and all end with the engine', async () => {
    const started: RunningCommand[] = [];
    const commands = new BackgroundCommands((run) => {
      const one = startCommand(run);
      started.push(one);
      return one;
    });
    const [mine, theirs] = [{}, {}];
    const run = { command: STAYS, cwd: folder, env: process.env, maxOutputBytes: 64_000 };

    expect(commands.start(mine, run)).toBe('command 1');
    expect(commands.start(mine, run)).toBe('command 2');
    expect(commands.start(theirs, run)).toBe('command 3');
    const ended: (CommandResult | 'running')[] = started.map(() => 'running');
    for (const [at, one] of started.entries()) {
      void one.ended.then((result) => {
        ended[at] = result;
      });
    }

    expect([...commands.runningOf(mine)]).toEqual(['command 1', 'command 2']);
    // Whether any still ran is told, so that the person can be.
    expect(await commands.stop(mine)).toBe(true);
    expect(await commands.stop(mine)).toBe(false);
    expect([...commands.runningOf(mine)]).toEqual([]);
    expect(ended.map((one) => (one === 'running' ? one : one.ended))).toEqual([
      'stopped',
      'stopped',
      'running',
    ]);
    expect(commands.running).toBe(1);

    await commands.stop();
    expect(ended[2]).toMatchObject({ ended: 'stopped' });
    expect(commands.running).toBe(0);
  }, 30_000);

  it('are no more at once than may be, and one that ended makes room', async () => {
    const ends: (() => void)[] = [];
    const commands = new BackgroundCommands(() => {
      let end = (): void => undefined;
      const ended = new Promise<CommandResult>((resolve) => {
        end = () => {
          resolve({ ended: 'exited', exitCode: 0, output: '', truncated: false });
        };
      });
      ends.push(end);
      return { ended, detach: () => true, stop: end, pid: undefined };
    });
    const run = { command: 'x', cwd: folder, env: {}, maxOutputBytes: 64_000 };
    for (let one = 0; one < BACKGROUND.most; one += 1) {
      expect(commands.start({}, run)).toMatch(/^command /);
    }

    expect(commands.start({}, run)).toBe('full');
    ends[0]?.();
    await Promise.resolve();
    expect(commands.start({}, run)).toBe(`command ${String(BACKGROUND.most + 1)}`);
  });

  it('start no more once all were ended, as at the end of the engine', async () => {
    const commands = new BackgroundCommands();

    await commands.stop();

    expect(
      commands.start({}, { command: STAYS, cwd: folder, env: process.env, maxOutputBytes: 64_000 }),
    ).toBe('closed');
  });

  it('give what they wrote and how they ended, to their own conversation only', async () => {
    writeFileSync(
      join(folder, 'talks.js'),
      "console.log('first'); setTimeout(() => { console.log('second'); process.exit(3); }, 1000);",
    );
    const commands = new BackgroundCommands();
    const mine = {};
    const name = commands.start(mine, {
      command: `"${process.execPath}" talks.js`,
      cwd: folder,
      env: process.env,
      maxOutputBytes: 64_000,
    });

    expect(await commands.read({}, name)).toBeUndefined();
    const read = await commands.read(mine, name, 20_000);

    expect(read?.result).toMatchObject({ ended: 'exited', exitCode: 3 });
    expect(read?.text.replace(/\r/g, '')).toBe('first\nsecond\n');
    // Read once it ended, it is let go of.
    expect(await commands.read(mine, name)).toBeUndefined();
  }, 30_000);

  it('keep the newest of what was not read, say how much was left out, and never cut a character', async () => {
    let write: (chunk: Buffer) => void = () => undefined;
    const commands = new BackgroundCommands((run) => {
      write = (chunk) => run.onBytes?.(chunk);
      return {
        ended: new Promise<CommandResult>(() => undefined),
        detach: () => true,
        stop: () => undefined,
        pid: undefined,
      };
    });
    const mine = {};
    const name = commands.start(mine, { command: 'x', cwd: folder, env: {}, maxOutputBytes: 1 });

    write(Buffer.from('é'.repeat(BACKGROUND.unreadBytes) + 'end'));
    const long = await commands.read(mine, name);
    write(Buffer.from([0xc3]));
    const half = await commands.read(mine, name);
    write(Buffer.from([0xa9]));
    const whole = await commands.read(mine, name);

    expect(long?.text.endsWith('end')).toBe(true);
    expect(long?.text.startsWith('é')).toBe(true);
    expect(Buffer.byteLength(long?.text ?? '') + (long?.skipped ?? 0)).toBe(
      2 * BACKGROUND.unreadBytes + 3,
    );
    expect(half).toEqual({ text: '', skipped: 0 });
    expect(whole).toEqual({ text: 'é', skipped: 0 });
  });

  it('keep what is new for the next read when a read was stopped, and tell a stop that the conversation ended meanwhile', async () => {
    let write: (chunk: Buffer) => void = () => undefined;
    let end = (): void => undefined;
    const commands = new BackgroundCommands((run) => {
      write = (chunk) => run.onBytes?.(chunk);
      const ended = new Promise<CommandResult>((resolve) => {
        end = () => {
          setTimeout(() => {
            resolve({ ended: 'stopped', output: '', truncated: false });
          }, 50);
        };
      });
      return {
        ended,
        detach: () => true,
        pid: undefined,
        stop: () => {
          end();
        },
      };
    });
    const mine = {};
    const name = commands.start(mine, { command: 'x', cwd: folder, env: {}, maxOutputBytes: 1 });
    write(Buffer.from('kept'));
    const turn = new AbortController();

    const waiting = commands.read(mine, name, 10_000, turn.signal);
    turn.abort();
    expect(await waiting).toEqual({ text: '', skipped: 0 });
    const stopping = commands.stopOne(mine, name);
    await commands.stop(mine);

    expect(await stopping).toMatchObject({ result: { ended: 'stopped' }, text: 'kept' });
  });

  it('each have a guard, started with the number of their process and ended once they ended', async () => {
    const guards: string[] = [];
    let end = (): void => undefined;
    const commands = new BackgroundCommands(
      () => {
        const ended = new Promise<CommandResult>((resolve) => {
          end = () => {
            resolve({ ended: 'exited', exitCode: 0, output: '', truncated: false });
          };
        });
        return { ended, detach: () => true, stop: () => undefined, pid: 4242 };
      },
      (pid) => {
        guards.push(`guard of ${String(pid)}`);
        return {
          kill: () => {
            guards.push('guard ended');
            return true;
          },
        };
      },
    );

    commands.start({}, { command: 'x', cwd: folder, env: {}, maxOutputBytes: 1 });
    expect(guards).toEqual(['guard of 4242']);
    end();
    await Promise.resolve();
    await Promise.resolve();

    expect(guards).toEqual(['guard of 4242', 'guard ended']);
  });
});
