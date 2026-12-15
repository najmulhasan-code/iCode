import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND, BackgroundCommands } from './backgroundCommands.js';
import { type CommandResult, type RunningCommand, startCommand } from './commandRunner.js';

const folder = mkdtempSync(join(tmpdir(), 'icode-background-'));
afterAll(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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

    await commands.stop(mine);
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
      return { ended, detach: () => true, stop: end };
    });
    const run = { command: 'x', cwd: folder, env: {}, maxOutputBytes: 64_000 };
    for (let one = 0; one < BACKGROUND.most; one += 1) {
      expect(commands.start({}, run)).toBeDefined();
    }

    expect(commands.start({}, run)).toBeUndefined();
    ends[0]?.();
    await Promise.resolve();
    expect(commands.start({}, run)).toBe(`command ${String(BACKGROUND.most + 1)}`);
  });
});
