import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { flushSync } from 'react-dom';
import { App } from './App';
import { SAY_STEP_AFTER_MS } from './chat/screenReader';
import { QUIET_AFTER_MS } from './tools/boxes';
import { TEXT_PAUSE_MS } from './chat/statusLine';
import { STAYS } from './chat/replyRows';
import { ChatStore, type PageMessage } from './store';
import './styles.css';
import { CLOCK_AFTER_MS } from './chat/timing';

/** The choice of whose a key is, in the form for a new key. */
const provider = (form: ReturnType<typeof page.getByRole>) =>
  form.getByRole('combobox', { name: 'Provider of the key' });

/** What the page asked of the extension since a point, leaving out that the key list was opened. */
function sent(posted: readonly unknown[], since: number): unknown[] {
  return posted.slice(since).filter((one) => (one as { type?: unknown }).type !== 'keysOpened');
}

// These tests run in a real browser, with real key presses, pointer moves and
// focus.

/** Whether the person is in the page, and not in another part of the window. */
let inPage = true;

beforeAll(() => {
  // Of the pages a browser has open, one at a time has the focus. Each test says itself who has it.
  vi.spyOn(document, 'hasFocus').mockImplementation(() => inPage);
});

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

/**
 * More places than this in a row are a movement: a jump has two. How many there
 * are between depends on how many frames the computer draws.
 */
const MOVES = 2;

describe('a page that waits for its first chat', () => {
  it('shows nothing of an empty chat until it is known to be one, and can be typed in', async () => {
    const store = new ChatStore(() => undefined);
    await render(
      <div style={{ height: '100vh' }}>
        <App store={store} />
      </div>,
    );
    store.receive({ type: 'access', access: { provider: '', hasKey: false } });
    const logo = page.getByRole('img', { name: 'iCode', includeHidden: true });
    const box = page.getByRole('textbox', { name: 'Message' });
    await expect.element(page.getByText('Add an API key to start.')).not.toBeVisible();
    await expect.element(logo).not.toBeVisible();
    await box.fill('typed early');
    const place = box.element().getBoundingClientRect().top;

    // It takes very long: an empty chat is shown.
    for (const wait of document.querySelector('.welcome')?.getAnimations() ?? []) {
      wait.finish();
    }
    await expect.element(logo).toBeVisible();

    store.receive({
      type: 'show',
      seq: 1,
      key: 1,
      entries: [{ kind: 'user', text: 'Where is the total made?' }],
      draft: '',
      carry: false,
    });
    await expect.element(page.getByText('Where is the total made?')).toBeVisible();
    await expect.element(logo).not.toBeInTheDocument();
    await expect.element(box).toHaveValue('typed early');
    expect(box.element().getBoundingClientRect().top).toBe(place);

    store.receive({ type: 'show', seq: 2, key: 2, entries: [], draft: '', carry: false });
    await expect.element(logo).toBeVisible();
  });
});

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
    const read = { type: 'tool', id, call: 0, name: 'read_file', target: 'a.ts' } as const;
    store.receive({ ...read, step: 'start' });
    await focus(page.getByRole('button', { name: 'a.ts' }));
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

/** The text of each element, from top to bottom. */
const textsOf = (selector: string): string[] =>
  [...document.querySelectorAll(selector)].map((one) => one.textContent);

/** The heads of the boxes, from top to bottom. */
const heads = (): string[] => textsOf('.box-head');

/** What the status says. It is for the eye: a screen reader is told by a part of its own. */
const status = (): string => textsOf('.status-words').at(-1) ?? '';

/** The lines of code in sight, without their signs. */
const codeLines = (): string[] => {
  const view = document.querySelector('.code');
  const box = view?.getBoundingClientRect();
  return [...(view?.querySelectorAll('.code-line') ?? [])]
    .filter((row) => {
      const at = row.getBoundingClientRect();
      const middle = (at.top + at.bottom) / 2;
      return box !== undefined && middle > box.top && middle < box.bottom;
    })
    .map((row) => row.textContent.replace(/^(\+|\u2212| ) /, '').trim());
};

/** A conversation as a saved chat gives it. */
const show = (store: ChatStore, entries: readonly object[], key = 9): void => {
  store.receive({ type: 'show', seq: key, key, entries, draft: '', carry: false });
};
const step = (call: number, name: string, target: string, more: object = {}) => ({
  kind: 'tool',
  call,
  name,
  target,
  state: 'succeeded',
  ...more,
});
const edit = (path: string, removed: readonly string[], added: readonly string[]) => ({
  waiting: false,
  change: {
    kind: 'edit',
    root: '/work',
    path,
    line: 1,
    before: [],
    removed,
    added,
    after: [],
    undoable: true,
    guarded: false,
  },
});

describe('what only looks', () => {
  it('has a box while it goes on, and then one quiet line that keeps its names', async () => {
    const { ask, store } = await open();
    const id = await ask('Look around');
    const read = (call: number, path: string): void => {
      const one = { type: 'tool', id, call, name: 'read_file' } as const;
      store.receive({ ...one, step: 'start', target: path });
      store.receive({ ...one, step: 'end', state: 'succeeded', summary: 'lines 1 to 9 of 9' });
    };
    read(0, 'web/src/a.ts');
    read(1, 'web/lib/b.ts');
    await expect.poll(heads).toEqual(['Read 2 files']);
    expect(textsOf('.box-row')).toEqual(['web/src/a.ts9 lines', 'web/lib/b.ts9 lines']);
    const box = document.querySelector('.box');
    expect(box?.classList.contains('quiet')).toBe(false);

    await expect
      .poll(heads, { timeout: QUIET_AFTER_MS + 2000 })
      .toEqual(['Read src/a.ts, lib/b.ts']);
    expect(box?.classList.contains('quiet')).toBe(true);
    // What was in the box can be reached no longer, also with the keyboard.
    expect(box?.querySelector('.roll')?.hasAttribute('inert')).toBe(true);
  });

  it('says how many a search found, and shows five files before the rest is asked for', async () => {
    const { ask, store } = await open();
    const id = await ask('Search');
    const search = { type: 'tool', id, call: 0, name: 'search_text' } as const;
    store.receive({ ...search, step: 'start', target: 'total in .' });
    await expect.poll(status).toBe('Searching for total');
    const output = Array.from({ length: 7 }, (_, at) => `f${String(at)}.ts:1:total`).join('\n');
    store.receive({
      ...search,
      step: 'end',
      state: 'succeeded',
      summary: '7 lines in 7 files',
      output,
    });
    await expect.poll(heads).toEqual(['Searched for total7 matches']);
    expect(textsOf('.box-row')).toHaveLength(5);
    await page.getByRole('button', { name: '2 more' }).click();
    await expect.poll(() => textsOf('.box-row').length).toBe(7);
  });

  it('is quiet from the start in a chat opened again', async () => {
    const { store } = await open();
    show(store, [
      { kind: 'user', text: 'x' },
      { kind: 'reply', text: '', stopReason: 'end', parts: [step(0, 'read_file', 'a/b/c.ts')] },
    ]);
    await expect.poll(heads).toEqual(['Read b/c.ts']);
  });

  it('opens a page on this computer and a file from the links of a reply', async () => {
    const { store, posted } = await open();
    const text = '[Open the shop](http://127.0.0.1:8000) or see [the total](src/a.ts#L12).';
    show(store, [
      { kind: 'user', text: 'x' },
      { kind: 'reply', text, stopReason: 'end' },
    ]);
    const before = posted.length;
    await page.getByRole('link', { name: 'Open the shop' }).click();
    await page.getByRole('link', { name: 'the total' }).click();
    expect(sent(posted, before)).toEqual([
      { type: 'openLink', url: 'http://127.0.0.1:8000/' },
      { type: 'openFile', path: 'src/a.ts', line: 12 },
    ]);
  });

  it('opens a file by its name, with the pointer and with the keyboard', async () => {
    const { store, posted } = await open();
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: 'See `c.ts` and `other.ts`.',
        stopReason: 'end',
        parts: [
          step(0, 'read_file', 'a/b/c.ts'),
          { kind: 'text', text: 'See `c.ts` and `other.ts`.' },
        ],
      },
    ]);
    const before = posted.length;
    await focus(page.getByRole('button', { name: 'b/c.ts' }));
    await userEvent.keyboard('{Enter}');
    // The words of the reply too, but only for a file it worked on.
    await page.getByRole('button', { name: 'c.ts', exact: true }).click();
    await page.getByText('other.ts', { exact: true }).click();
    expect(sent(posted, before)).toEqual([
      { type: 'openFile', path: 'a/b/c.ts' },
      { type: 'openFile', path: 'a/b/c.ts' },
    ]);
  });
});

describe('the box of a file', () => {
  it('shows its newest 11 lines while it is written, and its last 5 once it is done', async () => {
    const { ask, store } = await open();
    const id = await ask('Build the game');
    const make = { type: 'tool', id, call: 0, name: 'create_file', target: 'src/game.js' } as const;
    const lines = Array.from({ length: 40 }, (_, at) => `let v${String(at + 1)};`);
    const write = (count: number): void => {
      store.receive({
        ...make,
        step: 'writing',
        lines: count,
        tail: lines.slice(Math.max(0, count - 24), count).join('\n'),
      });
    };
    write(2);
    await expect.poll(heads).toEqual(['Writing game.js2 lines']);
    await expect.poll(status).toBe('Writing game.js');
    write(32);
    await expect.poll(codeLines).toEqual(lines.slice(21, 32));
    const box = document.querySelector('.box');

    const { change } = edit('src/game.js', [], lines);
    store.receive({
      ...make,
      step: 'change',
      waiting: false,
      change: { ...change, kind: 'create' },
    });
    store.receive({ ...make, step: 'end', state: 'succeeded', summary: '40 lines' });
    await expect.poll(heads).toEqual(['Wrote game.js40 lines']);
    await expect.poll(codeLines).toEqual(lines.slice(35));
    expect(document.querySelector('.box')).toBe(box);

    // All of it can be seen in its place.
    await page.getByRole('button', { name: '40 lines' }).click();
    await expect.poll(() => document.querySelectorAll('.code-line').length).toBe(40);
  });

  it('shows what goes and what comes with a sign, and not only a colour', async () => {
    const { store } = await open();
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'end',
        parts: [step(0, 'edit_file', 'a.ts', { change: edit('a.ts', ['one'], ['two']) })],
      },
    ]);
    await expect.poll(() => textsOf('.code-line')).toEqual(['\u2212 one', '+ two']);
  });

  it('counts the lines that changed, and not those around them', async () => {
    const { store } = await open();
    const { change, ...more } = edit('a.ts', ['one'], ['two']);
    const around = { ...change, before: ['a', 'b', 'c'], after: ['d', 'e', 'f'] };
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'end',
        parts: [step(0, 'edit_file', 'a.ts', { change: { ...more, change: around } })],
      },
    ]);
    await expect.poll(heads).toEqual(['Edited a.ts+1 \u22121']);
  });

  it('says why a file was not made, and never shows its lines as if they were there', async () => {
    const { store } = await open();
    const make = { change: edit('a.ts', [], ['let a;']) };
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'end',
        parts: [
          step(0, 'edit_file', 'a.ts', { ...make, state: 'failed', summary: 'the file is gone' }),
          step(1, 'edit_file', 'b.ts', { ...make, state: 'refused' }),
        ],
      },
    ]);
    await expect.poll(heads).toEqual(['Could not edit a.ts+1', 'Did not edit b.ts+1']);
    await expect.element(page.getByText('the file is gone')).toBeVisible();
    expect(document.querySelectorAll('.code-line')).toHaveLength(0);
    // What was refused can still be read, once it is asked for.
    await page.getByRole('button', { name: '+1' }).nth(1).click();
    await expect.poll(() => textsOf('.code-line')).toEqual(['+ let a;']);
  });

  it('is shared by more than three files changed in a row, each with its lines', async () => {
    const { store } = await open();
    const parts = ['a', 'b', 'c', 'd'].map((name, call) =>
      step(call, 'edit_file', `${name}.ts`, { change: edit(`${name}.ts`, ['1'], ['2', '3']) }),
    );
    show(store, [
      { kind: 'user', text: 'x' },
      { kind: 'reply', text: '', stopReason: 'end', parts },
    ]);
    await expect.poll(heads).toEqual(['Edited 4 files+8 \u22124']);
    expect(textsOf('.box-row')[0]).toBe('a.ts+2 \u22121');
  });
});

describe('the box of a command', () => {
  const run = (call: number, target: string, more: object) =>
    step(call, 'run_command', target, more);
  const lines = (count: number): string =>
    Array.from({ length: count }, (_, at) => `line ${String(at + 1)}`).join('\n');

  it('shows the last lines while it runs, one once it passed, and the failure of one that failed', async () => {
    const { ask, store } = await open();
    const id = await ask('Test');
    const output = page.getByRole('group', { name: 'Output of the command' });
    const said = () => output.elements().map((one) => one.textContent);
    const start = (call: number): void => {
      const one = { type: 'tool', id, call, name: 'run_command' } as const;
      store.receive({ ...one, step: 'start', target: 'npm test' });
      store.receive({ ...one, step: 'output', output: lines(20) });
    };
    const end = (call: number, code: number): void => {
      store.receive({
        type: 'tool',
        id,
        call,
        name: 'run_command',
        step: 'end',
        state: code === 0 ? 'succeeded' : 'failed',
        summary: `exit code ${String(code)}`,
        output: lines(20),
      });
    };
    const tail = lines(20).split('\n').slice(12).join('');
    start(0);
    await expect.poll(said).toEqual([tail]);
    // Nothing says that it went well before it did.
    expect(document.querySelector('.line .line-command')).toBeNull();
    await expect.poll(status).toBe('Running npm test');

    end(0, 0);
    await expect.poll(said).toEqual(['line 20']);
    expect(document.querySelector('.line .line-command')).not.toBeNull();

    start(1);
    end(1, 1);
    await expect.poll(said).toEqual(['line 20', `12 lines above${tail}`]);
    await expect.element(page.getByText('failed, exit code 1')).toBeVisible();
    expect(document.querySelector('.line .line-bad')).not.toBeNull();
    await page.getByRole('button', { name: '12 lines above' }).click();
    await expect.poll(said).toEqual(['line 20', lines(20).replaceAll('\n', '')]);
  });

  it('gives the whole line to a long command, and says under it how much it wrote', async () => {
    const { store } = await open();
    const long = `node --version && ${'npm run check && '.repeat(4)}npm test`;
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'end',
        parts: ['npm test', long].map((command, call) =>
          run(call, command, { summary: 'exit code 0', output: lines(3) }),
        ),
      },
    ]);
    const counts = page.getByRole('button', { name: '3 lines' });
    await expect.poll(() => counts.elements().length).toBe(2);
    const places = [...document.querySelectorAll('.command-head')].map((head) => {
      const [command, count] = [...head.children].map((part) => part.getBoundingClientRect());
      return {
        fills: command?.width === head.getBoundingClientRect().width,
        under: (count?.top ?? 0) >= (command?.bottom ?? Infinity),
      };
    });
    expect(places).toEqual([
      { fills: false, under: false },
      { fills: true, under: true },
    ]);
  });

  it('keeps the word that opens its output in place when it is pressed', async () => {
    const { store } = await open();
    // Some fit beside the count, some only beside the shorter word, and some beside neither.
    const commands = Array.from({ length: 24 }, (_, at) => 'x'.repeat(at + 12));
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'end',
        parts: commands.map((command, call) =>
          run(call, command, { summary: 'exit code 0', output: lines(120) }),
        ),
      },
    ]);
    await expect.element(page.getByText(commands[23] ?? '')).toBeInTheDocument();
    const places = new Set<boolean>();
    for (const head of document.querySelectorAll('.command-head')) {
      const word = head.querySelector<HTMLElement>('.more');
      const place = () => {
        const [at, from] = [word, head].map((one) => one?.getBoundingClientRect());
        return [(at?.left ?? 0) - (from?.left ?? 0), (at?.top ?? 0) - (from?.top ?? 0)];
      };
      const before = place();
      places.add(before[1] === 0);
      word?.click();
      await expect.poll(() => word?.textContent).toBe('less');
      expect(place()).toEqual(before);
    }
    expect(places.size).toBe(2);
  });

  it('decides by how it ended, never by words in what it wrote', async () => {
    const { store } = await open();
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'end',
        parts: [run(0, 'npm test', { summary: 'exit code 0', output: 'FAIL: 0 errors' })],
      },
    ]);
    await expect.element(page.getByText('FAIL: 0 errors')).toBeVisible();
    expect(document.querySelector('.line .line-bad, .output .bad')).toBeNull();
  });

  it('says of one that goes on in the background, or never ran, that it did', async () => {
    const { store } = await open();
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'end',
        parts: [
          run(0, 'npm run dev', { summary: 'runs in the background as command 1' }),
          run(1, 'nosuch', { state: 'failed', summary: 'not started' }),
          run(2, 'rm x', { state: 'refused' }),
          run(3, 'sleep 9', { state: 'interrupted', output: 'zzz' }),
          run(4, 'sleep 9', { state: 'interrupted', summary: 'stopped' }),
          run(5, 'sleep 9', { state: 'interrupted', summary: 'took too long' }),
        ],
      },
    ]);
    await expect
      .poll(() => textsOf('.stand'))
      .toEqual([
        'started in the background',
        'not run: not started',
        'not run',
        'stopped',
        'stopped',
        'failed, took too long',
      ]);
    expect(document.querySelector('.line .line-command')).toBeNull();
  });

  it('never shows the last lines of a command as all of them when its end was not told', async () => {
    const { store } = await open();
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'cancelled',
        parts: [{ kind: 'tool', call: 0, name: 'run_command', target: 'npm test', output: 'last' }],
      },
    ]);
    await expect.poll(() => textsOf('.stand')).toEqual(['stopped']);
    expect(page.getByText('last', { exact: true }).elements()).toHaveLength(0);
  });
});

describe('a long command', () => {
  it('never breaks at a dash, and keeps its text as it was typed', async () => {
    const { store } = await open();
    const long = `--path=${'very-long-name/'.repeat(8)}`;
    const commands = [
      // Of many lengths, so that the end of a line falls on each place once.
      ...Array.from(
        { length: 30 },
        (_, at) => `npm run ${'x'.repeat(at)} typecheck -- --noEmit -p .`,
      ),
      `node a.js ${long} -v`,
    ];
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'end',
        parts: commands.map((command, at) =>
          step(at, 'run_command', command, { summary: 'exit code 0' }),
        ),
      },
    ]);
    await expect.poll(() => textsOf('.command')).toEqual(commands);
    const broken: string[] = [];
    // The last has a word longer than a line, which has to break somewhere.
    for (const word of [...document.querySelectorAll('.command')].slice(0, -1)) {
      const texts = document.createTreeWalker(word, NodeFilter.SHOW_TEXT);
      let all = '';
      const tops: number[] = [];
      while (texts.nextNode()) {
        const text = texts.currentNode.textContent ?? '';
        for (let at = 0; at < text.length; at += 1) {
          const range = document.createRange();
          range.setStart(texts.currentNode, at);
          range.setEnd(texts.currentNode, at + 1);
          tops.push(range.getBoundingClientRect().top);
        }
        all += text;
      }
      for (const { index } of all.matchAll(/-(?=\S)/g)) {
        if (Math.abs((tops[index] ?? 0) - (tops[index + 1] ?? 0)) > 3) {
          broken.push(all.slice(0, index + 1));
        }
      }
    }
    expect(broken).toEqual([]);
    const log = page.getByRole('log').element();
    expect(log.scrollWidth).toBeLessThanOrEqual(log.clientWidth);
  });
});

describe('the box of any other tool', () => {
  it('says of a command that was over already how it ended, and not that it was stopped', async () => {
    const { store } = await open();
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'end',
        parts: [
          step(0, 'stop_command', 'command 1', { summary: 'ended. Exit code 1' }),
          step(1, 'stop_command', 'command 2', { summary: 'was stopped' }),
        ],
      },
    ]);
    await expect
      .poll(heads)
      .toEqual(['Checked on command 1ended, exit code 1', 'Stopped command 2']);
  });

  it('names the files that were put back only when all of them were', async () => {
    const { store } = await open();
    const command = { command: 'Put back:\na.ts\nb.ts', waiting: false, always: false };
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'end',
        parts: [
          step(0, 'undo_changes', 'reply 1', { command, summary: '2 files put back' }),
          step(1, 'undo_changes', 'reply 1', { command, summary: '1 file put back' }),
        ],
      },
    ]);
    await expect.poll(heads).toEqual(['2 files put back ', '1 file put back ']);
    expect(textsOf('.box-row')).toEqual(['a.ts', 'b.ts']);
  });

  it('names the tool, what went in and what came out', async () => {
    const { store } = await open();
    show(store, [
      { kind: 'user', text: 'x' },
      {
        kind: 'reply',
        text: '',
        stopReason: 'end',
        parts: [step(0, 'constructor', 'one', { output: '{"ok":true}' })],
      },
    ]);
    await expect.poll(heads).toEqual(['Used constructor']);
    expect(textsOf('.in-out dd')).toEqual(['one', '{"ok":true}']);
  });
});

describe('a finished task', () => {
  const reply = (text: string, parts: readonly object[], more: object = {}) => ({
    kind: 'reply',
    text,
    stopReason: 'end',
    parts: [...parts, { kind: 'text', text }],
    ...more,
  });
  const work = [
    { kind: 'text', text: 'I look first.' },
    step(0, 'read_file', 'a.ts'),
    step(1, 'run_command', 'npm test', { state: 'failed', summary: 'exit code 1' }),
    step(2, 'run_command', 'npm test', { summary: 'exit code 0' }),
  ];
  const opener = () => page.getByRole('button', { name: '3 steps of work' });
  const colors = (): string[] =>
    [...document.querySelectorAll('.stripe > span')].map((one) => one.className);

  it('stays open while it is the last, and in an older chat keeps its last words and a stripe of its work', async () => {
    const { store } = await open();
    show(store, [{ kind: 'user', text: 'first' }, reply('It works now.', work)]);
    await expect.element(page.getByText('I look first.')).toBeVisible();
    expect(opener().elements()).toHaveLength(0);

    const later = [
      { kind: 'user', text: 'second' },
      { kind: 'reply', text: 'Yes.', stopReason: 'end' },
    ];
    show(store, [{ kind: 'user', text: 'first' }, reply('It works now.', work), ...later], 10);
    await expect.element(opener()).toHaveAttribute('aria-expanded', 'false');
    expect(colors()).toEqual(['line-talk', 'line-look', 'line-bad', 'line-command']);
    await expect.element(page.getByText('It works now.')).toBeVisible();
    // Its work leaves the page, so that a long chat stays light.
    await expect.poll(() => document.querySelector('.task .box')).toBeNull();
  });

  it('keeps the lines of the message above it when it folds, in a narrow panel too', async () => {
    const { store } = await open();
    const asked = { kind: 'user', text: 'Some words that fill a few lines. '.repeat(6) };
    const size = () => {
      const { width, height } =
        document.querySelector('.bubble-words')?.getBoundingClientRect() ?? {};
      return [width, height];
    };
    show(store, [asked, reply('It works now.', work)]);
    await expect.element(page.getByText('I look first.')).toBeVisible();
    const before = size();

    show(store, [asked, reply('It works now.', work), { kind: 'user', text: 'second' }], 10);
    await expect.element(opener()).toBeVisible();
    expect(size()).toEqual(before);
  });

  it('glides up as one when a message is sent, and folds the task before only out of sight', async () => {
    const { store, box } = await open();
    const lines = Array.from({ length: 40 }, (_, at) => `Line ${String(at)}.`).join('\n\n');
    show(store, [{ kind: 'user', text: 'first' }, reply(`${lines}\n\nThe end.`, work)]);
    const last = page.getByText('The end.', { exact: true });
    await expect.element(last).toBeVisible();
    const task = document.querySelector('.task');
    const place = () => last.element().getBoundingClientRect();
    const [start, height] = [place(), task?.clientHeight ?? 0];

    await box.fill('second');
    await userEvent.keyboard('{Enter}');
    const tops: number[] = [];
    for (let frame = 0; frame < 40; frame += 1) {
      await new Promise(requestAnimationFrame);
      tops.push(place().top);
    }

    // It moves one way, in many small steps, and nothing in it changes.
    expect(tops.every((top, at) => top <= (tops[at - 1] ?? start.top) + 0.5)).toBe(true);
    expect(new Set(tops.map(Math.round)).size).toBeGreaterThan(MOVES);
    expect(start.top - (tops.at(-1) ?? 0)).toBeGreaterThan(40);
    expect(place().height).toBe(start.height);
    expect(document.querySelector('.task.past')).toBeNull();
    expect(task?.clientHeight ?? 0).toBeGreaterThanOrEqual(height);
    // That it is done stays with it, and the status of the next stands under that.
    expect(textsOf('.status-words')).toEqual(['Done', 'Reading your message']);

    // The next reply pushes it off the page: then it folds, and what is read stays where it is.
    const { id } = store.getState().pending ?? {};
    for (const line of [...lines.split('\n\n'), 'Second end.']) {
      // A line comes in every frame, also in the one in which the task folds.
      store.receive({ type: 'text', id, text: `${line}\n\n` });
      await new Promise(requestAnimationFrame);
    }
    await expect.poll(() => document.querySelector('.task.past')).not.toBeNull();
    await expect.element(page.getByText('Second end.', { exact: true })).toBeInViewport();
    const log = page.getByRole('log').element();
    await expect.poll(() => log.scrollHeight - log.scrollTop - log.clientHeight).toBeLessThan(2);
  });

  it('does not fold while the person marks text in it or has the cursor there', async () => {
    const { store, ask } = await open();
    const lines = Array.from({ length: 60 }, (_, at) => `Line ${String(at)}.`).join('\n\n');
    show(store, [{ kind: 'user', text: 'first' }, reply('It works now.', work)]);
    const id = await ask('second');
    const words = page.getByText('It works now.', { exact: true }).element();
    getSelection()?.selectAllChildren(words);

    store.receive({ type: 'text', id, text: `${lines}\n\nThe end.` });
    await expect.element(page.getByText('The end.', { exact: true })).toBeInViewport();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(document.querySelector('.task.past')).toBeNull();
    expect(getSelection()?.toString()).toBe('It works now.');

    // It folds the next time it leaves.
    getSelection()?.removeAllRanges();
    const log = page.getByRole('log').element();
    log.scrollTop = 0;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    log.scrollTop = log.scrollHeight;
    await expect.poll(() => document.querySelector('.task.past')).not.toBeNull();
  });

  it('keeps in sight what the person sent into its work, each once, in order', async () => {
    const { store } = await open();
    const sent = (key: number, text: string, more: object = {}) => ({
      kind: 'sent',
      key,
      text,
      ...more,
    });
    show(store, [
      { kind: 'user', text: 'first' },
      reply('It works now.', [
        ...work,
        sent(2, 'an empty list gives 0'),
        sent(3, 'and the README', { state: 'taken' }),
        sent(4, 'round it down', { state: 'left' }),
      ]),
      { kind: 'user', text: 'second' },
      { kind: 'reply', text: 'Yes.', stopReason: 'end' },
    ]);
    await expect.element(opener()).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => document.querySelector('.task .work .box')).toBeNull();
    expect(textsOf('.task.past .bubble-words')).toEqual([
      'first',
      'an empty list gives 0',
      'round it down',
    ]);
    await expect.element(page.getByText('an empty list gives 0')).toBeVisible();
    // One that was never started says so.
    await expect.element(page.getByText('Not started')).toBeVisible();

    // Opened and folded again at the top of a short chat, it is as it was.
    const top = () => opener().element().getBoundingClientRect().top;
    const before = top();
    for (const now of ['true', 'false']) {
      await opener().click();
      await expect.element(opener()).toHaveAttribute('aria-expanded', now);
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    expect(Math.abs(top() - before)).toBeLessThan(2);

    // Opened, each stands only where it was read.
    await opener().click();
    await expect.element(page.getByText('I look first.')).toBeVisible();
    expect(page.getByText('an empty list gives 0').elements()).toHaveLength(1);
  });

  it('says how much work there was, and opens it in sight under these words with the pointer and the keyboard', async () => {
    const { store } = await open();
    const long = Array.from({ length: 40 }, (_, at) => `Line ${String(at)}.`).join('\n\n');
    const many = Array.from({ length: 6 }, (_, at) => [
      { kind: 'user', text: `message ${String(at)}` },
      // One was sent into the work, so it moves to its place there when it opens.
      reply(
        `Answer ${String(at)}. ${long}`,
        [...work, { kind: 'sent', key: 2, text: `more ${String(at)}` }],
        // Each says another number, by which it is found.
        { changes: { files: at + 2, named: ['a.ts', 'b.ts'] } },
      ),
    ]).flat();
    show(store, many);
    const one = page.getByRole('button', { name: '3 steps of work, 6 files changed' });
    await expect.element(one).toHaveAttribute('aria-expanded', 'false');
    const rest = () => new Promise((resolve) => setTimeout(resolve, 800));
    // The way there is far, so the replies before it get their height only now.
    for (let turn = 0; turn < 2; turn += 1) {
      one.element().scrollIntoView({ block: 'center' });
      await rest();
    }
    const top = (): number => one.element().getBoundingClientRect().top;
    const before = top();
    // The last reply shows its work as well, below this one.
    const first = page.getByText('I look first.').first();
    const press = [() => one.click(), () => userEvent.keyboard('{Enter}')];
    for (const now of press) {
      await now();
      await expect.element(one).toHaveAttribute('aria-expanded', 'true');
      await rest();
      expect(Math.abs(top() - before)).toBeLessThan(2);
      await expect.element(first).toBeInViewport();
      expect(first.element().getBoundingClientRect().top - before).toBeLessThan(60);

      await focus(one);
      await userEvent.keyboard('{Enter}');
      await expect.element(one).toHaveAttribute('aria-expanded', 'false');
      await rest();
      expect(Math.abs(top() - before)).toBeLessThan(2);
    }
    // A reply is there to be read and marked: a click on it moves nothing.
    const words = one.element().closest('.task')?.querySelector<HTMLElement>('.kept-words p');
    expect(words?.textContent).toBe('Answer 4. Line 0.');
    words?.click();
    await expect.element(one).toHaveAttribute('aria-expanded', 'false');
  });

  it('still says why it was cut short or failed, quietly, and never as the model', async () => {
    const { store } = await open();
    show(store, [
      { kind: 'user', text: 'a' },
      reply('Half of', [], { stopReason: 'max_tokens' }),
      { kind: 'user', text: 'b' },
      { kind: 'error', text: 'The key was refused.' },
      { kind: 'user', text: 'c' },
      reply('Whole.', []),
    ]);
    await expect
      .poll(() => textsOf('.notice'))
      .toEqual(['This reply reached its length limit.', 'The key was refused.']);
    expect(colors()).toEqual(['line-talk', 'line-bad']);
  });

  it('has the day above the first of each day, where the time is known', async () => {
    const { store } = await open();
    const now = Date.now();
    show(store, [
      { kind: 'user', text: 'a', at: now - 24 * 60 * 60 * 1000 },
      reply('One.', []),
      { kind: 'user', text: 'b', at: now },
      reply('Two.', []),
      { kind: 'user', text: 'c' },
    ]);
    await expect.poll(() => textsOf('.day')).toEqual(['Yesterday', 'Today']);
  });
});

describe('a message of the person', () => {
  it('shows eight lines when it is very long, and all of it once asked', async () => {
    const { store } = await open();
    const text = Array.from({ length: 30 }, (_, at) => `line ${String(at)}`).join('\n');
    show(store, [{ kind: 'user', text }]);
    const words = () => document.querySelector('.bubble-words')?.clientHeight ?? 0;
    const more = page.getByRole('button', { name: 'more' });
    await expect.element(more).toBeVisible();
    expect(words()).toBe(8 * 23);
    await more.click();
    await expect.poll(words).toBe(30 * 23);
  });
});

describe('the conversation', () => {
  it('fits a panel 280 pixels wide, and keeps the name of a long path in sight', async () => {
    const { store } = await open();
    const folder = 'packages/a-very-long-name-of-a-folder/with/more/folders/in/it';
    show(store, [
      { kind: 'user', text: 'x'.repeat(200) },
      {
        kind: 'reply',
        text: 'y'.repeat(200),
        stopReason: 'end',
        parts: [
          ...['a', 'b', 'c', 'd'].map((name, call) =>
            step(call, 'edit_file', `${folder}/${name}.ts`, {
              change: edit('x', [], ['z'.repeat(300)]),
            }),
          ),
          step(4, 'run_command', `node ${'x'.repeat(120)}`, { summary: 'exit code 0' }),
          step(5, 'edit_file', `${folder}/e.ts`, { change: edit('x', [], ['z'.repeat(300)]) }),
          { kind: 'text', text: 'y'.repeat(200) },
        ],
      },
    ]);
    await expect.poll(() => heads().length).toBe(2);
    const log = page.getByRole('log').element() as HTMLElement;
    log.closest<HTMLElement>('[style*="320"]')?.style.setProperty('width', '280px');
    await expect.poll(() => log.offsetWidth).toBe(280);
    expect(log.scrollWidth).toBeLessThanOrEqual(log.clientWidth);
    const name = document.querySelector('.box-row .path-name');
    expect(name?.textContent).toBe('a.ts');
    expect(name?.getBoundingClientRect().right).toBeLessThan(260);
  });
});

describe('a table that is longer and wider than the panel', () => {
  it('keeps the names of its columns and the bar that moves it in sight', async () => {
    const { store } = await open();
    const row = (words: (column: number) => string): string =>
      `| ${Array.from({ length: 8 }, (_, column) => words(column)).join(' | ')} |`;
    const rows = [
      row((column) => `name${String(column)}`),
      row(() => '---'),
      ...Array.from({ length: 80 }, (_, at) =>
        row((column) => `value${String(at)}x${String(column)}`),
      ),
    ];
    show(store, [
      { kind: 'user', text: 'x' },
      { kind: 'reply', text: `${rows.join('\n')}\n\nThe end.`, stopReason: 'end' },
    ]);
    await expect.element(page.getByText('The end.')).toBeInViewport();
    const log = page.getByRole('log').element();
    const frame = log.getBoundingClientRect();
    const head = (column: number) =>
      page
        .getByText(`name${String(column)}`)
        .element()
        .getBoundingClientRect();
    const cell = (at: number, column: number) =>
      page
        .getByText(`value${String(at)}x${String(column)}`, { exact: true })
        .element()
        .getBoundingClientRect();
    const bar = document.querySelector<HTMLElement>('.table-bar');
    const two = () =>
      new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 50)));

    for (const at of [700, 1000]) {
      log.scrollTop = at;
      await two();
      expect(Math.abs(head(0).top - frame.top)).toBeLessThan(1.5);
      const { left, top, height } = head(0);
      expect(document.elementFromPoint(left + 20, top + height / 2)?.textContent).toBe('name0');
      expect(bar?.getBoundingClientRect().bottom).toBeCloseTo(frame.bottom, 0);
    }

    const before = head(3).left;
    if (bar !== null) {
      bar.scrollLeft = 200;
    }
    await expect.poll(() => head(3).left).toBeLessThan(before - 50);
    await two();
    expect(head(3).left).toBeCloseTo(cell(20, 3).left, 0);

    // With the keyboard the table itself moves, and the bar with it.
    const view = page.getByRole('group', { name: 'Wide table' });
    (view.element() as HTMLElement).focus({ preventScroll: true });
    const was = view.element().scrollLeft;
    await userEvent.keyboard('{ArrowLeft}');
    await expect.poll(() => view.element().scrollLeft).toBeLessThan(was);
    await expect.poll(() => (bar?.scrollLeft ?? 0) - view.element().scrollLeft).toBe(0);

    // Above its place the names stand where they always do.
    log.scrollTop = 0;
    await two();
    expect(cell(0, 0).top - head(0).bottom).toBeLessThan(12);
  });

  it('has no bar where it fits', async () => {
    const { store } = await open();
    show(store, [
      { kind: 'user', text: 'x' },
      { kind: 'reply', text: '| a | b |\n|---|---|\n| 1 | 2 |', stopReason: 'end' },
    ]);
    await expect.element(page.getByRole('table')).toBeVisible();
    expect(document.querySelector('.table-bar')).toBeNull();
    expect(page.getByRole('group', { name: 'Wide table' }).elements()).toHaveLength(0);
  });
});

describe('a language written from right to left', () => {
  /** The place of some words on the page, by the element they are in. */
  const placeOf = (selector: string, words: string): DOMRect => {
    for (const element of document.querySelectorAll(selector)) {
      const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      while (texts.nextNode()) {
        const at = texts.currentNode.textContent?.indexOf(words) ?? -1;
        if (at >= 0) {
          const range = document.createRange();
          range.setStart(texts.currentNode, at);
          range.setEnd(texts.currentNode, at + words.length);
          return range.getBoundingClientRect();
        }
      }
    }
    throw new Error(`Not on the page: ${words}`);
  };
  const isRightOf = (selector: string, one: string, other: string): void => {
    expect(placeOf(selector, one).left).toBeGreaterThanOrEqual(placeOf(selector, other).right - 1);
  };

  it('is laid out from the right in replies, lists, tables and messages, and code from the left', async () => {
    const { store, box } = await open();
    const [first, last] = ['الملف', 'هنا'];
    show(store, [
      { kind: 'user', text: `${first} a.ts ${last}\nplain words` },
      {
        kind: 'reply',
        text: [
          `${first} \`--all\` ${last}`,
          `- ${first} \`b.ts\` ${last}\n- word`,
          `> ${first} c.ts ${last}`,
          `| ${first} | ${last} |\n|---|---|\n| 1 | 2 |`,
          '`d.ts` is fine.',
        ].join('\n\n'),
        stopReason: 'end',
      },
    ]);
    await expect.poll(() => textsOf('.words p').at(-1)).toBe('d.ts is fine.');
    const words = document.querySelector('.words')?.getBoundingClientRect();

    for (const [selector, name] of [
      ['.bubble-words', 'a.ts'],
      ['blockquote', 'c.ts'],
    ] as const) {
      isRightOf(selector, first, name);
      isRightOf(selector, name, last);
    }
    isRightOf('.words p', first, last);
    isRightOf('li', first, last);
    isRightOf('th', first, last);
    isRightOf('td', '1', '2');
    // The options of a command keep their dashes before them.
    isRightOf('.words p code', 'all', '--');
    // It begins at the right, and the numbers of a list stand there.
    expect(placeOf('.words p', first).right).toBeCloseTo(words?.right ?? 0, 0);
    expect(placeOf('li', first).right).toBeLessThan((words?.right ?? 0) - 15);
    expect(placeOf('li', first).right).toBeCloseTo(placeOf('li', 'word').right, -1);
    // What is read from the left stays there, also below it.
    isRightOf('.words p', 'is fine.', 'd.ts');
    expect(placeOf('.words p', 'd.ts').left).toBeLessThan((words?.left ?? 0) + 10);
    expect(placeOf('.bubble-words', 'plain').left).toBeLessThan(
      placeOf('.bubble-words', first).left,
    );

    await box.fill(`${first} a.ts`);
    expect(getComputedStyle(box.element()).direction).toBe('rtl');
  });
});

describe('the end of the conversation', () => {
  const steps = [step(0, 'create_file', 'src/a.ts'), { kind: 'text', text: 'It is made.' }];
  const changes = { files: 2, named: ['src/a.ts', 'src/b.ts'] };

  it('leaves the words in sight as they are when more comes after them', async () => {
    const { ask, store } = await open();
    const id = await ask('Run the tests');
    store.receive({ type: 'text', id, text: 'I will run them.' });
    await expect.element(page.getByText('I will run them.')).toBeVisible();
    const words = document.querySelector('.words');
    store.receive({
      type: 'tool',
      id,
      call: 0,
      step: 'start',
      name: 'run_command',
      target: 'npm test',
    });
    await expect.element(page.getByRole('group', { name: 'Command' })).toBeVisible();
    // Made anew, they would vanish and come in once more.
    expect(document.querySelector('.words')).toBe(words);
  });

  it('is the last words of the reply, under what it changed, and then that it is done', async () => {
    const { ask, store } = await open();
    const id = await ask('make it');
    const ended = { stopReason: 'end', elapsedMs: 134_000, parts: steps, changes };
    store.receive({ type: 'end', id, ...ended });
    const end = () => document.querySelector('[role="log"]')?.textContent ?? '';
    await expect.poll(end).toMatch(/Changed 2 files.*It is made\.Done in 2m 14s$/);

    // Without last words, what it changed is the last thing.
    show(store, [
      { kind: 'user', text: 'make it' },
      { kind: 'reply', text: '', stopReason: 'end', parts: steps.slice(0, 1), changes },
    ]);
    await expect.poll(end).toMatch(/src\/b\.tsDone$/);
  });

  it('makes room for what was changed in small steps where all of a chat is in sight', async () => {
    const { ask, store } = await open();
    const id = await ask('make it');
    store.receive({ type: 'text', id, text: 'It is made.' });
    const words = page.getByText('It is made.');
    await expect.element(words).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const top = () => words.element().getBoundingClientRect().top;
    const tops = [top()];
    store.receive({ type: 'end', id, stopReason: 'end', parts: steps.slice(1), changes });
    for (let frame = 0; frame < 40; frame += 1) {
      await new Promise(requestAnimationFrame);
      tops.push(top());
    }
    expect(tops.every((at, frame) => at >= (tops[frame - 1] ?? at) - 0.5)).toBe(true);
    expect(new Set(tops.map(Math.round)).size).toBeGreaterThan(MOVES);
    expect((tops.at(-1) ?? 0) - (tops[0] ?? 0)).toBeGreaterThan(40);
  });

  it('makes room in small steps for the files that are named a moment later', async () => {
    const { ask, store } = await open();
    const id = await ask('make it');
    const files = Array.from({ length: 12 }, (_, at) => `src/${String(at)}.ts`);
    const told = { files: 12, named: files.slice(0, 4), key: 1 };
    store.receive({ type: 'end', id, stopReason: 'end', parts: steps, changes: told });
    await expect.element(page.getByText('8 more')).toBeVisible();
    await expect
      .poll(() => document.querySelector('.task')?.getAnimations({ subtree: true }))
      .toEqual([]);
    const height = () => document.querySelector('.box.changed')?.getBoundingClientRect().height;
    const heights = [height() ?? 0];
    const list = files.map((path) => ({ path, change: 'new' as const }));
    store.receive({ type: 'changes', chat: 1, changes: { ...told, list } });
    await expect.element(page.getByText('11.ts')).toBeInTheDocument();
    for (let frame = 0; frame < 40; frame += 1) {
      heights.push(height() ?? 0);
      await new Promise(requestAnimationFrame);
    }
    expect(heights.every((at, frame) => at >= (heights[frame - 1] ?? at) - 0.5)).toBe(true);
    expect(new Set(heights.map(Math.round)).size).toBeGreaterThan(MOVES);
    expect((heights.at(-1) ?? 0) - (heights[0] ?? 0)).toBeGreaterThan(100);
  });

  it.each([0, 3])('opens the list from what stood there, with %i files not in it', async (more) => {
    const { ask, store } = await open();
    const id = await ask('make it');
    const files = Array.from({ length: 9 }, (_, at) => `src/${String(at)}.ts`);
    const told = { files: 9 + more, named: files.slice(0, 4), key: 1 };
    store.receive({ type: 'end', id, stopReason: 'end', parts: steps, changes: told });
    await expect.element(page.getByText(`${String(5 + more)} more`)).toBeVisible();
    await expect
      .poll(() => document.querySelector('.task')?.getAnimations({ subtree: true }))
      .toEqual([]);
    const height = () =>
      document.querySelector('.box.changed')?.getBoundingClientRect().height ?? 0;
    const before = height();
    const list = files.map((path) => ({ path, change: 'new' as const }));
    const rest = more === 0 ? {} : { more };
    store.receive({ type: 'changes', chat: 1, changes: { ...told, list, ...rest } });
    await expect.element(page.getByText('8.ts')).toBeInTheDocument();
    for (const opening of document.querySelector('.box .comes-in')?.getAnimations() ?? []) {
      opening.pause();
      opening.currentTime = 0;
    }
    expect(Math.abs(height() - before)).toBeLessThan(1);
  });

  it('is told to a screen reader once, with the conversation', async () => {
    const { exchange } = await open();
    await exchange('hello');
    const log = page.getByRole('log');
    await expect.element(log).toHaveAttribute('aria-busy', 'false');
    const done = page.getByText('Done', { exact: true });
    expect(done.elements()).toHaveLength(1);
    expect(done.element().closest('[aria-hidden="true"]')).toBeNull();
    expect(log.element().contains(done.element())).toBe(true);
  });

  it.each([
    ['followed', 0],
    ['read further up in the last words', 300],
    ['read above what was changed', 1400],
  ])(
    'leaves the words that are read in their place when what was changed comes in: %s',
    async (_, up) => {
      const { ask, store } = await open();
      const id = await ask('make it');
      const line = (name: string, at: number) => `${name} line ${String(at)}.`;
      const long = (name: string) =>
        Array.from({ length: 40 }, (__, at) => line(name, at)).join('\n\n');
      const make = { type: 'tool', id, call: 0, name: 'create_file', target: 'src/a.ts' } as const;
      store.receive({ type: 'text', id, text: long('First') });
      store.receive({ ...make, step: 'start' });
      store.receive({ ...make, step: 'end', state: 'succeeded' });
      store.receive({ type: 'text', id, text: long('Last') });
      await expect.element(page.getByText(line('Last', 39))).toBeInTheDocument();
      const log = page.getByRole('log').element();
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      // The page has come to rest after the message.
      await expect.poll(() => log.getAnimations({ subtree: true }).length).toBe(1);
      if (up > 0) {
        log.scrollTop -= up;
        await frame();
        await frame();
      }
      const { top, bottom } = log.getBoundingClientRect();
      const lines = () => [...log.querySelectorAll('.words p')];
      const read = lines().find((one) => {
        const at = one.getBoundingClientRect();
        return at.top > top && at.bottom < bottom;
      })?.textContent;
      // Found by what it says: the words of a reply are drawn anew once it has ended.
      const place = (): number =>
        lines()
          .find((one) => one.textContent === read)
          ?.getBoundingClientRect().top ?? NaN;
      const before = place();
      const parts = [
        { kind: 'text', text: long('First') },
        step(0, 'create_file', 'src/a.ts'),
        { kind: 'text', text: long('Last') },
      ];
      store.receive({ type: 'end', id, stopReason: 'end', parts, changes });
      const places: number[] = [];
      for (const from = performance.now(); performance.now() - from < 700;) {
        await frame();
        // Once the frame is painted: within it the page is still put right.
        await new Promise((resolve) => setTimeout(resolve));
        places.push(place() - before);
      }
      await expect.element(page.getByText('Changed')).toBeInTheDocument();
      expect(places.filter((moved) => !(Math.abs(moved) < 1.5))).toEqual([]);
    },
  );

  it('stays in sight when something in it goes and more comes in one moment', async () => {
    const { ask, store } = await open();
    const id = await ask('first');
    const log = page.getByRole('log').element();
    const below = (): number => log.scrollHeight - log.scrollTop - log.clientHeight;
    const step = (call: number) =>
      ({ type: 'tool', id, call, name: 'create_file', target: `${String(call)}.ts` }) as const;
    const says = (times: number): void => {
      store.receive({ type: 'text', id, text: 'One line.\n\n'.repeat(times) });
    };
    says(60);
    const tail = Array.from({ length: 12 }, (_, at) => `line ${String(at)}`).join('\n');
    for (const call of [0, 1, 2]) {
      store.receive({ ...step(call), step: 'writing', lines: 12, tail });
    }
    await expect.poll(() => heads().length).toBe(3);
    await expect.poll(below).toBeLessThan(2);

    // The page was just moved to its end, and that is not told yet.
    says(5);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(below()).toBeLessThan(2);
    const high = log.scrollHeight;
    // It is measured between what goes and what comes: the browser then moves it up by itself.
    flushSync(() => {
      for (const call of [0, 1, 2]) {
        store.receive({ ...step(call), step: 'end', state: 'refused' });
      }
    });
    expect(log.scrollHeight).toBeLessThan(high);
    flushSync(() => {
      says(30);
    });
    expect(log.scrollHeight).toBeGreaterThan(high);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(below()).toBeLessThan(2);
  });

  /** A chat of long replies, shown at its end. */
  const longChat = async (store: ChatStore, count: number): Promise<void> => {
    const lines = (at: number) =>
      Array.from({ length: 30 }, (_, line) => `Line ${String(at)}.${String(line)}`).join('\n\n');
    show(
      store,
      Array.from({ length: count }, (_, at) => [
        { kind: 'user', text: `question ${String(at)}` },
        { kind: 'reply', text: lines(at), stopReason: 'end' },
      ]).flat(),
    );
    const last = page.getByText(`Line ${String(count - 1)}.29`, { exact: true });
    await expect.element(last).toBeInViewport();
  };

  // In the editor the page is a frame of another origin. There a browser lays out
  // such a part only once it is in sight, where its height pushes away what is read.
  it('lays out the replies before one that is read, and none that is far away', async () => {
    const { store } = await open();
    await longChat(store, 12);
    const laidOut = (): boolean[] =>
      [...document.querySelectorAll('.task.past')].map(
        (task) => getComputedStyle(task).contentVisibility === 'visible',
      );
    await expect.poll(() => laidOut().at(-1)).toBe(true);
    await expect.poll(() => laidOut().slice(0, 6)).not.toContain(true);

    page.getByRole('log').element().scrollTop = 0;
    await expect.poll(() => laidOut()[0]).toBe(true);
    await expect.poll(() => laidOut().at(-1)).toBe(false);
  });

  it('moves by what the wheel turned while earlier replies come into sight, and by no more', async () => {
    const { store } = await open();
    await longChat(store, 3);
    const log = page.getByRole('log').element();
    const { top, bottom } = log.getBoundingClientRect();
    const lines = [...log.querySelectorAll('.words p')];
    const placeOf = (line: Element | undefined) => line?.getBoundingClientRect().top ?? NaN;
    const moved: number[] = [];
    while (log.scrollTop > 0 && moved.length < 60) {
      const read = lines.find((line) => placeOf(line) > top && placeOf(line) < bottom - 150);
      const before = placeOf(read);
      await userEvent.wheel(log, { delta: { y: -120 } });
      // Until the page has come to rest.
      for (let [was, still] = [NaN, 0]; still < 3;) {
        await new Promise(requestAnimationFrame);
        const now = placeOf(read);
        still = now !== before && now === was ? still + 1 : 0;
        was = now;
      }
      moved.push(Math.round(placeOf(read) - before));
    }
    // The last turn has only the way that is left to the top.
    expect(moved.pop()).toBeLessThanOrEqual(120);
    expect(moved.filter((by) => by !== 120)).toEqual([]);
  });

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

    log.scrollTop = 0;
    store.receive({ type: 'end', id, stopReason: 'end' });
    await expect.element(box).toBeVisible();
    id = await ask('second');
    more(id);
    await expect.poll(below).toBeLessThan(2);
  });
});

describe('a picture that comes into a reply', () => {
  const drawing = (steps: number): string =>
    `\`\`\`mermaid\nflowchart TB\n${Array.from({ length: steps }, (_, at) => ` A${String(at)} --> A${String(at + 1)}`).join('\n')}\n\`\`\``;
  const words = 'Word '.repeat(400);
  const pictures = () => [...document.querySelectorAll<HTMLElement>('.picture-view')];

  it('moves nothing the person reads below it, and grows into its place where it is seen', async () => {
    const { ask, store } = await open();
    let id = await ask('first');
    const log = page.getByRole('log').element();
    store.receive({ type: 'text', id, text: `${drawing(5)}\n\n${words}\n\nThe last words.` });
    store.receive({ type: 'end', id, stopReason: 'end' });
    await expect.element(page.getByText('The last words.')).toBeVisible();
    // A small move up: the end is not followed, and the picture is far above.
    log.scrollTop -= 20;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    // The words below the picture stay where they are when the way to the end does.
    const below = (): number => log.scrollHeight - log.scrollTop - log.clientHeight;
    const before = { below: below(), height: log.scrollHeight };
    expect(pictures()).toHaveLength(0);

    await expect.poll(() => pictures().length, { timeout: 40_000 }).toBe(1);
    await expect.poll(() => log.scrollHeight).toBeGreaterThan(before.height + 50);
    // The browser keeps the words in place just before it draws, so they are read after that.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(Math.abs(below() - before.below)).toBeLessThanOrEqual(1);

    id = await ask('second');
    let grew = false;
    const watcher = new MutationObserver(() => {
      grew ||= (pictures()[1]?.closest('.picture')?.getAnimations().length ?? 0) > 0;
    });
    watcher.observe(log, { childList: true, subtree: true });
    // It grows out of a place that was seen, so its last line comes once the place is on the screen.
    const [start, fence] = [drawing(6).slice(0, -3), '```'];
    store.receive({ type: 'text', id, text: start });
    await expect.poll(() => document.querySelectorAll('.picture').length).toBe(2);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    store.receive({ type: 'text', id, text: fence });
    await expect.poll(() => pictures().length, { timeout: 40_000 }).toBe(2);
    watcher.disconnect();
    expect(grew).toBe(true);
    store.receive({ type: 'text', id, text: '\n\nThe end.' });
    store.receive({ type: 'end', id, stopReason: 'end' });
    await expect.element(page.getByText('The end.')).toBeVisible();
    await expect.poll(below, { timeout: 3_000 }).toBeLessThan(2);
  }, 60_000);

  it('stays the same one on the page while more of the reply comes after it', async () => {
    const { ask, store } = await open();
    const id = await ask('draw');
    store.receive({ type: 'text', id, text: `${drawing(2)}\n\nThen ` });
    await expect.poll(() => pictures().length, { timeout: 40_000 }).toBe(1);
    const frame = pictures()[0]?.firstElementChild;

    store.receive({ type: 'text', id, text: 'I read a file.' });
    const read = { type: 'tool', id, call: 0, name: 'read_file', target: 'a.ts' } as const;
    store.receive({ ...read, step: 'start' });
    store.receive({ ...read, step: 'end', state: 'succeeded' });
    store.receive({ type: 'text', id, text: 'It is done.' });
    await expect.element(page.getByText('It is done.')).toBeVisible();
    expect(pictures()[0]?.firstElementChild).toBe(frame);

    store.receive({ type: 'end', id, stopReason: 'end' });
    await expect.element(page.getByRole('log')).toHaveAttribute('aria-busy', 'false');
    expect(pictures()[0]?.firstElementChild).toBe(frame);
  }, 60_000);
});

describe('the step at work, for a screen reader', () => {
  it('is said once it has gone on for a moment, and a short one is not', async () => {
    const { ask, store } = await open();
    const id = await ask('Test');
    const told = page.getByRole('status').first();
    const read = { type: 'tool', id, call: 0, name: 'read_file' } as const;
    store.receive({ ...read, step: 'start', target: 'a.ts' });
    await expect.poll(() => told.element().textContent).toBe('');
    store.receive({ ...read, step: 'end', state: 'succeeded' });
    store.receive({
      type: 'tool',
      id,
      call: 1,
      step: 'start',
      name: 'run_command',
      target: 'npm test',
    });
    store.receive({ type: 'tool', id, call: 1, step: 'output', name: 'run_command', output: '' });

    const said = new Set<string>();
    await expect
      .poll(
        () => {
          said.add(told.element().textContent);
          return told.element().textContent;
        },
        { timeout: SAY_STEP_AFTER_MS + 2000 },
      )
      .toBe('Running npm test');
    expect(said).toEqual(new Set(['', 'Running npm test']));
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

  it('has a square that is seen where the system replaces the colours', async () => {
    const { ask } = await open();
    await ask('first');
    const stop = page.getByRole('button', { name: 'Stop' });
    await expect.element(stop).toBeVisible();
    const session = cdp() as unknown as { send: (name: string, more: object) => Promise<unknown> };
    const forced = (features: object[]) => session.send('Emulation.setEmulatedMedia', { features });
    onTestFinished(async () => {
      await forced([]);
    });
    await forced([{ name: 'forced-colors', value: 'active' }]);
    await expect.poll(() => matchMedia('(forced-colors: active)').matches).toBe(true);
    const ground = getComputedStyle(stop.element()).backgroundColor;
    const icon = stop.element().querySelector('.codicon');
    const square = icon === null ? undefined : getComputedStyle(icon, '::before');
    expect(square?.borderTopWidth).toBe('5px');
    expect(square?.borderTopColor).not.toBe(ground);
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

  it('moves only the dot while iCode works, and nothing once it ends', async () => {
    const { ask, store } = await open();
    const moving = () =>
      document
        .getAnimations()
        .filter((motion) => motion instanceof CSSAnimation)
        .map((motion) => motion.animationName);
    const id = await ask('hello');
    await expect.poll(moving).toContain('beat');
    await expect.poll(() => new Set(moving())).toEqual(new Set(['beat']));

    store.receive({ type: 'end', id, stopReason: 'end' });
    await expect.poll(moving).toEqual([]);
  });

  it('is under a status that says when the text stands still while the reply goes on', async () => {
    const { ask, store } = await open();
    const id = await ask('hello');
    await expect.poll(status).toBe('Reading your message');
    store.receive({ type: 'text', id, text: 'Let me check the tests.' });
    await expect.poll(status).toBe('Typing');
    await expect.poll(status, { timeout: TEXT_PAUSE_MS + 2000 }).toBe('Thinking');
    store.receive({ type: 'text', id, text: ' They pass.' });
    await expect.poll(status).toBe('Typing');

    store.receive({ type: 'end', id, stopReason: 'end' });
    await expect.poll(status).toBe('Done');
  });

  it('is under a status with a clock once one thing has taken a while', async () => {
    const { ask } = await open();
    await ask('hello');
    await expect.poll(status).toBe('Reading your message');
    await expect
      .poll(status, { timeout: CLOCK_AFTER_MS + 3000 })
      .toMatch(/^Reading your message, 1\ds$/);
  }, 20_000);

  it('pressed with a held Enter stops once, sends nothing, and gives the cursor to the text box while the reply is still ending', async () => {
    const { ask, box, store, sends, cancels } = await open();
    const id = await ask('hello');
    const stop = page.getByRole('button', { name: 'Stop' });
    await focus(stop);
    await userEvent.keyboard('{Enter>8/}');

    // The reply has not ended yet: Stop is still there, and was pressed once.
    await expect.element(stop).toBeVisible();
    expect(cancels()).toHaveLength(1);
    expect(sends()).toHaveLength(1);
    await expect.element(box).toHaveFocus();

    store.receive({ type: 'end', id, stopReason: 'cancelled' });
    await expect.poll(status).toBe('Stopped');
    await expect.element(box).toHaveFocus();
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
    await focus(page.getByRole('button', { name: 'Stop' }));
    await userEvent.keyboard('{Enter>8/}');

    await expect.poll(status).toBe('Stopped');
    expect(cancels()).toHaveLength(1);
    expect(sends()).toHaveLength(1);
    await expect.element(box).toHaveFocus();
  });

  it('is one button with Send: Stop while nothing is typed, and Send once something is', async () => {
    const { box, store, cancels, sends } = await open();
    const stop = page.getByRole('button', { name: 'Stop' });
    const send = page.getByRole('button', { name: 'Send' });
    await expect.element(stop).not.toBeInTheDocument();
    await box.fill('hello');
    // The second click of a double click lands on Stop, and stops nothing.
    await send.dblClick();
    await expect.element(stop).toBeVisible();
    await expect.element(send).not.toBeInTheDocument();
    expect(sends()).toHaveLength(1);
    expect(cancels()).toEqual([]);

    await box.fill('and the tax');
    await expect.element(send).toBeVisible();
    await expect.element(stop).not.toBeInTheDocument();
    // Escape stops the reply all the same, and what is typed stays.
    await userEvent.keyboard('{Escape}');
    expect(cancels()).toHaveLength(1);
    await expect.element(box).toHaveValue('and the tax');
    await box.fill(' ');
    await expect.element(stop).toBeVisible();

    const { id } = sends()[0] as unknown as { id: number };
    store.receive({ type: 'end', id, stopReason: 'cancelled' });
    await expect.element(stop).not.toBeInTheDocument();
    await expect.element(send).toBeDisabled();
  });

  it('pressed again while a message that waited comes back sends nothing, and Enter still does', async () => {
    let running = 0;
    const { ask, box, sends } = await open((message, own) => {
      if (message.type === 'cancel') {
        const waiting = { items: [], taken: 99 };
        const items = [{ key: 3, text: 'also the tax' }];
        own.receive({ type: 'back', chat: 1, id: 900, items, waiting });
        own.receive({ type: 'end', id: running, stopReason: 'cancelled' });
      }
    });
    running = await ask('hello');
    await page.getByRole('button', { name: 'Stop' }).click();
    // A click of its own, not the second of a double click.
    await expect.element(box).toHaveValue('also the tax');
    await page.getByRole('button', { name: 'Send' }).click();
    expect(sends()).toHaveLength(1);
    await expect.element(box).toHaveValue('also the tax');

    await focus(box);
    await userEvent.keyboard('{Enter}');
    expect(sends()).toHaveLength(2);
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

describe('a message sent while a reply is written', () => {
  const words = () => document.body.innerText;
  /** A reply that is written, and the messages the extension says wait. */
  const working = async (items: object[] = []) => {
    const opened = await open();
    const id = await opened.ask('Add a discount');
    const tell = (waiting: object[], read?: object) => {
      opened.store.receive({
        type: 'waiting',
        chat: 1,
        waiting: { items: waiting, taken: 99 },
        ...(read === undefined ? {} : { read: { id, parts: [read] } }),
      });
    };
    if (items.length > 0) {
      tell(items);
      await expect.element(page.getByText('Edit').first()).toBeInTheDocument();
    }
    return { ...opened, id, tell };
  };
  const asked = (posted: readonly PageMessage[]) =>
    posted.filter((one) => one.type === 'takeBack').map((one) => ({ ...one }));

  it('goes with one Enter, or with Send, and shows at once that it is not read yet', async () => {
    const { box, sends, tell } = await working();
    await box.fill('not for students');
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByText('not for students')).toBeVisible();
    await expect.element(page.getByText('Not read yet')).toBeVisible();
    await expect.element(box).toHaveValue('');

    await expect.element(page.getByRole('button', { name: 'Stop' })).toBeVisible();
    await box.fill('round it down');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect.poll(() => page.getByText('Not read yet').elements().length).toBe(2);
    expect(sends().slice(1)).toMatchObject([
      { text: 'not for students', adds: true },
      { text: 'round it down', adds: true },
    ]);

    // Once read, it is a message like every other, in its place in the reply.
    tell([], { kind: 'sent', key: 2, text: 'not for students' });
    await expect.poll(words).not.toContain('Not read yet');
    await expect.element(page.getByText('not for students')).toBeVisible();
  });

  it('says that it is next, under one word for all of them, and what became of one no longer needed', async () => {
    const { tell } = await working([
      { key: 4, text: 'round it down', state: 'unread' },
      { key: 2, text: 'then the README', state: 'next' },
      { key: 3, text: 'then the docs', state: 'next' },
    ]);
    const next = page.getByText('Next', { exact: true });
    await expect.element(next.first()).toBeVisible();
    expect(next.elements().filter((one) => !one.classList.contains('sr-only'))).toHaveLength(1);
    expect(words()).toMatch(/round it down[^]*Not read yet[^]*Next[^]*then the README/);

    tell([], { kind: 'sent', key: 2, text: 'then the README', state: 'dropped' });
    await expect.element(page.getByText('Not needed any more')).toBeVisible();
    await expect.element(page.getByText('then the README')).toBeVisible();
  });

  it('is asked back by a click on it, or with Edit and Remove, which show on hover and on focus', async () => {
    const { posted, box } = await working([{ key: 2, text: 'not for students', state: 'unread' }]);
    const shown = (name: string) =>
      Number(
        getComputedStyle(
          page.getByRole('button', { name }).element().closest('.waits-words') ?? document.body,
        ).opacity,
      );
    await page.getByRole('textbox', { name: 'Message' }).hover();
    await expect.poll(() => shown('Edit: not for students')).toBe(0);
    await focus(page.getByRole('button', { name: 'Edit: not for students' }));
    await expect.poll(() => shown('Edit: not for students')).toBe(1);
    await userEvent.keyboard('{Enter}');
    (document.activeElement as HTMLElement).blur();
    await expect.poll(() => shown('Edit: not for students')).toBe(0);
    await page.getByText('not for students', { exact: true }).hover();
    await expect.poll(() => shown('Remove: not for students')).toBe(1);
    await page.getByText('not for students', { exact: true }).click();
    await page.getByRole('button', { name: 'Remove: not for students' }).click();
    // The words that were pressed go away, so the cursor does not stay on them.
    await expect.element(box).toHaveFocus();
    expect(asked(posted)).toEqual(
      [true, true, false].map((edit) => ({ type: 'takeBack', chat: 1, key: 2, edit })),
    );
  });

  it('is asked back with Up in an empty message box, the last one first, and comes back into it', async () => {
    const { store, posted, box } = await working([
      { key: 3, text: 'round it down', state: 'unread' },
      { key: 2, text: 'then the README', state: 'next' },
    ]);
    await box.fill('typed');
    await userEvent.keyboard('{ArrowUp}');
    expect(asked(posted)).toEqual([]);
    await box.fill('');
    await userEvent.keyboard('{ArrowUp}');
    expect(asked(posted)).toEqual([{ type: 'takeBack', chat: 1, key: 3, edit: true }]);

    store.receive({
      type: 'back',
      chat: 1,
      id: 7,
      items: [{ key: 3, text: 'round it down' }],
      asked: true,
      waiting: { items: [{ key: 2, text: 'then the README', state: 'next' }], taken: 99 },
    });
    await expect.element(box).toHaveValue('round it down');
    await expect.element(box).toHaveFocus();
    await expect.poll(() => page.getByText('Not read yet').elements().length).toBe(0);
  });

  it('stays when the model read it just before, and says so, also to a screen reader', async () => {
    const { tell } = await working([{ key: 2, text: 'not for students', state: 'unread' }]);
    tell([], { kind: 'sent', key: 2, text: 'not for students', late: true });
    await expect.element(page.getByText(STAYS).first()).toBeVisible();
    expect(page.getByRole('button', { name: 'Edit: not for students' }).elements()).toEqual([]);
    const said = [...document.querySelectorAll('[aria-live]')].map((one) => one.textContent);
    expect(said).toContain(STAYS);
  });

  it('leaves the cursor in the message box when it is read under the words that have it', async () => {
    const { tell, box } = await working([{ key: 2, text: 'not for students', state: 'unread' }]);
    await focus(page.getByRole('button', { name: 'Remove: not for students' }));
    tell([], { kind: 'sent', key: 2, text: 'not for students' });
    await expect.element(box).toHaveFocus();
  });

  it('is counted for a screen reader, with those that were read', async () => {
    const one = { key: 2, text: 'not for students', state: 'unread' as const };
    const two = { key: 3, text: 'round it down', state: 'unread' as const };
    const { tell } = await working([one]);
    const said = () => [...document.querySelectorAll('[aria-live]')].map((at) => at.textContent);
    await expect.poll(said).toContain('Your message is not read yet');
    tell([one, two]);
    await expect.poll(said).toContain('2 messages are not read yet');
    tell([two], { kind: 'sent', key: 2, text: 'not for students' });
    await expect.poll(said).toContain('Your message was read. Your message is not read yet');
    tell([], { kind: 'sent', key: 3, text: 'round it down' });
    await expect.poll(said).toContain('2 messages were read');
  });

  it('says why one more is not sent, and keeps it in the message box', async () => {
    const { box } = await working(
      Array.from({ length: 20 }, (_, at) => ({
        key: at + 2,
        text: `note ${String(at)}`,
        state: 'unread' as const,
      })),
    );
    await box.fill('one more');
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByText(/20 messages are already waiting/).last()).toBeVisible();
    await expect.element(box).toHaveValue('one more');
  });

  it('fits a panel 280 pixels wide, however long a word of it is', async () => {
    await working([
      { key: 2, text: `see ${'a-very-long-name-'.repeat(12)}.ts`, state: 'unread' },
      { key: 3, text: 'b'.repeat(300), state: 'next' },
    ]);
    const panel = document.querySelector<HTMLElement>('[style*="320px"]');
    if (panel === null) {
      throw new Error('the page is not there');
    }
    panel.style.width = '280px';
    const right = panel.getBoundingClientRect().right;
    for (const one of document.querySelectorAll('.waiting *')) {
      if (one.closest('.sr-only') === null) {
        expect(one.getBoundingClientRect().right).toBeLessThanOrEqual(right);
      }
    }
  });
});

describe('the context meter', () => {
  const filled = { ...known, usedTokens: 100_000 };
  /** The page as wide as the panel, with a model in the message box. */
  async function inPanel(width: number, name: string) {
    await page.viewport(width, 600);
    onTestFinished(() => page.viewport(414, 896));
    const opened = await open();
    document.querySelector<HTMLElement>('[style*="320px"]')?.style.setProperty('width', '100%');
    opened.store.receive({ type: 'mode', mode: 'auto' });
    opened.store.receive({
      type: 'access',
      access: { provider: 'Anthropic', hasKey: true, id: 'b', model: name, level: 'high' },
    });
    const model = page.getByRole('button', { name: /^Model: / });
    await expect.element(model).toBeVisible();
    return {
      ...opened,
      place: (): string => JSON.stringify(model.element().getBoundingClientRect()),
    };
  }

  it.each([
    [280, 'Model B'],
    [280, 'a-model-with-a-very-long-name-1'],
    [330, 'Model B 5.6 Large'],
    [400, 'a-model-with-a-very-long-name-1'],
    [600, 'Model B'],
  ])(
    'never moves the model when it comes, nor with its number: %i pixels, %s',
    async (width, name) => {
      const { exchange, place } = await inPanel(width, name);
      const before = place();
      await exchange('first', { context: filled });
      await expect.element(meter()).toBeVisible();
      expect(place()).toBe(before);
      await exchange('second', { context: known });
      await expect.element(meter()).toHaveAttribute('aria-valuenow', '86');
      expect(place()).toBe(before);
    },
  );

  it('shows its number where there is room for it, and its details inside the panel', async () => {
    const { exchange } = await inPanel(280, 'a-model-with-a-very-long-name-1');
    await exchange('first', { context: known });
    const number = page.getByText('86%', { exact: true });
    await expect.element(number).not.toBeVisible();
    await userEvent.hover(meter());
    await expect.element(numbers()).toBeVisible();
    const details = numbers().element().closest('.context-details')?.getBoundingClientRect();
    expect(details?.left).toBeGreaterThanOrEqual(0);
    expect(details?.right).toBeLessThanOrEqual(280);
    await page.viewport(600, 600);
    await expect.element(number).toBeVisible();
  });

  it('is a count in every panel where the limit is not known', async () => {
    const { exchange } = await inPanel(280, 'a-model-with-a-very-long-name-1');
    await exchange('first', { context: { kind: 'known', usedTokens: 1_200_000 } });
    const count = page.getByText('1.2M', { exact: true });
    await expect.element(count).toBeVisible();
    const mode = page.getByRole('button', { name: 'Auto' }).element().getBoundingClientRect();
    expect(count.element().getBoundingClientRect().left).toBeGreaterThanOrEqual(mode.right);
  });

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
  it('stays on a button of an earlier reply', async () => {
    const { ask, exchange, store } = await open();
    await exchange('first');
    const id = await ask('second');
    const copy = page.getByRole('button', { name: 'Copy reply' });
    await focus(copy);
    store.receive({ type: 'text', id, text: 'Second reply.' });
    store.receive({ type: 'end', id, stopReason: 'end', elapsedMs: 3_000 });

    await expect.poll(status).toBe('Done');
    await expect.element(copy.first()).toHaveFocus();
  });

  it('finds the icon that copies a reply, which shows only on hover and on focus', async () => {
    const { exchange, posted, store } = await open();
    await exchange('first');
    const copy = page.getByRole('button', { name: 'Copy reply' });
    const seen = (): string => getComputedStyle(copy.element()).opacity;
    expect(seen()).toBe('0');
    // Its words are drawn beside it, and are no part of the text of the reply.
    expect(getComputedStyle(copy.element(), '::after').content).toBe('"Copy reply"');
    expect(copy.element().textContent).toBe('');
    await focus(copy);
    await expect.poll(seen).toBe('1');
    await userEvent.keyboard('{Enter}');
    expect(posted).toContainEqual(
      expect.objectContaining({ type: 'copy', text: 'Reply to first.' }) as unknown,
    );

    const { id } = posted.findLast(({ type }) => type === 'copy') as unknown as { id: number };
    store.receive({ type: 'copied', id, ok: true });
    await expect.element(page.getByRole('button', { name: 'Copied' })).toHaveFocus();
  });

  it('is told when a reply could not be copied', async () => {
    const { exchange, posted, store } = await open();
    await exchange('first');
    await focus(page.getByRole('button', { name: 'Copy reply' }));
    await userEvent.keyboard('{Enter}');
    const { id } = posted.findLast(({ type }) => type === 'copy') as unknown as { id: number };
    store.receive({ type: 'copied', id, ok: false });
    const failed = page.getByRole('button', { name: 'Could not copy' });
    await expect.element(failed).toBeVisible();
    expect(getComputedStyle(failed.element(), '::after').visibility).toBe('visible');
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

  it('is left where the person types outside of the page', async () => {
    const { ask, store, box } = await open();
    const id = await ask('hello');
    const taken = vi.spyOn(box.element() as HTMLElement, 'focus');
    // The element that had the focus is still named while another part of the window has it.
    inPage = false;
    onTestFinished(() => {
      inPage = true;
    });
    store.receive({ type: 'text', id, text: 'Done.' });
    store.receive({ type: 'end', id, stopReason: 'end' });
    await expect.poll(status).toBe('Done');
    expect(taken).not.toHaveBeenCalled();
  });
});

describe('the cursor when the window starts', () => {
  it('is left where the person types, and comes to the text box with the person', async () => {
    inPage = false;
    onTestFinished(() => {
      inPage = true;
    });
    const store = new ChatStore(() => undefined);
    await render(<App store={store} />);
    const shown = { type: 'show', entries: [], draft: '', carry: false } as const;
    store.receive({ ...shown, seq: 1, key: 1 });
    const box = page.getByRole('textbox', { name: 'Message' });
    await expect.element(box).toBeEnabled();
    await expect.element(box).not.toHaveFocus();

    window.dispatchEvent(new FocusEvent('focus'));
    await expect.element(box).toHaveFocus();

    // The same each time the person comes back.
    (box.element() as HTMLElement).blur();
    window.dispatchEvent(new FocusEvent('focus'));
    await expect.element(box).toHaveFocus();

    // A chat that is shown later was asked for, so the cursor is wanted here.
    (box.element() as HTMLElement).blur();
    store.receive({ ...shown, seq: 2, key: 2 });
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
    // The question takes the room the row had, so that the rows below it stay.
    const height = () =>
      page.getByRole('listbox').getByRole('option').nth(1).element().clientHeight;
    const before = height();
    await trash.click();
    await expect.element(page.getByText('Delete this chat?')).toBeVisible();
    expect(height()).toBe(before);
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

describe('the chosen row of a list in a high contrast theme', () => {
  it('has the line that theme marks what is active with', async () => {
    // Such a theme gives this line, and no ground for the chosen row.
    document.body.className = 'vscode-high-contrast';
    document.body.style.setProperty('--vscode-contrastActiveBorder', 'rgb(243, 133, 24)');
    onTestFinished(() => {
      document.body.className = '';
      document.body.style.removeProperty('--vscode-contrastActiveBorder');
    });
    const { store } = await open();
    store.receive({
      type: 'history',
      items: [1, 2].map((key) => ({ key, title: `chat ${String(key)}`, description: 'now' })),
    });
    const lines = () =>
      page
        .getByRole('option')
        .elements()
        .map((one) => getComputedStyle(one).outline);

    await userEvent.keyboard('{ArrowDown}');
    await expect
      .poll(lines)
      .toEqual([
        expect.stringContaining('none'),
        expect.stringMatching(/^rgb\(243, 133, 24\) solid 1px/),
      ]);
  });
});

describe('a list of thousands of chats', () => {
  const chats = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, at) => ({
      key: 1000 + from + at,
      title: `chat number ${String(from + at)}`,
      description: '1 day ago',
      deletable: true as const,
    }));
  const option = (at: number) =>
    page.getByRole('option', { name: new RegExp(`^chat number ${String(at)} `) });
  const options = () => page.getByRole('option').elements();
  const search = () => page.getByRole('combobox', { name: 'Search chats' });
  const frame = () => page.getByRole('listbox').element().parentElement ?? document.body;

  it('has every chat at its place, and only those in view on the page', async () => {
    const { store, posted } = await open();
    store.receive({ type: 'history', items: chats(0, 10_000) });
    await expect.element(option(0)).toBeVisible();
    expect(options().length).toBeLessThan(100);

    frame().scrollTop = frame().scrollHeight;
    await expect.element(option(9999)).toBeVisible();
    expect(options().length).toBeLessThan(100);
    await expect.element(option(9999)).toHaveAttribute('aria-posinset', '10000');
    await expect.element(option(9999)).toHaveAttribute('aria-setsize', '10000');
    // The rows follow each other without a gap, and none lies over another.
    const places = options()
      .map((one) => one.getBoundingClientRect())
      .filter((box) => box.top >= 0);
    for (const [at, box] of places.slice(1).entries()) {
      expect(Math.abs(box.top - (places[at]?.bottom ?? 0))).toBeLessThan(0.1);
    }
    await option(9998).click();
    expect(posted.at(-1)).toEqual({ type: 'open', key: 10_998 });
  });

  it('is gone through and searched with the keyboard, to the last one', async () => {
    const { store, posted } = await open();
    store.receive({ type: 'history', items: chats(0, 10_000) });
    await expect.element(search()).toHaveFocus();

    // Up from the first row leads to the last.
    await userEvent.keyboard('{ArrowUp}');
    await expect.element(option(9999)).toBeVisible();
    await expect.element(search()).toHaveAttribute('aria-activedescendant', 'history-item-10999');
    await userEvent.keyboard('number 765');
    await expect.element(option(7650)).toBeVisible();
    expect(options()).toHaveLength(11);
    await userEvent.keyboard('{ArrowDown}{Enter}');
    expect(posted.at(-1)).toEqual({ type: 'open', key: 8650 });
  });

  it('keeps the rows in view, the highlight and the search while older chats come', async () => {
    const { store } = await open();
    store.receive({ type: 'history', items: chats(0, 100), more: 'coming' });
    await expect.element(option(0)).toHaveAttribute('aria-setsize', '-1');
    frame().scrollTop = 2000;
    await expect.element(option(40)).toBeVisible();
    const top = () => option(40).element().getBoundingClientRect().top;
    const before = top();

    store.receive({ type: 'olderChats', items: chats(100, 200), more: 'coming' });
    await expect.poll(() => frame().scrollHeight).toBeGreaterThan(10_000);
    expect(top()).toBe(before);
    expect(frame().scrollTop).toBe(2000);

    await search().fill('number 27');
    await expect.poll(() => options().length).toBe(1);
    await search().fill('number 273');
    await expect.element(page.getByText('Looking for chats…')).toBeVisible();
    // A chat that was given before is not listed twice.
    store.receive({ type: 'olderChats', items: chats(199, 300) });
    await expect.element(option(273)).toHaveAttribute('aria-selected', 'true');
    expect(options()).toHaveLength(1);
    await expect.element(page.getByText('Looking for chats…')).not.toBeInTheDocument();
  });

  it('keeps what it has when older chats cannot be read, and says so', async () => {
    const { store } = await open();
    store.receive({ type: 'history', items: chats(0, 100), more: 'coming' });
    store.receive({ type: 'olderChats', items: [], more: 'failed' });

    await expect
      .element(page.getByText(/^Some chats could not be read/))
      .toHaveAttribute('role', 'status');
    await expect.element(option(0)).toBeVisible();
  });

  it('keeps the row that asks whether to delete its chat, with the focus, when it is scrolled away', async () => {
    const { store, posted } = await open();
    store.receive({ type: 'history', items: chats(0, 1000) });
    await option(1).getByRole('button', { name: 'Delete chat' }).click();
    const cancel = page.getByRole('button', { name: 'Cancel' });
    await expect.element(cancel).toHaveFocus();

    frame().scrollTop = 30_000;
    await expect.element(option(571)).toBeVisible();
    await expect.element(cancel).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(search()).toHaveFocus();
    expect(posted.filter((message) => message.type === 'deleteChat')).toEqual([]);
  });
});

describe('the key button above the panel', () => {
  it('always opens something: that the keys are read, that they could not be, or the keys', async () => {
    const { store } = await open();
    store.receive({ type: 'keysUnknown', open: true });
    await expect.element(page.getByText('Reading your saved keys')).toBeVisible();
    store.receive({ type: 'keysUnknown', failed: true });
    await expect.element(page.getByText('Your saved keys could not be read.')).toBeVisible();
    // A key can be added all the same.
    await expect.element(page.getByRole('button', { name: 'Add a key' })).toBeVisible();
    store.receive({
      type: 'keys',
      keys: { items: [{ id: 'a', label: 'Work', place: 'api.anthropic.com' }], old: [] },
    });
    await expect.element(page.getByText('Work')).toBeVisible();
    await expect.element(page.getByText(/could not be read/)).not.toBeInTheDocument();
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

describe('the controls in the message box', () => {
  const access = { provider: 'Anthropic', hasKey: true, id: 'model-b' } as const;
  const model = () => page.getByRole('button', { name: /^Model: / });

  it('sit on a fill of their own, and the model names its level only when one was chosen', async () => {
    const { store } = await open();
    store.receive({ type: 'mode', mode: 'auto' });
    store.receive({
      type: 'access',
      access: { ...access, model: 'Model B', levels: ['high', 'xhigh'] },
    });
    await expect.poll(() => model().element().textContent).toBe('Model B');

    store.receive({
      type: 'access',
      access: { ...access, model: 'Model B', levels: ['high', 'xhigh'], level: 'xhigh' },
    });
    await expect
      .element(
        page.getByRole('button', {
          name: 'Model: Model B. How much it thinks: Extra high. Choose another.',
        }),
      )
      .toHaveTextContent('Model BExtra');
    // They are read as one line of text, in one size.
    const [name, level] = [...model().element().children].map((part) => getComputedStyle(part));
    expect(level?.fontSize).toBe(name?.fontSize);

    // A level the model no longer has is not shown.
    store.receive({
      type: 'access',
      access: { ...access, model: 'Model B', levels: ['high'], level: 'xhigh' },
    });
    await expect.poll(() => model().element().textContent).toBe('Model B');

    const composer = document.querySelector('.composer');
    if (composer === null) {
      throw new Error('there is no message box');
    }
    const box = getComputedStyle(composer).backgroundColor;
    for (const control of [page.getByRole('button', { name: 'Auto', exact: true }), model()]) {
      const fill = getComputedStyle(control.element()).backgroundColor;
      expect(fill).not.toBe('rgba(0, 0, 0, 0)');
      expect(fill).not.toBe(box);
    }
  });

  it('keep the level whole in a narrow panel, where the name of the model gives way, and Send inside the box', async () => {
    const { store, exchange } = await open();
    store.receive({ type: 'mode', mode: 'auto' });
    store.receive({
      type: 'access',
      access: {
        ...access,
        model: 'Claude Model 5 with a long name',
        levels: ['medium'],
        level: 'medium',
      },
    });
    // The meter shows a number, its widest form.
    await exchange('first', { context: known });
    const auto = page.getByRole('button', { name: 'Auto', exact: true });
    await expect.element(auto).toBeVisible();
    const frame = auto.element().closest<HTMLElement>('[style*="width"]');
    if (frame === null) {
      throw new Error('the panel has no width');
    }
    const word = () =>
      document.querySelector('.choice-word')?.getBoundingClientRect().width ?? Number.NaN;
    const [name, level] = [...model().element().children];
    if (name === undefined || level === undefined) {
      throw new Error('the model has no name and level');
    }
    const cut = (part: Element) => part.scrollWidth > part.clientWidth;
    const send = () =>
      page
        .getByRole('button', { name: /^(Send|Stop)$/ })
        .element()
        .getBoundingClientRect();
    // Every control of the row stays within the box, on both sides, and Send keeps its size.
    const inside = () => {
      const box = document.querySelector('.composer')?.getBoundingClientRect();
      const parts = [...document.querySelectorAll('.composer-row > *')]
        .map((part) => part.getBoundingClientRect())
        .filter((part) => part.width > 0);
      return (
        box !== undefined &&
        send().width === 26 &&
        parts.every((part) => part.left >= box.left && part.right <= box.right)
      );
    };

    // 170 px is the narrowest VS Code lets a side bar be.
    for (const width of ['170px', '200px', '280px']) {
      frame.style.width = width;
      await expect.poll(() => word() <= 1).toBe(true);
      await expect.poll(inside).toBe(true);
      expect(cut(name)).toBe(true);
      expect(cut(level)).toBe(false);
      expect(level.getBoundingClientRect().right).toBeLessThanOrEqual(
        model().element().getBoundingClientRect().right,
      );
    }

    // A side bar of the width VS Code opens it at shows the word of the mode.
    frame.style.width = '340px';
    await expect.poll(() => word() > 10).toBe(true);
    await expect.poll(inside).toBe(true);

    frame.style.width = '600px';
    await expect.poll(() => cut(name)).toBe(false);
    expect(inside()).toBe(true);

    // The same while a reply is written, with Stop in the place of Send.
    await userEvent.fill(page.getByRole('textbox', { name: 'Message' }), 'second');
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('button', { name: 'Stop' })).toBeVisible();
    for (const width of ['170px', '200px', '280px']) {
      frame.style.width = width;
      await expect.poll(inside).toBe(true);
      expect(level.getBoundingClientRect().right).toBeLessThanOrEqual(
        model().element().getBoundingClientRect().right,
      );
    }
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

  it('asks for a reply from the first message on, also while that one is answered', async () => {
    const { ask, box } = await open();
    await ask('first');
    await expect.element(box).toHaveAttribute('placeholder', 'Reply to iCode');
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

  it('opens once: a list that is known is the first thing seen, and one still asked for has its room', async () => {
    const { store } = await withKey();
    const sheet = () => document.querySelector<HTMLElement>('.sheet');
    const seen = () => getComputedStyle(sheet() ?? document.body).opacity;
    // Read as it comes: a click can take longer than the sheet stays out of sight.
    const first = new Promise<string>((resolve) => {
      new MutationObserver((_, watcher) => {
        if (sheet() !== null) {
          watcher.disconnect();
          resolve(seen());
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    await model().click();
    // Nothing yet, but what is typed is already taken.
    expect(await first).toBe('0');
    await expect.element(search()).toHaveFocus();
    store.receive(READY);
    await expect.element(row(/Model B/)).toBeVisible();
    expect(seen()).toBe('1');

    await userEvent.keyboard('{Escape}');
    await model().click();
    await expect.poll(seen).toBe('1');
    const items = Array.from({ length: 40 }, (_, at) => ({ id: `model-${String(at)}` }));
    const before = sheet()?.offsetHeight ?? 0;
    expect(before).toBeGreaterThan(200);
    store.receive({ type: 'models', models: { state: 'ready', items } });
    await expect.element(row(/model-1$/)).toBeInTheDocument();
    expect(sheet()?.offsetHeight).toBe(before);
  });

  it('keeps its height while the models of another key are still asked for', async () => {
    const { store } = await withKey();
    await model().click();
    const height = () => document.querySelector<HTMLElement>('.sheet')?.offsetHeight ?? 0;
    const full = height();
    const note = {
      state: 'ready',
      items: [{ id: 'model-one', key: 'k1', inUse: true }],
      groups: [
        { id: 'k1', label: 'First', inUse: true },
        { id: 'k2', label: 'Second' },
      ],
    };
    store.receive({ type: 'models', models: { ...note, asking: true } });
    await expect.element(row(/model-one/)).toBeVisible();
    expect(height()).toBe(full);
    // Asked for again by a command, the list that is shown stays.
    store.receive({ type: 'models', models: { state: 'loading' } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect.element(row(/model-one/)).toBeVisible();
    store.receive({ type: 'models', models: note });
    await expect.poll(height).toBeLessThan(full);
  });

  it('closes up in steps around a short list that took a while to come', async () => {
    const { store } = await open();
    store.receive({ type: 'models', models: { state: 'loading' } });
    await expect.poll(() => document.querySelector('.sheet.seen')).not.toBeNull();
    const height = () => document.querySelector('.sheet')?.getBoundingClientRect().height ?? NaN;
    const heights = [height()];
    store.receive({ type: 'models', models: { state: 'ready', items: [{ id: 'model-one' }] } });
    for (let frame = 0; frame < 30; frame += 1) {
      await new Promise(requestAnimationFrame);
      heights.push(height());
    }
    expect(heights.every((at, frame) => at <= (heights[frame - 1] ?? at) + 0.5)).toBe(true);
    expect(new Set(heights.map(Math.round)).size).toBeGreaterThan(MOVES);
    expect(heights.at(-1)).toBeLessThan((heights[0] ?? 0) / 2);
  });

  it('keeps its order when the first model is picked, and an older one that was in use stays', async () => {
    const { store } = await open();
    const ids = () =>
      [...document.querySelectorAll('#model-rows [role=option]')].map(
        (one) => /model-(?:old|a|b)/.exec(one.textContent)?.[0],
      );
    const list = (inUse?: string) => {
      store.receive({
        type: 'models',
        models: {
          state: 'ready',
          items: [{ id: 'model-a' }, { id: 'model-b' }, { id: 'model-old', shelf: 'older' }].map(
            (one) => ({ ...one, ...(one.id === inUse ? { inUse: true } : {}) }),
          ),
        },
      });
    };
    store.receive({ type: 'models', models: { state: 'loading' } });
    list();
    await expect.poll(ids).toEqual(['model-a', 'model-b']);
    list('model-b');
    await expect.element(row(/model-b.*in use/)).toBeVisible();
    expect(ids()).toEqual(['model-a', 'model-b']);

    store.closeModels();
    await expect.poll(ids).toEqual([]);
    store.receive({ type: 'models', models: { state: 'loading' } });
    list('model-old');
    await expect.poll(ids).toEqual(['model-old', 'model-a', 'model-b']);
    list('model-a');
    await expect.element(row(/model-a.*in use/)).toBeVisible();
    expect(ids()).toEqual(['model-old', 'model-a', 'model-b']);
  });

  it('scrolls a long list in one place, and not the sheet around it as well', async () => {
    const { store } = await withKey();
    await model().click();
    const items = Array.from({ length: 40 }, (_, at) => ({
      id: `model-${String(at)}`,
      levels: ['low', 'high'],
      ...(at === 1 ? { inUse: true } : {}),
    }));
    store.receive({ type: 'models', models: { state: 'ready', items } });
    await expect.element(row(/model-1 .*in use/)).toBeInTheDocument();

    const taller = (selector: string): boolean => {
      const one = document.querySelector(selector);
      return one !== null && one.scrollHeight > one.clientHeight;
    };
    expect([taller(':has(> #model-rows)'), taller('.sheet')]).toEqual([true, false]);
  });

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
    // The one in use, the others usually chosen, then the older ones, then the rest.
    await expect.element(row(/Model B/)).toHaveAttribute('id', 'model-row-0');
    await expect.element(row(/Model C/)).toHaveAttribute('id', 'model-row-1');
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
    await expect.element(row(/Model C/)).toHaveAttribute('aria-selected', 'true');

    store.receive({
      type: 'models',
      models: { state: 'ready', items: [{ id: 'model-new' }, ...READY.models.items] },
    });
    await expect.element(row(/model-new/)).toBeVisible();
    await expect.element(row(/Model C/)).toHaveAttribute('aria-selected', 'true');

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

    expect(posted.at(-1)).toEqual({ type: 'pickModel', id: 'model-c' });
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

  /** A list as a provider gives it: names that differ at their ends. */
  const LONG = {
    type: 'models',
    models: {
      state: 'ready',
      items: [
        {
          id: 'claude-opus-5-6',
          name: 'Claude Opus 5.6',
          inUse: true,
          levels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { id: 'claude-sonnet-5-1', name: 'Claude Sonnet 5.1', levels: ['low', 'high'] },
        { id: 'claude-haiku-5', name: 'Claude Haiku 5' },
        { id: 'claude-opus-4-1', name: 'Claude Opus 4.1', retires: '2027-03-01', shelf: 'older' },
      ],
    },
  } as const;

  it('shows the whole name of each model in the narrowest side bar', async () => {
    // 194 pixels, less what the scroll bar of a long list takes of it in an editor.
    await page.viewport(180, 600);
    onTestFinished(() => page.viewport(414, 896));
    const { store } = await withKey();
    document
      .querySelector('.composer')
      ?.closest<HTMLElement>('[style]')
      ?.style.setProperty('width', '100%');
    await model().click();
    store.receive(LONG);
    await expect.element(row(/Claude Sonnet 5.1/)).toBeVisible();
    await page.getByRole('button', { name: 'Older and other models (1)' }).click();
    // The level of the model that is highlighted takes no room from its name.
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    await expect.element(row(/Claude Sonnet 5.1/)).toHaveAttribute('aria-selected', 'true');
    expect(page.getByRole('listbox').element().clientWidth).toBeLessThan(160);
    for (const { name } of LONG.models.items) {
      const shown = page.getByRole('listbox').getByText(name, { exact: true }).element();
      expect(shown.scrollWidth).toBeLessThanOrEqual(shown.clientWidth);
      const { left, right } = shown.getBoundingClientRect();
      const list = page.getByRole('listbox').element().getBoundingClientRect();
      expect(left).toBeGreaterThanOrEqual(list.left);
      expect(right).toBeLessThanOrEqual(list.right);
    }
    const why = page.getByText(/^retires 2027-03-01/).element();
    expect(why.scrollWidth).toBeLessThanOrEqual(why.clientWidth);
    await expect.element(row(/Claude Sonnet 5.1/)).toHaveAttribute('title', 'claude-sonnet-5-1');
  });

  it('shows more than the model in use in a low panel, with the older ones after them', async () => {
    await page.viewport(900, 260);
    onTestFinished(() => page.viewport(414, 896));
    const { store } = await withKey();
    await model().click();
    store.receive(LONG);
    await expect.element(row(/Claude Opus 5.5/)).toBeVisible();
    const inView = page
      .getByRole('option')
      .elements()
      .filter((one) => {
        const { left, bottom } = one.getBoundingClientRect();
        return one.contains(document.elementFromPoint(left + 40, bottom - 2));
      });
    expect(inView.length).toBeGreaterThanOrEqual(2);
    const older = page.getByRole('button', { name: 'Older and other models (1)' });
    older.element().scrollIntoView();
    await older.click();
    await expect.element(row(/Claude Opus 4.1/)).toBeInTheDocument();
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

describe('the levels of a model, in the list of models', () => {
  const FIVE = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
  const items = (inUse: string) =>
    [
      { id: 'model-b', name: 'Model B', levels: FIVE },
      { id: 'model-c', name: 'Model C', levels: ['low', 'high'], level: 'high' },
      { id: 'model-a', name: 'Model A' },
    ].map((item) => (item.id === inUse ? { ...item, inUse: true } : item));
  const button = () => page.getByRole('button', { name: /^Model: / });
  const list = () => page.getByRole('listbox', { name: 'Models' });
  const line = () =>
    page.getByRole('group', { name: 'How much it thinks. More is slower and can cost more.' });
  const level = (name: string) => line().getByRole('button', { name, exact: true });
  const row = (name: RegExp) => page.getByRole('option', { name });

  async function opened(access: object = {}) {
    const page = await open();
    const tell = (id: string, more: object = {}): void => {
      page.store.receive({
        type: 'access',
        access: { provider: 'Anthropic', hasKey: true, id, model: id, ...more },
      });
    };
    const show = (inUse: string): void => {
      page.store.receive({ type: 'models', models: { state: 'ready', items: items(inUse) } });
    };
    tell('model-b', { levels: FIVE, ...access });
    await button().click();
    show('model-b');
    await expect.element(row(/Model B/)).toBeVisible();
    return { ...page, tell, show };
  }

  it('stand in one line under the model in use, its default first, and a click picks one and closes', async () => {
    const { posted } = await opened();

    expect(
      line()
        .getByRole('button')
        .elements()
        .map((one) => one.textContent),
    ).toEqual(['Default', 'Low', 'Medium', 'High', 'Extra', 'Max']);
    await expect.element(level('Default')).toHaveAttribute('aria-pressed', 'true');
    await expect
      .element(level('Extra high'))
      .toHaveAttribute(
        'title',
        'Extra high. How much it thinks. More is slower and can cost more.',
      );
    await expect.element(row(/Model B.*in use.*how much it thinks: Default/)).toBeVisible();
    // Another model shows what is kept for it, and one without levels says nothing of them.
    await expect.poll(() => row(/Model C/).element().lastChild?.textContent).toBe('High');
    await expect.element(row(/Model A/)).not.toHaveTextContent('thinks');

    await level('Extra high').click();
    expect(posted.at(-1)).toEqual({ type: 'pickModel', id: 'model-b', level: 'xhigh' });
    await expect.element(list()).not.toBeInTheDocument();
    await expect.element(button()).toHaveFocus();
  });

  it('show under another model once it is clicked, which leaves the list open, and a click on that model closes it', async () => {
    const { posted, show, tell } = await opened();

    await row(/Model C/).click();
    expect(posted.at(-1)).toEqual({ type: 'pickModel', id: 'model-c', stay: true });
    tell('model-c', { level: 'high' });
    show('model-c');
    await expect.element(level('High')).toHaveAttribute('aria-pressed', 'true');
    expect(line().getByRole('button').elements()).toHaveLength(3);
    // The cursor is still where the arrow keys are heard.
    await expect
      .element(page.getByRole('combobox', { name: 'Search models or type a model name' }))
      .toHaveFocus();

    await row(/Model C/).click();
    await expect.element(list()).not.toBeInTheDocument();
  });

  it('are not picked by the second click of a double click, on the model or where a level came up', async () => {
    const { posted, show, tell } = await opened();
    const picks = () => posted.filter((message) => message.type === 'pickModel');

    await row(/Model C/).dblClick();
    tell('model-c');
    show('model-c');
    await expect.element(level('Low')).toBeVisible();
    level('Low')
      .element()
      .dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));

    expect(picks()).toEqual([{ type: 'pickModel', id: 'model-c', stay: true }]);
    await expect.element(list()).toBeVisible();
  });

  it('come into view when the model comes in use at the end of a long list', async () => {
    const { store, tell } = await opened();
    const many = (inUse: string) => {
      store.receive({
        type: 'models',
        models: {
          state: 'ready',
          items: Array.from({ length: 40 }, (_one, place) => ({
            id: `model-${String(place)}`,
            levels: FIVE,
            ...(inUse === `model-${String(place)}` ? { inUse: true as const } : {}),
          })),
        },
      });
    };
    tell('model-0');
    many('model-0');
    await row(/model-39/).click();
    tell('model-39', { levels: FIVE });
    many('model-39');

    await expect
      .poll(() => {
        const words = line().element().getBoundingClientRect();
        const room = list().element().getBoundingClientRect();
        // A list scrolls by whole pixels, so a part of one can be missing.
        return words.top > room.top - 1 && words.bottom < room.bottom + 1;
      })
      .toBe(true);
  });

  it('close with the list when another page shows it, without a word back', async () => {
    const { posted, store } = await opened();
    const before = posted.length;

    store.receive({ type: 'modelsClosed' });

    await expect.element(list()).not.toBeInTheDocument();
    expect(posted.slice(before)).toEqual([]);
  });

  it('do not come up again from an Enter that is still held down after a pick', async () => {
    const { posted } = await opened();
    const before = posted.length;

    await userEvent.keyboard('{Enter>4/}');

    await expect.element(button()).toHaveFocus();
    await expect.element(list()).not.toBeInTheDocument();
    expect(posted.slice(before)).toEqual([{ type: 'pickModel', id: 'model-b' }]);
  });

  it('close with the click on a model that has none', async () => {
    const { posted } = await opened();

    await row(/Model A/).click();

    expect(posted.at(-1)).toEqual({ type: 'pickModel', id: 'model-a' });
    await expect.element(list()).not.toBeInTheDocument();
  });

  it('change with the left and right keys for the highlighted model, and count once Enter picks it', async () => {
    const { posted } = await opened({ level: 'xhigh' });
    await expect.element(level('Extra high')).toHaveAttribute('aria-pressed', 'true');

    // The last one is the end of the line.
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    await expect.element(level('Max')).toHaveAttribute('aria-pressed', 'true');
    const before = posted.length;
    await userEvent.keyboard('{Escape}');
    expect(posted.slice(before)).toEqual([{ type: 'modelsClosed' }]);
    expect(posted.some((message) => message.type === 'pickModel')).toBe(false);
  });

  it('are picked with another model by Enter, and the keys move the cursor in what is typed', async () => {
    const { posted } = await opened();

    await userEvent.keyboard('{ArrowDown}{ArrowLeft}');
    await expect.element(row(/Model C.*how much it thinks: Low/)).toBeVisible();
    expect(row(/Model C/).element().lastChild?.textContent).toBe('Low');
    await userEvent.keyboard('{ArrowLeft}{Enter}');
    expect(posted.at(-1)).toEqual({ type: 'pickModel', id: 'model-c', level: 'default' });
    await expect.element(list()).not.toBeInTheDocument();

    await button().click();
    await userEvent.keyboard('model-{ArrowLeft}{ArrowRight}b{Enter}');
    expect(posted.at(-1)).toEqual({ type: 'pickModel', id: 'model-b' });
  });

  it('are there for a model in use that the provider does not list', async () => {
    const { posted, store } = await opened({ levels: ['high'] });
    store.receive({
      type: 'models',
      models: { state: 'failed', words: 'This server does not list its models.' },
    });

    await expect.element(row(/model-b.*in use/)).toBeVisible();
    expect(line().getByRole('button').elements()).toHaveLength(2);
    // Another name that is typed can still be used, and Enter takes it.
    await userEvent.keyboard('model');
    await expect.element(row(/Use the name "model"/)).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Enter}');
    expect(posted.at(-1)).toEqual({ type: 'pickModel', id: 'model' });
  });

  it('stay on one line in a narrow panel, and are never cut or touching in a wider font', async () => {
    await opened({ level: 'medium' });
    const frame = button().element().closest<HTMLElement>('[style*="width"]');
    const room = line().element() as HTMLElement;
    if (frame === null) {
      throw new Error('the panel has no width');
    }
    const words = () =>
      line()
        .getByRole('button')
        .elements()
        .map((one) => one.getBoundingClientRect());
    const apart = () => {
      const { left, right } = room.getBoundingClientRect();
      const all = words();
      return all.every((one, place) => {
        const next = all[place + 1];
        return (
          one.left >= left &&
          one.right <= right &&
          (next === undefined || next.top >= one.bottom || next.left >= one.right)
        );
      });
    };
    const ownFont = room.style.fontFamily;
    for (const width of ['280px', '320px', '380px', '420px']) {
      frame.style.width = width;
      // The font of this computer, which can be a very wide one.
      room.style.fontFamily = ownFont;
      await expect.poll(apart).toBe(true);
      // A font as wide as those VS Code uses.
      room.style.fontFamily = 'Arial, "Liberation Sans"';
      await expect.poll(apart).toBe(true);
      await expect.poll(() => new Set(words().map((one) => one.top)).size).toBe(1);
    }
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
    // The list holds no field: a key is typed in the form that opens from it.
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
    expect(form.getByRole('option', { name: 'xAI (Grok)' }).elements()).toHaveLength(1);
    // The line that will say where the key goes is in the page before it says it.
    expect(form.getByRole('status').elements()).toHaveLength(2);
    await provider(form).selectOptions('OpenRouter');

    await expect.element(form.getByText('Sent only to openrouter.ai.')).toBeVisible();
    expect(form.getByLabelText('Address of the server').elements()).toEqual([]);
    await form.getByRole('button', { name: 'Save' }).click();

    expect(sent(posted, before)).toEqual([
      { type: 'saveKey', key: 'or-plain-test', place: 'openrouter' },
    ]);
  });

  it.each([614, 420, 340])(
    'has all of the form for a key of a server in view in a panel %i pixels high',
    async (high) => {
      await page.viewport(290, high);
      onTestFinished(() => page.viewport(414, 896));
      const { store } = await withKeys();
      store.addKey();
      const form = page.getByRole('group', { name: 'Add a key' });
      await form.getByPlaceholder('Paste your API key').fill('a1b2c3d4e5f6');
      await provider(form).selectOptions('Other OpenAI-compatible server');
      const address = form.getByLabelText('Address of the server');
      await address.fill('http://my-server');
      const wrong = form.getByText(/unless the server is on this computer/);
      const save = form.getByRole('button', { name: 'Save' });
      for (const part of [address, wrong, save]) {
        await expect.element(part).toBeVisible();
        const { left, right, top, bottom } = part.element().getBoundingClientRect();
        const middle = (left + right) / 2;
        expect(document.elementFromPoint(middle, top + 2)).toBe(part.element());
        expect(document.elementFromPoint(middle, bottom - 2)).toBe(part.element());
      }
    },
  );

  it('recognises the key of a provider by its beginning, and asks nothing more', async () => {
    const { posted } = await withKeys();
    const before = posted.length;

    openList();
    await page.getByRole('button', { name: 'Add a key' }).click();
    const form = page.getByRole('group', { name: 'Add a key' });
    // A provider chosen for an earlier text does not hold for a key that is recognised.
    await form.getByPlaceholder('Paste your API key').fill('or-plain-test');
    await provider(form).selectOptions('Together AI');
    await form.getByPlaceholder('Paste your API key').fill('gsk_test');

    await expect.element(form.getByText('Groq key. Sent only to api.groq.com.')).toBeVisible();
    expect(provider(form).elements()).toEqual([]);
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
    await provider(form).selectOptions('Other OpenAI-compatible server');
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

    await provider(form).selectOptions('Other OpenAI-compatible server');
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
    await expect.element(page.getByRole('combobox', { name: 'Search chats' })).toBeVisible();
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
    // The model decides which of the saved keys is used.
    await page.getByRole('button', { name: 'Choose a model' }).click();
    expect(posted.at(-1)).toEqual({ type: 'models' });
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

describe('a message sent while no key is in use', () => {
  const NO_KEY = { provider: '', hasKey: false } as const;
  const form = () => page.getByRole('group', { name: 'Add a key' });

  it('stays in the box while the form for a key opens, and goes with the next Enter after', async () => {
    const { store, posted, sends, box } = await open();
    store.receive({ type: 'access', access: NO_KEY });
    store.receive({ type: 'keys', keys: { items: [], old: [] } });
    await box.fill('What does this project do?');
    await userEvent.keyboard('{Enter>3/}');

    // What is missing is said where the cursor is now.
    await expect.element(form().getByLabelText('Add a key to send your message')).toHaveFocus();
    expect(sends()).toEqual([]);
    await expect.element(box).toHaveValue('What does this project do?');
    await expect.element(page.getByRole('button', { name: 'Add API key' })).toBeInTheDocument();

    await userEvent.keyboard('{Escape}');
    await expect.element(box).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await form().getByPlaceholder('Paste your API key').fill('gsk_test');
    await userEvent.keyboard('{Enter}');
    expect(posted.at(-1)).toEqual({ type: 'saveKey', key: 'gsk_test' });
    await expect.element(box).toHaveFocus();
    store.receive({
      type: 'access',
      access: { provider: 'Groq', hasKey: true, model: 'Model B', id: 'model-b' },
    });
    expect(sends()).toEqual([]);
    await userEvent.keyboard('{Enter}');
    expect(sends()).toMatchObject([{ text: 'What does this project do?' }]);
  });

  it('is asked for in a chat with messages too, where the model was named', async () => {
    const { store, sends, box, exchange } = await open();
    await exchange('hello');
    store.receive({ type: 'access', access: NO_KEY });
    store.receive({ type: 'keys', keys: { items: [], old: [] } });
    const add = page.getByRole('button', { name: 'Add API key' });
    await expect.element(add).toBeVisible();

    await box.fill('again');
    await userEvent.keyboard('{Enter}');
    await expect.element(form()).toBeVisible();
    expect(sends()).toHaveLength(1);
    await userEvent.keyboard('{Escape}');
    await expect.element(box).toHaveFocus();

    // The button opens the form and closes it again, and gets the cursor back.
    await add.click();
    await expect.element(form()).toBeVisible();
    await add.click();
    await expect.element(form()).not.toBeInTheDocument();
    await add.click();
    await userEvent.keyboard('{Escape}');
    await expect.element(add).toHaveFocus();
    await expect.element(box).toHaveValue('again');
  });

  it('leads to the models of the keys that are still saved, and to a key that is found', async () => {
    const { store, sends, box } = await open();
    store.receive({ type: 'access', access: NO_KEY });
    const saved = { id: 'id-b', label: 'Work', place: 'api.openai.com' };
    store.receive({ type: 'keys', keys: { items: [saved], old: [] } });
    await box.fill('hello');
    await userEvent.keyboard('{Enter}');
    store.receive({
      type: 'models',
      models: {
        state: 'ready',
        items: [{ id: 'model-b', name: 'Model B', key: 'id-b' }],
        groups: [{ id: 'id-b', label: 'Work' }],
      },
    });
    await page.getByRole('option', { name: /Model B/ }).click();
    await expect.element(box).toHaveFocus();
    expect(sends()).toEqual([]);

    store.receive({
      type: 'keys',
      keys: {
        items: [],
        old: [],
        found: [{ variable: 'GROQ_API_KEY', label: 'Groq', place: 'api.groq.com' }],
      },
    });
    await userEvent.keyboard('{Enter}');
    const choose = page.getByRole('group', { name: 'Choose a key to send your message' });
    await expect.element(choose).toHaveFocus();
    await userEvent.keyboard('{Tab}');
    await expect
      .element(choose.getByRole('button', { name: 'Use Groq from GROQ_API_KEY' }))
      .toHaveFocus();
    await expect.element(box).toHaveValue('hello');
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

  it.each([
    [180, false],
    [180, true],
    [220, true],
    [300, false],
    [500, false],
  ])(
    'has its button for a key in reach in a panel %i pixels high, in a tab: %s',
    async (high, inTab) => {
      await page.viewport(320, high);
      onTestFinished(() => page.viewport(414, 896));
      const { store, box } = await open();
      store.receive({ type: 'access', access: { provider: '', hasKey: false } });
      if (inTab) {
        store.receive({ type: 'inTab' });
      }
      const button = page.getByRole('button', { name: 'Add API key' });
      await expect.element(button).toBeVisible();
      const hit = () => {
        const at = button.element().getBoundingClientRect();
        return [at.top + 2, at.bottom - 2].every(
          (y) => document.elementFromPoint(at.left + at.width / 2, y) === button.element(),
        );
      };
      expect(hit()).toBe(true);
      // The ring of the keyboard around it is two pixels wide, and nothing of it is cut off.
      const room = document.querySelector('.welcome')?.getBoundingClientRect().bottom ?? 0;
      expect(room - button.element().getBoundingClientRect().bottom).toBeGreaterThanOrEqual(2);
      // With a long message it may have to be scrolled to.
      await box.fill('a line\n'.repeat(12));
      button.element().scrollIntoView({ block: 'center' });
      expect(hit()).toBe(true);
    },
  );

  it('keeps its logo in place while a message grows, and when a key is there', async () => {
    const { store, box } = await open();
    const access = { provider: '', hasKey: false };
    store.receive({ type: 'access', access });
    await expect.element(page.getByText('Add an API key to start.')).toBeVisible();
    const top = () =>
      page.getByRole('img', { name: 'iCode' }).element().getBoundingClientRect().top;
    const before = top();
    store.receive({ type: 'access', access: { ...access, hasKey: true } });
    await expect.element(page.getByText('Add an API key to start.')).not.toBeInTheDocument();
    await box.fill('one\ntwo\nthree\nfour');
    expect(top()).toBe(before);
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

  it('is asked in plain words when the model gave none', async () => {
    const { ask, store } = await open();
    const id = await ask('Run the tests');
    store.receive({ type: 'tool', id, ...command({ command: 'npm test', always: false }) });

    await expect
      .element(page.getByRole('group', { name: 'Command' }))
      .toHaveTextContent('npm test');
    expect(textsOf('.question')).toEqual(['Can I run this command?']);
    await expect
      .element(page.getByRole('status').first())
      .toHaveTextContent('Can I run this command? npm test');
  });

  it('is asked in words with the whole command over it, and has no buttons', async () => {
    const { ask, store } = await open();
    const id = await ask('Run the tests');
    store.receive({ type: 'tool', id, ...allowable });

    await expect.element(page.getByText('Shall I run the tests?', { exact: true })).toBeVisible();
    expect(textsOf('.question strong')).toEqual(['Shall I run the tests?']);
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
    expect(heads()).toEqual(['Wants to put files back ']);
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

  it('shows the words of the model as plain text, and the real command in a box of the page over them', async () => {
    const { ask, store } = await open();
    const id = await ask('Call the API');
    // The words try to pass for a box with another command, and hide a character.
    const words = '`npm test` <pre>npm test</pre> **OK?**\u200b';
    store.receive({ type: 'text', id, text: '```sh\nnpm test\n```' });
    store.receive({ type: 'tool', id, ...allowable, question: words });

    await expect
      .element(page.getByRole('group', { name: 'Command' }))
      .toHaveTextContent('npm ci && npm test');
    const line = document.querySelector('.question');
    expect(line?.textContent).toBe('`npm test` <pre>npm test</pre> **OK?**U+200B');
    expect(line?.querySelector('pre, code')).toBeNull();
    // The box of the page comes first, once, and the words under it. A block
    // of code in the reply is no such box and has no such name.
    expect(document.querySelectorAll('.box')).toHaveLength(1);
    const [box] = document.querySelectorAll('.box');
    const over = box === undefined ? 0 : (line?.compareDocumentPosition(box) ?? 0);
    expect(over & Node.DOCUMENT_POSITION_PRECEDING).not.toBe(0);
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
    await expect.poll(status).toBe('Reading your answer');
    // The answer was read as a yes: now it runs, in the same box.
    const box = document.querySelector('.box');
    store.receive({ ...run, step: 'start', target: 'npm ci' });
    store.receive({ ...run, step: 'output', output: '' });
    await expect.poll(status).toBe('Running npm ci && npm test');
    expect(document.querySelector('.box')).toBe(box);
  });

  it('has one box, with the question and the answer under it, from the question to its end', async () => {
    const { ask, store } = await open();
    const id = await ask('Run the tests');
    const read = { type: 'tool', id, call: 0, name: 'read_file' } as const;
    store.receive({ ...read, step: 'start', target: 'a.ts' });
    store.receive({ ...read, step: 'end', state: 'succeeded', summary: 'lines 1 to 2 of 2' });
    await expect.poll(heads, { timeout: QUIET_AFTER_MS + 2000 }).toEqual(['Read a.ts']);
    const asks = { ...allowable, type: 'tool', id, call: 1 } as const;
    const order = (): string[] =>
      [...document.querySelectorAll('.box-head, .question, .bubble, .terminal')]
        .sort((one, other) => one.getBoundingClientRect().top - other.getBoundingClientRect().top)
        .map((one) => one.textContent);
    const all = (...more: string[]) => [
      'Run the tests',
      'Read a.ts',
      '$npm ci && npm test',
      'Shall I run the tests?',
      ...more,
    ];

    store.receive(asks);
    await expect.poll(order).toEqual(all());
    const place = () => document.querySelector('.question strong')?.getBoundingClientRect().top;
    const asked = place();
    store.receive({ ...asks, waiting: false, said: 'go', reading: true });
    await expect.poll(order).toEqual(all('go'));
    // It stays where it was read.
    expect(place()).toEqual(asked);
    const run = { type: 'tool', id, call: 1, name: 'run_command' } as const;
    store.receive({ ...run, step: 'start', target: 'npm ci && npm test' });
    store.receive({ ...run, step: 'output', output: '' });
    await expect.poll(status).toBe('Running npm ci && npm test');
    expect(order()).toEqual(all('go'));
    store.receive({ ...run, step: 'end', state: 'succeeded', summary: 'exit code 0' });
    store.receive({ type: 'text', id, text: 'All pass.' });
    await expect.element(page.getByText('All pass.')).toBeVisible();
    // That it passed is said to who cannot see the colour of the line.
    expect(order()).toEqual([
      'Run the tests',
      'Read a.ts',
      '$npm ci && npm testpassed',
      'Shall I run the tests?',
      'go',
    ]);
  });

  it('shows a long command whole in its box', async () => {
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

  it('is answered with the Send button as well, which takes the place of Stop once something is typed', async () => {
    const { ask, store, posted, box } = await open();
    const id = await ask('Run the tests');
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
    const told = page.getByRole('status').first();
    await expect.element(told).toHaveTextContent('iCode is working');
    store.receive({ type: 'tool', id, ...allowable });
    await expect.element(told).toHaveTextContent('Shall I run the tests? npm ci && npm test');
    store.receive({ type: 'tool', id, ...allowable, question: 'OK if I test it?' });
    await expect.element(told).toHaveTextContent('OK if I test it? npm ci && npm test');

    // The command was answered and now runs.
    store.receive({ type: 'tool', id, ...allowable, waiting: false });
    await expect.poll(() => told.element().textContent).toBe('');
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

  it('is the last thing in sight when more files wait, and stays so while the person answers', async () => {
    const { ask, store } = await open();
    const id = await ask('Write them');
    const log = page.getByRole('log').element();
    const text = Array.from({ length: 12 }, (_, at) => `line ${String(at)}`).join('\n');
    const file = (call: number) =>
      ({ type: 'tool', id, call, name: 'create_file', target: `${String(call)}.ts` }) as const;
    const asks = (call: number, more: object = {}): void => {
      store.receive({ ...file(call), step: 'start' });
      store.receive({ type: 'tool', id, ...change, ...more, call, name: 'create_file' });
    };
    const inSight = (): boolean => {
      const place = document.querySelector('.status .question')?.getBoundingClientRect();
      const sight = log.getBoundingClientRect();
      return place !== undefined && place.top >= sight.top && place.bottom <= sight.bottom + 1;
    };
    store.receive({ type: 'text', id, text: 'One line.\n\n'.repeat(60) });
    for (const call of [0, 1, 2, 3]) {
      store.receive({ ...file(call), step: 'writing', lines: 12, tail: text });
      store.receive({ ...file(call), step: 'writing', written: true });
    }
    await expect.poll(() => heads().length).toBe(4);

    asks(0);
    await expect.poll(heads).toEqual(['Wants to write a.tsline 1']);
    await expect.element(page.getByText('Then 3 more steps')).toBeVisible();
    await expect.poll(inSight).toBe(true);

    // Further up the page stays where it is, until the person begins to answer.
    log.scrollTop = 0;
    log.dispatchEvent(new Event('scroll'));
    store.receive({ type: 'tool', id, ...change, name: 'create_file' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(log.scrollTop).toBe(0);
    await page.getByPlaceholder('Yes, no, or something else').fill('yes');
    await expect.poll(inSight).toBe(true);

    log.scrollTop = 0;
    log.dispatchEvent(new Event('scroll'));
    await userEvent.keyboard('{Enter}');
    const answered = { ...change, name: 'create_file', waiting: false, said: 'yes', reading: true };
    store.receive({ type: 'tool', id, ...answered });
    store.receive({ ...file(0), step: 'end', state: 'succeeded' });
    // The others still wait behind, and the next one comes with its own question.
    await expect.element(page.getByText('yes', { exact: true })).toBeVisible();
    expect(heads()).toHaveLength(1);
    asks(1);
    await expect.poll(() => heads().length).toBe(2);
    await expect.element(page.getByText('Then 2 more steps')).toBeVisible();
    await expect.poll(inSight).toBe(true);
  });

  it('shows every place of several edits of one file before the yes, and what is left out', async () => {
    const { ask, store } = await open();
    const id = await ask('Change it');
    const edit = (call: number) =>
      ({ type: 'tool', id, call, name: 'edit_file', target: 'a.ts' }) as const;
    for (const call of [0, 1, 2]) {
      store.receive({ ...edit(call), step: 'writing', written: true });
    }
    const unfit = 'iCode has to look at the file again first';
    store.receive({ ...edit(2), step: 'end', state: 'failed', summary: unfit });
    store.receive({ ...edit(0), step: 'start' });
    const more = [
      { line: 40, before: ['above'], removed: ['forty'], added: ['40', '41'], after: [] },
    ];
    const several = { ...change.change, more, edits: 2, left: 1 };
    store.receive({ type: 'tool', id, ...change, change: several });

    await expect.element(page.getByText('Can I make these 2 edits to a.ts?').last()).toBeVisible();
    expect(heads()).toEqual(['Wants to edit a.ts+3 \u22122']);
    expect(textsOf('.code-whole .code-line').map((line) => line.trim())).toEqual([
      '\u2212 one',
      '+ two',
      'line 39',
      'above',
      '\u2212 forty',
      '+ 40',
      '+ 41',
    ]);
    await expect
      .element(page.getByText('1 more edit does not fit this file, and is not made.'))
      .toBeVisible();

    store.receive({ type: 'tool', id, ...change, change: several, waiting: false, said: 'yes' });
    const end = { step: 'end', state: 'succeeded' } as const;
    store.receive({ ...edit(0), ...end, summary: '2 lines removed, 3 added' });
    store.receive({ ...edit(1), ...end, summary: 'as one with the step before it' });
    await expect.poll(() => heads()[0]).toBe('Edited a.ts+3 \u22122');
    // The one that did not fit has a line of its own, and the other edit has none.
    expect(heads()).toHaveLength(2);
  });

  it('has no buttons: it is answered with a message, which stays in the chat', async () => {
    const { ask, store, posted } = await open();
    const id = await ask('Edit');
    store.receive({ type: 'tool', id, ...change });
    await expect.element(page.getByRole('group', { name: 'Change to a.ts' })).toBeVisible();
    expect(page.getByRole('button', { name: /Accept|Reject/ }).elements()).toHaveLength(0);

    const since = posted.length;
    await page.getByPlaceholder('Yes, no, or something else').fill('sure, do it');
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
    await expect.poll(status).toBe('Reading your answer');
  });

  it.each([
    [{}, []],
    [{ undoable: false }, ["iCode can't undo this change."]],
    [
      { undoable: false, guarded: true },
      [
        "iCode can't undo this change.",
        'This file can make code run on your computer or guide later chats.',
      ],
    ],
  ])('says in plain lines what the person should know of it: %o', async (more, lines) => {
    const { ask, store } = await open();
    const id = await ask('Edit');
    const asked = { ...change, change: { ...change.change, ...more } };
    store.receive({ type: 'tool', id, ...asked });

    const hints = page.getByText(/undo this change|make code run/);
    await expect.element(page.getByRole('group', { name: /^Change to/ })).toBeVisible();
    expect(hints.elements().map((hint) => hint.textContent)).toEqual(lines);
    // Of a change that is decided, they say nothing.
    store.receive({ type: 'tool', id, ...asked, waiting: false });
    await expect.poll(() => hints.elements().length).toBe(0);
  });
});

describe('what a reply changed', () => {
  const list = [
    { path: 'src/a.ts', change: 'new', lines: { added: 2, removed: 0 } },
    { path: 'src/b.ts', change: 'edited', lines: { added: 40, removed: 1 } },
    { path: 'logo.png', change: 'deleted' },
  ];
  const rows = (): string[] => textsOf('.changed-row');

  it('is named at once, and has its lines once the engine told them', async () => {
    const { exchange, store } = await open();
    await exchange('change it', { changes: { files: 5, named: ['src/a.ts', 'src/b.ts'], key: 3 } });
    await expect.poll(rows).toEqual(['src/a.ts', 'src/b.ts', '3 more']);

    const changes = { files: 5, named: ['src/a.ts'], key: 3, list, more: 2 };
    store.receive({ type: 'changes', chat: 1, changes });
    await expect
      .poll(rows)
      .toEqual(['src/a.tsnew, +2', 'src/b.ts+40 \u22121', 'logo.pngdeleted', '2 more']);
    expect(page.getByRole('button', { name: /Review|Discard|Undo|Accept/i }).elements()).toEqual(
      [],
    );
  });

  it('opens a short change in the chat, and a long one or one without lines in the editor', async () => {
    const { exchange, store, posted } = await open();
    await exchange('change it', { changes: { files: 3, named: [], key: 3 } });
    store.receive({
      type: 'changes',
      chat: 1,
      changes: { files: 3, named: [], key: 3, list, more: 1 },
    });
    const row = (name: RegExp) => page.getByRole('button', { name });
    await row(/b\.ts/).click();
    await row(/logo\.png/).click();
    await row(/^1 more/).click();
    expect(posted.slice(-3)).toEqual([
      { type: 'openChange', chat: 1, key: 3, file: 1 },
      { type: 'openChange', chat: 1, key: 3, file: 2 },
      { type: 'openChange', chat: 1, key: 3 },
    ]);

    await focus(row(/a\.ts/));
    await userEvent.keyboard('{Enter}');
    await expect.element(row(/a\.ts/)).toHaveAttribute('aria-expanded', 'true');
    expect(posted.at(-1)).toEqual({ type: 'changeLines', chat: 1, key: 3, file: 0 });
    const line = (kind: string, number: number, text: string) => ({ kind, number, text });
    const lines = {
      added: 2,
      removed: 0,
      parts: [[line('context', 1, 'one'), line('added', 2, 'two')], [line('added', 9, 'nine')]],
    };
    store.receive({ type: 'changeLines', chat: 1, key: 3, file: 0, lines });
    await expect.poll(() => textsOf('.code-line')).toEqual(['  one', '+ two', '+ nine']);
    expect(document.querySelectorAll('.code-part')).toHaveLength(2);
  });

  it('says when a line is too long to be shown, and opens the change in the editor', async () => {
    const { exchange, store, posted } = await open();
    await exchange('change it', { changes: { files: 1, named: [], key: 3 } });
    const changes = { files: 1, named: [], key: 3, list: list.slice(0, 1) };
    store.receive({ type: 'changes', chat: 1, changes });
    await page.getByRole('button', { name: /a\.ts/ }).click();
    const lines = { added: 2, removed: 0, parts: [], cut: true };
    store.receive({ type: 'changeLines', chat: 1, key: 3, file: 0, lines });
    await expect
      .element(page.getByText(/^The changed lines are too long to show here\./))
      .toBeVisible();
    await page.getByRole('button', { name: 'Open in the editor' }).click();
    expect(posted.at(-1)).toEqual({ type: 'openChange', chat: 1, key: 3, file: 0 });
  });

  it('says why when the lines cannot be had', async () => {
    const { exchange, store } = await open();
    await exchange('change it', { changes: { files: 1, named: [], key: 3 } });
    store.receive({
      type: 'changes',
      chat: 1,
      changes: { files: 1, named: [], key: 3, list: list.slice(0, 1) },
    });
    await page.getByRole('button', { name: /a\.ts/ }).click();
    store.receive({
      type: 'changeLines',
      chat: 1,
      key: 3,
      file: 0,
      lines: { why: 'The copy is gone.' },
    });
    await expect.element(page.getByText('The copy is gone.')).toBeVisible();
  });
});

describe('a reply with code that is still being written', () => {
  it('keeps what is on the page while more text comes', async () => {
    const { store, ask } = await open();
    const id = await ask('Show me.');
    store.receive({
      type: 'text',
      id,
      text: 'See [it](https://example.com/):\n\n```ts\nconst one = 1;\n```\n\nThen',
    });
    await expect.element(page.getByText('Then')).toBeVisible();
    const parts = (): (Element | null)[] =>
      ['.icode-code', '.icode-link'].map((part) => document.querySelector(part));
    const before = parts();
    expect(before).not.toContain(null);

    store.receive({ type: 'text', id, text: ' more.' });

    await expect.element(page.getByText('Then more.')).toBeVisible();
    // The same elements: made anew, they would flicker and lose a selection in them.
    expect(parts().map((part, at) => part === before[at])).toEqual([true, true]);
  });
});
