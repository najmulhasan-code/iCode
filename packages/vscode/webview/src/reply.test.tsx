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

  it('draws thinking without a summary as plain text that does not open', () => {
    const html = draw({ text: 'Done.', thinking: [{ summary: ' ', elapsedMs: 2_000 }] });
    expect(html).toContain('Thought for 2s');
    expect(html).not.toContain('aria-expanded');
  });
});
