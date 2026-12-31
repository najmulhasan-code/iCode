import { afterEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { App } from './App';
import { type Colour, contrast, keepReadable, over } from './contrast';
import { ChatStore } from './store';
import './styles.css';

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
  it('grows with the font size of the editor, and never gets smaller than it usually is', async () => {
    dress('vscode-dark', DARK);
    const store = await open();
    store.receive({ type: 'mode', mode: 'ask' });
    const size = (element: Element): number => parseFloat(getComputedStyle(element).fontSize);
    const box = page.getByRole('textbox', { name: 'Message' }).element();
    await expect.element(page.getByRole('button', { name: 'Ask' })).toBeVisible();
    const mode = page.getByRole('button', { name: 'Ask' }).element();
    const sizes = (editor: string): number[] => {
      root.style.setProperty('--vscode-editor-font-size', editor);
      return [size(box), size(mode)];
    };
    const [talk = 0, small = 0] = sizes('14px');
    expect(talk).toBeCloseTo(15, 1);
    expect(small).toBeCloseTo(12.9, 1);
    expect(sizes('10px')).toEqual([talk, small]);
    const large = sizes('21px');
    expect(large[0]).toBeCloseTo(talk * 1.5, 1);
    expect(large[1]).toBeCloseTo(small * 1.5, 1);
  });
});
