import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Reply, foldThinking } from './App';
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
    expect(html).toContain('Thought for 3s');
    expect(html).toContain('Part one.');
    expect(html).toContain('Thinking: Checking the tokenizer output now');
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
    const step = html.indexOf('Read src/a.ts');
    const last = html.indexOf('It exports a.');
    expect(first).toBeGreaterThan(-1);
    expect(step).toBeGreaterThan(first);
    expect(last).toBeGreaterThan(step);
    expect(html).toContain('lines 1 to 3 of 3');
    expect(html).toContain('codicon-file');
  });

  it('says that a tool is running, and that iCode is at work until the model writes again', () => {
    const running = [
      parts[0],
      { kind: 'tool', call: 0, name: 'read_file', target: 'src/a.ts' },
    ] as const;
    const html = draw({ text: 'I will look.', parts: running, thinking: [], startedAt: 0 });

    expect(html).toContain('Reading src/a.ts');
    expect(html).toContain('Working');
    // Once the model writes again, the working line goes.
    expect(draw({ text: 'x', parts, thinking: [], startedAt: 0 })).not.toContain('Working');
  });

  it('shows no working line while a question waits for the person', () => {
    const asking = [
      parts[0],
      {
        kind: 'tool',
        call: 0,
        name: 'run_command',
        command: { command: 'npm test', waiting: true, always: false },
      },
    ] as const;
    const html = draw({ text: 'I will look.', parts: asking, thinking: [], startedAt: 0 });

    expect(html).not.toContain('Working');
  });

  it('draws a reply without a tool request from its text, as before', () => {
    const html = draw({ text: 'Plain.', parts: [{ kind: 'text', text: 'Plain.' }], thinking: [] });

    expect(html).toContain('Plain.');
    expect(html).not.toContain('tool-step');
  });
});

describe('a reply with a request for a tool that does not exist', () => {
  it.each(['constructor', '__proto__'])('is drawn, whatever the name is: %s', (name) => {
    const html = draw({
      text: '',
      parts: [{ kind: 'tool', call: 0, name, state: 'refused' }],
      thinking: [],
    });

    expect(html).toContain(`Could not run ${name}`);
  });
});

describe('the thinking of a reply, folded', () => {
  it('adds up the time of the stretches that ended and keeps their summaries in order', () => {
    expect(
      foldThinking([
        { summary: ' First. ', elapsedMs: 3_000 },
        { summary: '', elapsedMs: 1_000 },
        { summary: 'Second.', elapsedMs: 2_000 },
        { summary: 'Still going.' },
      ]),
    ).toEqual({ summary: 'First.\n\nSecond.', elapsedMs: 6_000 });
  });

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

  it('shows the stretches that ended as one line while another is still going', () => {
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

  it('is nothing while no stretch has ended', () => {
    expect(foldThinking([])).toBeUndefined();
    expect(foldThinking([{ summary: 'Still going.' }])).toBeUndefined();
  });
});
