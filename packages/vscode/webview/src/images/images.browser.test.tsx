import { type ImageRef, MAX_IMAGE_BYTES, readImageHead } from '@icode/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { App } from '../App';
import { ChatStore, type PageMessage } from '../store';
import { NO_IMAGE } from './takeImage';
import '../styles.css';

// Images in the message box and in the chat, with pastes and drops made in the
// page. The clipboard of the computer is never touched.

beforeAll(() => {
  // Of the colours VS Code gives the page, those that are looked at here.
  const style = document.createElement('style');
  style.textContent = ':root { --vscode-foreground: #cccccc; --vscode-input-background: #313131; }';
  document.head.append(style);
});

async function open(show: object = {}) {
  const posted: PageMessage[] = [];
  const store = new ChatStore((message) => {
    posted.push(message);
  });
  await render(
    <div style={{ width: 320, height: '100vh' }}>
      <App store={store} />
    </div>,
  );
  store.receive({
    type: 'show',
    seq: 1,
    key: 1,
    entries: [],
    draft: '',
    carry: false,
    ...show,
  });
  const box = page.getByRole('textbox', { name: 'Message' });
  await expect.element(box).toHaveFocus();
  const all = <T,>(type: string): T[] =>
    posted.filter((message) => message.type === type) as unknown as T[];
  return {
    store,
    box,
    added: () => all<{ data: string }>('image').map(({ data }) => data),
    wanted: () => all<{ image: string }>('imageWanted').map(({ image }) => image),
    sends: () => all<{ id: number; text: string; images?: readonly ImageRef[] }>('send'),
    drafts: () => all<{ text: string; images: readonly ImageRef[] }>('draft'),
    answers: () => all<{ text: string }>('answer'),
  };
}

/** An image file of one colour, or of one colour for each pixel. */
async function file(
  name: string,
  width: number,
  height: number,
  { noise = false, type = 'image/png' } = {},
): Promise<File> {
  const canvas = new OffscreenCanvas(width, height);
  const pen = canvas.getContext('2d');
  if (pen === null) {
    throw new Error('no canvas');
  }
  pen.fillStyle = `rgb(${String(width % 256)} ${String(height % 256)} 90)`;
  pen.fillRect(0, 0, width, height);
  if (noise) {
    const image = pen.createImageData(width, height);
    let value = 1;
    for (let at = 0; at < image.data.length; at += 1) {
      value = (value * 48271) % 2147483647;
      image.data[at] = at % 4 === 3 ? 255 : value % 256;
    }
    pen.putImageData(image, 0, 0);
  }
  return new File([await canvas.convertToBlob({ type })], name, { type });
}

const textFile = (name: string) => new File(['not an image'], name, { type: 'text/plain' });

function carrying(files: readonly File[], words = ''): DataTransfer {
  const data = new DataTransfer();
  for (const one of files) {
    data.items.add(one);
  }
  if (words !== '') {
    data.setData('text/plain', words);
  }
  return data;
}

/** Gives whether the page took it. What it does not take, the browser handles. */
function paste(data: DataTransfer): boolean {
  const event = new ClipboardEvent('paste', {
    clipboardData: data,
    bubbles: true,
    cancelable: true,
  });
  document.activeElement?.dispatchEvent(event);
  return event.defaultPrevented;
}

function drag(type: 'dragover' | 'drop', on: Element, dataTransfer: DataTransfer): boolean {
  const event = new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true });
  on.dispatchEvent(event);
  return event.defaultPrevented;
}

const inBox = () => page.getByRole('list', { name: 'Images of this message' }).getByRole('img');
const inChat = () => page.getByRole('log').getByRole('img');
const loaded = (image: Element) => (image as HTMLImageElement).naturalWidth;
const button = (name: string) => page.getByRole('button', { name });
const bytesOf = (data: string) => Uint8Array.from(atob(data), (one) => one.charCodeAt(0));

describe('images in the message box', () => {
  it('go with the message in the order they were added, and are then shown above its words', async () => {
    const { box, sends, added } = await open();
    expect(paste(carrying([await file('a.png', 60, 30), await file('b.png', 20, 40)]))).toBe(true);
    await expect.poll(() => inBox().elements().map(loaded)).toEqual([60, 20]);
    await box.fill('What is this?');
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => inChat().elements().map(loaded)).toEqual([60, 20]);
    await expect.element(page.getByText('What is this?')).toBeVisible();
    expect(inBox().elements()).toHaveLength(0);
    // The bytes went once. The message only names them, by the hash of the bytes.
    expect(added()).toHaveLength(2);
    expect(sends()).toMatchObject([
      { text: 'What is this?', images: [{ width: 60, height: 30 }, { width: 20 }] },
    ]);
    const hash = await crypto.subtle.digest('SHA-256', bytesOf(added()[0] ?? ''));
    expect(sends()[0]?.images?.[0]?.id).toBe(
      [...new Uint8Array(hash)].map((one) => one.toString(16).padStart(2, '0')).join(''),
    );
  });

  it('can be a message alone', async () => {
    const { sends } = await open();
    paste(carrying([await file('a.png', 60, 30)]));
    await expect.element(button('Send')).toBeEnabled();
    await button('Send').click();

    await expect.element(inChat()).toBeVisible();
    expect(sends()).toMatchObject([{ text: '', images: [{ width: 60 }] }]);
  });

  it('are taken when files are dropped anywhere on the page, which shows where they go', async () => {
    const { box } = await open();
    const files = carrying([await file('a.png', 60, 30)]);
    const edge = () => getComputedStyle(document.querySelector('.composer') ?? document.body);
    const before = edge().backgroundColor;
    expect(drag('dragover', document.body, files)).toBe(true);
    await expect.poll(() => edge().backgroundColor).not.toBe(before);
    expect(drag('drop', document.body, files)).toBe(true);

    await expect.element(inBox()).toBeVisible();
    await expect.poll(() => edge().backgroundColor).toBe(before);
    await expect.element(box).toHaveFocus();
  });

  it('are picked in the dialog of the system', async () => {
    await open();
    const input = document.querySelector<HTMLInputElement>('input[type=file]');
    if (input === null) {
      throw new Error('there is nothing to pick a file with');
    }
    let asked = 0;
    input.addEventListener('click', (event) => {
      event.preventDefault();
      asked += 1;
    });
    await button('Add images').click();
    expect(asked).toBe(1);
    await userEvent.upload(input, await file('a.png', 60, 30));
    await expect.element(inBox()).toBeVisible();
  });

  it('are taken away one by one, and the cursor is back in the text', async () => {
    const { box, drafts } = await open();
    paste(carrying([await file('a.png', 60, 30), await file('b.png', 20, 40)]));
    await expect.poll(() => inBox().elements()).toHaveLength(2);
    await button('Remove image 1 of 2').click();

    await expect.poll(() => inBox().elements().map(loaded)).toEqual([20]);
    await expect.element(box).toHaveFocus();
    expect(drafts().at(-1)?.images).toMatchObject([{ width: 20 }]);
  });

  it('leave words and links to the text, also where an image comes with the words', async () => {
    const { added } = await open();
    const table = carrying([await file('image.png', 60, 30)], 'one\ttwo');
    expect(paste(table)).toBe(false);
    const link = carrying([], 'https://example.com/a.png');
    expect(drag('dragover', document.body, link)).toBe(false);
    expect(drag('drop', document.body, link)).toBe(false);
    // Some systems give the name of a copied file as words.
    expect(paste(carrying([await file('b.png', 20, 40)], 'b.png'))).toBe(true);
    await expect.poll(() => inBox().elements().map(loaded)).toEqual([20]);
    expect(added()).toHaveLength(1);
  });

  it('say why something was not added, until the person goes on', async () => {
    const { box } = await open();
    drag('drop', document.body, carrying([await file('a.png', 60, 30), textFile('notes.txt')]));
    await expect.element(page.getByRole('alert')).toHaveTextContent(NO_IMAGE);
    await expect.element(inBox()).toBeVisible();
    await box.fill('go on');
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();

    const many = await Promise.all(
      Array.from({ length: 10 }, (_, at) => file(`${String(at)}.png`, 30 + at, 30)),
    );
    paste(carrying(many));
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('A message takes at most 10 images.');
    expect(inBox().elements()).toHaveLength(10);
  });

  it('are made smaller when they are larger than a model can use, and a photo becomes a JPEG', async () => {
    const { added } = await open();
    paste(
      carrying([
        await file('wide.png', 3000, 300),
        await file('p.png', 1900, 1900, { noise: true }),
      ]),
    );
    await expect.poll(() => added().length, { timeout: 20_000 }).toBe(2);

    const [wide, photo] = added().map(bytesOf);
    expect(readImageHead(wide ?? new Uint8Array())).toEqual({
      type: 'image/png',
      width: 2000,
      height: 200,
    });
    expect(readImageHead(photo ?? new Uint8Array())).toEqual({
      type: 'image/jpeg',
      width: 1900,
      height: 1900,
    });
    expect(photo?.length).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
  });

  it('are in the message also when Enter comes before they are read', async () => {
    const { box, sends } = await open();
    const image = await file('wide.png', 3000, 300);
    await box.fill('What is this?');
    paste(carrying([image]));
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => sends().length).toBe(1);
    expect(sends()).toMatchObject([{ text: 'What is this?', images: [{ width: 2000 }] }]);
  });

  it('wait in the box while a question is answered', async () => {
    const { store, box, sends, answers } = await open();
    await box.fill('Run the tests');
    await userEvent.keyboard('{Enter}');
    const id = sends()[0]?.id ?? 0;
    const asks = { call: 0, step: 'command', name: 'run_command', waiting: true, always: false };
    store.receive({ type: 'tool', id, ...asks, command: 'npm test' });
    await expect.element(page.getByText('Can I run this command?', { exact: true })).toBeVisible();
    paste(carrying([await file('a.png', 60, 30)]));
    await expect.element(inBox()).toBeVisible();
    // An image is no answer.
    await expect.element(button('Stop')).toBeVisible();
    await box.fill('yes');
    await userEvent.keyboard('{Enter}');

    expect(answers()).toMatchObject([{ text: 'yes' }]);
    expect(sends()).toHaveLength(1);
    await expect.element(inBox()).toBeVisible();
  });

  it('wait with a message sent while a reply is written, and come back with it', async () => {
    const { store, box, sends } = await open();
    await box.fill('Start');
    await userEvent.keyboard('{Enter}');
    paste(carrying([await file('a.png', 60, 30)]));
    await expect.element(inBox()).toBeVisible();
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByText('Not read yet')).toBeVisible();
    await expect.element(inChat()).toBeVisible();
    await expect.element(button('Edit: Image')).toBeInTheDocument();

    const { id, images } = sends()[1] ?? { id: 0 };
    store.receive({
      type: 'back',
      chat: 1,
      id: 1e9,
      items: [{ key: id, text: '', images }],
      waiting: { items: [], taken: id },
      asked: true,
    });
    await expect.poll(() => inBox().elements().map(loaded)).toEqual([60]);
    await expect.element(box).toHaveValue('');
  });
});

describe('an image of a saved chat', () => {
  const ref = (id: string, width: number, height: number): ImageRef => ({
    id: id.repeat(64),
    type: 'image/png',
    width,
    height,
    size: 100,
  });
  const base64 = async (image: File) =>
    btoa(String.fromCharCode(...new Uint8Array(await image.arrayBuffer())));
  const place = () => document.querySelector('.chat-image')?.getBoundingClientRect();

  it('has its place before it is there, and nothing moves when it comes', async () => {
    const { store, wanted } = await open({
      entries: [{ kind: 'user', text: 'What is this?', images: [ref('a', 400, 300)] }],
    });
    await expect.poll(wanted).toEqual(['a'.repeat(64)]);
    const before = place();
    expect(before?.height).toBeGreaterThan(100);
    store.receive({
      type: 'image',
      image: 'a'.repeat(64),
      data: await base64(await file('a.png', 400, 300)),
    });
    await expect.poll(() => inChat().elements().map(loaded)).toEqual([400]);
    expect(place()).toEqual(before);
  });

  it('is asked for only when it comes near the view', async () => {
    const entries = Array.from({ length: 2 }, (_, at) => [
      { kind: 'user', text: `Message ${String(at)}`, images: [ref(String(at), 400, 300)] },
      { kind: 'reply', text: 'A long reply.\n\n'.repeat(120), stopReason: 'end' },
    ]).flat();
    const { wanted } = await open({ entries });
    // The chat is shown at its end.
    await expect.poll(() => document.querySelector('.conversation')?.scrollTop).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(wanted()).not.toContain('0'.repeat(64));
    document.querySelector('.conversation')?.scrollTo(0, 0);
    await expect.poll(wanted).toContain('0'.repeat(64));
  });

  it('says so when it is not there any more', async () => {
    const { store, wanted } = await open({
      entries: [{ kind: 'user', text: 'What is this?', images: [ref('a', 400, 300)] }],
    });
    await expect.poll(wanted).toHaveLength(1);
    store.receive({ type: 'image', image: 'a'.repeat(64) });
    await expect.element(page.getByRole('img', { name: 'Image, no longer there' })).toBeVisible();
  });
});
