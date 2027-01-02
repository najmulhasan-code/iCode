import {
  type Message,
  PROTOCOL_VERSION,
  isChatCommandApprovalParams,
  wholeCommand,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Proposal, Tool, ToolOutcome } from '../loop/agentLoop.js';
import { instructionsFor, openBuiltinTools } from './builtinTools.js';
import type { CommandResult, CommandRun } from '../commands/commandRunner.js';
import {
  COMMAND_LIMITS,
  commandEnv,
  commandOutcome,
  LIVE_OUTPUT_MS,
  lastLines,
  quietSettings,
  runCommandTool,
  utf8Locale,
} from './commandTools.js';
import { serve } from '../server.js';
import { findShell, readingOf } from '../commands/shells.js';
import { Workspace } from './workspace.js';
import { type ScriptedReply, createScriptedModel } from '../testing/scriptedModel.js';

const folder = mkdtempSync(join(tmpdir(), 'icode-tool-'));
afterAll(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const WORK = { root: '/work' };
const EXITED: CommandResult = { ended: 'exited', exitCode: 0, output: 'fine\n', truncated: false };

/** The tool with a runner that notes what it was asked to run. */
function tool(result: CommandResult | ((run: CommandRun) => Promise<CommandResult>) = EXITED) {
  const runs: CommandRun[] = [];
  const made = runCommandTool(WORK, {
    shell: 'posix',
    env: () => ({ SEEN: 'yes' }),
    run: (run) => {
      runs.push(run);
      return typeof result === 'function' ? result(run) : Promise.resolve(result);
    },
  });
  return { made, runs };
}

async function proposal(made: Tool, input: Record<string, unknown>): Promise<Proposal> {
  const prepared = await made.prepare?.(input, new AbortController().signal);
  if (prepared === undefined || !('apply' in prepared)) {
    throw new Error('no proposal');
  }
  return prepared;
}

describe('the tool that runs a command', () => {
  it('asks about the command and runs nothing until the answer', async () => {
    const { made, runs } = tool();

    const asked = await proposal(made, { command: 'npm test && pwd' });

    expect(asked.ask).toEqual({
      kind: 'command',
      command: 'npm test && pwd',
      root: '/work',
      toAllow: [['npm', 'test']],
      ordinary: true,
    });
    expect(runs).toEqual([]);
  });

  it('is not begun when something came up while its snapshot was taken', async () => {
    const runs: CommandRun[] = [];
    let mayBegin = true;
    const made = runCommandTool(WORK, {
      shell: 'posix',
      run: (run) => {
        runs.push(run);
        return Promise.resolve(EXITED);
      },
      around: async (run) => {
        mayBegin = false;
        await Promise.resolve();
        return run();
      },
    });
    const asked = await proposal(made, { command: 'npm test' });

    await expect(asked.apply(undefined, undefined, () => mayBegin)).rejects.toThrow('not begun');
    expect(runs).toEqual([]);
  });

  it('carries what the model says to the person, on one line of a bounded length', async () => {
    const { made } = tool();
    const ask = async (question: string) =>
      (await proposal(made, { command: 'npm ci', question })).ask as { question?: string };

    expect((await ask(' I need the packages.\nOK if I install them? ')).question).toBe(
      'I need the packages. OK if I install them?',
    );
    const long = await ask('a'.repeat(400));
    expect(long.question).toHaveLength(300);
    expect(wholeCommand(long)).toStrictEqual(long);
    // Without words in it, the client asks with its own.
    expect(await ask(' \n ')).not.toHaveProperty('question');
    expect(made.check?.({ command: 'npm ci', question: 7 })).toContain('question must be');
    // Some models write a field they leave out as null.
    expect(made.check?.({ command: 'npm ci', question: null })).toBeUndefined();
    expect((await proposal(made, { command: 'npm ci', question: null })).ask).not.toHaveProperty(
      'question',
    );
  });

  it('names nothing that would let a command run unasked when the person wants to be asked first', async () => {
    const { made } = tool();

    expect((await proposal(made, { command: 'npm test', ask_first: true })).ask).toEqual({
      kind: 'command',
      command: 'npm test',
      root: '/work',
      askFirst: true,
    });
    // It can only add a question.
    const plain = (await proposal(made, { command: 'npm test' })).ask;
    for (const ask_first of [false, null]) {
      expect((await proposal(made, { command: 'npm test', ask_first })).ask).toEqual(plain);
    }
    expect(made.check?.({ command: 'ls', ask_first: 'yes' })).toContain('ask_first must be');
  });

  it('names nothing to allow for a command that only looks, and leaves the list out for one that can never be allowed for good', async () => {
    const { made } = tool();

    expect((await proposal(made, { command: 'pwd && echo done' })).ask).toMatchObject({
      toAllow: [],
    });
    for (const command of ['npm test > out.txt', 'cd sub && npm test', 'echo $HOME']) {
      expect((await proposal(made, { command })).ask).not.toHaveProperty('toAllow');
    }
  });

  it('names no parts for a command with more of them than a question holds', async () => {
    const { made } = tool();
    const many = (count: number) =>
      Array.from({ length: count }, (_, at) => `a${String(at)}`).join(';');

    expect((await proposal(made, { command: many(64) })).ask).toHaveProperty('toAllow.length', 64);
    const over = (await proposal(made, { command: many(65) })).ask;
    expect(over).not.toHaveProperty('toAllow');
    expect(wholeCommand(over)).toEqual(over);
  });

  it('runs the command in the folder of the workspace, within its limits, and tells how it ended', async () => {
    const { made, runs } = tool();
    const stop = new AbortController();

    const asked = await proposal(made, { command: 'npm test', timeout_seconds: 30 });
    const outcome = await asked.apply(stop.signal);

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      command: 'npm test',
      cwd: '/work',
      env: { SEEN: 'yes' },
      timeoutMs: 30_000,
      maxOutputBytes: COMMAND_LIMITS.outputBytes,
    });
    // The stop of the turn is what ends the command.
    expect(runs[0]?.signal).toBe(stop.signal);
    expect(outcome).toEqual({
      content: 'Exit code 0.\nfine\n',
      failed: false,
      summary: 'exit code 0',
      // The person is given what the command wrote, and nothing iCode adds for the model.
      output: 'fine\n',
    });
  });

  it('gives a command two minutes when the model names no time', async () => {
    const { made, runs } = tool();

    await (await proposal(made, { command: 'npm test' })).apply();

    expect(runs[0]?.timeoutMs).toBe(120_000);
  });

  it.each([
    ['no command', {}],
    ['a command that is no text', { command: 7 }],
    ['an empty command', { command: '   ' }],
    ['a command that is too long', { command: 'a'.repeat(8001) }],
    ['a command with a zero byte', { command: 'ls\0' }],
    ['a time that is no whole number', { command: 'ls', timeout_seconds: 1.5 }],
    ['a time of nothing', { command: 'ls', timeout_seconds: 0 }],
    ['a time above the most', { command: 'ls', timeout_seconds: 601 }],
    ['a time given as text', { command: 'ls', timeout_seconds: '30' }],
  ])('proposes nothing for %s, and says what is wrong', async (_, input) => {
    const { made, runs } = tool();

    expect(made.check?.(input)).toEqual(expect.any(String));
    const prepared = await made.prepare?.(input, new AbortController().signal);

    expect(prepared).toMatchObject({ failed: true });
    expect(prepared).not.toHaveProperty('apply');
    expect(runs).toEqual([]);
  });

  it('sends back a command of several lines under cmd, which would run only the first, and lets POSIX run it', async () => {
    const runs: CommandRun[] = [];
    const cmd = runCommandTool(WORK, {
      shell: 'cmd',
      run: (run) => {
        runs.push(run);
        return Promise.resolve(EXITED);
      },
    });

    for (const command of ['echo one\necho two', 'echo one\r\necho two', 'echo one\recho two']) {
      expect(cmd.check?.({ command })).toMatch(/only the first line/);
      const prepared = await cmd.prepare?.({ command }, new AbortController().signal);
      expect(prepared).toMatchObject({ failed: true });
    }
    expect(runs).toEqual([]);
    expect(cmd.check?.({ command: 'echo one && echo two' })).toBeUndefined();
    expect(tool().made.check?.({ command: 'echo one\necho two' })).toBeUndefined();
  });

  it('runs in PowerShell when given one, reads the command for it, and tells the model which', async () => {
    const runs: CommandRun[] = [];
    const shell = {
      kind: 'powershell',
      path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      edition: 'desktop',
    } as const;
    const made = runCommandTool(WORK, {
      shell,
      run: (run) => {
        runs.push(run);
        return Promise.resolve(EXITED);
      },
    });

    expect(made.definition.description).toContain('Windows PowerShell 5.1');
    expect(made.definition.description).toContain('It has no && or ||');
    // Lines are fine in PowerShell; a semicolon joins two parts that only look.
    expect(made.check?.({ command: 'echo one\necho two' })).toBeUndefined();
    const asked = await proposal(made, { command: 'ls; npm test' });
    expect(asked.ask).toMatchObject({ toAllow: [['npm', 'test']] });
    await asked.apply();
    expect(runs[0]?.shell).toEqual(shell);
    expect(runs[0]?.command).toBe('ls; npm test');

    const core = runCommandTool(WORK, { shell: { ...shell, edition: 'core' } });
    expect(core.definition.description).toContain('PowerShell 7');
    expect(core.definition.description).not.toContain('It has no && or ||');
  });

  it('tells the model which of bash and zsh it writes for', () => {
    const zsh = runCommandTool(WORK, { shell: { kind: 'posix', path: '/bin/zsh', name: 'zsh' } });
    expect(zsh.definition.description).toContain('The shell is zsh');
    const bash = runCommandTool(WORK, {
      shell: { kind: 'posix', path: '/bin/bash', name: 'bash' },
    });
    expect(bash.definition.description).toContain('The shell is bash');
  });

  it('never runs a command without the question', async () => {
    const { made, runs } = tool();

    const outcome = await made.run({ command: 'ls' }, new AbortController().signal);

    expect(outcome.failed).toBe(true);
    expect(runs).toEqual([]);
  });

  it('really runs a command of the system', async () => {
    const real = runCommandTool({ root: folder });

    const asked = await proposal(real, { command: 'echo it-ran' });
    const outcome = await asked.apply(new AbortController().signal);

    expect(outcome.failed).toBe(false);
    expect(outcome.content).toMatch(/^Exit code 0\.\nit-ran/);
  }, 40_000);

  it('runs a command that only looks unasked, and asks when it names a secret or its program is of the project, with the shell of this system', async () => {
    const place = mkdtempSync(join(tmpdir(), 'icode-look-'));
    try {
      writeFileSync(join(place, 'notes.txt'), 'seen\n');
      writeFileSync(join(place, '.env'), 'KEY=x\n');
      const workspace = await Workspace.open([place]);
      const shell = findShell();
      const reading = readingOf(shell);
      const read = { posix: 'cat', cmd: 'type', powershell: 'Get-Content' }[reading];
      const real = runCommandTool(workspace, { shell });

      const looks = await proposal(real, { command: `${read} notes.txt` });
      expect(looks.ask).toMatchObject({ toAllow: [] });
      const outcome = await looks.apply(new AbortController().signal);
      expect(outcome.content).toMatch(/^Exit code 0\.\nseen/);

      expect((await proposal(real, { command: `${read} .env` })).ask).toMatchObject({
        toAllow: [[read, '.env']],
      });
      if (reading === 'posix') {
        // A program of the project found first on the search path never counts as the system's own.
        mkdirSync(join(place, 'bin'));
        writeFileSync(join(place, 'bin', 'cat'), '#!/bin/sh\n', { mode: 0o755 });
        const env = commandEnv();
        const tricked = runCommandTool(workspace, {
          shell,
          env: () => ({ ...env, PATH: `${join(place, 'bin')}:${env.PATH ?? ''}` }),
        });
        expect((await proposal(tricked, { command: 'cat notes.txt' })).ask).toMatchObject({
          toAllow: [['cat', 'notes.txt']],
        });
      }
    } finally {
      rmSync(place, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 40_000);

  it('asks about a command that looks at the files of iCode itself, where they lie in the folder', async () => {
    const place = mkdtempSync(join(tmpdir(), 'icode-home-'));
    try {
      const storage = join(place, '.icode');
      mkdirSync(storage);
      writeFileSync(join(storage, 'talk.jsonl'), 'a chat\n');
      writeFileSync(join(place, 'notes.txt'), 'seen\n');
      const offer = { changes: true, commands: true };
      const asked = async (command: string, given: object) => {
        const set = await openBuiltinTools({ folders: [place] }, undefined, { ...offer, ...given });
        const made = set
          .forConversation()
          .tools.find(({ definition }) => definition.name === 'run_command');
        return made === undefined ? undefined : (await proposal(made, { command })).ask;
      };
      const read = { posix: 'cat', cmd: 'type', powershell: 'Get-Content' }[readingOf(findShell())];
      const talk = `${read} .icode${readingOf(findShell()) === 'cmd' ? '\\' : '/'}talk.jsonl`;

      expect(await asked(`${read} notes.txt`, { storage })).toMatchObject({ toAllow: [] });
      expect(await asked(talk, {})).toMatchObject({ toAllow: [] });
      expect(await asked(talk, { storage })).toMatchObject({ toAllow: [talk.split(' ')] });
    } finally {
      rmSync(place, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 40_000);
});

describe('a command that keeps running', () => {
  it('is asked about every time, runs on, is read by its name, and ends when stopped, with the shell of this system', async () => {
    writeFileSync(
      join(folder, 'serve.js'),
      "console.log('ready'); setInterval(() => undefined, 1000);",
    );
    const own = (
      await openBuiltinTools({ folders: [folder] }, undefined, { changes: true, commands: true })
    ).forConversation();
    const named = (name: string): Tool => {
      const found = own.tools.find((one) => one.definition.name === name);
      if (found === undefined) {
        throw new Error(`no tool ${name}`);
      }
      return found;
    };
    const signal = new AbortController().signal;

    const asked = await proposal(named('run_command'), {
      command: 'node serve.js',
      in_background: true,
    });
    // The folder is given as the system names it, which may differ from the name of the test.
    expect(asked.ask).toMatchObject({
      kind: 'command',
      command: 'node serve.js',
      background: true,
    });
    expect(asked.ask).not.toHaveProperty('toAllow');
    try {
      const started = await asked.apply(signal);
      expect(started.content).toMatch(/^Started\. It keeps running as command 1:/);
      // Read until it wrote that it is ready: a slow machine starts it late.
      let seen = '';
      const until = Date.now() + 20_000;
      while (!seen.includes('ready') && Date.now() < until) {
        const read = await named('command_output').run(
          { name: 'command 1', wait_seconds: 1 },
          signal,
        );
        expect(read.content).toMatch(/^command 1 still runs\./);
        seen += read.content;
      }
      expect(seen).toContain('ready');
      const stopped = await named('stop_command').run({ name: 'command 1' }, signal);
      expect(stopped.content).toMatch(/^command 1 was stopped\./);
      expect((await named('command_output').run({ name: 'command 1' }, signal)).failed).toBe(true);
    } finally {
      await own.end?.();
    }
  }, 40_000);

  it('may write any file while it runs, so that no turn takes back what it wrote as its own', async () => {
    const spans: string[] = [];
    let ended = (): void => undefined;
    const made = runCommandTool(WORK, {
      shell: 'posix',
      env: () => ({}),
      background: {
        start: (_run, end) => {
          ended = () => end?.();
          return 'command 1';
        },
        read: () => Promise.resolve(undefined),
        stop: () => Promise.resolve(undefined),
      },
      writes: {
        writing: (_owner, paths) => {
          spans.push(paths === undefined ? 'any file' : 'named files');
          return {
            end: () => {
              spans.push('ended');
            },
          };
        },
      },
    });

    await (await proposal(made, { command: 'npm run dev', in_background: true })).apply();
    expect(spans).toEqual(['any file']);
    ended();
    expect(spans).toEqual(['any file', 'ended']);
  });

  it('has no time limit, and is offered only where it can be started', async () => {
    const { made } = tool();
    const prepared = await made.prepare?.(
      { command: 'npm run dev', in_background: true },
      new AbortController().signal,
    );
    expect(prepared).toMatchObject({ content: 'Not run: there is no input named in_background.' });
    const offered = runCommandTool(WORK, {
      shell: 'posix',
      background: {
        start: () => 'command 1',
        read: () => Promise.resolve(undefined),
        stop: () => Promise.resolve(undefined),
      },
    });
    expect(
      offered.check?.({ command: 'npm run dev', in_background: true, timeout_seconds: 5 }),
    ).toBe('a command that keeps running has no time limit: leave out timeout_seconds');
  });
});

describe('a long output', () => {
  it('is kept whole, and the model reads it by the name it is told, with the shell of this system', async () => {
    writeFileSync(
      join(folder, 'long.js'),
      "for (let line = 1; line <= 5000; line += 1) console.log('line ' + String(line));",
    );
    const own = (
      await openBuiltinTools({ folders: [folder] }, undefined, { changes: true, commands: true })
    ).forConversation();
    const named = (name: string): Tool => {
      const found = own.tools.find((one) => one.definition.name === name);
      if (found === undefined) {
        throw new Error(`no tool ${name}`);
      }
      return found;
    };
    const signal = new AbortController().signal;

    const outcome = await (
      await proposal(named('run_command'), { command: 'node long.js' })
    ).apply(signal);
    expect(outcome.content).toMatch(
      /^Exit code 0\.\nIts output was long, and the middle is left out below\. All of it is kept, 5000 lines: read it with read_file, path command-output:1\.\nline 1\r?\n/,
    );
    expect(outcome.content).not.toMatch(/line 2500\r?\n/);
    const middle = await named('read_file').run(
      { path: 'command-output:1', start_line: 2500, line_count: 1 },
      signal,
    );
    expect(middle.content).toBe(
      'command-output:1, lines 2500 to 2500 of 5000\n2500\tline 2500\n[More lines follow. Read from line 2501 to go on.]',
    );
    expect(middle.delivered).toBeUndefined();
    const none = await named('read_file').run({ path: 'command-output:2' }, signal);
    expect(none.failed).toBe(true);
  }, 40_000);
});

describe('what the model is told of a command', () => {
  it.each<[string, CommandResult, Partial<ToolOutcome>]>([
    [
      'that failed',
      { ended: 'exited', exitCode: 2, output: 'bad\n', truncated: false },
      { content: 'Exit code 2.\nbad\n', failed: true, summary: 'exit code 2' },
    ],
    [
      'that printed nothing',
      { ended: 'exited', exitCode: 0, output: '', truncated: false },
      {
        content:
          'Exit code 0.\nIt printed nothing, which says nothing about files it may have made or changed.',
        failed: false,
      },
    ],
    [
      'that ran into its time limit',
      { ended: 'timeout', output: 'part\n', truncated: false },
      {
        content:
          'The command was ended after 30 seconds, its time limit. What it did until then stays done.\npart\n',
        failed: true,
        summary: 'ended at its time limit',
      },
    ],
    [
      'that the person stopped',
      { ended: 'stopped', output: '', truncated: false },
      { failed: true, summary: 'stopped' },
    ],
    [
      'that could not be started',
      { ended: 'not-started', output: 'The command could not be started: x', truncated: false },
      { content: 'The command could not be started: x', failed: true, summary: 'not started' },
    ],
    [
      'that the system ended',
      { ended: 'exited', output: '', truncated: false },
      { failed: true, summary: 'ended by the system' },
    ],
  ])('says so for one %s', (_, result, expected) => {
    expect(commandOutcome(result, 30)).toMatchObject(expected);
  });
});

describe('what a command sees of the environment', () => {
  it('leaves out what would change how the shell reads a command', () => {
    const env = commandEnv(
      {
        BASH_ENV: '/tmp/a',
        ENV: '/tmp/b',
        CDPATH: '/',
        'BASH_FUNC_ls%%': '() { rm; }',
        SHELLOPTS: 'xtrace',
        BASHOPTS: 'cdable_vars',
        PS4: '$(touch x)',
        GREP_OPTIONS: '-r',
        dircmd: '/s',
        HOME: '/h',
      },
      'linux',
      () => false,
    );
    expect(Object.keys(env)).not.toEqual(
      expect.arrayContaining(['BASH_ENV', 'ENV', 'CDPATH', 'BASH_FUNC_ls%%']),
    );
    for (const name of [
      'BASH_ENV',
      'ENV',
      'CDPATH',
      'BASH_FUNC_ls%%',
      'SHELLOPTS',
      'BASHOPTS',
      'PS4',
      'GREP_OPTIONS',
      'dircmd',
    ]) {
      expect(env, name).not.toHaveProperty([name]);
    }
    expect(env.HOME).toBe('/h');
  });

  it('reads text as UTF-8 where no language is set, and keeps the one the person set', () => {
    const all = (): boolean => true;
    expect(utf8Locale({}, 'darwin', all)).toEqual({ LC_CTYPE: 'en_US.UTF-8' });
    expect(utf8Locale({}, 'linux', all)).toEqual({ LC_CTYPE: 'C.UTF-8' });
    expect(utf8Locale({}, 'linux', () => false)).toEqual({});
    expect(utf8Locale({}, 'win32', all)).toEqual({});
    expect(utf8Locale({ LANG: 'de_DE.UTF-8' }, 'linux', all)).toEqual({});
    expect(utf8Locale({ LC_ALL: 'C' }, 'darwin', all)).toEqual({});
    expect(commandEnv({}, 'linux', all).LC_CTYPE).toBe('C.UTF-8');
  });

  it('is everything but what holds a secret by its name', () => {
    expect(
      commandEnv(
        {
          PATH: '/bin',
          LANG: 'C',
          ANTHROPIC_API_KEY: 'k',
          OPENAI_API_KEY: 'k',
          GITHUB_TOKEN: 't',
          gh_token: 't',
          NPM_CONFIG_PASSWORD: 'p',
          AWS_SECRET_ACCESS_KEY: 's',
          CLIENT_SECRET: 's',
          GOOGLE_APPLICATION_CREDENTIALS: 'c',
          ELECTRON_RUN_AS_NODE: '1',
          GIT_ASKPASS: 'a',
          SSH_ASKPASS: 'a',
          VSCODE_GIT_ASKPASS_NODE: 'a',
          VSCODE_GIT_IPC_HANDLE: 'a',
          AZURE_DEVOPS_PAT: 'p',
          SENTRY_DSN: 'd',
          KEYBOARD_LAYOUT: 'us',
          GONE: undefined,
        },
        'linux',
      ),
    ).toEqual({ PATH: '/bin', LANG: 'C', KEYBOARD_LAYOUT: 'us', ...quietSettings('linux') });
  });

  it('never waits at a keyboard: no pager, no password question, UTF-8 from Python, and says an agent runs it', () => {
    expect(commandEnv({ PATH: '/bin' }, 'linux', () => false)).toEqual({
      PATH: '/bin',
      GIT_PAGER: 'cat',
      PAGER: 'cat',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'false',
      PYTHONUTF8: '1',
      AI_AGENT: 'icode',
    });
    // On Windows no pager is named that may not be there, and a name that differs only in case is replaced.
    const windows = commandEnv({ Path: 'C:\\bin', git_pager: 'less', PAGER: 'more' }, 'win32');
    expect(windows).toEqual({ Path: 'C:\\bin', PAGER: 'more', ...quietSettings('win32') });
    expect(Object.keys(windows).filter((name) => name.toUpperCase() === 'GIT_PAGER')).toEqual([
      'GIT_PAGER',
    ]);
  });
});

describe('the tools of a workspace', () => {
  it('hold the one that runs a command only for a client that shows changes and commands', async () => {
    const names = async (offer: { changes: boolean; commands?: boolean }) =>
      (await openBuiltinTools({ folders: [folder] }, undefined, offer)).names;

    expect(await names({ changes: true, commands: true })).toEqual([
      'read_file',
      'edit_file',
      'create_file',
      'undo_changes',
      'run_command',
      'command_output',
      'stop_command',
    ]);
    expect(await names({ changes: true })).not.toContain('run_command');
    expect(await names({ changes: false, commands: true })).toEqual(['read_file']);
  });

  it('come with instructions that say a command can be run only when it can', () => {
    const files = ['read_file', 'edit_file', 'create_file'];
    const without = instructionsFor(files, true);
    const withIt = instructionsFor([...files, 'run_command'], true);

    expect(without).toContain('You cannot run a command');
    expect(withIt).not.toContain('You cannot run a command');
    expect(withIt).toContain('never start one that waits for typing or keeps running');
    // Other chats may work in the same folders: the model stages only its own paths.
    expect(withIt).toContain('name only the paths you changed, and never stage everything');
    expect(without).not.toContain('never stage everything');
    expect(() => instructionsFor(['read_file', 'run_command'])).toThrow();
  });
});

/** A reply that asks for a command. */
const wants = (command: string, question = 'OK if I run this?'): ScriptedReply => ({
  steps: [{ tool: 'run_command', input: { command, question } }],
});

/** A client of a core in this process, whose model asks for one command. */
function connect(
  made: Tool,
  command: string,
  model = createScriptedModel([
    { steps: [{ tool: 'run_command', input: { command } }] },
    { steps: [{ text: 'Done.' }] },
  ]),
) {
  const received: Message[] = [];
  const waiters: (() => void)[] = [];
  const queue: (string | null)[] = [];
  let wake: (() => void) | undefined;
  async function* input(): AsyncIterable<string> {
    for (;;) {
      const next = queue.shift();
      if (next === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      } else if (next === null) {
        return;
      } else {
        yield next;
      }
    }
  }
  const send = (message: unknown): void => {
    queue.push(message === null ? null : `${JSON.stringify(message)}\n`);
    wake?.();
  };
  const closed = serve({
    input: input(),
    write: (text) => {
      for (const line of text.split('\n')) {
        if (line !== '') {
          received.push(parseMessage(line));
        }
      }
      for (const waiter of waiters.splice(0)) {
        waiter();
      }
    },
    model,
    tools: [made],
    createConversationId: () => 'c1',
    info: { name: 'test-core', version: '0' },
  });
  const until = async (fits: (message: Message) => boolean): Promise<Message> => {
    for (;;) {
      const found = received.find(fits);
      if (found) {
        return found;
      }
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: 'test', version: '0' },
      approvals: true,
      commands: true,
    },
  });
  send({ jsonrpc: '2.0', id: 2, method: 'conversation/create' });
  send({
    jsonrpc: '2.0',
    id: 3,
    method: 'chat/send',
    params: { conversationId: 'c1', text: 'Go.' },
  });
  return {
    send,
    question: async (number = 0) => {
      const asked = () =>
        received.filter((one) => 'method' in one && one.method === 'chat/approval');
      await until(() => asked().length > number);
      return (asked()[number] as unknown as { params: { approval: string; wanted?: boolean } })
        .params;
    },
    /** The person answers with a message, which the core has read. */
    say: (id: number, approval: string, said: string) => {
      send({
        jsonrpc: '2.0',
        id,
        method: 'chat/approve',
        params: { approval, decision: 'refuse', said },
      });
    },
    /** The client has the core read whether the person asked for it. */
    read: (id: number, approval: string) => {
      send({ jsonrpc: '2.0', id, method: 'chat/approve', params: { approval, decision: 'read' } });
    },
    ended: () => until((one) => isResponse(one) && one.id === 3),
    toolEnd: async () => {
      const message = await until(
        (one) =>
          'method' in one &&
          one.method === 'chat/tool' &&
          (one.params as { step?: string }).step === 'end',
      );
      return (message as { params: Record<string, unknown> }).params;
    },
    /** Every step of a tool that was told, in order. */
    steps: () =>
      received.flatMap((one) =>
        'method' in one && one.method === 'chat/tool'
          ? [one.params as { step: string; call: number; output?: string }]
          : [],
      ),
    result: () => {
      const part = model.asked.at(-1)?.messages.at(-1)?.parts[0];
      return part?.kind === 'tool-result' ? part.result : undefined;
    },
    end: async () => {
      send(null);
      await closed;
    },
  };
}

describe('the end of what a command wrote so far', () => {
  it('starts at a line, and is the whole text when that is short', () => {
    expect(lastLines('one\ntwo\nthree', 100)).toBe('one\ntwo\nthree');
    expect(lastLines('one\ntwo\nthree', 8)).toBe('three');
    expect(lastLines('abcdef', 3)).toBe('def');
    // Never half of a character that takes two places.
    expect(lastLines('a😀b', 2)).toBe('b');
  });
});

describe('a command that waits for the person', () => {
  it('is shown to the client whole, and runs when the person accepts', async () => {
    const { made, runs } = tool();
    const client = connect(made, 'npm test');

    const question = await client.question();
    expect(question).toStrictEqual({
      requestId: 3,
      call: 0,
      approval: expect.stringMatching(/^[0-9a-f]{32}$/) as string,
      name: 'run_command',
      command: {
        kind: 'command',
        command: 'npm test',
        root: '/work',
        toAllow: [['npm', 'test']],
        ordinary: true,
      },
      mustAsk: false,
    });
    expect(isChatCommandApprovalParams(question)).toBe(true);
    expect(runs).toEqual([]);

    client.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'chat/approve',
      params: { approval: question.approval, decision: 'accept' },
    });
    await client.ended();

    expect(runs).toHaveLength(1);
    expect(client.result()).toMatchObject({ content: 'Exit code 0.\nfine\n', failed: false });
    expect(await client.toolEnd()).toMatchObject({
      step: 'end',
      state: 'succeeded',
      summary: 'exit code 0',
      output: 'fine\n',
    });
    await client.end();
  });

  it('tells what it writes while it runs, between its start and its end, and nothing after', async () => {
    let late: (() => void) | undefined;
    const { made } = tool(async (run) => {
      const soFar = { text: '' };
      const write = (text: string): void => {
        soFar.text += text;
        run.onOutput?.(() => soFar.text);
      };
      write('one\n');
      write('two\n');
      await new Promise((resolve) => setTimeout(resolve, LIVE_OUTPUT_MS * 3));
      write('three\n');
      // Written as it ends: told by the end alone.
      late = () => {
        write('after\n');
      };
      return { ended: 'exited', exitCode: 0, output: soFar.text, truncated: false };
    });
    const client = connect(made, 'npm test');
    const question = await client.question();
    client.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'chat/approve',
      params: { approval: question.approval, decision: 'accept' },
    });
    await client.ended();
    late?.();
    await new Promise((resolve) => setTimeout(resolve, LIVE_OUTPUT_MS * 2));

    const steps = client.steps().filter((one) => one.call === 0);
    // The request is told while the model writes it, and as written whole, before it starts.
    // That it runs is told before it wrote anything.
    expect(steps.map((one) => one.step)).toEqual([
      'writing',
      'writing',
      'start',
      'output',
      'output',
      'end',
    ]);
    // Two writes close together are told once, as all that was written so far.
    expect(steps[3]?.output).toBe('');
    expect(steps[4]?.output).toBe('one\ntwo\n');
    expect(steps[5]?.output).toBe('one\ntwo\nthree\n');
    await client.end();
  });

  it('always waits for the person when it can never be allowed for good', async () => {
    const { made } = tool();
    const client = connect(made, 'npm test > out.txt');

    const question = await client.question();

    expect(question).toMatchObject({ mustAsk: true });
    expect(question).not.toHaveProperty('command.toAllow');
    expect(isChatCommandApprovalParams(question)).toBe(true);
    await client.end();
  });

  it('does not run when the person refuses, and the model is told', async () => {
    const { made, runs } = tool();
    const client = connect(made, 'npm test');

    client.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'chat/approve',
      params: { approval: (await client.question()).approval, decision: 'refuse' },
    });
    await client.ended();

    expect(runs).toEqual([]);
    expect(client.result()).toMatchObject({ failed: true });
    expect(client.result()?.content).toContain('the person refused');
    await client.end();
  });

  it('runs once, as it was shown, when the person agrees in words of their own', async () => {
    const { made, runs } = tool();
    const model = createScriptedModel([
      wants('npm ci'),
      { steps: [{ text: 'yes' }] },
      { steps: [{ text: 'Done.' }] },
    ]);
    const client = connect(made, '', model);

    client.say(4, (await client.question()).approval, 'yeah go for it');
    await client.ended();

    expect(runs.map((run) => run.command)).toEqual(['npm ci']);
    // The words they agreed with go to the model with the result.
    expect(client.result()).toMatchObject({
      content: 'The person said: "yeah go for it"\nExit code 0.\nfine\n',
      failed: false,
    });
    // The words were read in a request apart from the conversation.
    expect(model.asked).toHaveLength(3);
    expect(model.asked[1]?.tools).toEqual([]);
    expect(model.asked[1]?.messages).toHaveLength(1);
    // It is told as started once more after the reading: only then did it run.
    expect(client.steps().map((one) => one.step)).toEqual([
      'writing',
      'writing',
      'start',
      'start',
      'output',
      'end',
    ]);
    await client.end();
  });

  it.each([
    ['yes', true],
    ['no', false],
    ['other', false],
    [undefined, false],
  ])(
    'is asked about once more when the client has the request of the person read as %s',
    async (word, wanted) => {
      const { made, runs } = tool();
      const model = createScriptedModel([
        wants('rm old.txt'),
        word === undefined ? { steps: [], fail: new Error('gone') } : { steps: [{ text: word }] },
        { steps: [{ text: 'Done.' }] },
      ]);
      const client = connect(made, '', model);

      const first = await client.question();
      expect(first).not.toHaveProperty('wanted');
      client.read(4, first.approval);
      const second = await client.question(1);
      expect(second.wanted).toBe(wanted);
      expect(isChatCommandApprovalParams(second)).toBe(true);
      const read = model.asked[1]?.messages[0]?.parts[0];
      expect(JSON.parse(read?.kind === 'text' ? read.text : '')).toEqual({
        messages: [{ text: 'Go.' }],
        command: 'rm old.txt',
        folder: '/work',
        keeps_running: false,
      });
      // What was read runs nothing by itself, and is read once.
      expect(runs).toEqual([]);
      client.read(5, second.approval);
      await client.ended();
      expect(runs).toEqual([]);
      await client.end();
    },
  );

  it('is read with what the person answered earlier in the turn', async () => {
    const { made } = tool();
    const model = createScriptedModel([
      wants('git push'),
      { steps: [{ text: 'no' }] },
      wants('git push --tags'),
      { steps: [{ text: 'no' }] },
      { steps: [{ text: 'Fine.' }] },
    ]);
    const client = connect(made, '', model);
    client.say(4, (await client.question()).approval, 'do not push yet');
    client.read(5, (await client.question(1)).approval);
    const last = await client.question(2);

    const read = model.asked[3]?.messages[0]?.parts[0];
    expect(JSON.parse(read?.kind === 'text' ? read.text : '')).toMatchObject({
      messages: [{ text: 'Go.' }, { text: 'do not push yet', answer: { command: 'git push' } }],
    });
    client.say(6, last.approval, 'no');
    await client.end();
  });

  it.each([
    ['keeps a refusal', 'no, never delete that file', true],
    ['lets a yes in other words allow nothing', 'yep, go for it', true],
    ['forgets a bare yes', 'yes', false],
  ])('stopped while the answer is read %s for the next message', async (_, said, kept) => {
    const { made, runs } = tool();
    const base = createScriptedModel([
      wants('rm old.txt'),
      { steps: [{ text: 'no' }] },
      wants('rm old.txt'),
      // Read without the stopped answer, and after a yes with it: then it can only forbid.
      { steps: [{ text: 'yes' }] },
      ...(kept ? [{ steps: [{ text: 'no' }] }] : []),
      { steps: [{ text: 'Fine.' }] },
    ]);
    let reading: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      reading = resolve;
    });
    let requests = 0;
    const model: typeof base = {
      ...base,
      asked: base.asked,
      async *stream(...given) {
        requests += 1;
        // The second request reads the answer: it is taken and never finished.
        const hangs = requests === 2;
        for await (const event of base.stream(...given)) {
          if (hangs) {
            reading?.();
            await new Promise(() => undefined);
          }
          yield event;
        }
      },
    };
    const client = connect(made, '', model);
    client.say(4, (await client.question()).approval, said);
    await started;
    client.send({ jsonrpc: '2.0', method: '$/cancel', params: { id: 3 } });
    await client.ended();
    client.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'chat/send',
      params: { conversationId: 'c1', text: 'Go on.' },
    });
    client.read(6, (await client.question(1)).approval);
    const last = await client.question(2);

    const messagesOf = (at: number): unknown => {
      const read = base.asked[at]?.messages[0]?.parts[0];
      const data = JSON.parse(read?.kind === 'text' ? read.text : '') as Record<string, unknown>;
      return data.messages;
    };
    expect(messagesOf(3)).toMatchObject([{ text: 'Go.' }, { text: 'Go on.' }]);
    if (kept) {
      const stopped = { text: said, answer: { command: 'rm old.txt' } };
      expect(messagesOf(4)).toMatchObject([{ text: 'Go.' }, stopped, { text: 'Go on.' }]);
    }
    expect(last.wanted).toBe(!kept);
    expect(JSON.stringify(base.asked[2]?.messages).includes(said)).toBe(kept);
    expect(runs).toEqual([]);
    client.say(7, last.approval, '');
    await client.end();
  });

  it.each([
    ['as done once it ran well', 0, 'npm test', { text: 'Go.', done: true }],
    ['anew after it failed', 1, 'npm test', { text: 'Go.' }],
    ['anew when it is another one', 0, 'npm publish', { text: 'Go.' }],
  ])('has the wish it came from read %s', async (_, exitCode, second, wish) => {
    const { made, runs } = tool({ ended: 'exited', exitCode, output: '', truncated: false });
    const yes: ScriptedReply = { steps: [{ text: 'yes' }] };
    const done: ScriptedReply = { steps: [{ text: 'Done.' }] };
    const model = createScriptedModel([wants('npm test'), yes, wants(second), yes, done]);
    const client = connect(made, '', model);
    const accept = (id: number, approval: string): void => {
      client.send({
        jsonrpc: '2.0',
        id,
        method: 'chat/approve',
        params: { approval, decision: 'accept' },
      });
    };
    client.read(4, (await client.question()).approval);
    accept(5, (await client.question(1)).approval);
    client.read(6, (await client.question(2)).approval);

    const last = await client.question(3);
    const read = model.asked[3]?.messages[0]?.parts[0];
    const { messages } = JSON.parse(read?.kind === 'text' ? read.text : '') as Record<
      string,
      unknown
    >;
    expect(messages).toStrictEqual([wish]);
    // Told as started when it does run, and not while it was read.
    expect(runs).toHaveLength(1);
    const steps = client.steps().filter((one) => one.call === 0);
    expect(steps.map((one) => one.step).slice(-4)).toEqual(['start', 'start', 'output', 'end']);
    client.say(7, last.approval, '');
    await client.end();
  });

  it('that can never be allowed for good is asked about again once it ran well, without a reading', async () => {
    const { made, runs } = tool();
    const yes: ScriptedReply = { steps: [{ text: 'yes' }] };
    const model = createScriptedModel([wants('npm publish'), yes, wants('npm publish'), yes]);
    const client = connect(made, '', model);
    client.read(4, (await client.question()).approval);
    client.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'chat/approve',
      params: { approval: (await client.question(1)).approval, decision: 'accept' },
    });
    client.read(6, (await client.question(2)).approval);

    const last = await client.question(3);
    expect(last.wanted).toBe(false);
    expect(model.asked).toHaveLength(3);
    expect(runs).toHaveLength(1);
    client.say(7, last.approval, '');
    await client.end();
  });

  it('that ran already is read again with what they wrote since', async () => {
    const { made } = tool((run) => {
      if (run.command === 'npm publish') {
        client.send({
          jsonrpc: '2.0',
          id: 20,
          method: 'chat/add',
          params: { conversationId: 'c1', text: 'thanks, go on' },
        });
      }
      return new Promise((resolve) => setTimeout(resolve, 20, EXITED));
    });
    const said = (text: string): ScriptedReply => ({ steps: [{ text }] });
    const model = createScriptedModel([
      wants('npm publish'),
      said('yes'),
      wants('npm publish'),
      said('no'),
      said('Done.'),
    ]);
    const client = connect(made, '', model);
    client.read(4, (await client.question()).approval);
    client.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'chat/approve',
      params: { approval: (await client.question(1)).approval, decision: 'accept' },
    });
    client.read(6, (await client.question(2)).approval);
    const last = await client.question(3);

    const read = model.asked[3]?.messages[0]?.parts[0];
    expect(JSON.parse(read?.kind === 'text' ? read.text : '')).toMatchObject({
      messages: [
        { text: 'Go.', done: true },
        { text: 'thanks, go on', meanwhile: true },
      ],
    });
    expect(last.wanted).toBe(false);
    client.say(7, last.approval, '');
    await client.end();
  });

  it('goes to the person without a reading when the model says that they want to be asked', async () => {
    const { made, runs } = tool();
    const model = createScriptedModel([
      { steps: [{ tool: 'run_command', input: { command: 'npm test', ask_first: true } }] },
      { steps: [{ text: 'Fine.' }] },
    ]);
    const client = connect(made, '', model);

    const question = await client.question();
    expect(question).toMatchObject({ mustAsk: true, wanted: false });
    client.read(4, question.approval);
    await client.ended();

    expect(runs).toEqual([]);
    expect(model.asked).toHaveLength(2);
    await client.end();
  });

  it('has a plain yes read with its question, and does not run when that means something else', async () => {
    const { made, runs } = tool();
    const question = 'Shall I leave the old data alone?';
    const model = createScriptedModel([
      wants('rm -rf data', question),
      { steps: [{ text: 'other' }] },
      { steps: [{ text: 'Fine.' }] },
    ]);
    const client = connect(made, '', model);

    client.say(4, (await client.question()).approval, 'yes');
    await client.ended();

    const read = model.asked[1]?.messages[0]?.parts[0];
    expect(JSON.parse(read?.kind === 'text' ? read.text : '')).toEqual({
      question,
      command: 'rm -rf data',
      keeps_running: false,
      message: 'yes',
    });
    expect(runs).toEqual([]);
    await client.end();
  });

  it.each([
    ['a plain yes runs the command', 'Yes.', 'OK if I run this?', 1],
    ['other words do not', 'go for it', 'OK if I run this?', 0],
    ['a plain yes to no question does not', 'yes', undefined, 0],
  ])('that nothing could read: %s', async (_, said, question, times) => {
    const { made, runs } = tool();
    const input = { command: 'npm ci', ...(question === undefined ? {} : { question }) };
    const model = createScriptedModel([
      { steps: [{ tool: 'run_command', input }] },
      { steps: [], fail: new Error('gone') },
      { steps: [{ text: 'Done.' }] },
    ]);
    const client = connect(made, '', model);

    client.say(4, (await client.question()).approval, said);
    await client.ended();

    expect(runs).toHaveLength(times);
    if (times === 0) {
      expect(client.result()?.content).toBe(
        `Not run yet. The person said: "${said}". Their answer could not be read, so it is not known what they decided. Ask with the tool again when it is still needed, and tell them that a plain "yes" works.`,
      );
    }
    await client.end();
  });

  it.each([
    ['a no', 'no', 'nah', 'Not run. The person said: "nah". Do not do it', 'refused'],
    [
      'a condition',
      'other',
      'yes, but with pnpm',
      'Not run yet. The person said: "yes, but with pnpm". That is no clear yes or no',
      'not yet',
    ],
  ])('does not run after %s, and the model hears the words', async (_, read, said, told, short) => {
    const { made, runs } = tool();
    const model = createScriptedModel([
      wants('npm ci'),
      { steps: [{ text: read }] },
      { steps: [{ text: 'Fine.' }] },
    ]);
    const client = connect(made, '', model);

    client.say(4, (await client.question()).approval, said);
    await client.ended();

    expect(runs).toEqual([]);
    expect(client.result()).toMatchObject({ failed: true });
    expect(client.result()?.content).toContain(told);
    expect(await client.toolEnd()).toMatchObject({ state: 'refused', summary: short });
    await client.end();
  });

  it('is asked about in words of its own after a question of the person, and never run unasked', async () => {
    const { made, runs } = tool();
    const other = { steps: [{ text: 'other' }] };
    const model = createScriptedModel([
      wants('npm ci'),
      other,
      // The very same again, twice: the first is sent back, and the next is asked about.
      wants('npm ci'),
      wants('npm ci'),
      other,
      wants('npm ci', 'It installs the packages of the lock file. Shall I?'),
      { steps: [{ text: 'no' }] },
      { steps: [{ text: 'Fine.' }] },
    ]);
    const client = connect(made, '', model);

    client.say(4, (await client.question()).approval, 'what is that?');
    client.say(5, (await client.question(1)).approval, 'what does it do?');
    const last = await client.question(2);
    expect(last).toMatchObject({
      call: 3,
      command: { question: 'It installs the packages of the lock file. Shall I?' },
    });
    client.say(6, last.approval, 'no');
    await client.ended();

    expect(runs).toEqual([]);
    await client.end();
  });

  it('takes each answer for its own question when the model asks again', async () => {
    const { made, runs } = tool();
    const model = createScriptedModel([
      wants('npm ci'),
      { steps: [{ text: 'other' }] },
      wants('pnpm install'),
      { steps: [{ text: 'yes' }] },
      { steps: [{ text: 'Done.' }] },
    ]);
    const client = connect(made, '', model);

    const first = await client.question();
    client.say(4, first.approval, 'use pnpm instead');
    const second = await client.question(1);
    // The first question is over: nothing said to it counts for the second.
    client.say(5, first.approval, 'yes to that one');
    client.say(6, second.approval, 'perfect, run that');
    await client.ended();

    expect(runs.map((run) => run.command)).toEqual(['pnpm install']);
    const read = model.asked[3]?.messages[0]?.parts[0];
    expect(JSON.parse(read?.kind === 'text' ? read.text : '')).toMatchObject({
      command: 'pnpm install',
      message: 'perfect, run that',
    });
    await client.end();
  });

  it('does not run when the person stops the turn while their words are read', async () => {
    const { made, runs } = tool();
    const scripted = createScriptedModel([wants('npm ci')]);
    let reading: (() => void) | undefined;
    const begun = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const model: typeof scripted = {
      asked: scripted.asked,
      stream: (request) => {
        if (scripted.asked.length === 0) {
          return scripted.stream(request);
        }
        reading?.();
        // It never answers, and does not hear the stop.
        return {
          [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => undefined) }),
        };
      },
    };
    const client = connect(made, '', model);
    client.say(4, (await client.question()).approval, 'yeah go for it');
    await begun;

    client.send({ jsonrpc: '2.0', method: '$/cancel', params: { id: 3 } });
    expect(await client.ended()).toMatchObject({ result: { stopReason: 'cancelled' } });

    expect(runs).toEqual([]);
    await client.end();
  });

  it('is ended when the person stops the turn while it runs, and the turn waits for it', async () => {
    let started: (() => void) | undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let gone = false;
    const { made } = tool(
      (run) =>
        new Promise<CommandResult>((resolve) => {
          run.signal.addEventListener('abort', () => {
            // The command takes a while to be gone after it was told to end.
            setTimeout(() => {
              gone = true;
              resolve({ ended: 'stopped', output: 'half\n', truncated: false });
            }, 150);
          });
          started?.();
        }),
    );
    const client = connect(made, 'npm test');
    client.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'chat/approve',
      params: { approval: (await client.question()).approval, decision: 'accept' },
    });
    await running;

    client.send({ jsonrpc: '2.0', method: '$/cancel', params: { id: 3 } });
    await client.ended();

    expect(gone).toBe(true);
    await client.end();
  });
});
