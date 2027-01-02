import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { Markdown } from '../../chat/markdown';
import { currentLook } from '../look';
import { tryScene } from './check';
import { MOST_RUNNING } from './seats';
import { SceneRunner, type SceneState, stateBefore } from './runner';
import { Scene } from './scene';
import '../../styles.css';

// A real browser runs these scenes in real frames, as the chat does.

const WAIT = { timeout: 20_000 };
const BALL = `// A ball
scene.add(new THREE.Mesh(new THREE.SphereGeometry(1), new THREE.MeshStandardMaterial()));`;

function scene(code: string, live = false) {
  return (
    <div style={{ width: 320 }}>
      <Scene code={code} whole live={live} otherwise={<pre>{code}</pre>} />
    </div>
  );
}

const frames = () => [...document.querySelectorAll<HTMLIFrameElement>('iframe.scene-drawn')];
const words = () => document.querySelector('.scene-words')?.textContent;
const drawn = async (): Promise<HTMLIFrameElement> => {
  await expect.poll(frames, WAIT).not.toHaveLength(0);
  const [frame] = frames();
  if (frame === undefined) {
    throw new Error('There is no scene.');
  }
  return frame;
};

afterEach(() => {
  document.body.className = '';
});

describe('a 3D scene in a reply', () => {
  it('goes on, in the same frame, while its reply does and when it ends', async () => {
    const reply = (text: string, streaming: boolean) => (
      <Markdown
        text={text}
        streaming={streaming}
        live={streaming}
        onOpenLink={() => undefined}
        onCopy={() => Promise.resolve(true)}
      />
    );
    const block = `Look:\n\n\`\`\`scene\n${BALL}\n\`\`\`\n\n`;
    const shown = await render(reply(`${block}This`, true));
    const frame = await drawn();
    await shown.rerender(reply(`${block}This is a ball`, true));
    expect(frames()).toEqual([frame]);
    await shown.rerender(reply(`${block}This is a ball.`, false));
    expect(frames()).toEqual([frame]);
  });

  it('is drawn in a frame that is closed off, under the name its code gives', async () => {
    await render(scene(BALL));
    const frame = await drawn();
    expect(frame.title).toBe('3D scene: A ball');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.contentDocument).toBeNull();
    expect(words()).toBeUndefined();
  });

  it('is not started before all of its code is there', async () => {
    await render(<Scene code={BALL} whole={false} live otherwise="code" />);
    expect(document.querySelector('.scene-to-come')).not.toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it.each([
    ['const a = 1;\nconst b = nothing + a;', 'line 2 of its code. ReferenceError: nothing is not'],
    ['const a = 1;\nconst b = ;', 'line 2 of its code. SyntaxError: Unexpected token'],
    ['const a = 1;', 'has nothing in it'],
  ])('says what is wrong, and shows the code: %j', async (code, said) => {
    await render(scene(code));
    await expect.poll(words, WAIT).toContain(said);
    expect(document.querySelector('pre')?.textContent).toBe(code);
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('keeps its place while its reply is at work, when it has a mistake', async () => {
    const shown = await render(scene('missing();', true));
    expect(await tryScene('missing();', currentLook())).toMatchObject({ line: 1 });
    expect(words()).toBeUndefined();
    expect(document.querySelector('.scene-to-come')).not.toBeNull();
    await shown.rerender(scene('missing();'));
    await expect.poll(words, WAIT).toContain('ReferenceError');
  });

  it('stays to be turned when its movement stops at a mistake', async () => {
    await render(scene(`${BALL}\nsetTimeout(() => { missing(); }, 300);`));
    await drawn();
    await expect.poll(words, WAIT).toContain('line 3 of its code. ReferenceError: missing');
    expect(frames()).toHaveLength(1);
  });

  it('has smaller words where they would cover each other', async () => {
    const two = (apart: number): string => `${BALL}
const [one, two] = ['One of them', 'The other'].map((words) => label(words, { size: 20 }));
two.position.y = ${String(apart)};
scene.add(one, two);
setTimeout(() => {
  const high = (one.scale.y * innerHeight * camera.projectionMatrix.elements[5]) / 2;
  throw new Error('a size of ' + Math.round(high / 1.95));
}, 300);`;
    await render(
      <>
        {scene(two(0.2))}
        {scene(two(1))}
      </>,
    );
    const said = () => [...document.querySelectorAll('.scene-words')].map((one) => one.textContent);
    await expect.poll(() => said().length, WAIT).toBe(2);
    expect(Number(/size of (\d+)/.exec(said()[0] ?? '')?.[1])).toBeLessThan(17);
    expect(said()[1]).toContain('a size of 20');
  });

  it('has no way to the page, to storage, to files or to the network', async () => {
    const ways = [
      'parent.document',
      'localStorage',
      'new RTCPeerConnection()',
      "document.createElement('link')",
      "document.execCommand('copy')",
      "(document.createElement('iframe').srcdoc = '<script>1</script>').x.y",
      "document.body.append(Object.assign(document.createElement('script'), { text: 'open=1' }))",
      "await import('https://example.invalid/')",
      "await fetch('https://example.invalid/')",
    ];
    const code = `const open = [];
${ways.map((way, at) => `try { ${way}; open.push(${String(at)}); } catch {}`).join('\n')}
throw new Error('open: ' + open.join());`;
    await render(scene(code));
    await expect.poll(words, WAIT).toMatch(/Error: open: $/);
  });

  it('can be tried out of sight, for a model to correct it', async () => {
    const wrong = 'scene.add(new THREE.Mesh());\nscene.add(new THREE.Msh());';
    expect(await tryScene(wrong, currentLook())).toEqual({
      why: 'TypeError: THREE.Msh is not a constructor',
      line: 2,
    });
    expect(await tryScene(BALL, currentLook())).toBeUndefined();
    expect(document.querySelector('iframe')).toBeNull();
  }, 30_000);

  it('runs only a few at a time, and shows the last picture of the others', async () => {
    const count = MOST_RUNNING + 2;
    await render(
      <div style={{ width: 80 }}>
        {Array.from({ length: count }, (_, at) => (
          <Scene key={at} code={BALL} whole live={false} otherwise="" />
        ))}
      </div>,
    );
    await expect
      .poll(() => document.querySelectorAll('.scene-place > canvas').length, { timeout: 40_000 })
      .toBe(2);
    await expect.poll(() => frames().length, WAIT).toBe(MOST_RUNNING);
  }, 60_000);

  it('starts again in another theme, and stays on the page until then', async () => {
    await render(scene(BALL));
    const before = await drawn();
    document.body.className = 'vscode-light';
    await expect.poll(() => frames()[0] !== before && frames().length, WAIT).toBe(1);
    expect(document.querySelector('.scene-to-come')).toBeNull();
  });

  it('shows its last picture at once when its part of the page is made anew', async () => {
    const code = `${BALL}\n// made anew`;
    const shown = await render(scene(code));
    await expect.poll(() => stateBefore(code).still, WAIT).toBeDefined();
    await shown.unmount();
    await render(scene(code));
    expect(document.querySelector('.scene-place > canvas')).not.toBeNull();
    expect(document.querySelector('.scene-to-come')).toBeNull();
    await drawn();
  }, 30_000);

  it('rests for those who want no movement, until it is clicked', async () => {
    document.body.className = 'vscode-reduce-motion';
    const code = `${BALL}
let steps = 0;
renderer.setAnimationLoop(() => { steps += 1; if (steps > 3) throw new Error('it moves'); });`;
    await render(scene(code));
    const frame = await drawn();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(words()).toBeUndefined();
    await userEvent.click(frame);
    await expect.poll(words, WAIT).toContain('it moves');
  });

  it('is saved as it is shown, at twice its size, on the ground of the chat', async () => {
    const place = document.createElement('div');
    place.className = 'scene-place';
    place.style.width = '320px';
    document.body.append(place);
    const look = { ...currentLook(), ground: 'rgb(10, 20, 30)' };
    let runner: SceneRunner | undefined;
    // Left on the page, it would be taken for the scene of the next test.
    onTestFinished(() => {
      runner?.end();
      place.remove();
    });
    await new Promise<void>((resolve) => {
      runner = new SceneRunner(place, BALL, look, () => {
        resolve();
      });
      runner.setInView(true);
    });
    const png = await runner?.save();
    const picture = await createImageBitmap(new Blob([png ?? '']));
    const brush = new OffscreenCanvas(picture.width, picture.height).getContext('2d');
    brush?.drawImage(picture, 0, 0);
    expect([picture.width, picture.height]).toEqual([640, 480]);
    expect([...(brush?.getImageData(2, 2, 1, 1).data ?? [])]).toEqual([10, 20, 30, 255]);
    expect(brush?.getImageData(320, 240, 1, 1).data[0]).toBeGreaterThan(60);
  });

  it.each(['width', 'height'])(
    'is seen whole once its frame has a %s',
    async (side) => {
      const place = document.createElement('div');
      place.className = 'scene-place';
      place.style.cssText = 'width: 320px; height: 240px';
      place.style.setProperty(side, '0');
      document.body.append(place);
      const look = { ...currentLook(), ground: 'rgb(10, 20, 30)' };
      const states: SceneState[] = [];
      const runner = new SceneRunner(place, `${BALL}\n// no ${side}`, look, (state) => {
        states.push(state);
      });
      runner.setInView(true);
      await expect.poll(() => states, WAIT).toEqual([{ running: true }]);
      // Nothing can be copied yet, so the picture waits. That is no mistake of the code.
      const asked = runner.save();
      await new Promise((resolve) => setTimeout(resolve, 300));
      place.style.setProperty(side, side === 'width' ? '320px' : '240px');
      let png = await asked;
      await expect.poll(async () => (png ??= await runner.save()), WAIT).toBeDefined();
      const picture = await createImageBitmap(new Blob([png ?? '']));
      const brush = new OffscreenCanvas(picture.width, picture.height).getContext('2d');
      brush?.drawImage(picture, 0, 0);
      const red = (x: number): number => brush?.getImageData(x, 240, 1, 1).data[0] ?? 0;
      expect([picture.width, picture.height]).toEqual([640, 480]);
      expect(red(2)).toBe(10);
      // The ball fills most of the height.
      expect(Math.min(red(170), red(320))).toBeGreaterThan(60);
      expect(states).toEqual([{ running: true }]);
      runner.end();
      place.remove();
    },
    60_000,
  );

  it('hands a right click on to the page', async () => {
    await render(scene(BALL));
    const frame = await drawn();
    const asked = new Promise<MouseEvent>((resolve) => {
      document.addEventListener('contextmenu', resolve, { once: true });
    });
    await userEvent.click(frame, { button: 'right', position: { x: 40, y: 30 } });
    const { left, top } = frame.getBoundingClientRect();
    const { clientX, clientY } = await asked;
    expect([clientX - left, clientY - top].map(Math.round)).toEqual([40, 30]);
  });

  it('that never comes to an end is ended, and the others go on', async () => {
    const stuck = `${BALL}\nsetTimeout(() => { for (;;); }, 300);`;
    await render(
      <>
        {scene(stuck)}
        {scene(BALL)}
        {scene(`${stuck}\n// another`)}
      </>,
    );
    const ended = () => document.querySelectorAll('.scene-words').length;
    await expect.poll(ended, { timeout: 90_000 }).toBe(2);
    expect(words()).toContain('took too long');
    await expect.poll(() => frames().length, WAIT).toBe(1);
    expect(ended()).toBe(2);
  }, 120_000);

  it('moves by the time that passes, also when its pictures take long', async () => {
    const code = `${BALL}
const [start, really] = [performance.now(), Date.now()];
let steps = 0;
renderer.setAnimationLoop(() => {
  for (const from = Date.now(); Date.now() - from < 300;);
  steps += 1;
  if (steps === 4) throw new Error('behind by ' + Math.round(Date.now() - really - performance.now() + start));
});`;
    await render(scene(code));
    await expect.poll(words, WAIT).toContain('behind by');
    expect(Number(/behind by (-?\d+)/.exec(words() ?? '')?.[1])).toBeLessThan(200);
  });

  it('has no time pass while it rests', async () => {
    document.body.className = 'vscode-reduce-motion';
    const code = `${BALL}
let start;
setTimeout(() => { start = performance.now(); }, 1000);
setTimeout(() => { throw new Error('passed: ' + (performance.now() - start)); }, 2000);`;
    await render(scene(code));
    await expect.poll(words, WAIT).toContain('passed: 0');
  });

  it('leaves to its code the clicks and the keys that the code answers', async () => {
    const code = `${BALL}
let steps = 0;
let before;
renderer.setAnimationLoop(() => { steps += 1; });
renderer.domElement.addEventListener('click', () => { before = { steps, at: camera.position.x }; });
addEventListener('keydown', (event) => {
  event.preventDefault();
  setInterval(() => {
    if (steps > before.steps + 5) throw new Error('moves, turned by ' + (camera.position.x - before.at));
  }, 500);
});`;
    await render(scene(code));
    await userEvent.click(await drawn());
    await userEvent.keyboard('{ArrowRight}');
    await expect.poll(words, WAIT).toContain('moves, turned by 0');
  });

  it('gives the focus back with Escape', async () => {
    await render(scene(BALL));
    const frame = await drawn();
    await userEvent.click(frame);
    expect(document.activeElement).toBe(frame);
    // A busy computer gives the frame the keys a moment after the click: a key before that is lost.
    await expect
      .poll(async () => {
        await userEvent.keyboard('{Escape}');
        return document.activeElement?.className;
      }, WAIT)
      .toBe('scene-place');
  }, 30_000);
});
