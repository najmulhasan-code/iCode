import { describe, expect, it } from 'vitest';
import {
  type ReplyPart,
  isKeysNote,
  textOf,
  usedTools,
  withText,
  withTool,
  withoutDrafts,
} from './panelProtocol';

const start = { call: 0, step: 'start', name: 'read_file', target: 'a.ts' } as const;
const end = { call: 0, step: 'end', name: 'read_file', state: 'succeeded', summary: 'ok' } as const;

describe('the parts of a reply', () => {
  it('grow by text, and begin a new piece of text after a tool request', () => {
    let parts: readonly ReplyPart[] = [];
    parts = withText(parts, 'One ');
    parts = withText(parts, 'two.');
    parts = withTool(parts, start);
    parts = withTool(parts, end);
    parts = withText(parts, 'Three.');

    expect(parts).toEqual([
      { kind: 'text', text: 'One two.' },
      {
        kind: 'tool',
        call: 0,
        name: 'read_file',
        target: 'a.ts',
        state: 'succeeded',
        summary: 'ok',
      },
      { kind: 'text', text: 'Three.' },
    ]);
    expect(textOf(parts)).toBe('One two.\n\nThree.');
    expect(usedTools(parts)).toBe(true);
    expect(usedTools([{ kind: 'text', text: 'x' }])).toBe(false);
  });

  it('hold what a running command wrote so far, each time in place of before, and let it go at the end', () => {
    const run = { call: 0, name: 'run_command' } as const;
    let parts = withTool([], { ...run, step: 'start', target: 'npm test' });
    parts = withTool(parts, { ...run, step: 'output', output: 'one\n' });
    parts = withTool(parts, { ...run, step: 'output', output: 'one\ntwo\n' });
    expect(parts).toEqual([{ kind: 'tool', ...run, target: 'npm test', output: 'one\ntwo\n' }]);

    // An end without output tells that the command wrote nothing the person may read.
    const ended = withTool(parts, { ...run, step: 'end', state: 'succeeded' });
    expect(ended).toEqual([{ kind: 'tool', ...run, target: 'npm test', state: 'succeeded' }]);
    expect(withTool(ended, { ...run, step: 'output', output: 'late\n' })).toBe(ended);
    const told = withTool(parts, { ...run, step: 'end', state: 'failed', output: 'all\n' });
    expect(told).toMatchObject([{ state: 'failed', output: 'all\n' }]);
  });

  it('hold a request while the model writes it, and let its count of lines go once it is written', () => {
    const make = { call: 0, name: 'create_file' } as const;
    let parts = withTool([], { ...make, step: 'writing' });
    expect(parts).toEqual([{ kind: 'tool', ...make, draft: 'writing' }]);
    parts = withTool(parts, { ...make, step: 'writing', target: 'game.js', lines: 2 });
    parts = withTool(parts, { ...make, step: 'writing', target: 'game.js', lines: 40 });
    expect(parts).toEqual([
      { kind: 'tool', ...make, target: 'game.js', lines: 40, draft: 'writing' },
    ]);

    // Its start tells that it is written: the target stays, the count goes.
    const started = withTool(parts, { ...make, step: 'start', target: 'game.js' });
    expect(started).toEqual([{ kind: 'tool', ...make, target: 'game.js' }]);
    // So does an end that comes without a start, as of a request that is never run.
    expect(withTool(parts, { ...make, step: 'end', state: 'refused' })).toEqual([
      { kind: 'tool', ...make, target: 'game.js', state: 'refused' },
    ]);
    // Its writing is told no more once it has ended, or is asked about.
    const ended = withTool(started, { ...make, step: 'end', state: 'succeeded' });
    expect(withTool(ended, { ...make, step: 'writing', lines: 41 })).toBe(ended);
    const asked = withTool(parts, {
      call: 0,
      step: 'command',
      name: 'run_command',
      command: 'npm test',
      waiting: true,
      always: false,
    });
    expect(asked).toMatchObject([{ command: { waiting: true } }]);
    expect(asked[0]).not.toHaveProperty('lines');
    expect(withTool(asked, { ...make, step: 'writing', lines: 41 })).toBe(asked);
  });

  it('hold the last lines of a file being written, by their numbers, until its change is known', () => {
    const make = { call: 0, name: 'create_file', target: 'game.js' } as const;
    let parts = withTool([], { ...make, step: 'writing', lines: 41, tail: 'let a;\nlet b;' });
    expect(parts).toMatchObject([{ tail: { from: 40, text: 'let a;\nlet b;' } }]);
    // Neither the end of the writing nor the start takes them away: the file is not seen elsewhere yet.
    parts = withTool(parts, { call: 0, name: 'create_file', step: 'writing', written: true });
    parts = withTool(parts, { ...make, step: 'start' });
    expect(parts).toMatchObject([{ tail: { from: 40 } }]);
    const change = {
      kind: 'create' as const,
      root: '/work',
      path: 'game.js',
      line: 1,
      before: [],
      removed: [],
      added: ['let a;', 'let b;'],
      after: [],
      undoable: true,
      guarded: false,
    };
    const about = { call: 0, name: 'create_file', waiting: false, must: false } as const;
    expect(withTool(parts, { ...about, step: 'change', change })[0]).not.toHaveProperty('tail');
    expect(withTool(parts, { ...about, step: 'end', state: 'failed' })[0]).not.toHaveProperty(
      'tail',
    );
  });

  it('hold a request the model wrote whole as written, until it is looked at or run', () => {
    const make = { call: 0, name: 'create_file' } as const;
    const writing = withTool([], { ...make, step: 'writing', target: 'game.js', lines: 40 });
    const written = withTool(writing, { ...make, step: 'writing', written: true });
    // What was told of it stays.
    expect(written).toEqual([
      { kind: 'tool', ...make, target: 'game.js', lines: 40, draft: 'written' },
    ]);
    // A step of its writing that comes late does not take it back.
    expect(withTool(written, { ...make, step: 'writing', lines: 41 })).toBe(written);
    expect(withTool(written, { ...make, step: 'start', target: 'game.js' })).toEqual([
      { kind: 'tool', ...make, target: 'game.js' },
    ]);
    expect(withTool(written, { ...make, step: 'end', state: 'cancelled' })).toEqual([
      { kind: 'tool', ...make, target: 'game.js', state: 'cancelled' },
    ]);
  });

  it('lose the requests that were only ever written once the reply has ended', () => {
    const read = { call: 0, name: 'read_file' } as const;
    const make = { call: 1, name: 'create_file' } as const;
    const wait = { call: 2, name: 'run_command' } as const;
    let parts = withText([], 'I look. ');
    parts = withTool(parts, { ...read, step: 'writing' });
    parts = withTool(parts, { ...read, step: 'end', state: 'refused' });
    parts = withText(parts, 'I make ');
    parts = withTool(parts, { ...make, step: 'writing', target: 'x.txt', lines: 3 });
    parts = withText(parts, 'it.');
    parts = withTool(parts, { ...wait, step: 'writing', written: true });

    // A request the engine ended stays, whether it ran or not.
    expect(withoutDrafts(parts)).toEqual([
      { kind: 'text', text: 'I look. ' },
      { kind: 'tool', ...read, state: 'refused' },
      { kind: 'text', text: 'I make it.' },
    ]);
    // Parts without such a request are given as they are.
    const whole = withTool([], { ...read, step: 'start' });
    expect(withoutDrafts(whole)).toBe(whole);
  });

  it('name what a request works on in full once it starts, whatever was told while it was written', () => {
    const run = { call: 0, name: 'run_command' } as const;
    const written = withTool([], { ...run, step: 'writing', target: 'npm te' });
    expect(withTool(written, { ...run, step: 'start', target: 'npm test' })).toEqual([
      { kind: 'tool', ...run, target: 'npm test' },
    ]);
  });

  it('take a request once: a second start and an end after the end change nothing', () => {
    const started = withTool([], start);

    expect(withTool(started, { ...start, target: 'b.ts' })).toBe(started);
    const ended = withTool(started, end);
    expect(withTool(ended, { ...end, state: 'failed' })).toBe(ended);
  });

  it('take a request that is never run by its end alone', () => {
    expect(withTool([], { call: 2, step: 'end', name: 'read_file', state: 'refused' })).toEqual([
      { kind: 'tool', call: 2, name: 'read_file', state: 'refused' },
    ]);
  });

  it('change nothing that was given', () => {
    const before: readonly ReplyPart[] = Object.freeze([
      Object.freeze({ kind: 'text', text: 'One' } as const),
    ]);

    expect(withText(before, ' two')).toEqual([{ kind: 'text', text: 'One two' }]);
    expect(before).toEqual([{ kind: 'text', text: 'One' }]);
  });
});

describe('the change of a tool request', () => {
  const change = {
    kind: 'edit',
    root: '/work',
    path: 'a.ts',
    line: 1,
    before: [],
    removed: ['one'],
    added: ['two'],
    after: [],
    undoable: true,
    guarded: false,
  } as const;
  const asked = { call: 0, step: 'change', name: 'edit_file', change } as const;
  const begun = { call: 0, step: 'start', name: 'edit_file', target: 'a.ts' } as const;
  const made = { call: 0, step: 'end', name: 'edit_file', state: 'succeeded' } as const;

  it('joins its request, whichever of the two is told first', () => {
    const note = { change, waiting: true };
    const whole = [{ kind: 'tool', call: 0, name: 'edit_file', target: 'a.ts', change: note }];

    expect(withTool(withTool([], begun), { ...asked, waiting: true })).toEqual(whole);
    expect(withTool(withTool([], { ...asked, waiting: true }), begun)).toEqual(whole);
  });

  it('keeps the answer of the person, which is read no longer once anything follows', () => {
    const answered = { ...asked, waiting: false, said: 'fine', reading: true } as const;
    const parts = withTool(withTool([], begun), answered);
    expect(parts).toMatchObject([{ change: { said: 'fine', reading: true } }]);
    const [part] = withTool(parts, begun);
    expect(part).toMatchObject({ change: { change, waiting: false, said: 'fine' } });
    expect(part).not.toHaveProperty('change.reading');
  });

  it('waits no longer once its request has ended, whatever is told late', () => {
    let parts = withTool(withTool([], begun), { ...asked, waiting: true });
    parts = withTool(parts, made);
    expect(parts).toMatchObject([{ state: 'succeeded', change: { waiting: false } }]);

    expect(withTool(parts, { ...asked, waiting: true })).toBe(parts);
  });
});

describe('the command of a tool request', () => {
  const asked = {
    call: 0,
    step: 'command',
    name: 'run_command',
    command: 'npm test',
    waiting: true,
    always: true,
  } as const;

  it('is kept with the request, and waits no longer once the request ended', () => {
    const waiting = withTool([], asked);
    expect(waiting).toEqual([
      {
        kind: 'tool',
        call: 0,
        name: 'run_command',
        command: { command: 'npm test', waiting: true, always: true },
      },
    ]);

    const started = withTool(waiting, {
      call: 0,
      step: 'start',
      name: 'run_command',
      target: 'npm test',
    });
    const ended = withTool(started, {
      call: 0,
      step: 'end',
      name: 'run_command',
      state: 'succeeded',
    });
    expect(ended).toMatchObject([
      { target: 'npm test', state: 'succeeded', command: { waiting: false } },
    ]);
    // Nothing that comes late makes it wait again.
    expect(withTool(ended, asked)).toBe(ended);
  });

  it('is marked as read from the answer until it starts or ends', () => {
    const run = { call: 0, name: 'run_command' } as const;
    const answered = withTool(withTool([], { ...run, step: 'start', target: 'npm test' }), {
      ...asked,
      waiting: false,
      question: 'OK if I run the tests?',
      said: 'go for it',
      reading: true,
    });
    expect(answered).toMatchObject([
      { command: { reading: true, said: 'go for it', question: 'OK if I run the tests?' } },
    ]);
    const steps = [
      { ...run, step: 'start', target: 'npm test' },
      { ...run, step: 'end', state: 'refused' },
    ] as const;
    for (const step of steps) {
      const [part] = withTool(answered, step);
      expect(part).toMatchObject({ command: { said: 'go for it' } });
      expect(part).not.toHaveProperty('command.reading');
    }
  });
});

describe('what a command wrote', () => {
  it('is kept with the request it ended, and so are the parts an "always" allows', () => {
    const asked = withTool([], {
      call: 0,
      step: 'command',
      name: 'run_command',
      command: 'npm test && git push',
      waiting: true,
      always: true,
      parts: ['npm test', 'git push'],
    });
    const ended = withTool(asked, {
      call: 0,
      step: 'end',
      name: 'run_command',
      state: 'failed',
      summary: 'exit code 1',
      output: 'one\ntwo\n',
    });

    expect(ended).toMatchObject([
      {
        state: 'failed',
        output: 'one\ntwo\n',
        command: { waiting: false, parts: ['npm test', 'git push'] },
      },
    ]);
  });
});

describe('the list of keys the page is told', () => {
  it('takes found keys only as a key that can be used or a reason, never both', () => {
    const base = { items: [], old: [] };

    expect(isKeysNote(base)).toBe(true);
    expect(
      isKeysNote({
        ...base,
        found: [
          { variable: 'GROQ_API_KEY', label: 'Groq', place: 'api.groq.com' },
          { variable: 'XAI_API_KEY', problem: 'XAI_API_KEY does not hold a key iCode can use.' },
        ],
      }),
    ).toBe(true);
    for (const line of [
      { variable: 'GROQ_API_KEY', label: 'Groq' },
      { variable: 'GROQ_API_KEY', label: 'Groq', place: 'api.groq.com', problem: 'x' },
      { label: 'Groq', place: 'api.groq.com' },
      'GROQ_API_KEY',
    ]) {
      expect(isKeysNote({ ...base, found: [line] })).toBe(false);
    }
    expect(isKeysNote({ ...base, found: 'GROQ_API_KEY' })).toBe(false);
    // A server on this computer is told by a port that is a whole number.
    const local = { port: 11434, label: 'Ollama', place: '127.0.0.1:11434' };
    expect(isKeysNote({ ...base, local: [local, { ...local, needsKey: true }] })).toBe(true);
    for (const port of [0, 70000, 1.5, '11434']) {
      expect(isKeysNote({ ...base, local: [{ ...local, port }] })).toBe(false);
    }
  });
});
