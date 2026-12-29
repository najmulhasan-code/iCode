import { describe, expect, it } from 'vitest';
import type { ReplyPart, ToolNote } from '../../src/panelProtocol';
import { type StretchItem, liveWords, stretchWords, stretchesOf, waitingWords } from './stretches';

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
      'Read 2 files, changed shapes.js, ran 1 command',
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
      'Searched 2 times, listed files',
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
    [
      'steps that went back to earlier changes',
      [tool(0, 'undo_changes'), tool(1, 'undo_changes')],
      'Looked at earlier changes',
    ],
    [
      'that the chat was summarized, between other steps',
      [tool(0, 'read_file', { target: 'a.ts' }), tool(1, 'shorten_chat')],
      'Read a.ts, summarized the chat',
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

describe('the live line of a stretch at work', () => {
  it('names the request that started last, how many run beside it, and the steps done', () => {
    const parts = [
      tool(0, 'read_file', { target: 'a.ts' }),
      running(1, 'read_file', { target: 'src/shapes.js' }),
      running(2, 'search_text', { target: 'TODO' }),
    ];

    expect(liveWords(items(parts), 'Working')).toBe('Searching for TODO and 1 more, 1 step done');
  });

  it('leaves a request that waits for its turn out of what runs and of what is done', () => {
    const waiting = running(2, 'create_file', { target: 'small.txt', draft: 'written' });
    const parts = [
      tool(0, 'read_file', { target: 'a.ts' }),
      running(1, 'create_file', { target: 'big.txt' }),
      waiting,
    ];

    expect(liveWords(items(parts), 'Working')).toBe('Creating big.txt, 1 step done');
    // With nothing running, it says that it waits.
    expect(liveWords(items([waiting]), 'Working')).toBe('About to create small.txt');
  });

  it('says what a waiting request wants, and falls back to the words it is given', () => {
    const asking = running(0, 'create_file', {
      target: 'docs/cover-letter.html',
      change: { change: { path: 'docs/cover-letter.html' } as never, waiting: true },
    });

    expect(liveWords(items([asking]), 'Working')).toBe('Wants to create cover-letter.html');
    expect(liveWords([], 'Thinking: where to start')).toBe('Thinking: where to start');
  });

  it('says that the work waits for the person, and how many steps are done, not what is asked', () => {
    const asking = running(2, 'run_command', {
      command: { command: 'npm test', waiting: true, always: false },
    });

    expect(waitingWords(items([asking]))).toBe('Waiting for your answer');
    expect(waitingWords(items([tool(0, 'create_file'), asking]))).toBe(
      'Waiting for your answer, 1 step done',
    );
    expect(waitingWords(items([tool(0, 'create_file'), tool(1, 'create_file'), asking]))).toBe(
      'Waiting for your answer, 2 steps done',
    );
  });
});
