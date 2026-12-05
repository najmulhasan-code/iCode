import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type CommandRun, runCommand } from './commandRunner.js';

// Real programs are run here: small scripts for Node, written to a folder
// of the test, so that the same commands work in every system's shell.

const folder = mkdtempSync(join(tmpdir(), 'icode-run-'));
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** Writes a script and returns the command that runs it. */
function script(name: string, code: string): string {
  writeFileSync(join(folder, name), code);
  return `"${process.execPath}" ${name}`;
}

function run(command: string, more: Partial<CommandRun> = {}) {
  return runCommand({
    command,
    cwd: folder,
    env: process.env,
    timeoutMs: 20_000,
    maxOutputBytes: 64_000,
    signal: new AbortController().signal,
    ...more,
  });
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a command', () => {
  it('runs in its folder, and what it wrote and how it exited are told', async () => {
    const command = script(
      'hello.js',
      "console.log('out ' + require('fs').existsSync('hello.js')); console.error('err');",
    );

    const result = await run(command);

    expect(result.ended).toBe('exited');
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('out true');
    expect(result.output).toContain('err');
    expect(result.truncated).toBe(false);
  });

  it('tells the code a failing command exited with', async () => {
    const result = await run(script('fail.js', "console.log('before'); process.exit(3);"));

    expect(result).toMatchObject({ ended: 'exited', exitCode: 3 });
    expect(result.output).toContain('before');
  });

  it('sees the environment it is given, and no other', async () => {
    const command = script(
      'env.js',
      'console.log(process.env.ICODE_TEST_SEEN, process.env.ICODE_TEST_HIDDEN);',
    );
    const env = { ...process.env, ICODE_TEST_SEEN: 'yes' };
    // Set for this process only after the copy: the command must not inherit it.
    process.env.ICODE_TEST_HIDDEN = 'secret';

    const result = await run(command, { env }).finally(() => {
      delete process.env.ICODE_TEST_HIDDEN;
    });

    expect(result.output).toContain('yes undefined');
  });

  it('cannot wait for typing: it reads the end of input at once', async () => {
    const command = script(
      'ask.js',
      "process.stdin.on('data', () => {}); process.stdin.on('end', () => console.log('no input'));",
    );

    const result = await run(command, { timeoutMs: 10_000 });

    expect(result.ended).toBe('exited');
    expect(result.output).toContain('no input');
  });

  it('is ended at the time limit, and says so', async () => {
    const command = script('hang.js', "console.log('started'); setInterval(() => {}, 1000);");
    const before = Date.now();

    const result = await run(command, { timeoutMs: 500 });

    expect(result.ended).toBe('timeout');
    expect(result.exitCode).toBeUndefined();
    expect(result.output).toContain('started');
    expect(Date.now() - before).toBeLessThan(10_000);
  });

  it('is ended by a stop, together with what it started', async () => {
    // The command starts a second program, which would write a file later.
    writeFileSync(
      join(folder, 'late.js'),
      "setTimeout(() => require('fs').writeFileSync('late.txt', 'x'), 2500);",
    );
    const command = script(
      'parent.js',
      "require('child_process').spawn(process.execPath, ['late.js'], { stdio: 'inherit' }); console.log('up'); setInterval(() => {}, 1000);",
    );
    const stopper = new AbortController();

    const running = run(command, { signal: stopper.signal });
    await wait(800);
    stopper.abort();
    const result = await running;
    await wait(3000);

    expect(result.ended).toBe('stopped');
    expect(existsSync(join(folder, 'late.txt'))).toBe(false);
  }, 20_000);

  it('does not start once it was stopped', async () => {
    const stopper = new AbortController();
    stopper.abort();

    const result = await run(script('never.js', "require('fs').writeFileSync('never.txt', 'x');"), {
      signal: stopper.signal,
    });

    expect(result).toEqual({ ended: 'stopped', output: '', truncated: false });
    expect(existsSync(join(folder, 'never.txt'))).toBe(false);
  });

  it('keeps the start and the end of a long output, and says that the middle was left out', async () => {
    const command = script(
      'long.js',
      "console.log('FIRST'); for (let i = 0; i < 4000; i += 1) console.log('line ' + i + ' ' + 'x'.repeat(40)); console.log('LAST');",
    );

    const result = await run(command, { maxOutputBytes: 4000 });

    expect(result.truncated).toBe(true);
    expect(result.output.startsWith('FIRST')).toBe(true);
    expect(result.output.trimEnd().endsWith('LAST')).toBe(true);
    expect(result.output).toContain('[... output left out here ...]');
    expect(Buffer.byteLength(result.output)).toBeLessThan(4200);
  });

  it('that cannot be started is told as a result, and nothing is thrown', async () => {
    const result = await run('anything', { cwd: join(folder, 'no-such-folder') });

    expect(result.ended).toBe('not-started');
    expect(result.output).toMatch(/could not be started/);
  });

  it('that the shell does not know exits with a failure', async () => {
    const result = await run('icode-no-such-program-xyz');

    expect(result.ended).toBe('exited');
    expect(result.exitCode).not.toBe(0);
  });
});
