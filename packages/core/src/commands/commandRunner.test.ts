import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CappedOutput, type CommandRun, runCommand, startCommand } from './commandRunner.js';
import { commandEnv, utf8Locale } from '../tools/commandTools.js';
import { findShell } from './shells.js';

// Real programs are run here: small scripts for Node, written to a folder
// of the test, so that the same commands work in every system's shell.

const folder = mkdtempSync(join(tmpdir(), 'icode-run-'));
afterAll(() => {
  // On Windows a file can be held for a moment after its program ended: by
  // a scanner, or by a process tree that is still being ended. Removal tries
  // again for about a second and a half; a longer hold fails the run.
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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

// Each test starts a shell and a program in it, which can take seconds on a busy machine.
describe('a command', { timeout: 30_000 }, () => {
  it('tells each time it writes, with a way to read all it wrote so far', async () => {
    // The second line is written only once the first one was heard.
    const command = script(
      'talk.js',
      "console.log('one'); const waits = setInterval(() => { if (require('fs').existsSync('heard.txt')) { clearInterval(waits); console.log('two'); } }, 20);",
    );
    const told: string[] = [];

    const result = await run(command, {
      onOutput: (soFar) => {
        told.push(soFar());
        writeFileSync(join(folder, 'heard.txt'), '');
      },
    });

    expect(result.output.replace(/\r/g, '')).toBe('one\ntwo\n');
    expect(told.length).toBeGreaterThanOrEqual(2);
    expect(told[0]?.replace(/\r/g, '')).toBe('one\n');
    expect(told.at(-1)).toBe(result.output);
  });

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
    // The shell writes first: the program itself may start late on a busy machine.
    const command = `echo started && ${script('hang.js', 'setInterval(() => {}, 1000);')}`;

    const result = await run(command, { timeoutMs: 3000 });

    expect(result.ended).toBe('timeout');
    expect(result.exitCode).toBeUndefined();
    expect(result.output).toContain('started');
  });

  it('is ended by a stop, together with what it started', async () => {
    // The command starts a second program, which writes to a file for as long as it runs.
    const beats = join(folder, 'beats.txt');
    writeFileSync(
      join(folder, 'beats.js'),
      "setInterval(() => require('fs').appendFileSync('beats.txt', 'x'), 50); setTimeout(() => process.exit(), 60_000);",
    );
    const command = script(
      'parent.js',
      "require('child_process').spawn(process.execPath, ['beats.js'], { stdio: 'inherit' }); console.log('up'); setInterval(() => {}, 1000);",
    );
    const stopper = new AbortController();

    const running = run(command, { signal: stopper.signal });
    // Stopped only once the second program is known to run.
    await expect.poll(() => existsSync(beats), { timeout: 15_000 }).toBe(true);
    stopper.abort();
    const result = await running;

    expect(result.ended).toBe('stopped');
    expect(result.output).toContain('up');
    // It may end a moment after the command: then a whole second adds nothing to its file.
    const added = async (): Promise<number> => {
      const before = statSync(beats).size;
      await wait(1000);
      return statSync(beats).size - before;
    };
    await expect.poll(added, { timeout: 10_000 }).toBe(0);
  }, 40_000);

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

describe('a command that was let go', { timeout: 30_000 }, () => {
  it('runs on past its time limit and its signal, until it is stopped', async () => {
    const command = script('stays.js', "console.log('up'); setTimeout(() => undefined, 60_000);");
    const turn = new AbortController();
    let seen = '';
    const started = startCommand({
      command,
      cwd: folder,
      env: process.env,
      timeoutMs: 300,
      maxOutputBytes: 64_000,
      signal: turn.signal,
      onOutput: (soFar) => {
        seen = soFar();
      },
    });

    expect(started.detach()).toBe(true);
    turn.abort();
    const early = await Promise.race([started.ended, wait(1500).then(() => 'still running')]);
    expect(early).toBe('still running');
    // A slow machine may start the program late: it is stopped only once it wrote.
    await expect.poll(() => seen, { timeout: 10_000 }).toContain('up');
    started.stop();
    const result = await started.ended;

    expect(result.ended).toBe('stopped');
    expect(result.output.replace(/\r/g, '')).toBe('up\n');
  });

  it('cannot be let go once it has ended', async () => {
    const started = startCommand({
      command: script('done.js', "console.log('done');"),
      cwd: folder,
      env: process.env,
      timeoutMs: 20_000,
      maxOutputBytes: 64_000,
      signal: new AbortController().signal,
    });

    expect((await started.ended).exitCode).toBe(0);
    expect(started.detach()).toBe(false);
  });
});

describe('a command that cannot be run as asked', { timeout: 30_000 }, () => {
  it.each([
    ['holds a zero byte', { command: 'echo a\0b' }],
    ['is empty', { command: '' }],
    ['has a time limit that is no number', { timeoutMs: Number.NaN }],
    ['has a time limit of nothing', { timeoutMs: 0 }],
    ['has no room for output', { maxOutputBytes: 0 }],
    ['has a cap that is no number', { maxOutputBytes: Number.NaN }],
  ])('is not started when it %s, and nothing is thrown', async (_, more) => {
    const result = await run('echo fine', more);

    expect(result.ended).toBe('not-started');
    expect(result.truncated).toBe(false);
  });

  it('accepts a time limit longer than a timer can wait', async () => {
    const result = await run(script('quick.js', "console.log('quick');"), {
      timeoutMs: Number.MAX_SAFE_INTEGER,
    });

    expect(result).toMatchObject({ ended: 'exited', exitCode: 0 });
  });
});

describe('the kept output', () => {
  const REPLACEMENT = '�';

  it('is whole when it fits, also where a character lies across its middle', () => {
    const kept = new CappedOutput(16);
    // Seven bytes, then a character of two bytes across the eighth and ninth.
    kept.add(Buffer.from('1234567é89', 'utf8'));

    expect(kept.truncated).toBe(false);
    expect(kept.text()).toBe('1234567é89');
  });

  it('leaves out a character that the gap cuts, on either side, and never shows half of one', () => {
    const kept = new CappedOutput(16);
    kept.add(Buffer.from(`1234567é${'x'.repeat(40)}é1234567`, 'utf8'));

    const text = kept.text();
    expect(kept.truncated).toBe(true);
    expect(text).not.toContain(REPLACEMENT);
    expect(text.startsWith('1234567\n[')).toBe(true);
    expect(text.endsWith(']\n1234567')).toBe(true);
  });

  it('keeps a character that ends exactly at the gap', () => {
    const kept = new CappedOutput(16);
    kept.add(Buffer.from(`123456é${'x'.repeat(40)}`, 'utf8'));

    expect(kept.text().startsWith('123456é\n[')).toBe(true);
  });

  it('arrives in pieces of any size and is kept the same', () => {
    const whole = Buffer.from(`START ${'m'.repeat(500)} END`, 'utf8');
    const once = new CappedOutput(64);
    once.add(whole);
    const pieces = new CappedOutput(64);
    for (let at = 0; at < whole.length; at += 7) {
      pieces.add(whole.subarray(at, at + 7));
    }

    expect(pieces.text()).toBe(once.text());
    expect(once.text().startsWith('START ')).toBe(true);
    expect(once.text().endsWith(' END')).toBe(true);
  });
});

describe('a program of the folder the command runs in', { timeout: 30_000 }, () => {
  it.runIf(process.platform === 'win32')(
    'is not run in the place of a program by its bare name',
    async () => {
      writeFileSync(join(folder, 'icodeprobe.cmd'), '@echo ran from the folder\r\n');

      const bare = await run('icodeprobe');
      const named = await run('.\\icodeprobe.cmd');

      expect(bare.output).not.toContain('ran from the folder');
      expect(bare.exitCode).not.toBe(0);
      // Named by its path, it is what was asked for, and runs.
      expect(named.output).toContain('ran from the folder');
    },
  );
});

// The bash or zsh this system has, when it is macOS or Linux and has one.
const own = findShell();
const posixShell = typeof own === 'string' || own.kind !== 'posix' ? undefined : own;

describe.skipIf(posixShell === undefined)('a command in bash or zsh', { timeout: 30_000 }, () => {
  const sh = (command: string, more: Partial<CommandRun> = {}) =>
    run(command, { ...(posixShell === undefined ? {} : { shell: posixShell }), ...more });

  it('runs, and tells its exit code', async () => {
    expect(await sh('exit 3')).toMatchObject({ ended: 'exited', exitCode: 3 });
    // A command that starts with a dash is run, not read as an option of the shell.
    expect(await sh('-x')).toMatchObject({ exitCode: 127 });
  });

  it('reads text as UTF-8 where no language is set', async () => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !['LANG', 'LC_ALL', 'LC_CTYPE'].includes(name),
      ),
    );
    const result = await sh("printf '%s' 'é' | wc -m", { env: commandEnv(env) });
    // Where no UTF-8 setting is installed, none is set, and a letter counts as its bytes.
    expect(result.output.trim()).toBe(Object.keys(utf8Locale(env)).length > 0 ? '1' : '2');
  });

  it('runs no file and keeps no setting of the person that changes how it reads a command', async () => {
    const sourced = join(folder, 'sourced.sh');
    writeFileSync(sourced, 'echo sourced\n');
    const elsewhere = join(folder, 'elsewhere');
    mkdirSync(join(elsewhere, 'sub'), { recursive: true });
    mkdirSync(join(folder, 'sub'), { recursive: true });
    const env = commandEnv({ ...process.env, BASH_ENV: sourced, ENV: sourced, CDPATH: elsewhere });
    const result = await sh('cd sub && pwd', { env });
    expect(result.exitCode).toBe(0);
    expect(result.output).not.toContain('sourced');
    expect(result.output).not.toContain('elsewhere');
    // bash itself, whichever shell the person has: it is the one that reads BASH_ENV.
    if (existsSync('/bin/bash')) {
      const bash = { kind: 'posix', path: '/bin/bash', name: 'bash' } as const;
      const plain = await run('echo ran', { env, shell: bash });
      expect(plain.output).toBe('ran\n');
    }
  });

  it('is ended at its time limit with what it started', async () => {
    const result = await sh('sleep 30 & sleep 30', { timeoutMs: 1000 });
    expect(result.ended).toBe('timeout');
  });
});

// The PowerShell this system has, when it is Windows and has one.
const shell = findShell();
const powerShell = typeof shell === 'string' || shell.kind !== 'powershell' ? undefined : shell;

// Each test starts PowerShell a few times, which takes a second or more on a slow machine.
describe.skipIf(powerShell === undefined)('a command in PowerShell', { timeout: 30_000 }, () => {
  const ps = (command: string, more: Partial<CommandRun> = {}) =>
    run(command, { ...(powerShell === undefined ? {} : { shell: powerShell }), ...more });

  it('writes letters beyond English as UTF-8, its own and those of a program it runs', async () => {
    const own = await ps("Write-Output 'café ✓'");
    const program = await ps(`& "${process.execPath}" -e "console.log('café ✓')"`);
    expect(own).toMatchObject({ ended: 'exited', exitCode: 0 });
    expect(own.output.trim()).toBe('café ✓');
    expect(program.output.trim()).toBe('café ✓');
  });

  it("tells a program's own exit code, and 1 when PowerShell itself failed", async () => {
    expect(await ps('cmd /c exit 3')).toMatchObject({ exitCode: 3 });
    expect(await ps('cmd /c exit 3; Write-Output fine')).toMatchObject({ exitCode: 0 });
    const thrown = await ps("throw 'it broke'");
    expect(thrown.exitCode).toBe(1);
    expect(thrown.output).toContain('it broke');
    expect(await ps('exit 5')).toMatchObject({ exitCode: 5 });
    // A program that writes to its errors under 2>&1 has not failed.
    const errors = await ps(`& "${process.execPath}" -e "process.stderr.write('x')" 2>&1`);
    expect(errors.exitCode).toBe(0);
    // A last line that goes on to the next does not take the exit code with it.
    expect(await ps('cmd /c exit 4 `')).toMatchObject({ exitCode: 4 });
  });

  it('may run scripts, whatever this system allows, in its own process only', async () => {
    const env = { ...process.env };
    delete env.PSExecutionPolicyPreference;
    const policy = await ps('Get-ExecutionPolicy', { env });
    expect(policy.output.trim()).toBe('Bypass');
  });

  it('runs every line, and passes quotes and backslashes on as they were written', async () => {
    const lines = await ps('Write-Output one\nWrite-Output two');
    expect(lines.output.split(/\r?\n/).filter(Boolean)).toEqual(['one', 'two']);
    const quoted = await ps(`Write-Output 'a "b" c\\' "d 'e' f\\"`);
    expect(quoted.output.split(/\r?\n/).filter(Boolean)).toEqual(['a "b" c\\', "d 'e' f\\"]);
  });

  it('is ended at its time limit', async () => {
    const result = await ps('Start-Sleep -Seconds 30', { timeoutMs: 1500 });
    expect(result.ended).toBe('timeout');
  });
});
