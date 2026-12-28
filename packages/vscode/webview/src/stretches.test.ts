import { describe, expect, it } from 'vitest';
import type { ReplyPart, ToolNote } from '../../src/panelProtocol';
import {
  RECENT_STEPS,
  type StretchItem,
  atWorkParts,
  betweenWords,
  goingWords,
  seenStep,
  stretchWords,
  stretchesOf,
  wantsWords,
} from './stretches';

const tool = (call: number, name: string, more: Partial<ToolNote> = {}): ReplyPart => ({
  kind: 'tool',
  call,
  name,
  state: 'succeeded',
  ...more,
});
const running = (call: number, name: string, more: Partial<ToolNote> = {}): ReplyPart => ({
  kind: 'tool',
  call,
  name,
  ...more,
});
const text = (words: string): ReplyPart => ({ kind: 'text', text: words });
const items = (parts: ReplyPart[]): StretchItem[] => {
  const [block] = stretchesOf(parts);
  return block?.kind === 'stretch' ? [...block.items] : [];
};

describe('the stretches of a reply', () => {
  it('begins a stretch at the command the person is asked about, and keeps it apart once answered', () => {
    const command = { command: 'npm test', always: false };
    const kept = (more: object) =>
      stretchesOf([
        tool(0, 'read_file', { target: 'a.ts' }),
        running(1, 'run_command', { command: { ...command, waiting: true, ...more } }),
        running(2, 'run_command', { command: { ...command, waiting: true } }),
      ]).map((block) =>
        block.kind === 'stretch'
          ? block.items.map((item) => (item.kind === 'tool' ? item.call : 'thought'))
          : block.text,
      );

    // One is asked about at a time.
    expect(kept({})).toEqual([[0], [1, 2]]);
    expect(kept({ waiting: false, said: 'yes' })).toEqual([[0], [1], [2]]);
    // Without an answer in words there is nothing to keep in its place.
    expect(kept({ waiting: false })).toEqual([[0, 1], [2]]);
  });

  it('runs requests with no text between them into one stretch, and white space does not end it', () => {
    const blocks = stretchesOf([
      text('I look first.'),
      tool(0, 'read_file', { target: 'a.ts' }),
      text('\n\n'),
      tool(1, 'read_file', { target: 'b.ts' }),
      text('Now I change it.'),
      tool(2, 'edit_file', { target: 'a.ts' }),
      text('Done.'),
    ]);

    expect(blocks.map((block) => (block.kind === 'text' ? block.text : block.key))).toEqual([
      'I look first.',
      'call 0',
      'Now I change it.',
      'call 2',
      'Done.',
    ]);
  });

  it('puts thinking after the request it followed, before the text the model wrote next', () => {
    const blocks = stretchesOf(
      [tool(0, 'read_file', { target: 'a.ts' }), text('It reads well.'), tool(1, 'run_command')],
      [
        { summary: 'Where to start', elapsedMs: 2000, afterCall: 0 },
        { summary: 'Check the tests', elapsedMs: 3000, afterCall: 1 },
      ],
    );

    expect(
      blocks.map((block) =>
        block.kind === 'text'
          ? block.text
          : block.items.map((item) => (item.kind === 'tool' ? item.name : item.summary)),
      ),
    ).toEqual([
      ['Where to start', 'read_file', 'Check the tests'],
      'It reads well.',
      ['run_command'],
    ]);
  });

  it('keeps thinking without a place at the start, and a reply of thinking alone as one stretch', () => {
    const [block] = stretchesOf([], [{ summary: 'Plan', elapsedMs: 22_000 }]);

    expect(block?.kind === 'stretch' && block.key).toBe('thought 0');
    expect(stretchWords(block?.kind === 'stretch' ? block.items : [])).toBe('Thought for 22s');
  });
});

describe('the folded line of a stretch', () => {
  it.each([
    [
      'reads, a change and a command, in a fixed order',
      [
        tool(0, 'run_command'),
        tool(1, 'edit_file', { target: 'src/shapes.js' }),
        tool(2, 'read_file', { target: 'src/a.js' }),
        tool(3, 'read_file', { target: 'src/b.js' }),
      ],
      'Read a.js and b.js, changed shapes.js, ran 1 command',
    ],
    [
      'many files by the first two, and the rest by their number',
      ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'].map((target, call) =>
        tool(call, 'read_file', { target }),
      ),
      'Read a.ts, b.ts and 3 more files',
    ],
    [
      'short searches and commands word for word, and long ones by their number',
      [
        tool(0, 'search_text', { target: 'daysLeft in .' }),
        tool(1, 'search_text', { target: 'x'.repeat(60) }),
        tool(2, 'run_command', { target: 'npm test' }),
        tool(3, 'run_command', { target: 'npm test' }),
      ],
      'Searched 2 times, ran npm test 2 times',
    ],
    [
      'a command that failed by its name, in its own letters',
      [tool(0, 'run_command', { target: 'npm test', state: 'failed', summary: 'exit code 1' })],
      'npm test failed',
    ],
    [
      'a command that failed and then worked',
      [
        tool(0, 'run_command', { target: 'npm test', state: 'failed', summary: 'exit code 1' }),
        tool(1, 'edit_file', { target: 'a.ts' }),
        tool(2, 'run_command', { target: 'npm test' }),
      ],
      'Changed a.ts, npm test failed at first, then worked',
    ],
    [
      'a command that worked and then failed',
      [
        tool(0, 'run_command', { target: 'npm test' }),
        tool(1, 'edit_file', { target: 'a.ts' }),
        tool(2, 'run_command', { target: 'npm test', state: 'failed', summary: 'exit code 1' }),
      ],
      'Changed a.ts, npm test failed',
    ],
    [
      'a file made and then changed, told once as made',
      [
        tool(0, 'create_file', { target: 'cover-letter.html' }),
        tool(1, 'edit_file', { target: 'cover-letter.html' }),
      ],
      'Created cover-letter.html',
    ],
    [
      'the same file read twice, counted once',
      [tool(0, 'read_file', { target: 'a.ts' }), tool(1, 'read_file', { target: 'a.ts' })],
      'Read a.ts',
    ],
    [
      'searches and lists',
      [tool(0, 'search_text'), tool(1, 'search_text'), tool(2, 'list_files')],
      'Searched 2 times, looked at the files',
    ],
    [
      'one other tool by name, and what did not succeed',
      [
        tool(0, 'fetch_page'),
        tool(1, 'fetch_page'),
        tool(2, 'search_text', { state: 'failed' }),
        tool(3, 'run_command', { state: 'refused' }),
      ],
      'Used fetch_page 2 times, 1 step failed, 1 step skipped',
    ],
    ['several other tools', [tool(0, 'fetch_page'), tool(1, 'web_search')], 'Used 2 other tools'],
  ])('says %s', (_name, parts, words) => {
    expect(stretchWords(items(parts))).toBe(words);
  });

  it('calls a step the person stopped "stopped", and one ended by a limit "failed"', () => {
    const parts = [
      tool(0, 'read_file', { target: 'a.ts' }),
      tool(1, 'run_command', { state: 'interrupted' }),
    ];

    expect(stretchWords(items(parts), { stopped: true })).toBe('Read a.ts, 1 step stopped');
    expect(stretchWords(items(parts))).toBe('Read a.ts, 1 step failed');
  });
});

describe('a finished stretch with steps that name no file or never ended', () => {
  it('counts each such step, and never comes out blank', () => {
    expect(stretchWords(items([tool(0, 'edit_file')]))).toBe('Changed 1 file');
    expect(
      stretchWords(items([tool(0, 'create_file', { target: 'a.ts' }), tool(1, 'edit_file')])),
    ).toBe('Created a.ts, changed 1 file');
    expect(stretchWords(items([running(0, 'run_command')]), { stopped: true })).toBe(
      '1 step stopped',
    );
    expect(
      stretchWords(items([tool(0, 'read_file', { target: 'a.ts' }), running(1, 'run_command')])),
    ).toBe('Read a.ts, 1 step stopped');
  });
});

describe('a stretch at work', () => {
  it('keeps a line for the last steps and what goes on, and folds what was done before', () => {
    const parts = [
      ...Array.from({ length: 30 }, (_, call) => tool(call, 'read_file', { target: 'a.ts' })),
      running(30, 'edit_file', { target: 'a.ts' }),
      running(31, 'run_command', { draft: 'written' }),
      running(32, 'run_command', { command: { command: 'x', waiting: true, always: false } }),
    ];
    const { earlier, recent } = atWorkParts(items(parts));

    expect(earlier).toHaveLength(30 - RECENT_STEPS);
    // The request the person is asked about is not among the steps.
    expect(recent.map((step) => step.call)).toEqual([27, 28, 29, 30, 31]);
  });

  it('opens the step that goes on, and the last one done only until the next one runs', () => {
    const wrote = tool(0, 'run_command', { output: 'one\n' });
    const seen = (...parts: ReplyPart[]) => seenStep(atWorkParts(items(parts)).recent)?.call;

    expect(seen(wrote)).toBe(0);
    expect(seen(wrote, running(1, 'create_file', { draft: 'writing' }))).toBe(0);
    const writing = running(1, 'create_file', {
      draft: 'writing',
      tail: { from: 1, text: 'let a;' },
    });
    expect(seen(wrote, writing)).toBe(1);
    // Written whole, it can be read while the model begins the next request.
    const written = running(1, 'create_file', { ...writing, draft: 'written' } as never);
    expect(seen(wrote, written, running(2, 'run_command', { draft: 'writing' }))).toBe(1);
    // It runs and has nothing to show: what an earlier step did is not shown as its own.
    expect(seen(wrote, running(1, 'run_command'))).toBeUndefined();
  });

  it('says what the model does between two steps, and names the step that goes on', () => {
    const test = tool(0, 'run_command', { target: 'npm test', output: 'ok' });

    expect(betweenWords(items([test]))).toBe('Reading what npm test wrote');
    expect(betweenWords(items([test, tool(1, 'read_file')]))).toBe('Thinking about the next step');
    expect(betweenWords([])).toBe('Thinking');
    expect(goingWords(items([test]))).toBe('');
    expect(goingWords(items([test, running(1, 'read_file', { target: 'a.ts' })]))).toBe(
      'Reading a.ts',
    );
  });

  it('says what a change that waits for the person would do', () => {
    const asking = running(0, 'create_file', {
      target: 'docs/cover-letter.html',
      change: { change: { path: 'docs/cover-letter.html' } as never, waiting: true, must: false },
    });

    expect(wantsWords(items([asking]))).toBe('Wants to create cover-letter.html');
    expect(wantsWords(items([tool(0, 'read_file')]))).toBeUndefined();
  });
});
