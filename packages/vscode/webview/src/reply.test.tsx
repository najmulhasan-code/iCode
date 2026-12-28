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
  it('says "Working" before anything has arrived', () => {
    const html = draw({ text: '', thinking: [], startedAt: 0 });
    expect(html).toContain('Working');
    expect(html).not.toContain('Thinking');
  });

  it('says "Thinking" with a few words while a stretch of thinking is open', () => {
    const html = draw({
      text: '',
      thinking: [{ summary: 'Reading the parser file. ' }],
      startedAt: 0,
    });
    expect(html).toContain('Thinking: Reading the parser file');
  });

  it('shows no working line while only the text arrives', () => {
    const html = draw({
      text: 'The loop stops early.',
      thinking: [{ summary: 'Reading.', elapsedMs: 9_000 }],
      startedAt: 0,
    });
    expect(html).toContain('Thought for 9s');
    expect(html).toContain('The loop stops early.');
    expect(html).not.toContain('Working');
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
    // One stretch, at the place the thinking keeps when it ends: it is at work.
    expect(html).not.toContain('Thought for');
    expect(html).toContain('Part one.');
    expect(html).toContain('Thinking: Checking the tokenizer output now');
  });

  it('draws thinking that is still going in the place it keeps once it has ended', () => {
    const parts = [
      { kind: 'tool', call: 0, name: 'read_file', target: 'a.ts', state: 'succeeded' },
      { kind: 'text', text: 'Text B.' },
    ] as const;
    const live = draw({
      text: 'Text B.',
      parts,
      thinking: [{ summary: 'More. ', afterCall: 1 }],
      startedAt: 0,
    });
    const ended = draw({
      text: 'Text B.',
      parts,
      thinking: [{ summary: 'More.', elapsedMs: 1_000, afterCall: 1 }],
    });

    expect(live.indexOf('Thinking')).toBeLessThan(live.indexOf('Text B.'));
    expect(ended.indexOf('Read a.ts')).toBeLessThan(ended.indexOf('Text B.'));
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
    expect(html).not.toContain('Working');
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
    },
    { kind: 'text', text: 'It exports a.' },
  ] as const;

  it('draws its text and its tool requests in the order they happened', () => {
    const html = draw({ text: 'I will look.\n\nIt exports a.', parts, thinking: [] });

    const first = html.indexOf('I will look.');
    const step = html.indexOf('Read a.ts');
    const last = html.indexOf('It exports a.');
    expect(first).toBeGreaterThan(-1);
    expect(step).toBeGreaterThan(first);
    expect(last).toBeGreaterThan(step);
    // Folded: the stretch is one row that opens onto its step.
    expect(html).not.toContain('lines 1 to 3 of 3');
    expect(html).toContain('aria-expanded="false"');
  });

  it('says that a tool is running, and that iCode is at work until the model writes again', () => {
    const running = [
      parts[0],
      { kind: 'tool', call: 0, name: 'read_file', target: 'src/a.ts' },
    ] as const;
    const html = draw({ text: 'I will look.', parts: running, thinking: [], startedAt: 0 });

    // The step says on its own line what runs, once: the row above it says
    // only that iCode works, and there is no second working line.
    expect(html.split('Reading src/a.ts')).toHaveLength(2);
    expect(html.split('Working')).toHaveLength(2);
    expect(html).toContain('aria-expanded="true"');
    // Once the model writes again, the stretch folds into what it did.
    const after = draw({ text: 'x', parts, thinking: [], startedAt: 0 });
    expect(after).toContain('Read a.ts');
    expect(after).not.toContain('Reading');
  });

  it('shows the question in full under its row, with no motion, while it waits for the person', () => {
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

    expect(html).not.toContain('Working');
    expect(html).not.toContain('shimmer');
    expect(html).toContain('Shall I run the tests?');
    expect(html).toContain('npm test');
    expect(html).not.toContain('Always allow');
  });

  it('draws a reply without a tool request from its text, as before', () => {
    const html = draw({ text: 'Plain.', parts: [{ kind: 'text', text: 'Plain.' }], thinking: [] });

    expect(html).toContain('Plain.');
    expect(html).not.toContain('tool-step');
  });
});

describe('the failures of a reply that has ended', () => {
  it('open only the last stretch and its failed command with what it wrote', () => {
    const html = draw({
      text: 'Looking. Testing. Tests fail.',
      parts: [
        { kind: 'text', text: 'Looking.' },
        {
          kind: 'tool',
          call: 0,
          name: 'search_text',
          target: 'TODO',
          state: 'failed',
          summary: 'bad pattern',
        },
        {
          kind: 'tool',
          call: 1,
          name: 'search_text',
          target: 'TODO',
          state: 'succeeded',
          summary: '4 lines',
        },
        { kind: 'text', text: 'Testing.' },
        {
          kind: 'tool',
          call: 2,
          name: 'run_command',
          target: 'npm test',
          state: 'failed',
          summary: 'exit code 1',
          command: { command: 'npm test', waiting: false, always: false },
          output: 'FAIL shapes.test.js',
        },
        { kind: 'text', text: 'Tests fail.' },
      ],
      thinking: [],
    });

    // The routine failure, made good by a later search, stays folded.
    expect(html).toContain('Searched once, 1 step failed');
    expect(html).not.toContain('bad pattern');
    // The last stretch is open, and so is its command, with what it wrote.
    expect(html.match(/aria-expanded="true"/g)).toHaveLength(2);
    expect(html).toContain('exit code 1');
    expect(html).toContain('FAIL shapes.test.js');
  });
});

describe('a reply with a request for a tool that does not exist', () => {
  it.each(['constructor', '__proto__'])('is drawn, whatever the name is: %s', (name) => {
    const html = draw({
      text: '',
      parts: [{ kind: 'tool', call: 0, name, state: 'succeeded' }],
      thinking: [],
    });

    expect(html).toContain(`Used ${name}`);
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

  it('keeps the blocks that ended in the stretch of the one still going', () => {
    const html = draw({
      text: 'Part one.',
      thinking: [
        { summary: 'First.', elapsedMs: 3_000 },
        { summary: 'Second.', elapsedMs: 2_000 },
        { summary: 'Checking the tokenizer output now. ' },
      ],
      startedAt: 0,
    });
    // The blocks are one stretch, which says what goes on now.
    expect(html).not.toContain('Thought for');
    expect(html).toContain('Thinking: Checking the tokenizer output now');
  });
});
