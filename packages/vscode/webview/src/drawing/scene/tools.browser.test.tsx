import { afterEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import '../../styles.css';
import { LargeView } from '../large';
import { currentLook } from '../look';
import { type SavedFile, PictureWays, chosenInMenu } from '../ways';
import { SceneRunner, stateBefore } from './runner';
import { Scene } from './scene';
import { paintStill } from './still';

// A real browser runs these scenes in real frames, as the chat does.

const WAIT = { timeout: 20_000 };
const BALL = `// A ball
scene.add(new THREE.Mesh(new THREE.SphereGeometry(1), new THREE.MeshStandardMaterial()));`;

async function shown(code = BALL) {
  const saved: SavedFile[] = [];
  const open = vi.fn();
  const ways: PictureWays = {
    save: (file) => {
      saved.push(file);
      return Promise.resolve('saved');
    },
    open,
  };
  await render(
    <PictureWays value={ways}>
      <div style={{ width: 320, padding: '20px 0 400px' }}>
        <Scene code={code} whole live={false} otherwise={null} />
      </div>
    </PictureWays>,
  );
  return { saved, open };
}

const icon = (name: string) => page.getByRole('button', { name });
const scene = () => page.getByTitle('3D scene: A ball');
const running = () => expect.element(scene(), WAIT).toHaveClass('scene-drawn');
const tools = () => document.querySelector('.picture-tools');
const context = () =>
  JSON.parse(
    document.querySelector<HTMLElement>('[data-vscode-context]')?.dataset.vscodeContext ?? '{}',
  ) as Record<string, unknown>;

async function sizeOf(png: unknown): Promise<number[]> {
  const { width, height } = await createImageBitmap(new Blob([png as ArrayBuffer]));
  return [width, height];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('what can be done with a 3D scene', () => {
  it('comes once the scene is drawn, and shows while the scene is pointed at', async () => {
    await shown();
    expect(tools()).toBeNull();
    expect(context()).toEqual({});
    await running();
    const seen = () => getComputedStyle(tools() ?? document.body).opacity;
    await userEvent.hover(scene());
    await expect.poll(seen).toBe('1');
    // A scene that was clicked keeps the focus. The icons go all the same.
    await userEvent.click(scene());
    await userEvent.unhover(scene());
    await expect.poll(seen).toBe('0');
    await userEvent.keyboard('{Tab}');
    await expect.element(icon('Open large')).toHaveFocus();
    expect(seen()).toBe('1');
  });

  it('copies it and saves it as a PNG at twice its size, named after its first remark', async () => {
    let copied: unknown;
    vi.spyOn(navigator.clipboard, 'write').mockImplementation(async ([item]) => {
      copied = await item?.getType('image/png');
    });
    const { saved } = await shown();
    await running();
    await icon('Copy picture').click();
    await expect.element(icon('Copied')).toBeVisible();
    expect(await sizeOf(copied)).toEqual([640, 480]);
    await icon('Save picture').click();
    await expect.element(icon('Saved')).toBeVisible();
    expect(saved).toEqual([
      { format: 'png', name: 'A ball', data: expect.any(ArrayBuffer) as unknown },
    ]);
  });

  it('opens it large from its icon and its menu, and not with a click on it', async () => {
    const { open } = await shown();
    await running();
    await userEvent.click(scene());
    expect(open).not.toHaveBeenCalled();
    await icon('Open large').click();
    const { icodePicture, icodePictureSvg, icodePictureLarge } = context();
    expect([icodePictureSvg, icodePictureLarge]).toEqual([false, true]);
    chosenInMenu(String(icodePicture), 'large');
    expect(open.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [{ kind: 'scene', text: BALL, width: 320 }]),
    );
  });

  it('gives the last picture of a scene that does not run, on the ground of the chat', async () => {
    const code = `${BALL}\n// at rest`;
    await shown(code);
    await expect.poll(() => stateBefore(code).still, WAIT).toBeDefined();
    const look = { ...currentLook(), ground: 'rgb(10, 20, 30)' };
    const place = document.createElement('div');
    const resting = new SceneRunner(place, code, look, () => undefined);
    const check = async (): Promise<void> => {
      const picture = await createImageBitmap(new Blob([(await resting.save()) ?? '']));
      const brush = new OffscreenCanvas(picture.width, picture.height).getContext('2d');
      brush?.drawImage(picture, 0, 0);
      expect([...(brush?.getImageData(2, 2, 1, 1).data ?? [])]).toEqual([10, 20, 30, 255]);
      const { width, height } = picture;
      expect(brush?.getImageData(width / 2, height / 2, 1, 1).data[0]).toBeGreaterThan(60);
    };
    await check();

    // Of an old one only what is painted on the page is left.
    const { still } = stateBefore(code);
    if (still === undefined) {
      throw new Error('There is no picture.');
    }
    const painted = Object.assign(document.createElement('canvas'), {
      width: still.width,
      height: still.height,
    });
    paintStill(still, painted.getContext('2d'));
    place.append(painted);
    still.pixels = new ArrayBuffer(0);
    await check();
  }, 30_000);
});

describe('a 3D scene in a tab of its own', () => {
  it('runs there, fills the tab, has the keys at once, and can be copied', async () => {
    await render(
      <PictureWays value={{ save: () => Promise.resolve('saved') }}>
        <LargeView kind="scene" text={BALL} width={320} />
      </PictureWays>,
    );
    await running();
    const { width, height } = scene().element().getBoundingClientRect();
    expect([width, height]).toEqual([document.documentElement.clientWidth, window.innerHeight]);
    expect(document.activeElement).toBe(scene().element());
    await expect.element(icon('Copy picture')).toBeVisible();
    await expect.element(icon('Open large')).not.toBeInTheDocument();
    expect(context().icodePictureLarge).toBe(false);
  });
});
