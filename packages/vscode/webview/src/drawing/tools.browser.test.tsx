import { afterEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { Markdown } from '../chat/markdown';
import '../styles.css';
import { LargeView } from './large';
import { type SavedFile, PictureWays, chosenInMenu } from './ways';

const WAIT = { timeout: 40_000 };
const TEXT =
  '<svg viewBox="0 0 200 100"><title>A box</title><rect width="90" height="90" fill="red"/></svg>';

async function shown(end: 'saved' | 'left' | 'failed' = 'saved', words = '') {
  const saved: SavedFile[] = [];
  const open = vi.fn();
  const ways: PictureWays = {
    save: (file) => {
      saved.push(file);
      return Promise.resolve(end);
    },
    open,
  };
  await render(
    <PictureWays value={ways}>
      <div style={{ width: 320 }}>
        <Markdown
          text={`${words}\n\n\`\`\`picture\n${TEXT}\n\`\`\``}
          streaming={false}
          onOpenLink={() => undefined}
          onCopy={() => Promise.resolve(true)}
        />
      </div>
    </PictureWays>,
  );
  await expect.element(page.getByTitle('A box'), WAIT).toBeVisible();
  return { saved, open };
}

const icon = (name: string) => page.getByRole('button', { name });
const context = () =>
  JSON.parse(
    document.querySelector<HTMLElement>('[data-vscode-context]')?.dataset.vscodeContext ?? '{}',
  ) as { icodePicture: string; icodePictureSvg: boolean };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('what can be done with a picture', () => {
  it('shows only while the picture is pointed at or reached by a key', async () => {
    await shown();
    const seen = () =>
      getComputedStyle(document.querySelector('.picture-tools') ?? document.body).opacity;
    await userEvent.unhover(page.getByTitle('A box'));
    expect(seen()).toBe('0');
    await userEvent.keyboard('{Tab}');
    await expect.element(icon('Open large')).toHaveFocus();
    expect(seen()).toBe('1');
    await userEvent.keyboard('{Tab}');
    await expect.element(icon('Copy picture')).toHaveFocus();
    expect(document.querySelector('.picture-tools')?.textContent).toBe('');

    // A click leaves the focus there, and the icons go with the pointer.
    await icon('Open large').click();
    expect(seen()).toBe('1');
    await userEvent.unhover(icon('Open large'));
    await expect.poll(seen).toBe('0');
  }, 40_000);

  it('stands above the picture as far as the words there allow', async () => {
    const above = 'Words that are long enough to go on to the very end of the line above it.';
    await shown('saved', above);
    const words = document.createRange();
    words.selectNodeContents(page.getByText(above).element());
    const bar = page.getByRole('group').element().getBoundingClientRect();
    const picture = page.getByTitle('A box').element().getBoundingClientRect();
    expect(bar.top).toBeGreaterThanOrEqual(words.getBoundingClientRect().bottom);
    expect(bar.bottom - picture.top).toBeLessThan(bar.height * 0.6);
  });

  it('puts a PNG on the clipboard, and shows a check', async () => {
    let types: readonly string[] = [];
    let start: number[] = [];
    vi.spyOn(navigator.clipboard, 'write').mockImplementation(async ([item]) => {
      types = item?.types ?? [];
      const png = await item?.getType('image/png');
      start = [...new Uint8Array((await png?.arrayBuffer()) ?? new ArrayBuffer(0)).slice(1, 4)];
    });
    await shown();
    await icon('Copy picture').click();
    await expect.element(icon('Copied')).toBeVisible();
    expect(types).toEqual(['image/png']);
    expect(String.fromCharCode(...start)).toBe('PNG');
    await expect.element(icon('Copy picture')).toBeVisible();
  });

  it('says so when the clipboard refuses', async () => {
    vi.spyOn(navigator.clipboard, 'write').mockRejectedValue(new Error('no'));
    await shown();
    await icon('Copy picture').click();
    await expect
      .element(icon('Could not copy: this window does not let pictures onto the clipboard'))
      .toBeVisible();
  });

  it('saves a PNG, named after the picture', async () => {
    const { saved } = await shown();
    await icon('Save picture').click();
    await expect.element(icon('Saved')).toBeVisible();
    expect(saved).toEqual([
      { format: 'png', name: 'A box', data: expect.any(ArrayBuffer) as unknown },
    ]);
  });

  it('says nothing when the person closes the window that asks where', async () => {
    const { saved } = await shown('left');
    await icon('Save picture').click();
    await expect.poll(() => saved.length, WAIT).toBe(1);
    await expect.element(icon('Save picture')).toBeVisible();
  });

  it('is chosen in the menu of the editor as well, for this picture alone', async () => {
    const { saved } = await shown();
    const { icodePicture, icodePictureSvg } = context();
    expect(icodePictureSvg).toBe(true);
    chosenInMenu('another', 'svg');
    chosenInMenu(icodePicture, 'svg');
    await expect.element(icon('Saved')).toBeVisible();
    expect(saved.map(({ format }) => format)).toEqual(['svg']);
  });

  it('opens it large with a click, and not at the end of marking a text', async () => {
    const { open } = await shown();
    const picture = document.querySelector('.picture-view');
    const at = (type: string, x: number) =>
      picture?.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: 9 }));
    at('pointerdown', 10);
    at('click', 60);
    expect(open).not.toHaveBeenCalled();
    at('pointerdown', 10);
    at('click', 11);
    expect(open).toHaveBeenCalledWith({ kind: 'picture', text: TEXT, width: 320 });
  });
});

describe('a picture in a tab of its own', () => {
  it('fills the tab, grows with the keys and the wheel, and is moved by dragging', async () => {
    await render(
      <PictureWays value={{ save: () => Promise.resolve('saved') }}>
        <div style={{ width: 800, height: 500 }}>
          <style>{'.picture-tools-around{height:100%}'}</style>
          <LargeView kind="picture" text={TEXT} width={320} />
        </div>
      </PictureWays>,
    );
    const stage = page.getByRole('application');
    await expect.element(stage, WAIT).toHaveFocus();
    const box = () => page.getByTitle('A box').element().getBoundingClientRect();
    const fits = box();
    expect(Math.round(fits.width)).toBe(736);
    await userEvent.keyboard('+');
    await expect.poll(() => box().width).toBeCloseTo(fits.width * 1.25, 0);
    await userEvent.keyboard('0{ArrowRight}');
    await expect.poll(() => box().left).toBeCloseTo(fits.left - 60, 0);
    stage
      .element()
      .dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true, cancelable: true }));
    await expect.poll(() => box().width).toBeGreaterThan(fits.width * 1.3);
    await userEvent.keyboard('0');
    await expect.poll(() => box().left).toBeCloseTo(fits.left, 0);
    await expect.element(icon('Copy picture')).toBeVisible();
    await expect.element(icon('Open large')).not.toBeInTheDocument();
  });
});
