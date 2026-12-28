import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Reply } from './App';
import type { ChatStore } from './store';

const store = {
  copy: () => Promise.resolve(true),
  openLink: () => undefined,
} as unknown as ChatStore;
const draw = (props: Omit<Parameters<typeof Reply>[0], 'store' | 'shownRef'>) =>
  renderToStaticMarkup(<Reply {...props} store={store} shownRef={() => undefined} />);

describe('a reply while it is written', () => {
  it('says that the model thinks before anything has arrived', () => {
    const html = draw({ text: '', thinking: [], startedAt: 0 });
    expect(html).toContain('Thinking');
  });

  it('says "Thinking" with a few words while a stretch of thinking is open', () => {
    const html = draw({
      text: '',
      thinking: [{ summary: 'Reading the parser file. ' }],
      startedAt: 0,
    });
    expect(html).toContain('Thinking: Reading the parser file');
  });

  it('says nothing of thinking while the text arrives', () => {
    const html = draw({
      text: 'The loop stops early.',
      thinking: [{ summary: 'Reading.', elapsedMs: 9_000 }],
      startedAt: 0,
    });
    expect(html).toContain('Thought for 9s');
    expect(html).toContain('The loop stops early.');
    expect(html).not.toContain('Thinking');
  });

  it('shows the thinking again when the model thinks once more after text', () => {
    const html = draw({
      text: 'Part one.',
      thinking: [
        { summary: 'First.', elapsedMs: 3_000 },
        { summary: 'Checking the tokenizer output now. ' },
      ],
      startedAt: 0,
    });
    // What goes on now is told under what was written.
    expect(html).toContain('Thought for 3s');
    expect(html).toContain('Part one.');
    expect(html).toContain('Thinking: Checking the tokenizer output now');
  });

  it('puts thinking that has ended after the request it followed, before the text', () => {
    const html = draw({
      text: 'Text B.',
      parts: [
        { kind: 'tool', call: 0, name: 'read_file', target: 'a.ts', state: 'succeeded' },
        { kind: 'text', text: 'Text B.' },
      ],
      thinking: [{ summary: 'More.', elapsedMs: 1_000, afterCall: 1 }],
    });

    expect(html.indexOf('a.ts')).toBeLessThan(html.indexOf('Thought for 1s'));
    expect(html.indexOf('Thought for 1s')).toBeLessThan(html.indexOf('Text B.'));
  });
});

describe('a reply that has ended', () => {
  it('shows its thinking folded, its text and how it ended, and no working line', () => {
    const html = draw({
      text: 'Done.',
      thinking: [{ summary: 'Reading.', elapsedMs: 9_000 }],
      note: 'Worked for 14s',
    });
    expect(html).toContain('Thought for 9s');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('Reading.');
    expect(html).toContain('Done.');
    expect(html).toContain('Worked for 14s');
    expect(html).not.toContain('Thinking');
  });

  it('folds every stretch of thinking into one line, with the time of all of them', () => {
    const html = draw({
      text: 'Done.',
      thinking: [
        { summary: 'Reading the parser.', elapsedMs: 3_000 },
        { summary: ' ', elapsedMs: 1_000 },
        { summary: 'Checking the tests.', elapsedMs: 2_000 },
      ],
      note: 'Worked for 14s',
    });
    expect(html.match(/Thought for/g)).toHaveLength(1);
    expect(html).toContain('Thought for 6s');
  });

  it('draws thinking without a summary as plain text that does not open', () => {
    const html = draw({ text: 'Done.', thinking: [{ summary: ' ', elapsedMs: 2_000 }] });
    expect(html).toContain('Thought for 2s');
    expect(html).not.toContain('aria-expanded');
  });
});

describe('a reply in which tools were asked for', () => {
  const parts = [
    { kind: 'text', text: 'I will look.' },
    {
      kind: 'tool',
      call: 0,
      name: 'read_file',
      target: 'src/a.ts',
      state: 'succeeded',
      summary: 'lines 1 to 3 of 3',
      output: '1\texport const a = 1;',
    },
    { kind: 'text', text: 'It exports a.' },
  ] as const;

  it('draws its text and its tool requests in the order they happened', () => {
    const html = draw({ text: 'I will look.\n\nIt exports a.', parts, thinking: [] });

    const first = html.indexOf('I will look.');
    const step = html.indexOf('box-word">Read<');
    const last = html.indexOf('It exports a.');
    expect(first).toBeGreaterThan(-1);
    expect(step).toBeGreaterThan(first);
    expect(last).toBeGreaterThan(step);
    // Shut: what it read shows once the person opens it.
    expect(html).toContain('lines 1 to 3');
    expect(html).not.toContain('export const');
    expect(html).toContain('aria-expanded="false"');
  });

  it('says that a tool is running, and that iCode is at work until the model writes again', () => {
    const running = [
      parts[0],
      { kind: 'tool', call: 0, name: 'read_file', target: 'src/a.ts' },
    ] as const;
    const html = draw({ text: 'I will look.', parts: running, thinking: [], startedAt: 0 });

    // The box says what is read, once, and nothing says a second time that iCode works.
    expect(html).toContain('class="box now');
    expect(html.split('shimmer')).toHaveLength(2);
    expect(html).not.toContain('Thinking');
    // Once the model writes again, no box is at work.
    const after = draw({ text: 'x', parts, thinking: [], startedAt: 0 });
    expect(after).not.toContain('box now');
    expect(after).not.toContain('shimmer');
  });

  it('shows the words of the model over the box of the command, with no motion, while it waits for the person', () => {
    const asking = [
      parts[0],
      {
        kind: 'tool',
        call: 0,
        name: 'run_command',
        command: {
          command: 'npm test',
          question: 'Shall I run the tests?',
          waiting: true,
          always: false,
        },
      },
    ] as const;
    const html = draw({ text: 'I will look.', parts: asking, thinking: [], startedAt: 0 });

    expect(html).not.toContain('shimmer');
    expect(html.indexOf('Shall I run the tests?')).toBeGreaterThan(-1);
    expect(html.indexOf('class="box now')).toBeGreaterThan(html.indexOf('Shall I run'));
    // One box for the command, with no button on it.
    expect(html.match(/npm test<\//g)).toHaveLength(1);
    expect(html).not.toContain('<button');
  });

  it('draws a reply without a tool request from its text, as before', () => {
    const html = draw({ text: 'Plain.', parts: [{ kind: 'text', text: 'Plain.' }], thinking: [] });

    expect(html).toContain('Plain.');
    expect(html).not.toContain('class="box');
  });
});

describe('the boxes of a reply that has ended', () => {
  it('leave a command open with what it wrote, and shut what only looked', () => {
    const html = draw({
      text: 'Tests fail.',
      parts: [
        {
          kind: 'tool',
          call: 0,
          name: 'search_text',
          target: 'TODO',
          state: 'failed',
          summary: 'Not searched: the pattern is not right.',
        },
        {
          kind: 'tool',
          call: 1,
          name: 'run_command',
          target: 'npm test',
          state: 'failed',
          summary: 'exit code 1',
          output: 'FAIL shapes.test.js',
        },
        { kind: 'text', text: 'Tests fail.' },
      ],
      thinking: [],
      shell: 'bash',
    });

    expect(html).toContain('not searched');
    expect(html).not.toContain('the pattern is not right');
    expect(html).toContain('bash');
    expect(html).toContain('failed, exit code 1');
    expect(html).toContain('FAIL shapes.test.js');
  });

  it('show why a file was not made, and not its lines as if they were there', () => {
    const change = {
      waiting: false,
      must: false,
      change: {
        kind: 'create',
        root: '/work',
        path: 'a.ts',
        line: 1,
        before: [],
        removed: [],
        added: ['let a;'],
        after: [],
        undoable: true,
        guarded: false,
      },
    } as const;
    const make = { kind: 'tool', call: 0, name: 'create_file', target: 'a.ts', change } as const;
    const refused = draw({ text: '', parts: [{ ...make, state: 'refused' }], thinking: [] });
    expect(refused).toContain('not made');
    expect(refused).not.toContain('let a;');
    const made = draw({ text: '', parts: [{ ...make, state: 'succeeded' }], thinking: [] });
    expect(made).toContain('let a;');
  });
});

describe('a reply with a request for a tool that does not exist', () => {
  it.each(['constructor', '__proto__'])('is drawn, whatever the name is: %s', (name) => {
    const html = draw({
      text: '',
      parts: [{ kind: 'tool', call: 0, name, state: 'succeeded' }],
      thinking: [],
    });

    expect(html).toContain(`box-word">${name}<`);
  });
});

describe('the thinking of a reply, folded', () => {
  it('adds short stretches before it rounds, so two parts of a second can make one', () => {
    const html = draw({
      text: 'Done.',
      thinking: [
        { summary: 'A.', elapsedMs: 400 },
        { summary: 'B.', elapsedMs: 700 },
      ],
    });
    expect(html).toContain('Thought for 1s');
  });

  it('opens onto the summary that there is, when an earlier stretch had none', () => {
    const html = draw({
      text: 'Done.',
      thinking: [
        { summary: '', elapsedMs: 1_000 },
        { summary: 'Second.', elapsedMs: 2_000 },
      ],
    });
    expect(html).toContain('Thought for 3s');
    expect(html).toContain('aria-expanded="false"');
  });

  it('keeps the blocks that ended in one line, and what goes on now in another', () => {
    const html = draw({
      text: 'Part one.',
      thinking: [
        { summary: 'First.', elapsedMs: 3_000 },
        { summary: 'Second.', elapsedMs: 2_000 },
        { summary: 'Checking the tokenizer output now. ' },
      ],
      startedAt: 0,
    });
    expect(html.match(/Thought for/g)).toHaveLength(1);
    expect(html).toContain('Thought for 5s');
    expect(html).toContain('Thinking: Checking the tokenizer output now');
  });
});
