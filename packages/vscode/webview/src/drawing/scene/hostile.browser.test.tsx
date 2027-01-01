import { afterEach, expect, it } from 'vitest';
import { currentLook } from '../look';
import { startScene } from './live';

// The code of a scene is written by a model that may have read a hostile text.
// It runs after the guards of its frame, and can change every function of the
// browser that they would call. No address here exists.

const places: HTMLElement[] = [];
afterEach(() => {
  for (const place of places.splice(0)) {
    place.remove();
  }
});

/** Runs the code of a scene, and resolves with what it said by making a mistake with these words. */
function whatItFinds(code: string): Promise<string> {
  const place = document.createElement('div');
  places.push(place);
  document.body.append(place);
  return new Promise((resolve) => {
    const scene = startScene(
      place,
      { code, look: currentLook(), still: true, name: 'Test', view: undefined },
      {
        drawn: () => undefined,
        answered: () => undefined,
        silent: () => true,
        leave: () => undefined,
        menu: () => undefined,
        over: () => undefined,
        failed: (failure) => {
          scene.end();
          resolve(failure.type === 'mistake' ? failure.mistake.text : failure.type);
        },
      },
    );
  });
}

it('has no calls between browsers', async () => {
  expect(await whatItFinds('throw new Error(typeof RTCPeerConnection);')).toBe('undefined');
});

it.each([
  ['as it is', ''],
  [
    'after changing how text is replaced',
    `String.prototype.replace = String.prototype.replaceAll = function () { return String(this); };`,
  ],
])('cannot open a frame with markup in it, %s', async (_name, first) => {
  const found = await whatItFinds(`${first}
const frame = document.createElement('iframe');
frame.srcdoc = '<b>x</b>';
throw new Error(frame.getAttribute('srcdoc').includes('<') ? 'markup' : 'no markup');`);
  expect(found).toBe('no markup');
});

it('has no way to make markup that no policy is asked about', async () => {
  const found =
    await whatItFinds(`const left = [Element, Element.prototype, ShadowRoot.prototype, Document, Document.prototype]
  .flatMap((owner) => Object.getOwnPropertyNames(owner).filter((name) =>
    /HTML/.test(name) && typeof Object.getOwnPropertyDescriptor(owner, name).value === 'function'));
throw new Error(left.join() + ' ' + document.querySelectorAll('meta, link').length);`);
  expect(found).toBe('insertAdjacentHTML 0');
});

it.each([
  ['as it is', ''],
  [
    'after changing what an element is called',
    `Object.defineProperty(Element.prototype, 'localName', { get: () => 'x' });`,
  ],
  [
    'after changing how functions are called',
    `const { apply } = Reflect;
let make;
Function.prototype.apply = function (it, parts) { make = this; return apply(this, it, parts); };
document.createElement('b');
if (make) document.createElement = (name) => apply(make, document, [name]);`,
  ],
])('cannot make a link that names a host, %s', async (_name, first) => {
  const found = await whatItFinds(`${first}
let made = 'refused';
try {
  if (document.createElement('link') instanceof HTMLLinkElement) made = 'made';
} catch {}
try {
  if (document.createElement('meta') instanceof HTMLMetaElement) made = 'made';
} catch {}
throw new Error(made);`);
  expect(found).toBe('refused');
});
