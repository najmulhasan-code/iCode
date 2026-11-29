import { describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { App } from './App';
import { ChatStore, type PageMessage } from './store';
import './styles.css';

// These tests run in a real browser. They press real keys and read the real
// focus, which a simulated page can only imitate.

/** The chat page with a chat shown, and everything it posts to the extension. */
async function open(onPost?: (message: PageMessage, store: ChatStore) => void) {
  const posted: PageMessage[] = [];
  const store: ChatStore = new ChatStore((message) => {
    posted.push(message);
    onPost?.(message, store);
  });
  const screen = await render(<App store={store} />);
  store.receive({ type: 'show', seq: 1, key: 1, entries: [], draft: '', carry: false });
  const sends = () => posted.filter((message) => message.type === 'send');
  const cancels = () => posted.filter((message) => message.type === 'cancel');
  const lastId = () => (sends().at(-1) as unknown as { id: number }).id;
  const box = page.getByRole('textbox', { name: 'Message' });
  /** Types a message and sends it with one press of Enter. Returns its number. */
  const ask = async (text: string): Promise<number> => {
    await box.fill(text);
    await userEvent.keyboard('{Enter}');
    return lastId();
  };
  return { screen, store, posted, sends, cancels, box, ask };
}

describe('the Enter key', () => {
  it('sends the message once, however long the key is held', async () => {
    const { box, sends } = await open();
    await box.fill('hello');
    // One press that repeats four times before it is released.
    await userEvent.keyboard('{Enter>5/}');

    expect(sends()).toHaveLength(1);
    await expect.element(box).toHaveValue('');
  });

  it('starts a new line with Shift', async () => {
    const { box, sends } = await open();
    await box.fill('one');
    await userEvent.keyboard('{Shift>}{Enter}{/Shift}two');

    expect(sends()).toHaveLength(0);
    await expect.element(box).toHaveValue('one\ntwo');
  });
});

describe('the Escape key', () => {
  it('stops the reply that is being written', async () => {
    const { ask, cancels } = await open();
    await ask('hello');
    await userEvent.keyboard('{Escape}');

    expect(cancels()).toHaveLength(1);
  });

  it('does nothing when no reply is being written', async () => {
    const { cancels } = await open();
    await userEvent.keyboard('{Escape}');

    expect(cancels()).toHaveLength(0);
  });

  it('stops the reply once, however long the key is held', async () => {
    const { ask, cancels } = await open();
    await ask('hello');
    await userEvent.keyboard('{Escape>4/}');

    expect(cancels()).toHaveLength(1);
  });
});

describe('the Stop button', () => {
  it('gives the cursor back to the text box, and a held Enter on it sends nothing', async () => {
    // The reply ends as soon as it is stopped, while the key is still down.
    let running = 0;
    const { ask, box, sends, cancels } = await open((message, store) => {
      if (message.type === 'cancel') {
        void Promise.resolve().then(() => {
          store.receive({ type: 'end', id: running, stopReason: 'cancelled' });
        });
      }
    });
    running = await ask('hello');
    await box.fill('a follow-up, not ready yet');
    const stop = page.getByRole('button', { name: 'Stop' });
    await expect.element(stop).toBeVisible();
    (stop.element() as HTMLElement).focus();
    await expect.element(stop).toHaveFocus();

    // One press of Enter on Stop, held: it repeats seven times.
    await userEvent.keyboard('{Enter>8/}');

    await expect.element(page.getByText('Stopped.')).toBeVisible();
    expect(cancels()).toHaveLength(1);
    expect(sends()).toHaveLength(1);
    await expect.element(box).toHaveFocus();
    await expect.element(box).toHaveValue('a follow-up, not ready yet');
  });
});

describe('the context meter', () => {
  const known = { kind: 'known', usedTokens: 860_000, limitTokens: 1_000_000 } as const;

  it('opens its details with keyboard focus and closes them with Escape, without stopping a reply', async () => {
    const { ask, store, cancels } = await open();
    const first = await ask('hello');
    store.receive({ type: 'end', id: first, stopReason: 'end', context: known });
    await ask('again');

    const meter = page.getByRole('meter', { name: 'Context' });
    await expect.element(meter).toBeVisible();
    (meter.element() as HTMLElement).focus();
    await expect.element(page.getByText('860,000 of 1,000,000 tokens')).toBeVisible();

    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByText('860,000 of 1,000,000 tokens')).not.toBeInTheDocument();
    expect(cancels()).toHaveLength(0);

    // A second, fresh press now stops the reply.
    await userEvent.keyboard('{Escape}');
    expect(cancels()).toHaveLength(1);
  });

  it('keeps its details open while the pointer moves from the disc up onto them', async () => {
    const { ask, store } = await open();
    const first = await ask('hello');
    store.receive({ type: 'end', id: first, stopReason: 'end', context: known });

    const meter = page.getByRole('meter', { name: 'Context' });
    await userEvent.hover(meter);
    const details = page.getByText('860,000 of 1,000,000 tokens');
    await expect.element(details).toBeVisible();
    await userEvent.hover(details);
    await expect.element(details).toBeVisible();
  });
});

describe('a line of thinking', () => {
  it('stays open and keeps the focus when the reply ends', async () => {
    const { ask, store } = await open();
    const id = await ask('hello');
    store.receive({ type: 'thinking', id, block: 0, step: 'start' });
    store.receive({ type: 'thinking', id, block: 0, step: 'text', text: 'Reading the parser.' });
    store.receive({ type: 'thinking', id, block: 0, step: 'end', elapsedMs: 9_000 });
    store.receive({ type: 'text', id, text: 'The loop stops early.' });

    const line = page.getByRole('button', { name: 'Thought for 9s' });
    await expect.element(line).toBeVisible();
    (line.element() as HTMLElement).focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByText('Reading the parser.')).toBeVisible();

    store.receive({
      type: 'end',
      id,
      stopReason: 'end',
      elapsedMs: 14_000,
      thinking: [{ summary: 'Reading the parser.', elapsedMs: 9_000 }],
    });

    await expect.element(page.getByText('Worked for 14s')).toBeVisible();
    await expect.element(page.getByText('Reading the parser.')).toBeVisible();
    await expect.element(line).toHaveFocus();
  });

  it('leaves the cursor in the text box when nothing else has it', async () => {
    const { ask, store, box } = await open();
    const id = await ask('hello');
    store.receive({ type: 'text', id, text: 'Done.' });
    store.receive({ type: 'end', id, stopReason: 'end' });

    await expect.element(page.getByText('Done.')).toBeVisible();
    await expect.element(box).toHaveFocus();
  });
});
