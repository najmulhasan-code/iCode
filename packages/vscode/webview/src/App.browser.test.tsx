import { beforeAll, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { App, SAY_STEP_AFTER_MS, TEXT_PAUSE_MS } from './App';
import { BOX_LINES } from './boxLines';
import { ChatStore, type PageMessage } from './store';
import './styles.css';

/** What the page asked of the extension since a point, leaving out that the key list was opened. */
function sent(posted: readonly unknown[], since: number): unknown[] {
  return posted.slice(since).filter((one) => (one as { type?: unknown }).type !== 'keysOpened');
}

// These tests run in a real browser. They press real keys, move a real
// pointer and read the real focus, which a simulated page can only imitate.

beforeAll(() => {
  // What VS Code gives the page: its size and the few variables that decide sizes.
  const style = document.createElement('style');
  style.textContent = `
    :root {
      --vscode-font-family: "Segoe UI", system-ui, sans-serif;
      --vscode-font-size: 13px;
      --vscode-foreground: #cccccc;
      --vscode-input-background: #313131;
      --vscode-editorHoverWidget-background: #202020;
      --vscode-editorHoverWidget-border: #454545;
      --vscode-focusBorder: #0078d4;
    }
    body { background: #181818; }
  `;
  document.head.append(style);
});

type Post = (message: PageMessage, store: ChatStore) => void;

/** The chat page at the size of a side bar, with a chat shown, and everything it posts. */
async function open(onPost?: Post) {
  const posted: PageMessage[] = [];
  const store: ChatStore = new ChatStore((message) => {
    posted.push(message);
    onPost?.(message, store);
  });
  await render(
    <div style={{ width: 320, height: '100vh' }}>
      <App store={store} />
    </div>,
  );
  store.receive({ type: 'show', seq: 1, key: 1, entries: [], draft: '', carry: false });
  const sends = () => posted.filter((message) => message.type === 'send');
  const cancels = () => posted.filter((message) => message.type === 'cancel');
  const lastId = () => (sends().at(-1) as unknown as { id: number }).id;
  const box = page.getByRole('textbox', { name: 'Message' });
  await expect.element(box).toHaveFocus();
  /** Types a message and sends it with one press of Enter. Returns its number. */
  const ask = async (text: string): Promise<number> => {
    await box.fill(text);
    await userEvent.keyboard('{Enter}');
    return lastId();
  };
  /** Sends a message and lets its reply end, with what the extension would say. */
  const exchange = async (text: string, end: object = {}): Promise<void> => {
    const id = await ask(text);
    store.receive({ type: 'text', id, text: `Reply to ${text}.` });
    store.receive({ type: 'end', id, stopReason: 'end', ...end });
    await expect.element(page.getByText(`Reply to ${text}.`)).toBeVisible();
  };
  return { store, posted, sends, cancels, box, ask, exchange };
}

/** Gives an element the keyboard focus directly, once it is on the page. */
async function focus(locator: ReturnType<typeof page.getByRole>): Promise<void> {
  await expect.element(locator).toBeVisible();
  (locator.element() as HTMLElement).focus();
  await expect.element(locator).toHaveFocus();
}

const known = { kind: 'known', usedTokens: 860_000, limitTokens: 1_000_000 } as const;
const numbers = () => page.getByText('860,000 of 1,000,000 tokens');
const meter = () => page.getByRole('meter', { name: 'Context' });

describe('the Enter key in the text box', () => {
  it('sends the message and adds no line, however long the key is held', async () => {
    const { box, sends } = await open();
    await box.fill('hello');
    await userEvent.keyboard('{Enter>5/}');

    expect(sends()).toHaveLength(1);
    await expect.element(box).toHaveValue('');
  });

  it('sends once when held, also when the message comes straight back unsent', async () => {
    // The extension refuses at once, so the text is back in the box while the
    // key is still down. Only the rule about a held key stops it going again.
    const { box, sends } = await open((message, store) => {
      if (message.type === 'send') {
        const { id } = message as unknown as { id: number };
        void Promise.resolve().then(() => {
          store.receive({ type: 'error', id, message: 'Not now.', withdraw: true });
        });
      }
    });
    await box.fill('hello');
    await userEvent.keyboard('{Enter>6/}');

    await expect.element(page.getByText('Not now.')).toBeVisible();
    expect(sends()).toHaveLength(1);
    await expect.element(box).toHaveValue('hello');
  });

  it('starts a new line with Shift', async () => {
    const { box, sends } = await open();
    await box.fill('one');
    await userEvent.keyboard('{Shift>}{Enter}{/Shift}two');

    expect(sends()).toHaveLength(0);
    await expect.element(box).toHaveValue('one\ntwo');
  });

  it('sends nothing from an empty box', async () => {
    const { box, sends } = await open();
    await userEvent.keyboard('{Enter}');

    expect(sends()).toHaveLength(0);
    await expect.element(box).toHaveValue('');
  });
});

describe('the Escape key', () => {
  it('stops the reply that is being written, once, however long it is held', async () => {
    const { ask, cancels } = await open();
    await ask('hello');
    await userEvent.keyboard('{Escape>4/}');

    expect(cancels()).toHaveLength(1);
  });

  it('does nothing when no reply is being written', async () => {
    const { cancels } = await open();
    await userEvent.keyboard('{Escape}');

    expect(cancels()).toHaveLength(0);
  });

  it('stops the reply wherever the focus is', async () => {
    const { ask, store, cancels } = await open();
    const id = await ask('hello');
    store.receive({ type: 'thinking', id, block: 0, step: 'start' });
    store.receive({ type: 'thinking', id, block: 0, step: 'text', text: 'Reading.' });
    store.receive({ type: 'thinking', id, block: 0, step: 'end', elapsedMs: 2_000 });
    store.receive({ type: 'text', id, text: 'So far.' });
    await focus(page.getByRole('button', { name: 'Thought for 2s' }));
    await userEvent.keyboard('{Escape}');

    expect(cancels()).toHaveLength(1);
  });

  it('closes the chat list and does not go on to stop the reply, however long it is held', async () => {
    const { ask, store, cancels, box } = await open();
    await ask('hello');
    store.receive({ type: 'history', items: [{ key: 1, title: 'hello', description: 'now' }] });
    const search = page.getByRole('combobox', { name: 'Search chats' });
    await expect.element(search).toHaveFocus();
    await userEvent.keyboard('{Escape>5/}');

    await expect.element(box).toHaveFocus();
    expect(cancels()).toHaveLength(0);

    // A fresh press, now that the chat is back, stops the reply.
    await userEvent.keyboard('{Escape}');
    expect(cancels()).toHaveLength(1);
  });

  it('closes the open details of the meter and does not go on to stop the reply', async () => {
    const { ask, exchange, cancels } = await open();
    await exchange('first', { context: known });
    await ask('second');
    await focus(meter());
    await expect.element(numbers()).toBeVisible();
    await userEvent.keyboard('{Escape>5/}');

    await expect.element(numbers()).not.toBeInTheDocument();
    expect(cancels()).toHaveLength(0);

    await userEvent.keyboard('{Escape}');
    expect(cancels()).toHaveLength(1);
  });

  it('closes details opened by the pointer while the cursor stays in the text box', async () => {
    const { ask, exchange, cancels, box } = await open();
    await exchange('first', { context: known });
    await ask('second');
    await userEvent.hover(meter());
    await expect.element(numbers()).toBeVisible();
    await expect.element(box).toHaveFocus();
    await userEvent.keyboard('{Escape}');

    await expect.element(numbers()).not.toBeInTheDocument();
    expect(cancels()).toHaveLength(0);
    await expect.element(box).toHaveFocus();
    await userEvent.unhover(meter());
  });
});

/** The lines in sight in the last box that shows lines, from its top. */
function seenLines(): string[] {
  const view = [...document.querySelectorAll('.box-window, .box-lines')].at(-1);
  const box = view?.getBoundingClientRect();
  return [...(view?.querySelectorAll('.box-line') ?? [])]
    .filter((row) => {
      const at = row.getBoundingClientRect();
      const middle = (at.top + at.bottom) / 2;
      return box !== undefined && middle > box.top && middle < box.bottom;
    })
    .map((row) => row.textContent);
}

/** The heads of the boxes, from top to bottom. */
const heads = (): string[] =>
  [...document.querySelectorAll('.box-head')].map((head) => head.textContent);

describe('the boxes of a reply', () => {
  it('show each action as it happens, from the moment the model begins it, and keep their place', async () => {
    const { ask, store } = await open();
    const id = await ask('Build the game');
    const make = { type: 'tool', id, call: 0, name: 'create_file' } as const;
    // The model has begun the request, and nothing of its input is known yet.
    store.receive({ ...make, step: 'writing' });
    await expect.poll(heads).toEqual(['New file  writing']);

    store.receive({ ...make, step: 'writing', target: 'scooter.js', lines: 813 });
    await expect.poll(heads).toEqual(['New file scooter.js writing, 813 lines']);
    const box = document.querySelector('.box');
    expect(box?.classList.contains('now')).toBe(true);

    store.receive({ ...make, step: 'start', target: 'scooter.js' });
    store.receive({ ...make, step: 'end', state: 'succeeded', summary: '813 lines' });
    await expect.poll(heads).toEqual(['New file scooter.js 813 lines']);
    // Between two steps the model thinks, and no box is at work.
    await expect.element(page.getByText('Thinking', { exact: true })).toBeVisible();
    expect(document.querySelector('.box.now')).toBeNull();

    store.receive({ type: 'tool', id, call: 1, step: 'writing', name: 'edit_file' });
    await expect.poll(heads).toEqual(['New file scooter.js 813 lines', 'Edit  writing']);
    expect(document.querySelector('.box')).toBe(box);
    expect(page.getByText(/^Thinking/).elements()).toHaveLength(0);
  });

  it('show a file as it is written, its newest lines last, and keep it open once it is done', async () => {
    const { ask, store } = await open();
    const id = await ask('Build the game');
    const make = { type: 'tool', id, call: 0, name: 'create_file', target: 'game.js' } as const;
    const lines = Array.from({ length: 600 }, (_, at) => `let v${String(at + 1)};`);
    const write = (count: number) => {
      store.receive({
        ...make,
        step: 'writing',
        lines: count,
        tail: lines.slice(Math.max(0, count - 24), count).join('\n'),
      });
    };
    const last = (count: number) =>
      lines
        .slice(count - BOX_LINES, count)
        .map((line, at) => `${String(count - BOX_LINES + at + 1)}${line}`);

    write(2);
    await expect.poll(seenLines).toEqual(['1let v1;', '2let v2;']);
    write(20);
    await expect.poll(seenLines).toEqual(last(20));
    // The lines move there: those that were seen already are not drawn anew.
    const line = [...document.querySelectorAll('.box-line')].at(-1);
    write(32);
    await expect.poll(seenLines).toEqual(last(32));
    expect(line?.isConnected).toBe(true);
    expect(line?.textContent).toBe('20let v20;');

    store.receive({
      ...make,
      step: 'change',
      waiting: false,
      change: {
        kind: 'create',
        root: '/work',
        path: 'game.js',
        line: 1,
        before: [],
        removed: [],
        added: lines,
        after: [],
        undoable: true,
        guarded: false,
      },
    });
    store.receive({ ...make, step: 'end', state: 'succeeded', summary: '600 lines' });
    await expect.poll(seenLines).toEqual(last(600));
    // Not all of a long file is drawn at once: the rest comes as the person moves up to it.
    expect(document.querySelectorAll('.box-line').length).toBeLessThan(300);
    const view = document.querySelector('.box-lines');
    await expect
      .poll(() => {
        view?.scrollTo({ top: 0 });
        return seenLines()[0];
      })
      .toBe('1let v1;');

    // It stays open, whatever comes next.
    store.receive({ type: 'text', id, text: 'The game is there.' });
    store.receive({ type: 'end', id, stopReason: 'end', parts: store.getState().pending?.parts });
    await expect.element(page.getByRole('group', { name: 'What was written' })).toBeVisible();
  });

  it('shut what only looked once something comes after it, and share one box for looks in a row', async () => {
    const { ask, store } = await open();
    const id = await ask('Look around');
    const look = (call: number): void => {
      const read = { type: 'tool', id, call, name: 'read_file' } as const;
      store.receive({ ...read, step: 'start', target: `src/f${String(call)}.ts` });
      store.receive({
        ...read,
        step: 'end',
        state: 'succeeded',
        summary: 'lines 1 to 1 of 1',
        output: `1\tline of ${String(call)}`,
      });
    };
    look(0);
    // The model reads it now, and so can the person.
    await expect.poll(seenLines).toEqual(['1line of 0']);
    look(1);
    await expect.poll(seenLines).toEqual(['1line of 1']);
    expect(document.querySelectorAll('.box')).toHaveLength(1);
    expect(document.querySelectorAll('.box-line')).toHaveLength(1);

    // What the person opened stays, whatever comes after.
    const first = page.getByRole('button', { name: 'Read src/f0.ts, lines 1 to 1' });
    await focus(first);
    await userEvent.keyboard('{Enter}');
    const lines = () => [...document.querySelectorAll('.box-line')].map((row) => row.textContent);
    await expect.poll(lines).toEqual(['1line of 0', '1line of 1']);
    store.receive({ type: 'text', id, text: 'I know it now.' });
    await expect.poll(lines).toEqual(['1line of 0']);
    store.receive({ type: 'end', id, stopReason: 'end', parts: store.getState().pending?.parts });
    await expect.element(page.getByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
    expect(lines()).toEqual(['1line of 0']);
    await expect.element(first).toHaveFocus();
  });

  it('keep many looks in a row in a box of one height, at their end', async () => {
    const { ask, store } = await open();
    const id = await ask('Look around');
    for (let call = 0; call < 30; call += 1) {
      const read = { type: 'tool', id, call, name: 'read_file' } as const;
      store.receive({ ...read, step: 'start', target: `src/f${String(call)}.ts` });
      store.receive({ ...read, step: 'end', state: 'succeeded' });
    }
    await expect.poll(() => heads().length).toBe(30);
    const box = document.querySelector('.box');
    await expect.poll(() => box?.clientHeight ?? 0).toBeLessThan(300);
    const below = () => (box?.scrollHeight ?? 0) - (box?.scrollTop ?? 0) - (box?.clientHeight ?? 0);
    await expect.poll(below).toBeLessThan(2);
  });

  it('keep what is above them in its place when one shuts, and let the room go at the end', async () => {
    const { ask, store } = await open();
    const id = await ask('Test');
    // More than fits, so that the end of the conversation is followed.
    store.receive({ type: 'text', id, text: `${'Word. '.repeat(900)}\n\nI look at it.` });
    const read = { type: 'tool', id, call: 0, name: 'read_file', target: 'a.ts' } as const;
    const output = Array.from({ length: 30 }, (_, at) => `${String(at + 1)}\tline`).join('\n');
    store.receive({ ...read, step: 'start' });
    store.receive({ ...read, step: 'end', state: 'succeeded', output });
    await expect.poll(() => seenLines().length).toBe(BOX_LINES);
    const text = page.getByText('I look at it.');
    const top = (): number => text.element().getBoundingClientRect().top;
    let before = 0;
    // Once the box has its height.
    await expect
      .poll(() => {
        const same = before === top();
        before = top();
        return same;
      })
      .toBe(true);

    store.receive({ type: 'tool', id, call: 1, step: 'writing', name: 'read_file' });
    await expect.poll(() => document.querySelector('.box-lines')).toBeNull();
    expect(Math.abs(top() - before)).toBeLessThan(2);

    store.receive({ type: 'end', id, stopReason: 'end' });
    const spare = (): number | undefined => {
      const room = text.element().closest<HTMLElement>('.reply-room');
      return room === null
        ? undefined
        : room.offsetHeight - (room.firstElementChild?.clientHeight ?? 0);
    };
    await expect.poll(spare).toBe(0);
  });

  it('fit the width of the conversation, and keep the end of a long path in sight', async () => {
    const { ask, store } = await open();
    const id = await ask('Look around');
    const folder = 'packages/a-very-long-name-of-a-folder/with/more/folders/in/it';
    ['read_file', 'run_command', 'search_text', 'fetch_page'].forEach((name, call) => {
      const step = { type: 'tool', id, call, name } as const;
      store.receive({ ...step, step: 'start', target: `${folder}/file-${String(call)}.ts` });
      store.receive({ ...step, step: 'end', state: call === 3 ? 'failed' : 'succeeded' });
    });
    await expect.poll(() => heads().length).toBe(4);
    const log = page.getByRole('log').element();
    expect(log.scrollWidth).toBeLessThanOrEqual(log.clientWidth);
    const end = document.querySelector('.box-tail');
    expect(end?.textContent).toBe('file-0.ts');
    expect(end?.scrollWidth).toBeLessThanOrEqual((end?.clientWidth ?? 0) + 1);
  });

  it('are those of their own chat: what was opened in one is not open in the next', async () => {
    const { store } = await open();
    const read = { kind: 'tool', call: 0, name: 'read_file', target: 'a.ts', state: 'succeeded' };
    const parts = [{ ...read, output: '1\tone' }];
    const show = (seq: number, key: number): void => {
      const entries = [{ kind: 'reply', text: '', stopReason: 'end', parts }];
      store.receive({ type: 'show', seq, key, entries, draft: '', carry: false });
    };
    show(2, 5);
    const head = page.getByRole('button', { name: /^Read a\.ts/ });
    await head.click();
    await expect.element(head).toHaveAttribute('aria-expanded', 'true');
    show(3, 6);
    await expect.element(head).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('the box of a command', () => {
  it('names the shell, shows the end of what it writes, and stays open with how it ended', async () => {
    const { ask, store } = await open();
    store.receive({ type: 'shell', name: 'PowerShell' });
    const id = await ask('Test');
    const run = { type: 'tool', id, call: 0, name: 'run_command' } as const;
    store.receive({ ...run, step: 'start', target: 'npm test' });
    const lines = Array.from({ length: 40 }, (_, at) => `line ${String(at + 1)}`);
    store.receive({ ...run, step: 'output', output: `${lines.join('\n')}\n` });

    await expect.poll(heads).toEqual(['PowerShell npm test working']);
    const output = page.getByRole('group', { name: 'Output of the command' });
    const below = (): number => {
      const box = output.element();
      return box.scrollHeight - box.scrollTop - box.clientHeight;
    };
    await expect.poll(below).toBeLessThan(2);
    expect(output.element().scrollTop).toBeGreaterThan(100);

    // The person moves up in it to read: what comes next does not take them back.
    output.element().scrollTop = 0;
    await expect.poll(below).toBeGreaterThan(100);
    await new Promise((resolve) => setTimeout(resolve, 100));
    store.receive({ ...run, step: 'output', output: `${lines.join('\n')}\nmore\n` });
    await expect.poll(() => output.element().textContent).toMatch(/more$/);
    expect(output.element().scrollTop).toBe(0);

    store.receive({ ...run, step: 'end', state: 'failed', summary: 'exit code 1', output: 'end' });
    store.receive({ type: 'text', id, text: 'A test fails.' });
    await expect.poll(heads).toEqual(['PowerShell npm test failed, exit code 1']);
    await expect.poll(() => output.element().textContent).toBe('end');
  });

  it('never shows the last lines of a command as all of them when its end was not told', async () => {
    const { ask, store } = await open();
    const id = await ask('Test');
    const run = { kind: 'tool', call: 0, name: 'run_command', target: 'npm test' } as const;
    store.receive({
      type: 'end',
      id,
      stopReason: 'error',
      parts: [{ ...run, output: 'the last lines' }],
    });
    await expect.poll(heads).toEqual(['Command npm test stopped']);
    expect(page.getByText('the last lines').elements()).toHaveLength(0);
  });

  it('is shut and opened at its head, and stays as the person left it when it ends', async () => {
    const { ask, store } = await open();
    const id = await ask('Test');
    const run = { type: 'tool', id, call: 0, name: 'run_command' } as const;
    store.receive({ ...run, step: 'start', target: 'npm test' });
    store.receive({ ...run, step: 'output', output: 'one' });
    const head = page.getByRole('button', { name: /^Command npm test/ });
    await head.click();
    await expect.element(head).toHaveAttribute('aria-expanded', 'false');
    store.receive({
      ...run,
      step: 'end',
      state: 'succeeded',
      summary: 'exit code 0',
      output: 'one',
    });
    await expect.poll(heads).toEqual(['Command npm test worked']);
    await expect.element(head).toHaveAttribute('aria-expanded', 'false');
    await focus(head);
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByText('one', { exact: true })).toBeVisible();
  });
});

describe('the end of the conversation', () => {
  it('stays in sight while a reply grows, until the person moves up, and again once they send', async () => {
    const { ask, store, box } = await open();
    const more = (id: number): void => {
      store.receive({ type: 'text', id, text: `${'Word '.repeat(300)}\n\n` });
    };
    let id = await ask('first');
    const log = page.getByRole('log').element();
    const below = (): number => log.scrollHeight - log.scrollTop - log.clientHeight;
    more(id);
    more(id);
    await expect.poll(() => log.scrollHeight - log.clientHeight).toBeGreaterThan(200);
    await expect.poll(below).toBeLessThan(2);

    // A small move up is enough, and what comes next does not take them back.
    log.scrollTop -= 12;
    const at = log.scrollTop;
    await expect.poll(below).toBeGreaterThan(5);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    more(id);
    await expect.poll(below).toBeGreaterThan(100);
    expect(log.scrollTop).toBe(at);

    // Back at the end, it is followed again.
    log.scrollTop = log.scrollHeight;
    await expect.poll(below).toBeLessThan(2);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    more(id);
    await expect.poll(below).toBeLessThan(2);

    // A turn of the wheel inside a box moves the box, and the end stays followed.
    const output = 'line\n'.repeat(60);
    store.receive({ type: 'tool', id, call: 0, step: 'start', name: 'run_command' });
    store.receive({ type: 'tool', id, call: 0, step: 'output', name: 'run_command', output });
    await expect
      .poll(() => document.querySelector('.box-lines')?.scrollTop ?? 0)
      .toBeGreaterThan(50);
    document
      .querySelector('.box-lines')
      ?.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }));
    more(id);
    await expect.poll(below).toBeLessThan(2);

    log.scrollTop = 0;
    store.receive({ type: 'end', id, stopReason: 'end' });
    await expect.element(box).toBeVisible();
    id = await ask('second');
    more(id);
    await expect.poll(below).toBeLessThan(2);
  });
});

describe('the step at work, for a screen reader', () => {
  it('is said once it has gone on for a moment, and a short one is not', async () => {
    const { ask, store } = await open();
    const id = await ask('Test');
    const status = page.getByRole('status').first();
    const read = { type: 'tool', id, call: 0, name: 'read_file' } as const;
    store.receive({ ...read, step: 'start', target: 'a.ts' });
    await expect.poll(() => status.element().textContent).toBe('');
    store.receive({ ...read, step: 'end', state: 'succeeded' });
    store.receive({
      type: 'tool',
      id,
      call: 1,
      step: 'start',
      name: 'run_command',
      target: 'npm test',
    });

    const said = new Set<string>();
    await expect
      .poll(
        () => {
          said.add(status.element().textContent);
          return status.element().textContent;
        },
        { timeout: SAY_STEP_AFTER_MS + 2000 },
      )
      .toBe('Command npm test');
    expect(said).toEqual(new Set(['', 'Command npm test']));
  });
});

describe('the Stop button', () => {
  it('has a Send button that shows the chevron of the iCode mark pointing up', async () => {
    await open();
    const send = page.getByRole('button', { name: 'Send' }).element();
    expect(send.querySelector('svg.send-chevron polyline')?.getAttribute('points')).toBe(
      '176,296 256,216 336,296',
    );
  });

  it('shows the pointing hand over buttons that can be pressed, and the arrow over the rest', async () => {
    const { box } = await open();
    const send = page.getByRole('button', { name: 'Send' });
    await expect.element(send).toBeDisabled();
    expect(getComputedStyle(send.element()).cursor).toBe('default');
    await box.fill('hello');
    await expect.element(send).toBeEnabled();
    expect(getComputedStyle(send.element()).cursor).toBe('pointer');
    for (const button of document.querySelectorAll('button:not(:disabled)')) {
      expect(getComputedStyle(button).cursor, button.getAttribute('aria-label') ?? '').toBe(
        'pointer',
      );
    }
  });

  it('moves only the words of the running step while iCode works, and nothing once it ends', async () => {
    const { ask, store } = await open();
    const moving = () =>
      document.getAnimations().map((motion) => (motion as CSSAnimation).animationName);
    const id = await ask('hello');
    await expect.poll(() => document.querySelector('.shimmer')).not.toBeNull();
    // One slow change of colour, where the person reads.
    expect(new Set(moving())).toEqual(new Set(['shimmer-fade']));

    store.receive({ type: 'end', id, stopReason: 'end' });
    await expect.poll(moving).toEqual([]);
  });

  it('shows again that it works when its text stands still while the reply goes on', async () => {
    const { ask, store } = await open();
    const id = await ask('hello');
    store.receive({ type: 'text', id, text: 'Let me check the tests.' });
    await expect.element(page.getByText('Let me check the tests.')).toBeVisible();
    // While text arrives, the text is the sign of work.
    expect(document.querySelector('.shimmer')).toBeNull();

    await expect
      .poll(() => document.querySelector('.shimmer'), { timeout: TEXT_PAUSE_MS + 2000 })
      .not.toBeNull();

    store.receive({ type: 'end', id, stopReason: 'end' });
    await expect.poll(() => document.querySelector('.shimmer')).toBeNull();
  });

  it('pressed with a held Enter stops once, sends nothing, and gives the cursor to the text box while the reply is still ending', async () => {
    const { ask, box, store, sends, cancels } = await open();
    const id = await ask('hello');
    await box.fill('a follow-up, not ready yet');
    const stop = page.getByRole('button', { name: 'Stop' });
    await focus(stop);
    await userEvent.keyboard('{Enter>8/}');

    // The reply has not ended yet: Stop is still there, and was pressed once.
    await expect.element(stop).toBeVisible();
    expect(cancels()).toHaveLength(1);
    expect(sends()).toHaveLength(1);
    await expect.element(box).toHaveFocus();

    store.receive({ type: 'end', id, stopReason: 'cancelled' });
    await expect.element(page.getByText('Stopped.')).toBeVisible();
    await expect.element(box).toHaveFocus();
    await expect.element(box).toHaveValue('a follow-up, not ready yet');
  });

  it('pressed with a held Enter sends nothing when the reply ends while the key is down', async () => {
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
    await focus(page.getByRole('button', { name: 'Stop' }));
    await userEvent.keyboard('{Enter>8/}');

    await expect.element(page.getByText('Stopped.')).toBeVisible();
    expect(cancels()).toHaveLength(1);
    expect(sends()).toHaveLength(1);
    await expect.element(box).toHaveFocus();
    await expect.element(box).toHaveValue('a follow-up, not ready yet');
  });

  it('pressed with the pointer stops once and gives the cursor to the text box', async () => {
    const { ask, box, cancels } = await open();
    await ask('hello');
    await page.getByRole('button', { name: 'Stop' }).click();

    expect(cancels()).toHaveLength(1);
    await expect.element(box).toHaveFocus();
  });
});

describe('the Send button', () => {
  it('pressed with the pointer sends and leaves the cursor in the text box', async () => {
    const { box, sends } = await open();
    await box.fill('hello');
    await page.getByRole('button', { name: 'Send' }).click();

    expect(sends()).toHaveLength(1);
    await expect.element(page.getByRole('button', { name: 'Stop' })).toBeVisible();
    await expect.element(box).toHaveFocus();
  });
});

describe('the context meter', () => {
  it('is reached with Tab, shows its numbers while it has the focus, and hides them when the focus moves on', async () => {
    const { exchange, box } = await open();
    await exchange('first', { context: known });
    await box.fill('a draft, so that Send can be reached');
    await userEvent.tab();

    await expect.element(meter()).toHaveFocus();
    await expect.element(numbers()).toBeVisible();

    await userEvent.tab();
    await expect.element(page.getByRole('button', { name: 'Send' })).toHaveFocus();
    await expect.element(numbers()).not.toBeInTheDocument();
  });

  it('keeps its numbers open while the pointer crosses the space between the disc and them, and closes them when it leaves', async () => {
    const { exchange } = await open();
    await exchange('first', { context: known });
    await userEvent.hover(meter());
    await expect.element(numbers()).toBeVisible();

    // A point just under the lower edge of the details: in the space between
    // them and the disc, which is neither of the two boxes.
    const details = numbers().element().closest('.context-details');
    if (details === null) {
      throw new Error('the numbers are not inside the details');
    }
    const rim = details.getBoundingClientRect();
    const disc = meter().element().getBoundingClientRect();
    expect(disc.top - rim.bottom).toBeGreaterThan(2);
    await userEvent.hover(numbers(), {
      position: { x: 20, y: rim.bottom - numbers().element().getBoundingClientRect().top + 3 },
      force: true,
    });
    await expect.element(numbers()).toBeVisible();

    // Away from both: onto the reply above.
    await userEvent.hover(page.getByText('Reply to first.'));
    await expect.element(numbers()).not.toBeInTheDocument();
  });
});

describe('the cursor when a reply ends', () => {
  it('stays on an opened line of thinking, which stays open', async () => {
    const { ask, store } = await open();
    const id = await ask('hello');
    store.receive({ type: 'thinking', id, block: 0, step: 'start' });
    store.receive({ type: 'thinking', id, block: 0, step: 'text', text: 'Reading the parser.' });
    store.receive({ type: 'thinking', id, block: 0, step: 'end', elapsedMs: 9_000 });
    store.receive({ type: 'text', id, text: 'The loop stops early.' });
    const line = page.getByRole('button', { name: 'Thought for 9s' });
    await focus(line);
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

  it('stays on the opened line of thinking when another stretch ends and adds its time', async () => {
    const { ask, store } = await open();
    const id = await ask('hello');
    store.receive({ type: 'thinking', id, block: 0, step: 'start' });
    store.receive({ type: 'thinking', id, block: 0, step: 'text', text: 'Reading the parser.' });
    store.receive({ type: 'thinking', id, block: 0, step: 'end', elapsedMs: 4_000 });
    const line = page.getByRole('button', { name: /^Thought for/ });
    await focus(line);
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByText('Reading the parser.')).toBeVisible();

    store.receive({ type: 'thinking', id, block: 1, step: 'start' });
    store.receive({ type: 'thinking', id, block: 1, step: 'text', text: 'Checking the loop.' });
    store.receive({ type: 'thinking', id, block: 1, step: 'end', elapsedMs: 3_000 });

    await expect.element(line).toHaveTextContent('Thought for 7s');
    await expect.element(line).toHaveFocus();
    await expect.element(page.getByText(/Checking the loop\./)).toBeVisible();
  });

  it('stays on a button of an earlier reply', async () => {
    const { ask, exchange, store } = await open();
    await exchange('first');
    const id = await ask('second');
    const copy = page.getByRole('button', { name: 'Copy reply' });
    await focus(copy);
    store.receive({ type: 'text', id, text: 'Second reply.' });
    store.receive({ type: 'end', id, stopReason: 'end', elapsedMs: 3_000 });

    await expect.element(page.getByText('Worked for 3s')).toBeVisible();
    await expect.element(copy.first()).toHaveFocus();
  });

  it('comes back to the text box when nothing else holds it', async () => {
    const { ask, store, box } = await open();
    const id = await ask('hello');
    (box.element() as HTMLElement).blur();
    await expect.element(box).not.toHaveFocus();
    store.receive({ type: 'text', id, text: 'Done.' });
    store.receive({ type: 'end', id, stopReason: 'end' });

    await expect.element(page.getByText('Done.')).toBeVisible();
    await expect.element(box).toHaveFocus();
  });
});

describe('showing another chat', () => {
  it('puts the cursor in the text box and shows nothing of the chat before', async () => {
    const { exchange, store, box } = await open();
    await exchange('first', { context: known });
    await focus(meter());
    await expect.element(numbers()).toBeVisible();
    store.receive({ type: 'show', seq: 2, key: 2, entries: [], draft: '', carry: false });

    await expect.element(box).toHaveFocus();
    await expect.element(numbers()).not.toBeInTheDocument();
    await expect.element(meter()).not.toBeInTheDocument();
  });

  it('closes details that were open, also when the other chat has a meter of its own', async () => {
    const { exchange, store } = await open();
    await exchange('first', { context: known });
    // Opened with the pointer, which stays where it is while the chat changes.
    await userEvent.hover(meter());
    await expect.element(numbers()).toBeVisible();
    store.receive({
      type: 'show',
      seq: 2,
      key: 2,
      entries: [],
      draft: '',
      carry: false,
      context: { kind: 'known', usedTokens: 500_000, limitTokens: 1_000_000 },
    });

    await expect.element(meter()).toBeVisible();
    // Neither the old numbers nor the new chat's: its details start closed.
    await expect.element(numbers()).not.toBeInTheDocument();
    await expect.element(page.getByText('500,000 of 1,000,000 tokens')).not.toBeInTheDocument();
    await userEvent.unhover(meter());
  });
});

describe('deleting a saved chat from the list', () => {
  it('asks in the row first, and deletes only when the person confirms', async () => {
    const { store, posted } = await open();
    store.receive({
      type: 'history',
      items: [
        { key: 1, title: 'current chat', description: 'current' },
        { key: 7, title: 'old chat', description: '1 hour ago', deletable: true },
      ],
    });
    const trash = page.getByRole('button', { name: 'Delete chat' });

    await expect.element(trash).toBeVisible();
    await trash.click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    expect(posted.filter((message) => message.type === 'deleteChat')).toEqual([]);
    await trash.click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    expect(posted.filter((message) => message.type === 'deleteChat')).toEqual([
      { type: 'deleteChat', key: 7 },
    ]);
    await expect.element(page.getByText('old chat')).not.toBeInTheDocument();
    await expect.element(page.getByRole('combobox', { name: 'Search chats' })).toHaveFocus();
  });
});

describe('a chat tab', () => {
  it('shows its own buttons for a new chat, the chat list and the keys, which the side view does not', async () => {
    const { store, posted } = await open();
    const newChat = page.getByRole('button', { name: 'New chat' });
    await expect.element(newChat).not.toBeInTheDocument();

    store.receive({ type: 'inTab' });
    store.receive({ type: 'keys', keys: { items: [], old: [] } });
    await newChat.click();
    await page.getByRole('button', { name: 'Chat history' }).click();
    await page.getByRole('button', { name: 'API keys' }).click();
    expect(posted.slice(-3)).toEqual([
      { type: 'newChat' },
      { type: 'historyWanted' },
      { type: 'keysOpened' },
    ]);
  });
});

describe('deleting a saved chat with the keyboard', () => {
  it('moves to the question, and Escape and Enter neither close the list nor open the chat', async () => {
    const { store, posted } = await open();
    store.receive({
      type: 'history',
      items: [{ key: 7, title: 'old chat', description: '1 hour ago', deletable: true }],
    });
    const trash = page.getByRole('button', { name: 'Delete chat' });
    // The row itself opens the chat: no button beside it does the same.
    await expect
      .element(page.getByRole('button', { name: 'Open in a tab' }))
      .not.toBeInTheDocument();
    await trash.click();

    await expect.element(page.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await focus(page.getByRole('combobox', { name: 'Search chats' }));
    await userEvent.keyboard('{Enter}');
    expect(posted.filter((message) => message.type === 'open')).toEqual([]);
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByText('Delete this chat?')).not.toBeInTheDocument();
    await expect.element(page.getByText('old chat')).toBeVisible();
  });
});

describe('a saved chat shown again', () => {
  it('shows a notice of the chat as a quiet line between its turns', async () => {
    const { store } = await open();
    store.receive({
      type: 'show',
      seq: 2,
      key: 2,
      entries: [
        { kind: 'user', text: 'Fix it' },
        {
          kind: 'notice',
          text: 'This reply broke off before it ended, as when the editor closes.',
        },
      ],
      draft: '',
      carry: false,
    });

    await expect
      .element(page.getByText('This reply broke off before it ended, as when the editor closes.'))
      .toBeVisible();
  });
});

describe('the effort, chosen above the message box', () => {
  const effort = (name: string) =>
    page.getByRole('button', { name: `Effort: ${name}. Choose another.` });
  const choice = (name: RegExp) => page.getByRole('menuitemradio', { name });

  it('is not shown for a model without a choice, and names the effort in words for one with a choice', async () => {
    const { store } = await open();
    store.receive({ type: 'effort', effort: 'high', choices: 'none' });
    await expect.element(page.getByRole('button', { name: /^Effort/ })).not.toBeInTheDocument();

    store.receive({ type: 'effort', effort: 'medium', choices: 'medium-high' });
    await expect.element(effort('Medium')).toBeVisible();

    // Where Medium sends nothing, it is called by what it is: the model's default.
    store.receive({ type: 'effort', effort: 'medium', choices: 'default-high' });
    await expect.element(effort('Default')).toBeVisible();
  });

  it('shows its icon with its word, and sits with the mode and model on a fill of their own', async () => {
    const { store } = await open();
    store.receive({ type: 'mode', mode: 'auto' });
    store.receive({ type: 'effort', effort: 'high', choices: 'medium-high' });
    store.receive({
      type: 'access',
      access: { provider: 'Anthropic', hasKey: true, model: 'Model B' },
    });
    await expect.element(effort('High')).toBeVisible();
    expect(effort('High').element().querySelector('.codicon-flame')).not.toBeNull();

    const composer = document.querySelector('.composer');
    if (composer === null) {
      throw new Error('there is no message box');
    }
    const box = getComputedStyle(composer).backgroundColor;
    const controls = [
      page.getByRole('button', { name: 'Auto', exact: true }),
      effort('High'),
      page.getByRole('button', { name: /^Model: Model B/ }),
    ];
    for (const control of controls) {
      const fill = getComputedStyle(control.element()).backgroundColor;
      expect(fill).not.toBe('rgba(0, 0, 0, 0)');
      expect(fill).not.toBe(box);
    }
  });

  it('keeps only the icons of the mode and effort in a narrow panel, and keeps Send whole inside the box', async () => {
    const { store, exchange } = await open();
    store.receive({ type: 'mode', mode: 'auto' });
    store.receive({ type: 'effort', effort: 'high', choices: 'medium-high' });
    store.receive({
      type: 'access',
      access: { provider: 'Anthropic', hasKey: true, model: 'Claude Model 5' },
    });
    // The meter shows a number, its widest form.
    await exchange('first', { context: known });
    const auto = page.getByRole('button', { name: 'Auto', exact: true });
    await expect.element(auto).toBeVisible();
    const frame = auto.element().closest<HTMLElement>('[style*="width"]');
    if (frame === null) {
      throw new Error('the panel has no width');
    }
    const words = () =>
      [...document.querySelectorAll('.choice-word')].map(
        (word) => word.getBoundingClientRect().width,
      );
    const send = () => page.getByRole('button', { name: 'Send' }).element().getBoundingClientRect();
    // Every control of the row stays within the box, on both sides, and Send keeps its size.
    const inside = () => {
      const box = document.querySelector('.composer')?.getBoundingClientRect();
      const parts = [...document.querySelectorAll('.composer-row > *')].map((part) =>
        part.getBoundingClientRect(),
      );
      return (
        box !== undefined &&
        send().width === 26 &&
        parts.every((part) => part.left >= box.left && part.right <= box.right)
      );
    };

    // 170 px is the narrowest VS Code lets a side bar be.
    for (const width of ['170px', '200px', '300px']) {
      frame.style.width = width;
      await expect.poll(() => words().every((shown) => shown <= 1)).toBe(true);
      await expect.poll(inside).toBe(true);
    }

    // A side bar of the width VS Code opens it at shows the words.
    frame.style.width = '340px';
    await expect.poll(() => words().every((shown) => shown > 10)).toBe(true);
    await expect.poll(inside).toBe(true);

    frame.style.width = '600px';
    await expect.poll(() => words().every((shown) => shown > 10)).toBe(true);
    const model = page.getByRole('button', { name: /^Model: Claude Model 5/ }).element();
    expect(model.scrollWidth).toBeLessThanOrEqual(model.clientWidth);
    expect(inside()).toBe(true);
  });

  it('offers both with what each does, and tells the extension the one that is picked', async () => {
    const { store, posted } = await open();
    store.receive({ type: 'effort', effort: 'medium', choices: 'medium-high' });

    await effort('Medium').click();
    await expect.element(choice(/Medium/)).toHaveFocus();
    await expect.element(choice(/Medium/)).toHaveAttribute('aria-checked', 'true');
    await expect
      .element(page.getByText('Thinks more before it answers. Slower, and it can cost more.'))
      .toBeVisible();

    await userEvent.keyboard('{ArrowDown}{Enter}');

    expect(posted.at(-1)).toEqual({ type: 'effort', effort: 'high' });
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    await expect.element(effort('Medium')).toHaveFocus();
  });
});

describe('how changes are made, chosen above the message box', () => {
  const mode = (name: string) => page.getByRole('button', { name, exact: true });
  const choice = (name: RegExp) => page.getByRole('menuitemradio', { name });

  it('names the mode in words, and asks in the message box what iCode should do', async () => {
    const { store, box } = await open();
    store.receive({ type: 'mode', mode: 'auto' });

    await expect.element(mode('Auto')).toBeVisible();
    await expect.element(box).toHaveAttribute('placeholder', 'What should iCode do?');
  });

  it('offers both modes with what each does, and tells the extension the one that is picked', async () => {
    const { store, posted } = await open();
    store.receive({ type: 'mode', mode: 'auto' });

    await mode('Auto').click();
    await expect.element(choice(/Auto/)).toHaveFocus();
    await expect.element(choice(/Auto/)).toHaveAttribute('aria-checked', 'true');
    await expect
      .element(page.getByText('iCode asks about each change to a file first.'))
      .toBeVisible();

    await userEvent.keyboard('{ArrowDown}{Enter}');

    expect(posted.at(-1)).toEqual({ type: 'mode', mode: 'ask' });
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    await expect.element(mode('Auto')).toHaveFocus();
  });

  it('closes on Escape with the cursor back on what opened it, and on a press outside', async () => {
    const { store, posted, box } = await open();
    store.receive({ type: 'mode', mode: 'ask' });
    const before = posted.length;

    await mode('Ask').click();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    await expect.element(mode('Ask')).toHaveFocus();

    await mode('Ask').click();
    await expect.element(page.getByRole('menu')).toBeVisible();
    await box.click();
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();

    await mode('Ask').click();
    await expect.element(page.getByRole('menu')).toBeVisible();
    await mode('Ask').click();
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    expect(posted.length).toBe(before);
  });

  it('closes when the cursor leaves it, and tells nothing when the mode in use is picked', async () => {
    const { store, posted, box } = await open();
    store.receive({ type: 'mode', mode: 'ask' });
    const before = posted.length;

    await mode('Ask').click();
    await expect.element(choice(/Ask/)).toHaveFocus();
    await userEvent.keyboard('{Tab}');
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();

    await mode('Ask').click();
    // Up from the second of two is the first, and up again wraps to the second.
    await userEvent.keyboard('{ArrowUp}');
    await expect.element(choice(/Auto/)).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}{Enter}');
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    expect(posted.length).toBe(before);
    await box.click();
  });

  it('takes Escape for itself while a reply is running, which goes on', async () => {
    const { store, ask, cancels } = await open();
    store.receive({ type: 'mode', mode: 'auto' });
    await ask('work');

    await mode('Auto').click();
    await expect.element(page.getByRole('menu')).toBeVisible();
    await userEvent.keyboard('{Escape}');

    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    expect(cancels()).toEqual([]);
    await expect.element(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  });
});

describe('the model, chosen above the message box', () => {
  const READY = {
    type: 'models',
    models: {
      state: 'ready',
      items: [
        { id: 'model-c', name: 'Model C' },
        { id: 'model-b', name: 'Model B', inUse: true },
        { id: 'model-a' },
      ],
    },
  } as const;
  const model = () => page.getByRole('button', { name: /^Model: / });
  const search = () => page.getByRole('combobox', { name: 'Search models or type a model name' });
  const row = (name: RegExp) => page.getByRole('option', { name });

  async function withKey() {
    const opened = await open();
    opened.store.receive({
      type: 'access',
      access: { provider: 'Anthropic', hasKey: true, model: 'Model B' },
    });
    await expect.element(model()).toHaveTextContent('Model B');
    return opened;
  }

  it('opens where the model is named, says that it asks, and highlights the model in use', async () => {
    const { store, posted } = await withKey();

    await model().click();
    expect(posted.at(-1)).toEqual({ type: 'models' });
    await expect.element(search()).toHaveFocus();
    await expect.element(page.getByText('Asking the provider for its models')).toBeVisible();

    store.receive(READY);
    await expect.element(row(/Model B/)).toHaveAttribute('aria-selected', 'true');
    await expect.element(page.getByText('model-b')).toBeVisible();
    // The tick is a picture. The words say the same to who cannot see it.
    await expect.element(row(/Model B.*in use/)).toBeVisible();
  });

  it('shows the models usually chosen, and the others after one press or a search', async () => {
    const { store } = await withKey();
    await model().click();
    store.receive({
      type: 'models',
      models: {
        state: 'ready',
        items: [
          { id: 'model-pictures', shelf: 'other' },
          { id: 'model-c', name: 'Model C' },
          { id: 'model-old', name: 'Model Old', shelf: 'older', retires: '2027-01-14' },
          { id: 'model-b', name: 'Model B', inUse: true },
        ],
      },
    });
    const more = page.getByRole('button', { name: 'Older and other models (2)' });

    await expect.element(row(/Model C/)).toBeVisible();
    await expect.element(row(/Model Old/)).not.toBeInTheDocument();

    await more.click();
    await expect.element(row(/Model Old.*retires 2027-01-14/)).toBeVisible();
    await expect.element(row(/model-pictures.*not for chat/)).toBeVisible();
    // The models usually chosen stay on top, then the older ones, then the rest.
    await expect.element(row(/Model C/)).toHaveAttribute('id', 'model-row-0');
    await expect.element(row(/Model Old/)).toHaveAttribute('id', 'model-row-2');
    await expect.element(row(/model-pictures/)).toHaveAttribute('id', 'model-row-3');
    await expect.element(search()).toHaveFocus();

    await page.getByRole('button', { name: 'Fewer models' }).click();
    await expect.element(row(/Model Old/)).not.toBeInTheDocument();
    // A search looks through all of them.
    await search().fill('pictures');
    await expect.element(row(/model-pictures/)).toBeVisible();
  });

  it('keeps the highlight on its model when the list comes again, and shows the others when there is nothing else', async () => {
    const { store } = await withKey();
    await model().click();
    store.receive(READY);
    await expect.element(row(/Model B/)).toBeVisible();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(row(/model-a/)).toHaveAttribute('aria-selected', 'true');

    store.receive({
      type: 'models',
      models: { state: 'ready', items: [{ id: 'model-new' }, ...READY.models.items] },
    });
    await expect.element(row(/model-new/)).toBeVisible();
    await expect.element(row(/model-a/)).toHaveAttribute('aria-selected', 'true');

    store.receive({
      type: 'models',
      models: { state: 'ready', items: [{ id: 'model-old', shelf: 'older' }] },
    });
    await expect.element(row(/model-old.*older/)).toBeVisible();
    await expect
      .element(page.getByRole('button', { name: /Older and other models/ }))
      .not.toBeInTheDocument();
  });

  it('lists the models of several saved keys under the name of each, and says of which key a picked model is', async () => {
    const { store, posted } = await withKey();
    await model().click();
    store.receive({
      type: 'models',
      models: {
        state: 'ready',
        items: [
          { id: 'model-b', name: 'Model B', inUse: true, key: 'id-a' },
          { id: 'shared', key: 'id-a' },
          { id: 'shared', key: 'id-b' },
          { id: 'model-z', name: 'Model Z', key: 'id-b' },
        ],
        groups: [
          { id: 'id-a', label: 'Anthropic', inUse: true },
          { id: 'id-b', label: 'OpenAI' },
          { id: 'id-c', label: 'Local', words: 'The provider could not be reached.' },
        ],
      },
    });
    const list = page.getByRole('listbox', { name: 'Models' });

    await expect.element(list.getByText('Anthropic', { exact: true })).toBeVisible();
    await expect.element(list.getByText('OpenAI', { exact: true })).toBeVisible();
    await expect.element(list.getByText('Local: The provider could not be reached.')).toBeVisible();

    // Who cannot see the headings hears of each model whose it is.
    await expect.element(row(/shared.*of OpenAI/)).toBeVisible();
    // A name that is typed goes to the key in use, and the row says so.
    await search().fill('my-model');
    await expect.element(row(/Use the name "my-model" with Anthropic/)).toBeVisible();
    await search().fill('');
    // The same id under two keys is two models: the arrow keys tell them apart.
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(posted.at(-1)).toEqual({ type: 'pickModel', id: 'shared', key: 'id-b' });

    await model().click();
    store.receive({ type: 'models', models: { state: 'ready', items: [{ id: 'model-a' }] } });
    await row(/model-a/).click();
    expect(posted.at(-1)).toEqual({ type: 'pickModel', id: 'model-a' });
  });

  it('picks with the keyboard, and the message is not sent', async () => {
    const { store, posted, sends, box } = await withKey();
    // With a message typed: Enter in the list must not send it.
    await box.fill('not to be sent');
    await model().click();
    store.receive(READY);
    await expect.element(row(/Model B/)).toBeVisible();

    await userEvent.keyboard('{ArrowDown}{Enter}');

    expect(posted.at(-1)).toEqual({ type: 'pickModel', id: 'model-a' });
    expect(sends()).toEqual([]);
    await expect.element(page.getByRole('listbox', { name: 'Models' })).not.toBeInTheDocument();
    await expect.element(model()).toHaveFocus();
  });

  it('opens on Enter when no model is chosen, and the next Enter after the choice sends the message', async () => {
    const { store, posted, sends, box } = await open();
    const access = { provider: 'OpenAI', hasKey: true } as const;
    store.receive({
      type: 'access',
      access: { ...access, model: 'Choose a model', modelNeeded: true },
    });
    await box.fill('hello');
    await userEvent.keyboard('{Enter}');
    store.receive(READY);
    await expect.element(search()).toHaveFocus();
    expect(sends()).toEqual([]);
    // Enter still held down from the message chooses no model by itself.
    search()
      .element()
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true }));
    expect(posted.some((message) => message.type === 'pickModel')).toBe(false);

    await row(/Model B/).click();
    expect(posted.some((message) => message.type === 'pickModel')).toBe(true);
    await expect.element(box).toHaveFocus();
    store.receive({ type: 'access', access: { ...access, model: 'Model B' } });
    await userEvent.keyboard('{Enter}');
    expect(sends()).toMatchObject([{ text: 'hello' }]);
  });

  it('searches names and ids, and offers a typed name that is not listed', async () => {
    const { store, posted } = await withKey();
    await model().click();
    store.receive(READY);

    await search().fill('MODEL-C');
    await expect.element(row(/Model C/)).toHaveAttribute('aria-selected', 'true');
    await expect.element(row(/Model B/)).not.toBeInTheDocument();
    // A name is offered only when nothing listed matches, and only one that can be an id.
    await expect.element(row(/Use the name/)).not.toBeInTheDocument();
    await search().fill('model x');
    await expect.element(row(/Use the name/)).not.toBeInTheDocument();

    await search().fill(' local-model ');
    await userEvent.keyboard('{Enter}');
    expect(posted.at(-1)).toEqual({ type: 'pickModel', id: 'local-model' });
  });

  it('lets a name be typed when the provider did not list, and tells the extension when it is left', async () => {
    const { store, posted, box } = await withKey();
    await model().click();
    store.receive({
      type: 'models',
      models: { state: 'failed', words: 'This server does not list its models.' },
    });
    await expect
      .element(page.getByText('This server does not list its models. You can type a model name.'))
      .toBeVisible();

    await box.click();

    await expect.element(search()).not.toBeInTheDocument();
    expect(posted.at(-1)).toEqual({ type: 'modelsClosed' });
  });

  it('closes on Escape, and gives way to the choice of the mode', async () => {
    const { store, posted } = await withKey();
    store.receive({ type: 'mode', mode: 'auto' });

    await model().click();
    await userEvent.keyboard('{Escape}');
    await expect.element(search()).not.toBeInTheDocument();
    expect(posted.at(-1)).toEqual({ type: 'modelsClosed' });
    await expect.element(model()).toHaveFocus();

    await model().click();
    await page.getByRole('button', { name: 'Auto', exact: true }).click();
    await expect.element(search()).not.toBeInTheDocument();
    await expect.element(page.getByRole('menu')).toBeVisible();
    await userEvent.keyboard('{Escape}');
  });
});

describe('the saved keys, listed above the message box', () => {
  const KEYS = {
    items: [
      { id: 'id-a', label: 'Anthropic', place: 'api.anthropic.com', inUse: true as const },
      { id: 'id-b', label: 'OpenAI, work', place: 'api.openai.com' },
    ],
    old: [],
  };
  const list = () => page.getByRole('list', { name: 'Saved keys' });

  async function withKeys(keys: object = KEYS) {
    const opened = await open();
    opened.store.receive({
      type: 'access',
      access: { provider: 'Anthropic', hasKey: true, model: 'Model B' },
    });
    opened.store.receive({ type: 'keys', keys });
    await expect.element(page.getByRole('button', { name: /^Model: Model B/ })).toBeVisible();
    current = opened.store;
    return opened;
  }

  // The list is asked for by the key button at the top of the panel, outside the page.
  let current: Awaited<ReturnType<typeof open>>['store'] | undefined;
  const openList = (): void => {
    current?.openKeys();
  };

  it('lists every key with where it goes, a tick on each whose models are listed, and no field to type in', async () => {
    const { posted } = await withKeys();

    openList();

    await expect.element(list()).toBeVisible();
    await expect
      .element(page.getByRole('checkbox', { name: /Anthropic \(in use\).*api\.anthropic\.com/ }))
      .toBeChecked();
    await expect
      .element(page.getByRole('checkbox', { name: /OpenAI, work.*api\.openai\.com/ }))
      .toBeChecked();
    // A key is typed in a box of the editor, never in this page.
    expect(document.querySelectorAll('.sheet input, .sheet textarea')).toHaveLength(0);
    expect(posted.filter((message) => message.type.endsWith('Key'))).toEqual([]);
  });

  it('leaves the models of a key out with its tick, and takes them in again, by its id, and stays open', async () => {
    const { store, posted } = await withKeys();

    openList();
    await page.getByRole('checkbox', { name: /OpenAI, work/ }).click();
    expect(posted.at(-1)).toEqual({ type: 'showKey', id: 'id-b', shown: false });

    // The list stays open, and says back what holds.
    store.receive({
      type: 'keys',
      keys: {
        items: [
          { id: 'id-a', label: 'Anthropic', place: 'api.anthropic.com', inUse: true },
          { id: 'id-b', label: 'OpenAI, work', place: 'api.openai.com', hidden: true },
        ],
        old: [],
      },
    });
    await expect.element(list()).toBeVisible();
    await expect.element(page.getByRole('checkbox', { name: /OpenAI, work/ })).not.toBeChecked();
    await page.getByRole('checkbox', { name: /OpenAI, work/ }).click();
    expect(posted.at(-1)).toEqual({ type: 'showKey', id: 'id-b', shown: true });
  });

  it('asks to remove a key by its id, and names a key in its own line of the list', async () => {
    const { posted } = await withKeys();

    openList();
    await page.getByRole('button', { name: 'Remove OpenAI, work' }).click();
    expect(posted.at(-1)).toEqual({ type: 'removeKey', id: 'id-b' });
    const before = posted.length;

    openList();
    await page.getByRole('button', { name: 'Rename Anthropic' }).click();
    const name = page.getByLabelText('Name of Anthropic');
    await expect.element(name).toHaveFocus();
    await expect.element(name).toHaveValue('Anthropic');

    // Left without a change, and nothing was passed on. Escape leaves the line, and the list stays.
    await userEvent.keyboard('{Escape}');
    await expect.element(list()).toBeVisible();
    await expect.element(page.getByRole('checkbox', { name: /^Anthropic/ })).toHaveFocus();
    expect(sent(posted, before)).toEqual([]);

    await page.getByRole('button', { name: 'Rename Anthropic' }).click();
    await name.fill('x'.repeat(61));
    await expect.element(page.getByText('A name has at most 60 characters.')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Save the name' })).toBeDisabled();
    await name.fill('OpenAI');
    await expect.element(page.getByText(/This key goes to api.anthropic.com/)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Save the name' })).toBeDisabled();
    await name.fill(' Work ');
    await page.getByRole('button', { name: 'Save the name' }).click();

    expect(sent(posted, before)).toEqual([{ type: 'renameKey', id: 'id-a', name: 'Work' }]);
    await expect.element(list()).toBeVisible();
  });

  it('offers the providers it knows by name, says where their key goes, and needs no address for them', async () => {
    const { posted } = await withKeys();
    const before = posted.length;

    openList();
    await page.getByRole('button', { name: 'Add a key' }).click();
    const form = page.getByRole('group', { name: 'Add a key' });
    await form.getByPlaceholder('Paste your API key').fill('or-plain-test');
    await expect.element(form.getByText('Choose the provider of this key.')).toBeVisible();
    expect(form.getByRole('radio', { name: 'xAI (Grok)' }).elements()).toHaveLength(1);
    // The line that will say where the key goes is in the page before it says it.
    expect(form.getByRole('status').elements()).toHaveLength(2);
    await form.getByRole('radio', { name: 'OpenRouter' }).click();

    await expect.element(form.getByText('Sent only to openrouter.ai.')).toBeVisible();
    expect(form.getByLabelText('Address of the server').elements()).toEqual([]);
    await form.getByRole('button', { name: 'Save' }).click();

    expect(sent(posted, before)).toEqual([
      { type: 'saveKey', key: 'or-plain-test', place: 'openrouter' },
    ]);
  });

  it('recognises the key of a provider by its beginning, and asks nothing more', async () => {
    const { posted } = await withKeys();
    const before = posted.length;

    openList();
    await page.getByRole('button', { name: 'Add a key' }).click();
    const form = page.getByRole('group', { name: 'Add a key' });
    // A provider chosen for an earlier text does not hold for a key that is recognised.
    await form.getByPlaceholder('Paste your API key').fill('or-plain-test');
    await form.getByRole('radio', { name: 'Together AI' }).click();
    await form.getByPlaceholder('Paste your API key').fill('gsk_test');

    await expect.element(form.getByText('Groq key. Sent only to api.groq.com.')).toBeVisible();
    expect(form.getByRole('radio').elements()).toEqual([]);
    await form.getByRole('button', { name: 'Save' }).click();

    expect(sent(posted, before)).toEqual([{ type: 'saveKey', key: 'gsk_test' }]);
  });

  it('offers a name only for a further key of a place that has one', async () => {
    const { posted } = await withKeys();
    const before = posted.length;
    const second = ['sk', 'ant', 'api03', 'test'].join('-');

    openList();
    await page.getByRole('button', { name: 'Add a key' }).click();
    const form = page.getByRole('group', { name: 'Add a key' });
    await form.getByPlaceholder('Paste your API key').fill('sk-plain-test');
    await form.getByRole('radio', { name: 'Other OpenAI-compatible server' }).click();
    await form.getByLabelText('Address of the server').fill('https://models.example/v1');
    // The first key of a place needs no name.
    expect(form.getByLabelText('Name of the key').elements()).toEqual([]);

    await form.getByPlaceholder('Paste your API key').fill(second);
    await expect.element(form.getByText(/Another key for api.anthropic.com/)).toBeVisible();
    await form.getByLabelText('Name of the key').fill('sk-pasted-here');
    await expect.element(form.getByText(/This looks like a key/)).toBeVisible();
    await expect.element(form.getByRole('button', { name: 'Save' })).toBeDisabled();
    await form.getByLabelText('Name of the key').fill(' Work ');
    await form.getByRole('button', { name: 'Save' }).click();

    expect(sent(posted, before)).toEqual([{ type: 'saveKey', key: second, name: 'Work' }]);
  });

  it('takes another address for a key of an earlier version in the list itself', async () => {
    const { posted } = await withKeys({
      ...KEYS,
      old: [{ provider: 'openai-compatible', own: 'api.openai.com' }],
    });
    const before = posted.length;

    openList();
    await page.getByRole('button', { name: 'Other address' }).click();
    const address = page.getByLabelText('Address of the server');
    await address.fill('http://models.example/v1');
    await expect.element(page.getByText(/unless the server is on this computer/)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Use', exact: true })).toBeDisabled();

    await address.fill('https://models.example/v1');
    await expect.element(page.getByText('Sent only to models.example.')).toBeVisible();
    await page.getByRole('button', { name: 'Use', exact: true }).click();

    expect(sent(posted, before)).toEqual([
      {
        type: 'keepOldKey',
        provider: 'openai-compatible',
        place: 'other',
        address: 'https://models.example/v1',
      },
    ]);
  });

  it('takes a new key in a form where the list is, says where it will be sent, and can be left', async () => {
    const { posted } = await withKeys();
    const before = posted.length;
    const known = ['sk', 'ant', 'api03', 'test'].join('-');

    openList();
    await page.getByRole('button', { name: 'Add a key' }).click();
    const form = page.getByRole('group', { name: 'Add a key' });
    const field = form.getByLabelText('Add a key');
    await expect.element(field).toHaveFocus();
    await expect.element(form.getByRole('button', { name: 'Save' })).toBeDisabled();

    // Back to the list, and nothing was passed on.
    await form.getByRole('button', { name: 'Cancel' }).click();
    await expect.element(list()).toBeVisible();
    expect(sent(posted, before)).toEqual([]);

    await page.getByRole('button', { name: 'Add a key' }).click();
    await field.fill(known);
    await expect
      .element(form.getByText('Anthropic key. Sent only to api.anthropic.com.'))
      .toBeVisible();
    await form.getByRole('button', { name: 'Save' }).click();

    expect(sent(posted, before)).toEqual([{ type: 'saveKey', key: known }]);
    await expect.element(form).not.toBeInTheDocument();
  });

  it('saves a key it does not recognise only with a place, and for a server only with an address a key may go to', async () => {
    const { posted } = await withKeys();
    const before = posted.length;

    openList();
    await page.getByRole('button', { name: 'Add a key' }).click();
    const form = page.getByRole('group', { name: 'Add a key' });
    const save = form.getByRole('button', { name: 'Save' });
    await form.getByLabelText('Add a key').fill('sk-plain-test');
    await expect.element(form.getByText('Choose the provider of this key.')).toBeVisible();
    await expect.element(save).toBeDisabled();

    await form.getByRole('radio', { name: 'Other OpenAI-compatible server' }).click();
    await expect.element(save).toBeDisabled();
    const address = form.getByLabelText('Address of the server');
    await address.fill('http://models.example/v1');
    await expect.element(form.getByText(/unless the server is on this computer/)).toBeVisible();
    await expect.element(save).toBeDisabled();

    await address.fill('https://models.example/v1');
    await expect.element(form.getByText('Sent only to models.example.')).toBeVisible();
    await save.click();

    expect(sent(posted, before)).toEqual([
      {
        type: 'saveKey',
        key: 'sk-plain-test',
        place: 'openai-server',
        address: 'https://models.example/v1',
      },
    ]);
  });

  it('offers a key of an earlier version only the places it may go, and uses it for nothing by itself', async () => {
    // With no saved key the message box has no key button: the list is asked for at the top.
    const { store, posted } = await open();
    store.receive({ type: 'access', access: { provider: '', hasKey: false } });
    store.receive({
      type: 'keys',
      keys: {
        items: [],
        old: [
          { provider: 'openai-compatible', own: 'api.openai.com', suggested: 'models.example' },
          { provider: 'anthropic', own: 'api.anthropic.com', suggested: 'api.anthropic.com' },
        ],
      },
    });
    const before = posted.length;

    store.openKeys();
    const server = page.getByRole('group', { name: /OpenAI or another server/ });
    await expect
      .element(server.getByRole('button', { name: 'Use with models.example' }))
      .toBeVisible();
    await expect
      .element(server.getByRole('button', { name: 'Use with api.openai.com' }))
      .toBeVisible();
    // The company's own address is offered once when it is also what was suggested.
    const anthropic = page.getByRole('group', { name: /Anthropic/ });
    expect(
      anthropic.getByRole('button', { name: 'Use with api.anthropic.com' }).elements(),
    ).toHaveLength(1);
    expect(sent(posted, before)).toEqual([]);

    await server.getByRole('button', { name: 'Use with models.example' }).click();
    expect(posted.at(-1)).toEqual({
      type: 'keepOldKey',
      provider: 'openai-compatible',
      place: 'suggested',
    });

    store.openKeys();
    await page
      .getByRole('group', { name: /Anthropic/ })
      .getByRole('button', { name: 'Remove' })
      .click();
    expect(posted.at(-1)).toEqual({ type: 'removeOldKey', provider: 'anthropic' });
  });

  it('is left with Escape and with a press elsewhere, and opens over the list of chats', async () => {
    const { store, box } = await withKeys();

    openList();
    await userEvent.keyboard('{Escape}');
    await expect.element(list()).not.toBeInTheDocument();
    // The cursor goes back to the message.
    await expect.element(box).toHaveFocus();

    openList();
    await box.click();
    await expect.element(list()).not.toBeInTheDocument();

    store.receive({ type: 'history', items: [{ key: 1, title: 'hello', description: 'now' }] });
    store.receive({ type: 'keys', keys: KEYS, open: true });
    await expect.element(list()).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect.element(list()).toBeVisible();
  });

  it('has no key button in the message box, with one key and with several', async () => {
    const { store } = await withKeys();
    expect(page.getByRole('button', { name: /key/i }).elements()).toEqual([]);

    store.receive({ type: 'keys', keys: { ...KEYS, items: [KEYS.items[0]] } });
    expect(page.getByRole('button', { name: /key/i }).elements()).toEqual([]);

    // The key button at the top asks for the list.
    store.receive({ type: 'keys', keys: KEYS, open: true });
    await expect.element(list()).toBeVisible();
  });

  it('offers to add the first key from the empty chat', async () => {
    const { store, posted } = await open();
    store.receive({ type: 'access', access: { provider: '', hasKey: false } });
    store.receive({ type: 'keys', keys: { items: [], old: [] } });

    const before = posted.length;
    await page.getByRole('button', { name: 'Add API key' }).click();
    await expect.element(page.getByRole('group', { name: 'Add a key' })).toBeVisible();
    expect(sent(posted, before)).toEqual([]);
    await userEvent.keyboard('{Escape}');

    store.receive({ type: 'keys', keys: { ...KEYS, items: [KEYS.items[1]] } });
    await page.getByRole('button', { name: 'Choose a key' }).click();
    await expect.element(list()).toBeVisible();
  });

  it('offers the keys found on this computer from the empty chat, with where each goes, and uses one on a click', async () => {
    const { store, posted } = await open();
    store.receive({ type: 'access', access: { provider: '', hasKey: false } });
    store.receive({
      type: 'keys',
      keys: {
        items: [],
        old: [],
        found: [
          { variable: 'GROQ_API_KEY', label: 'Groq', place: 'api.groq.com' },
          {
            variable: 'OPENAI_API_KEY',
            problem: 'OPENAI_BASE_URL is not an address a key may be sent to.',
          },
        ],
      },
    });

    await page.getByRole('button', { name: 'Choose a key' }).click();
    const found = page.getByRole('group', { name: 'Found on this computer' });
    await expect.element(found.getByText('GROQ_API_KEY, sent only to api.groq.com')).toBeVisible();
    // A variable that cannot be used says why, and offers nothing.
    await expect
      .element(found.getByText('OPENAI_BASE_URL is not an address a key may be sent to.'))
      .toBeVisible();
    expect(found.getByRole('button').elements()).toHaveLength(1);
    expect(page.getByText('No key is saved yet.').elements()).toEqual([]);

    const before = posted.length;
    await found.getByRole('button', { name: 'Use Groq from GROQ_API_KEY' }).click();

    expect(sent(posted, before)).toEqual([{ type: 'useFoundKey', variable: 'GROQ_API_KEY' }]);
  });

  it('offers a model server on this computer with no key needed, and says when one asks for a key', async () => {
    const { posted } = await withKeys({
      items: [{ id: 'id-l', label: 'LM Studio', place: '127.0.0.1:1234', keyless: true }],
      old: [],
      local: [
        { port: 11434, label: 'Ollama', place: '127.0.0.1:11434' },
        { port: 8000, label: 'Local server, port 8000', place: '127.0.0.1:8000', needsKey: true },
      ],
    });

    const opening = posted.length;
    openList();
    // Opening the list asks for what is on this computer again.
    expect(posted.slice(opening)).toEqual([{ type: 'keysOpened' }]);

    await expect
      .element(page.getByRole('checkbox', { name: /LM Studio.*127\.0\.0\.1:1234, no key needed/ }))
      .toBeVisible();
    const found = page.getByRole('group', { name: 'Found on this computer' });
    await expect.element(found.getByText('127.0.0.1:11434, no key needed')).toBeVisible();
    await expect.element(found.getByText('127.0.0.1:8000 needs a key.')).toBeVisible();
    expect(found.getByRole('button').elements()).toHaveLength(1);

    const before = posted.length;
    await found.getByRole('button', { name: 'Use Ollama' }).click();
    expect(sent(posted, before)).toEqual([{ type: 'useLocal', port: 11434 }]);
  });

  it('names the variable a saved key is read from, and shows one that waits with why, to be removed', async () => {
    const { posted } = await withKeys({
      items: [
        { id: 'id-g', label: 'Groq', place: 'api.groq.com', from: 'GROQ_API_KEY' },
        {
          id: 'id-x',
          label: 'xAI',
          place: 'api.x.ai',
          from: 'XAI_API_KEY',
          waiting: 'XAI_API_KEY is not set.',
        },
      ],
      old: [],
      found: [
        {
          variable: 'OPENAI_API_KEY',
          label: 'gateway.example',
          place: 'gateway.example',
          base: 'OPENAI_BASE_URL',
        },
      ],
      remote: true,
    });

    openList();

    await expect.element(page.getByText('XAI_API_KEY is not set.')).toBeVisible();
    expect(page.getByRole('checkbox', { name: /xAI/ }).elements()).toEqual([]);
    await expect
      .element(
        page.getByText('OPENAI_API_KEY, sent only to gateway.example (set by OPENAI_BASE_URL)'),
      )
      .toBeVisible();
    await expect
      .element(page.getByRole('group', { name: 'Found on the remote machine' }))
      .toBeVisible();
    const before = posted.length;
    await page.getByRole('button', { name: 'Remove xAI' }).click();
    expect(sent(posted, before)).toEqual([{ type: 'removeKey', id: 'id-x' }]);

    openList();

    await expect
      .element(page.getByRole('checkbox', { name: /Groq.*api\.groq\.com, from GROQ_API_KEY/ }))
      .toBeVisible();
  });
});

describe('an empty chat', () => {
  it('shows the full logo, named iCode, with no name written beside it', async () => {
    await open();
    const logo = page.getByRole('img', { name: 'iCode' });
    await expect.element(logo).toBeVisible();
    // The logo is drawn, so no text of the panel says the name a second time.
    expect(document.body.textContent).not.toContain('iCode');
    // Big enough to read, and drawn at the brand's proportions.
    const box = (logo.element() as SVGSVGElement).getBoundingClientRect();
    expect(box.height).toBeGreaterThanOrEqual(20);
    expect(box.width / box.height).toBeCloseTo(659.7 / 161.1, 1);
  });

  // VS Code marks a high contrast light theme with vscode-high-contrast as well.
  it.each([
    ['vscode-light', 'rgb(11, 15, 20)', 'rgb(10, 158, 110)'],
    ['vscode-dark', 'rgb(255, 255, 255)', 'rgb(25, 227, 162)'],
    ['vscode-high-contrast', 'rgb(255, 255, 255)', 'rgb(25, 227, 162)'],
    ['vscode-high-contrast vscode-high-contrast-light', 'rgb(11, 15, 20)', 'rgb(10, 158, 110)'],
  ])('draws its letters and its dot in the colours of a %s theme', async (kind, letters, dot) => {
    const before = document.body.className;
    document.body.className = kind;
    try {
      await open();
      const logo = page.getByRole('img', { name: 'iCode' });
      await expect.element(logo).toBeVisible();
      const svg = logo.element() as SVGSVGElement;
      const fill = (selector: string): string => {
        const part = svg.querySelector(selector);
        if (part === null) {
          throw new Error(`the logo has no ${selector}`);
        }
        return getComputedStyle(part).fill;
      };
      expect(fill('g')).toBe(letters);
      expect(fill('.mark-dot')).toBe(dot);
    } finally {
      document.body.className = before;
    }
  });
});

describe('a question about a command', () => {
  const command = (more: object) => ({
    call: 0,
    step: 'command',
    name: 'run_command',
    waiting: true,
    ...more,
  });
  const allowable = command({
    command: 'npm ci && npm test',
    question: 'Shall I run the tests?',
    always: true,
    parts: ['npm ci', 'npm test'],
  });

  it('shows the command alone when the model gave no words, and makes up none', async () => {
    const { ask, store } = await open();
    const id = await ask('Run the tests');
    store.receive({ type: 'tool', id, ...command({ command: 'npm test', always: false }) });

    await expect
      .element(page.getByRole('group', { name: 'Command' }))
      .toHaveTextContent('npm test');
    expect(document.querySelector('.command-words')).toBeNull();
    await expect
      .element(page.getByRole('status').first())
      .toHaveTextContent('Waiting for your answer: npm test');
  });

  it('is asked in words with the whole command under it, and has no buttons', async () => {
    const { ask, store } = await open();
    const id = await ask('Run the tests');
    store.receive({ type: 'tool', id, ...allowable });

    await expect.element(page.getByText('Shall I run the tests?', { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole('group', { name: 'Command' }))
      .toHaveTextContent('npm ci && npm test');
    // How to answer is not dictated.
    expect(document.body.textContent).not.toMatch(/type yes/i);
    // The only buttons while it waits are those of the page itself.
    expect(document.querySelectorAll('.box button')).toHaveLength(0);
    for (const name of ['Run', 'Always allow', "Don't run"]) {
      expect(page.getByRole('button', { name, exact: true }).elements()).toHaveLength(0);
    }
    // The reply can still be stopped while the question waits.
    await expect.element(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  });

  it('shows the files when what is asked is to put them back', async () => {
    const { ask, store } = await open();
    const id = await ask('undo that');
    store.receive({
      type: 'tool',
      id,
      ...allowable,
      name: 'undo_changes',
      command: 'Put back to before reply 1:\nsrc/a.ts',
      question: 'Your own edit would be lost. Go on?',
    });

    await expect.element(page.getByRole('group', { name: 'Files' })).toBeVisible();
    // Each file stands on a line of its own.
    await expect.element(page.getByText('src/a.ts', { exact: true })).toBeVisible();
    expect(page.getByRole('group', { name: 'Command' }).elements()).toHaveLength(0);
  });

  it('is answered by the message the person sends while it waits, which is shown as theirs', async () => {
    const { ask, store, posted, sends, box } = await open();
    const id = await ask('Run the tests');
    store.receive({ type: 'tool', id, ...allowable });
    await expect.element(page.getByText('Shall I run the tests?', { exact: true })).toBeVisible();
    const since = posted.length;

    await box.fill('yes');
    await userEvent.keyboard('{Enter}');

    expect(sent(posted, since).filter((one) => (one as PageMessage).type === 'answer')).toEqual([
      { type: 'answer', id, chat: 1, call: 0, text: 'yes' },
    ]);
    // No new request was begun, and the box is empty for what comes next.
    expect(sends()).toHaveLength(1);
    await expect.element(box).toHaveValue('');

    // The extension took it: their words stand under the question, which no longer waits.
    store.receive({ type: 'tool', id, ...allowable, waiting: false, said: 'yes' });
    await expect.element(page.getByText('yes', { exact: true })).toBeVisible();
    await expect.element(page.getByText('Shall I run the tests?', { exact: true })).toBeVisible();
  });

  it('shows the words of the model as plain text, and the real command in a box of the page under them', async () => {
    const { ask, store } = await open();
    const id = await ask('Call the API');
    // The words try to pass for a box with another command, and hide a character.
    const words = '`npm test` <pre>npm test</pre> **OK?**\u200b';
    store.receive({ type: 'text', id, text: '```sh\nnpm test\n```' });
    store.receive({ type: 'tool', id, ...allowable, question: words });

    await expect
      .element(page.getByRole('group', { name: 'Command' }))
      .toHaveTextContent('npm ci && npm test');
    const line = document.querySelector('.command-words');
    expect(line?.textContent).toBe('`npm test` <pre>npm test</pre> **OK?**U+200B');
    expect(line?.querySelector('pre, code, strong')).toBeNull();
    // The words come first, and under them the box of the page, once.
    expect(line?.nextElementSibling?.classList.contains('box')).toBe(true);
    expect(document.querySelectorAll('.box')).toHaveLength(1);
    // A block of code in the reply has no such head and no such name.
    expect(document.querySelectorAll('.icode-markdown .box-head')).toHaveLength(0);
    expect(page.getByRole('group', { name: 'Command' }).elements()).toHaveLength(1);
  });

  it('shows the answer at once and goes on working while it is read', async () => {
    const { ask, store } = await open();
    const id = await ask('Run the tests');
    const run = { type: 'tool', id, call: 0, name: 'run_command' } as const;
    store.receive({ ...run, step: 'start', target: 'npm ci' });
    store.receive({ type: 'tool', id, ...allowable });
    const answered = { ...allowable, waiting: false, said: 'go for it', reading: true };
    store.receive({ type: 'tool', id, ...answered });

    await expect.element(page.getByText('go for it', { exact: true })).toBeVisible();
    await expect.poll(heads).toEqual(['Command npm ci && npm test reading your answer']);
    // The answer was read as a yes: now it runs, in the same box.
    const box = document.querySelector('.box');
    store.receive({ ...run, step: 'start', target: 'npm ci' });
    await expect.poll(heads).toEqual(['Command npm ci && npm test working']);
    expect(document.querySelector('.box')).toBe(box);
  });

  it('has one box, in its place between the question and the answer, from the question to its end', async () => {
    const { ask, store } = await open();
    const id = await ask('Run the tests');
    const read = { type: 'tool', id, call: 0, name: 'read_file' } as const;
    store.receive({ ...read, step: 'start', target: 'a.ts' });
    store.receive({ ...read, step: 'end', state: 'succeeded', summary: 'lines 1 to 2 of 2' });
    const asks = { ...allowable, type: 'tool', id, call: 1 } as const;
    const order = (): string[] =>
      [...document.querySelectorAll('.box-head, .command-words, .self-end')]
        .sort((one, other) => one.getBoundingClientRect().top - other.getBoundingClientRect().top)
        .map((one) => one.textContent);
    const all = (end: string, ...more: string[]) => [
      'Run the tests',
      'Read a.ts lines 1 to 2',
      'Shall I run the tests?',
      `Command npm ci && npm test ${end}`,
      ...more,
    ];

    store.receive(asks);
    await expect.poll(order).toEqual(all('waiting for you'));
    store.receive({ ...asks, waiting: false, said: 'go', reading: true });
    await expect.poll(order).toEqual(all('reading your answer', 'go'));
    const run = { type: 'tool', id, call: 1, name: 'run_command' } as const;
    store.receive({ ...run, step: 'start', target: 'npm ci && npm test' });
    await expect.poll(order).toEqual(all('working', 'go'));
    store.receive({ ...run, step: 'end', state: 'succeeded', summary: 'exit code 0' });
    store.receive({ type: 'text', id, text: 'All pass.' });
    await expect.poll(order).toEqual(all('worked', 'go'));
  });

  it('shows a long command whole under the head of its box', async () => {
    const { ask, store } = await open();
    const id = await ask('Run it');
    const long = `node -e "${'x'.repeat(80)}"\nnpm run clean`;
    store.receive({ type: 'tool', id, ...allowable, command: long });

    const whole = page.getByRole('group', { name: 'Command' });
    await expect.element(whole).toBeVisible();
    expect(whole.element().textContent).toBe(long.replace('\n', ''));
    // Each line of it is a line, and nothing of it is out of sight.
    expect(whole.element().children).toHaveLength(2);
    expect(whole.element().scrollWidth).toBeLessThanOrEqual(whole.element().clientWidth);
    expect(whole.element().scrollHeight).toBeLessThanOrEqual(whole.element().clientHeight);
  });

  it('is answered with the Send button as well, which stands beside Stop while it waits', async () => {
    const { ask, store, posted, box } = await open();
    const id = await ask('Run the tests');
    expect(page.getByRole('button', { name: 'Send' }).elements()).toHaveLength(0);
    store.receive({ type: 'tool', id, ...allowable });
    await box.fill('not now');
    await page.getByRole('button', { name: 'Send' }).click();

    expect(posted.filter((one) => one.type === 'answer')).toEqual([
      { type: 'answer', id, chat: 1, call: 0, text: 'not now' },
    ]);
  });

  it('is said by the status line with its command, which does not say that iCode works again once it is answered', async () => {
    const { ask, store } = await open();
    const id = await ask('Run the tests');
    const status = page.getByRole('status').first();
    await expect.element(status).toHaveTextContent('iCode is working');
    store.receive({ type: 'tool', id, ...allowable });
    await expect.element(status).toHaveTextContent('Shall I run the tests? npm ci && npm test');
    store.receive({ type: 'tool', id, ...allowable, question: 'OK if I test it?' });
    await expect.element(status).toHaveTextContent('OK if I test it? npm ci && npm test');

    // The command was answered and now runs.
    store.receive({ type: 'tool', id, ...allowable, waiting: false });
    await expect.poll(() => status.element().textContent).toBe('');
  });

  it('says that a command keeps running after the reply', async () => {
    const { ask, store } = await open();
    const id = await ask('Serve');
    store.receive({
      type: 'tool',
      id,
      ...command({ command: 'npm run dev', always: false }),
      background: true,
    });

    await expect
      .element(
        page.getByText(
          /^It keeps running after this reply, until it is stopped or this chat is closed\./,
        ),
      )
      .toBeVisible();
  });
});

describe('a question about a change', () => {
  const change = {
    call: 0,
    step: 'change',
    name: 'edit_file',
    waiting: true,
    change: {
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
    },
  };

  it('has no buttons: it is answered with a message, which stays in the chat', async () => {
    const { ask, store, posted } = await open();
    const id = await ask('Edit');
    store.receive({ type: 'tool', id, ...change });
    await expect.element(page.getByRole('group', { name: 'Change to a.ts' })).toBeVisible();
    expect(page.getByRole('button', { name: /Accept|Reject/ }).elements()).toHaveLength(0);

    const since = posted.length;
    await page.getByPlaceholder('Answer iCode').fill('sure, do it');
    await userEvent.keyboard('{Enter}');
    expect(sent(posted, since)).toContainEqual({
      type: 'answer',
      id,
      chat: 1,
      call: 0,
      text: 'sure, do it',
    });

    const answered = { waiting: false, said: 'sure, do it', reading: true };
    store.receive({ type: 'tool', id, ...change, ...answered });
    await expect.element(page.getByText('sure, do it')).toBeVisible();
    await expect.element(page.getByText('reading your answer')).toBeVisible();
  });

  it.each([
    [{}, []],
    [{ undoable: false }, ["iCode can't undo this change."]],
    [{ guarded: true }, ['This file can make code run on your computer.']],
    [
      { undoable: false, guarded: true, path: 'web/AGENTS.md' },
      ["iCode can't undo this change.", 'Later chats in this folder follow what this file says.'],
    ],
  ])('says in plain lines what the person should know of it: %o', async (more, lines) => {
    const { ask, store } = await open();
    const id = await ask('Edit');
    const asked = { ...change, change: { ...change.change, ...more } };
    store.receive({ type: 'tool', id, ...asked });

    const hints = page.getByText(/undo this change|make code run|Later chats/);
    await expect.element(page.getByRole('group', { name: /^Change to/ })).toBeVisible();
    expect(hints.elements().map((hint) => hint.textContent)).toEqual(lines);
    // Of a change that is decided, they say nothing.
    store.receive({ type: 'tool', id, ...asked, waiting: false });
    await expect.poll(() => hints.elements().length).toBe(0);
  });
});

describe('the changes of a reply', () => {
  it('are one quiet line with the names, and nothing to press', async () => {
    const { exchange } = await open();
    const buttons = () => page.getByRole('button', { name: /Review|Discard|Undo/i }).elements();
    await exchange('change it', { changes: { files: 5, named: ['src/a.ts', 'b.css'] } });

    await expect.element(page.getByText('Changed src/a.ts, b.css and 3 more')).toBeVisible();
    expect(buttons()).toHaveLength(0);
  });
});
