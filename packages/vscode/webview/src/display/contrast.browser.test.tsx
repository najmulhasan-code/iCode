import { afterEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { App } from '../App';
import { type Colour, contrast, keepReadable, over } from './contrast';
import { ChatStore } from '../store';
import '../styles.css';

// VS Code writes the colours of a theme on the root of the page, and its kind on the body.

const root = document.documentElement;

function dress(kind: string, colours: Record<string, string>): void {
  root.removeAttribute('style');
  for (const [name, colour] of Object.entries(colours)) {
    root.style.setProperty(`--vscode-${name}`, colour);
  }
  document.body.className = kind;
}

afterEach(() => {
  dress('', {});
});

const DARK = {
  foreground: '#bfbfbf',
  descriptionForeground: 'rgba(204, 204, 204, 0.5)',
  'input-background': '#191a1b',
  'input-foreground': '#bfbfbf',
  'input-placeholderForeground': '#555555',
};
const LIGHT = {
  foreground: '#616161',
  descriptionForeground: '#919191',
  'input-background': '#ffffff',
  'input-foreground': '#616161',
  'input-placeholderForeground': '#bbbbbb',
};

async function open(): Promise<ChatStore> {
  const store = new ChatStore(() => undefined);
  await render(
    <div style={{ width: 420, height: '100vh', fontFamily: 'Arial, "Liberation Sans"' }}>
      <App store={store} />
    </div>,
  );
  store.receive({ type: 'show', seq: 1, key: 1, entries: [], draft: '', carry: false });
  await expect.element(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  return store;
}

const pen = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });

function parsed(colour: string): Colour {
  if (pen === null) {
    throw new Error('no canvas');
  }
  pen.clearRect(0, 0, 1, 1);
  pen.fillStyle = colour;
  pen.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0, alpha = 0] = pen.getImageData(0, 0, 1, 1).data;
  return [r, g, b, alpha / 255];
}

/** The contrast of the words of an element, or of its hint, with all that is behind them. */
function seen(element: Element, part?: string): number {
  const behind: Element[] = [];
  for (let one: Element | null = element; one !== null; one = one.parentElement) {
    behind.unshift(one);
  }
  const ground = behind.reduce<Colour>(
    (under, one) => over(parsed(getComputedStyle(one).backgroundColor), under),
    [255, 255, 255, 1],
  );
  return contrast(over(parsed(getComputedStyle(element, part).color), ground), ground);
}

it('the styles name no colour of the conversation that is not there', () => {
  const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]);
  const named = rules.flatMap(({ cssText }) => [
    ...cssText.matchAll(/var\((--(?:talk|line|word|added|removed)-[\w-]+)\)/g),
  ]);
  const colours = new Set(named.map(([, name = '']) => name));
  expect(colours).toContain('--talk-quiet');
  expect(
    [...colours].filter((name) => getComputedStyle(root).getPropertyValue(name) === ''),
  ).toEqual([]);
});

describe('text in a theme with faint colours', () => {
  it('can be read, and still can after the theme changes', async () => {
    dress('vscode-dark', DARK);
    const stop = keepReadable();
    try {
      const store = await open();
      store.receive({ type: 'mode', mode: 'ask' });
      await page.getByRole('button', { name: 'Ask' }).click();
      const says = page.getByText(/asks about each change/);
      await expect.element(says).toBeVisible();
      const box = page.getByRole('textbox', { name: 'Message' }).element();
      const all = (): boolean =>
        seen(says.element()) >= 6.95 &&
        seen(box) >= 6.95 &&
        // The hint can be read, and is no brighter than that.
        seen(box, '::placeholder') >= 4.45 &&
        seen(box, '::placeholder') < 5;
      expect(all()).toBe(true);

      dress('vscode-light', LIGHT);
      await expect.poll(all).toBe(true);
    } finally {
      stop();
    }
  });
});

describe('the words of the conversation', () => {
  it.each(['vscode-dark', 'vscode-light'])(
    'have a contrast of 7 to 1 or more in a %s theme',
    async (kind) => {
      dress(kind, kind === 'vscode-dark' ? DARK : LIGHT);
      const store = await open();
      const step = (call: number, name: string, target: string, more: object) => ({
        kind: 'tool',
        call,
        name,
        target,
        state: 'succeeded',
        ...more,
      });
      const change = {
        kind: 'edit',
        root: '/work',
        path: 'src/a.ts',
        line: 1,
        before: ['const a = 1;'],
        removed: ['one'],
        added: ['two'],
        after: [],
        undoable: true,
        guarded: false,
      };
      store.receive({
        type: 'show',
        seq: 2,
        key: 2,
        draft: '',
        carry: false,
        entries: [
          { kind: 'user', text: 'Round the totals' },
          {
            kind: 'reply',
            stopReason: 'end',
            text: 'Done',
            parts: [
              step(0, 'search_text', 'total in src', { summary: '3 lines in 2 files' }),
              step(1, 'edit_file', 'src/a.ts', { change: { waiting: false, change } }),
              step(2, 'run_command', 'npm test', {
                state: 'failed',
                summary: 'exit code 1',
                output: 'one failed',
              }),
              {
                kind: 'text',
                text: 'Done in `a.ts`.\n\n1. one\n\n```ts\nconst a = "b"; // c\n```',
              },
            ],
          },
        ],
      });
      await expect.element(page.getByText('one failed')).toBeVisible();
      // The colours of code come a moment after its words.
      await expect
        .poll(() => document.querySelectorAll('.icode-markdown pre [style*="--sdm-c"]').length)
        .toBeGreaterThan(2);
      const texts = document.createTreeWalker(
        document.querySelector('.conversation') ?? document.body,
        NodeFilter.SHOW_TEXT,
      );
      const faint: string[] = [];
      while (texts.nextNode() !== null) {
        const parent = texts.currentNode.parentElement;
        if (
          parent?.checkVisibility() &&
          texts.currentNode.textContent?.trim() &&
          seen(parent) < 6.95
        ) {
          faint.push(`${texts.currentNode.textContent} ${seen(parent).toFixed(1)}`);
        }
      }
      expect(faint).toEqual([]);
    },
  );
});

describe('the size of the text', () => {
  it('grows with the size of text in chats, never gets smaller than usual, and leaves the size of code alone', async () => {
    dress('vscode-dark', DARK);
    const store = await open();
    store.receive({ type: 'mode', mode: 'ask' });
    const size = (element: Element): number => parseFloat(getComputedStyle(element).fontSize);
    const box = page.getByRole('textbox', { name: 'Message' }).element();
    await expect.element(page.getByRole('button', { name: 'Ask' })).toBeVisible();
    const mode = page.getByRole('button', { name: 'Ask' }).element();
    const sizes = async (px: number): Promise<number[]> => {
      store.receive({ type: 'textSize', px });
      await expect
        .poll(() => root.style.getPropertyValue('--chat-font-size'))
        .toBe(`${String(px)}px`);
      return [size(box), size(mode)];
    };
    root.style.setProperty('--vscode-editor-font-size', '30px');
    const [talk = 0, small = 0] = await sizes(13);
    expect(talk).toBeCloseTo(15, 1);
    expect(small).toBeCloseTo(12.9, 1);
    expect(await sizes(10)).toEqual([talk, small]);
    const large = await sizes(19.5);
    expect(large[0]).toBeCloseTo(talk * 1.5, 1);
    expect(large[1]).toBeCloseTo(small * 1.5, 1);
  });
});

describe('a larger size of the text', () => {
  const enlarge = (): void => {
    root.style.setProperty('--chat-font-size', '26px');
  };
  const place = (selector: string): DOMRect => {
    const element = document.querySelector(selector);
    if (element === null) {
      throw new Error(`nothing is ${selector}`);
    }
    return element.getBoundingClientRect();
  };

  it('leaves room for the word that copies a reply, under it and in a folded task', async () => {
    dress('vscode-dark', DARK);
    enlarge();
    const store = await open();
    const reply = (text: string) => ({
      kind: 'reply',
      stopReason: 'end',
      text,
      parts: [
        { kind: 'text', text: `Before ${text}` },
        { kind: 'tool', call: 0, name: 'read_file', target: 'a.ts', state: 'succeeded' },
        { kind: 'text', text },
      ],
    });
    store.receive({
      type: 'show',
      seq: 2,
      key: 2,
      draft: '',
      carry: false,
      entries: [
        { kind: 'user', text: 'one' },
        reply('The first reply'),
        { kind: 'user', text: 'two' },
        reply('The last reply'),
      ],
    });
    await expect.element(page.getByText('The last reply')).toBeVisible();
    const last = page.getByText('The last reply').element().getBoundingClientRect();
    expect(place('.reply-rows > .copy-reply').top).toBeGreaterThanOrEqual(last.bottom - 0.5);
    const room = (): number => place('.task.past').bottom - place('.kept > .copy-reply').bottom;
    await expect.poll(room).toBeGreaterThanOrEqual(0);

    // Opened, its work comes between the words that open it and the reply.
    await page
      .getByRole('button', { name: /steps? of work/ })
      .first()
      .click();
    const first = page.getByText('Before The first reply');
    await expect.element(first).toBeVisible();
    const { top } = first.element().getBoundingClientRect();
    expect(top).toBeGreaterThanOrEqual(place('.work-opener').bottom);
    await expect.poll(() => place('.kept').top).toBeGreaterThan(top + 20);
    await expect.poll(room).toBeGreaterThanOrEqual(0);
  });

  it('keeps the whole hint and the whole draft in sight, with nothing typed after', async () => {
    dress('vscode-dark', DARK);
    await open();
    const box = page.getByRole('textbox', { name: 'Message' });
    const area = box.element();
    const whole = (): boolean => area.scrollHeight <= area.clientHeight;
    const low = area.clientHeight;
    enlarge();
    await expect.poll(whole).toBe(true);
    expect(area.clientHeight).toBeGreaterThan(low);

    await box.fill('Round the totals of each invoice of March to whole cents');
    const wide = area.clientHeight;
    area.closest<HTMLElement>('[style*="420px"]')?.style.setProperty('width', '300px');
    await expect.poll(() => area.clientHeight).toBeGreaterThan(wide);
    expect(whole()).toBe(true);
  });

  it('gives the list of models more height, at once, and never more than the panel has', async () => {
    const [width, height] = [innerWidth, innerHeight];
    await page.viewport(500, 900);
    try {
      dress('vscode-dark', DARK);
      enlarge();
      const store = await open();
      store.receive({
        type: 'access',
        access: { provider: 'A', hasKey: true, id: 'model-0', model: 'model-0' },
      });
      await page.getByRole('button', { name: /^Model: / }).click();
      const asked = place('.sheet').height;
      expect(asked).toBeGreaterThan(500);
      const items = Array.from({ length: 40 }, (_one, at) => ({ id: `model-${String(at)}` }));
      store.receive({ type: 'models', models: { state: 'ready', items } });
      await expect
        .element(page.getByRole('option', { name: 'model-1', exact: true }))
        .toBeVisible();
      expect(place('.sheet').height).toBe(asked);

      await page.viewport(500, 420);
      await expect.poll(() => place('.sheet').bottom).toBeLessThan(420);
      expect(place('.sheet').top).toBeGreaterThanOrEqual(0);
      expect(place('.sheet').bottom).toBeLessThanOrEqual(place('.composer').top);
    } finally {
      await page.viewport(width, height);
    }
  });
});
