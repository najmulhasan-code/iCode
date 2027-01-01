import { afterEach, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup, render } from 'vitest-browser-react';
import { fromVsCode } from '../bridge';
import { Markdown } from '../markdown';
import '../styles.css';
import { framePage } from './frame';
import { readColour } from './inside/colour';
import { problemsOf } from './check';

// Real frames, the real library and real layout: what these tests check exists only in a browser.

/** The first picture of a run waits for the library to be built and loaded. */
const FIRST_MS = 40_000;

const STEPS = 'flowchart TB\n A[Start] --> B[End]\n style A fill:#0072B2';
const block = (kind: string, text: string): string => `\`\`\`${kind}\n${text}\n\`\`\``;

beforeAll(() => {
  const style = document.createElement('style');
  style.textContent = ':root { --vscode-font-family: "Segoe UI", system-ui, sans-serif; }';
  document.head.append(style);
});

afterEach(() => {
  document.body.className = '';
});

interface Reply {
  readonly text: string;
  readonly width?: number;
  readonly streaming?: boolean;
  readonly live?: boolean;
}

async function reply(first: Reply) {
  const element = ({ text, width = 420, streaming = false, live = false }: Reply) => (
    <div style={{ width }}>
      <Markdown
        text={text}
        streaming={streaming}
        live={live}
        onOpenLink={() => undefined}
        onCopy={() => Promise.resolve(true)}
      />
    </div>
  );
  const view = await render(element(first));
  return { change: (next: Reply) => view.rerender(element(next)) };
}

const frames = (): HTMLIFrameElement[] => [
  ...document.querySelectorAll<HTMLIFrameElement>('.picture-view > iframe'),
];

/** The first picture, once it is there, as a document that can be looked into. */
async function pictureShown(): Promise<Document> {
  await expect.poll(() => frames().length, { timeout: FIRST_MS }).toBeGreaterThan(0);
  return new DOMParser().parseFromString(frames()[0]?.srcdoc ?? '', 'text/html');
}

/** The page of the first picture without its walls, so that its layout and styles can be read. */
async function opened(): Promise<Document> {
  await pictureShown();
  const open = document.createElement('iframe');
  open.srcdoc = frames()[0]?.srcdoc ?? '';
  open.style.width = `${String(frames()[0]?.offsetWidth ?? 0)}px`;
  const loaded = new Promise((resolve) => {
    open.addEventListener('load', resolve, { once: true });
  });
  document.body.append(open);
  await loaded;
  onTestFinished(() => {
    open.remove();
  });
  const { contentDocument } = open;
  if (contentDocument === null) {
    throw new Error('The page of the picture cannot be read.');
  }
  return contentDocument;
}

/** Runs a script in a frame made as the one that draws, and gives what it says. */
async function inFrame(script: string): Promise<{ said: unknown; event: MessageEvent }> {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.srcdoc = framePage({ css: '', script });
  const heard = new Promise<MessageEvent>((resolve) => {
    addEventListener('message', function listen(event: MessageEvent) {
      if (event.source === frame.contentWindow) {
        removeEventListener('message', listen);
        resolve(event);
      }
    });
  });
  document.body.append(frame);
  const event = await heard;
  frame.remove();
  return { said: event.data as unknown, event };
}

describe('a closed-off frame', () => {
  it('reaches no network, no page around it and no storage, and opens no window', async () => {
    const { said } = await inFrame(`(async () => {
      const refused = [];
      addEventListener('securitypolicyviolation', (event) => refused.push(event.effectiveDirective));
      const tried = async (act) => { try { return String(await act()); } catch { return 'closed'; } };
      const picture = new Image();
      picture.src = 'https://example.invalid/a.png';
      const said = {
        page: await tried(() => parent.document.title),
        storage: await tried(() => localStorage.length),
        fetch: await tried(() => fetch('https://example.invalid/')),
        socket: await tried(() => new Promise((yes, no) => {
          const socket = new WebSocket('wss://example.invalid/');
          socket.onopen = yes; socket.onerror = no; })),
        window: await tried(() => open('about:blank')),
        code: await tried(() => new Function('return 1')()),
      };
      await new Promise((resolve) => setTimeout(resolve, 100));
      parent.postMessage({ ...said, refused: [...new Set(refused)].sort() }, '*');
    })()`);

    expect(said).toEqual({
      page: 'closed',
      storage: 'closed',
      fetch: 'closed',
      socket: 'closed',
      window: 'null',
      code: 'closed',
      refused: ['connect-src', 'img-src', 'script-src'],
    });
  });

  it('fetches no other script, not even with import()', async () => {
    const { said } = await inFrame(`
      addEventListener('securitypolicyviolation', ({ effectiveDirective }) =>
        parent.postMessage(effectiveDirective, '*'));
      import('https://example.invalid/a.js').catch(() =>
        setTimeout(() => parent.postMessage('it was asked for', '*'), 500));`);

    expect(said).toBe('script-src-elem');
  });

  it('is not taken for the extension when it sends the page a message', async () => {
    const { event } = await inFrame(`parent.postMessage({ type: 'show' }, '*')`);

    expect(fromVsCode(event)).toBe(false);
    const own = new Promise<MessageEvent>((resolve) => {
      addEventListener('message', resolve, { once: true });
    });
    window.postMessage({ type: 'show' }, window.origin);
    expect(fromVsCode(await own)).toBe(true);
  });
});

describe('a picture in a reply', () => {
  it(
    'is drawn with the colours the model gave it, where no script can run',
    async () => {
      await reply({ text: block('mermaid', STEPS) });
      const drawing = await pictureShown();

      expect(frames()[0]?.getAttribute('sandbox')).toBe('');
      expect(drawing.body.textContent).toContain('Start');
      // The style of a part is a rule of the one stylesheet, never an attribute.
      expect(drawing.querySelector('[style]')).toBeNull();
      expect(drawing.querySelector('style')?.textContent).toContain('fill: rgb(0, 114, 178)');
    },
    FIRST_MS,
  );

  it(
    'can be SVG or HTML of its own, without what leads elsewhere',
    async () => {
      await reply({
        text: block(
          'picture',
          `<style>.a{color:rgb(1,2,3)}</style><div class="a" style="padding:4px" onclick="x()">Hello
<script>parent.x = 1</script><a href="https://example.com/">there</a>
<img src="https://example.com/a.png"><svg><use href="https://example.com/a.svg#b"></use><use></use></svg></div>`,
        ),
      });
      const drawing = await pictureShown();

      expect(drawing.body.textContent).toContain('Hello');
      expect(drawing.body.textContent).toContain('there');
      expect(drawing.querySelector('style')?.textContent).toContain('.a{color:rgb(1,2,3)}');
      expect(frames()[0]?.srcdoc).not.toMatch(/example\.com|onclick|<script|<img|parent\.x/);
    },
    FIRST_MS,
  );

  it.each(['#a', ' #a', '#%61'])(
    'cannot grow by copies of copies, with an address such as "%s"',
    async (start) => {
      await reply({
        text: block(
          'picture',
          `<svg viewBox="0 0 50 50"><text y="20">Copies</text><rect id="a0" width="4" height="4"/>
<g id="a1"><use href="${start}0"/><use href="${start}0"/></g><g id="a2"><use href="${start}1"/></g>
<use href="${start}2"/></svg>`,
        ),
      });
      const drawing = await pictureShown();

      expect(drawing.body.textContent).toContain('Copies');
      for (const copy of drawing.querySelectorAll('use')) {
        const name = decodeURIComponent((copy.getAttribute('href') ?? '').trim().slice(1));
        expect(drawing.querySelector(`[id="${name}"] use, use[id="${name}"]`)).toBeNull();
      }
    },
    FIRST_MS,
  );

  it(
    'cannot put masks into masks, which would hold up all that is painted with it',
    async () => {
      await reply({
        text: block(
          'picture',
          `<style>@layer { rect { mask: url(#one) !important } }</style>
<svg viewBox="0 0 50 50"><text y="20">Masks</text>
<mask id="one"><circle r="9" fill="#fff"/></mask>
<g id="group"><rect id="copied" width="9" height="9" fill="#fff"/></g>
<mask id="two"><rect id="inner" width="30" height="30" fill="#fff"/><use href="#group"/></mask>
<rect id="outer" width="50" height="50" style="mask: url(#two) !important"/></svg>`,
        ),
      });
      const drawing = await opened();
      const maskOf = (id: string): string | undefined => {
        const part = drawing.getElementById(id);
        return part ? getComputedStyle(part).maskImage : undefined;
      };

      expect(maskOf('inner')).toBe('none');
      expect(maskOf('copied')).toBe('none');
      expect(maskOf('outer')).toContain('#');
    },
    FIRST_MS,
  );

  it(
    'finds its parts also by a name that a page or a form has for something else',
    async () => {
      await reply({
        text: block(
          'picture',
          `<style>#part { stroke: #08c }</style><svg viewBox="0 0 50 50">
<linearGradient id="title"><stop stop-color="#08c"/></linearGradient>
<marker id="target" markerWidth="4" markerHeight="4"><path d="M0 0L4 2L0 4z"/></marker>
<rect width="50" height="40" fill="url(#title)"/>
<path id="part" d="M0 45H40" marker-end="url(#target)"/></svg>`,
        ),
      });
      const drawing = await opened();
      const pointsTo = (from: string, attribute: string): string | undefined => {
        const name = /#([\w-]+)/.exec(
          drawing.querySelector(from)?.getAttribute(attribute) ?? '',
        )?.[1];
        return name === undefined ? undefined : drawing.getElementById(name)?.localName;
      };
      const line = drawing.querySelector('[marker-end]');

      expect(pointsTo('rect', 'fill')).toBe('linearGradient');
      expect(pointsTo('[marker-end]', 'marker-end')).toBe('marker');
      expect(line && getComputedStyle(line).stroke).toBe('rgb(0, 136, 204)');
      // No part has a name that could stand in the way.
      expect([...drawing.querySelectorAll('[id]')].filter(({ id }) => id in document)).toEqual([]);
    },
    FIRST_MS,
  );

  it(
    'gives its text to what is selected and copied',
    async () => {
      await reply({ text: `Before\n\n${block('mermaid', STEPS)}\n\nAfter` });
      await pictureShown();
      const selection = getSelection();
      selection?.selectAllChildren(document.body);

      expect(selection?.toString()).toMatch(/Before[^]*A\[Start\] --> B\[End\][^]*After/);
      selection?.removeAllRanges();
    },
    FIRST_MS,
  );

  it(
    'is there at once when its chat is opened again',
    async () => {
      await reply({ text: block('mermaid', STEPS) });
      await pictureShown();
      await cleanup();
      expect(frames()).toHaveLength(0);

      await reply({ text: block('mermaid', STEPS) });
      expect(frames()).toHaveLength(1);
    },
    FIRST_MS,
  );

  it(
    'gets a text that can be read on the colour the model chose',
    async () => {
      await reply({
        text: block(
          'picture',
          `<svg viewBox="0 0 200 60"><rect width="200" height="60" fill="#F0E442"/>
<text x="10" y="20" fill="#fff" id="lost">Lost</text><text x="10" y="44" fill="#a00" id="fine">Fine</text></svg>`,
        ),
      });
      const drawing = await pictureShown();
      const rules = drawing.querySelector('style')?.textContent ?? '';
      const ruleOf = (id: string): string => {
        const own = drawing.getElementById(id)?.getAttribute('data-own');
        return own == null ? '' : (rules.split(`[data-own="${own}"]`)[1]?.split('}')[0] ?? '');
      };

      // White on yellow becomes dark, and dark red stays as it was chosen.
      const fill = /fill: ([^!;]+)/.exec(ruleOf('lost'))?.[1] ?? '#fff';
      expect(readColour(fill).r).toBeLessThan(80);
      expect(ruleOf('fine')).not.toContain('fill');
    },
    FIRST_MS,
  );

  it(
    'stays code when it cannot be drawn, and says why and where',
    async () => {
      const text = 'flowchart TB\n A --> B\n B --> [C';
      await reply({ text: block('mermaid', text) });

      await expect.element(page.getByText('B --> [C')).toBeVisible();
      await expect.element(page.getByRole('button', { name: 'Copy code' })).toBeInTheDocument();
      expect(frames()).toHaveLength(0);
      expect(await problemsOf([{ kind: 'mermaid', text }])).toEqual([
        { drawing: 0, problem: 'unexpected "["', line: 3 },
      ]);
    },
    FIRST_MS,
  );

  it.each([
    ['nothing', 'mermaid', '', 'the picture is empty'],
    ['a diagram without parts', 'mermaid', 'flowchart TB', 'the picture is empty'],
    ['words without markup', 'picture', 'just words', 'the picture is empty'],
    ['SVG without shapes', 'picture', '<svg viewBox="0 0 9 9"></svg>', 'the picture is empty'],
    ['HTML without content', 'picture', '<div></div>', 'the picture is empty'],
    [
      'too much',
      'mermaid',
      `flowchart TB\n${' A --> B\n'.repeat(6_000)}`,
      'it is longer than 50000 characters',
    ],
  ] as const)(
    'stays code when it holds %s',
    async (_name, kind, text, problem) => {
      await reply({ text: block(kind, text) });
      await expect
        .poll(() => document.querySelector('.picture .icode-code'), { timeout: FIRST_MS })
        .not.toBeNull();

      expect(await problemsOf([{ kind, text }])).toEqual([{ drawing: 0, problem }]);
      expect(frames()).toHaveLength(0);
    },
    FIRST_MS,
  );
});

describe('a picture in a reply that is being written', () => {
  it(
    'has a quiet place until its text is whole, and stays when the reply ends',
    async () => {
      const start = `Look:\n\n${block('mermaid', STEPS).slice(0, -12)}`;
      const { change } = await reply({ text: start, streaming: true });
      await expect.element(page.getByText('Drawing')).toBeVisible();
      const place = document.querySelector('.picture');

      await change({ text: `Look:\n\n${block('mermaid', STEPS)}\n\nAnd`, streaming: true });
      await pictureShown();
      expect(document.querySelector('.picture')).toBe(place);
      const frame = frames()[0];

      await change({ text: `Look:\n\n${block('mermaid', STEPS)}\n\nAnd more`, streaming: true });
      expect(frames()[0]).toBe(frame);

      // The end of the reply may make its parts anew: the picture is there at once.
      await change({ text: `Look:\n\n${block('mermaid', STEPS)}\n\nAnd more.`, streaming: false });
      expect(page.getByText('Drawing').query()).toBeNull();
      expect(frames()).toHaveLength(1);
    },
    FIRST_MS,
  );

  it(
    'keeps its place when it fails, for a corrected one, and is code when the reply ends without',
    async () => {
      const wrong = block('mermaid', 'flowchart TB\n A --> [B');
      const { change } = await reply({ text: wrong, live: true });
      await problemsOf([{ kind: 'mermaid', text: 'flowchart TB\n A --> [B' }]);
      const code = (): Element | null => document.querySelector('.picture .icode-code');
      await expect.element(page.getByText('Drawing')).toBeVisible();
      expect(code()).toBeNull();

      await change({ text: wrong, live: false });
      await expect.poll(code).not.toBeNull();
      await change({ text: wrong, live: true });
      expect(code()).toBeNull();

      await change({ text: block('mermaid', STEPS), live: true });
      expect((await pictureShown()).body.textContent).toContain('Start');
    },
    FIRST_MS,
  );

  it(
    'shows what there is as code when the reply was stopped in the middle of it',
    async () => {
      await reply({ text: '```mermaid\nflowchart TB\n A[Start] --> B[Unfin', streaming: false });

      await expect
        .poll(() => document.querySelector('.picture .icode-code')?.textContent)
        .toContain('B[Unfin');
      expect(frames()).toHaveLength(0);
    },
    FIRST_MS,
  );
});

describe('a drawing that a library laid out', () => {
  it(
    'has no line in front of a label it runs through',
    async () => {
      await reply({
        text: block(
          'mermaid',
          `architecture-beta
  service one(server)[Server]
  service two(disk)[Files]
  one:B --> T:two`,
        ),
      });
      const drawing = await opened();
      const label = [...drawing.querySelectorAll('text')].find(
        ({ textContent }) => textContent.trim() === 'Server',
      );
      const line = drawing.querySelector('path.edge');

      expect(label && getComputedStyle(label).paintOrder).toBe('stroke');
      expect(
        label && line && line.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    },
    FIRST_MS,
  );

  it(
    'keeps its texts inside boxes of a fixed size when it is made to fit',
    async () => {
      await reply({
        text: block(
          'mermaid',
          `journey
  section Start
    Install: 5: Person
    Add a key: 3: Person
  section Work
    Ask: 5: Person
    Review: 4: Person`,
        ),
        width: 280,
      });
      const drawing = await opened();
      const label = [...drawing.querySelectorAll('text')].find(
        ({ textContent }) => textContent.trim() === 'Add a key',
      );
      const box = label?.parentElement?.querySelector('rect.task');

      expect(box).toBeTruthy();
      expect(label?.getBoundingClientRect().width).toBeLessThan(
        box?.getBoundingClientRect().width ?? 0,
      );
    },
    FIRST_MS,
  );
});

describe('the size of a picture', () => {
  it(
    'turns a flow that is too wide, so that it fits a narrow panel',
    async () => {
      await reply({
        text: block(
          'mermaid',
          'flowchart LR\n A[Read] --> B[Think] --> C[Write] --> D[Check] --> E[Done]',
        ),
        width: 280,
      });
      await pictureShown();

      const { offsetWidth = 0, offsetHeight = 0 } = frames()[0] ?? {};
      expect(offsetWidth).toBeLessThanOrEqual(280);
      expect(offsetHeight).toBeGreaterThan(offsetWidth);
    },
    FIRST_MS,
  );

  it(
    'moves sideways in its own place in a panel that is narrower than any picture',
    async () => {
      const text = block('mermaid', 'flowchart TB\n A[Extraordinarily] --> B[Unbelievably]');
      await reply({ text, width: 90 });
      await pictureShown();

      const place = document.querySelector('.picture-view');
      expect(place?.clientWidth).toBeLessThanOrEqual(90);
      expect(place?.scrollWidth).toBeGreaterThan(90);

      // In the chat it fades out where there is more of it.
      document.querySelector('.picture')?.closest('[style]')?.classList.add('conversation');
      const fade = (side: string) =>
        place ? getComputedStyle(place).getPropertyValue(`--fade-${side}`) : '';
      await expect.poll(() => [fade('start'), fade('end')]).toEqual(['0px', '32px']);
      place?.scrollTo({ left: place.scrollWidth });
      await expect.poll(() => [fade('start'), fade('end')]).toEqual(['32px', '0px']);
    },
    FIRST_MS,
  );

  it(
    'fits the panel whole when its text is nearly as large as it should be by that',
    async () => {
      const text = `<svg viewBox="0 0 300 60"><text x="10" y="50" font-size="12">Whole</text></svg>`;
      await reply({ text: block('picture', text), width: 280 });
      await pictureShown();

      expect(frames()[0]?.offsetWidth).toBe(280);
    },
    FIRST_MS,
  );

  it(
    'grows with the text of the chat',
    async () => {
      const text = `<svg viewBox="0 0 100 60"><text x="10" y="50" font-size="14">Large</text></svg>`;
      await reply({ text: block('picture', text) });
      await pictureShown();
      expect(frames()[0]?.offsetWidth).toBe(100);

      document.documentElement.style.setProperty('--chat-font-size', '26px');
      await expect.poll(() => frames()[0]?.offsetWidth).toBe(200);
      document.documentElement.style.removeProperty('--chat-font-size');
    },
    FIRST_MS,
  );

  it(
    'never makes text smaller than 12 pixels where it moves sideways',
    async () => {
      const wide = `<svg viewBox="0 0 900 100"><text x="10" y="50" font-size="14">Small</text></svg>`;
      await reply({ text: block('picture', wide), width: 280 });
      await pictureShown();

      const frame = frames()[0];
      const shownAs = (frame?.offsetWidth ?? 0) / 900;
      expect(shownAs * 14).toBeGreaterThanOrEqual(11.9);
      expect(frame?.parentElement?.scrollWidth).toBeGreaterThan(280);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
    },
    FIRST_MS,
  );
});

describe('a picture when the theme changes', () => {
  it(
    'is drawn again in the new colours, and the old one stays until then',
    async () => {
      await reply({ text: block('mermaid', STEPS) });
      const dark = await pictureShown();
      expect(dark.querySelector('style')?.textContent).toContain('background:rgb(23, 24, 28)');

      document.body.className = 'vscode-light';
      await new Promise((resolve) => requestAnimationFrame(resolve));
      expect(frames()).toHaveLength(1);

      await expect
        .poll(() => frames()[0]?.srcdoc)
        .toContain('color-scheme:light;background:rgb(255, 255, 255)');
    },
    FIRST_MS,
  );
});

describe('a theme that changes while a picture is drawn', () => {
  it(
    'has the picture in the new colours in the end',
    async () => {
      await reply({
        text: block('mermaid', 'flowchart TB\n A[Early] --> B[Late]'),
      });
      document.body.className = 'vscode-light';

      await expect
        .poll(() => frames()[0]?.srcdoc, { timeout: FIRST_MS })
        .toContain('color-scheme:light');
    },
    FIRST_MS,
  );
});

describe('many pictures in one reply', () => {
  it(
    'are all drawn, in one frame that does the work',
    async () => {
      const text = Array.from({ length: 12 }, (_, at) =>
        block('mermaid', `flowchart TB\n A[Step ${String(at)}] --> B[End]`),
      ).join('\n\n');
      await reply({ text });

      await expect.poll(() => frames().length, { timeout: FIRST_MS }).toBe(12);
      expect(document.querySelectorAll('.workroom')).toHaveLength(1);
      await cleanup();
    },
    FIRST_MS,
  );
});
