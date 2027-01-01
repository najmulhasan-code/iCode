import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The panel draws the wordmark inline, since its page loads no images. This
// keeps that drawing the same as the brand's own file.
const source = readFileSync(
  join(__dirname, '..', 'media', 'brand', 'wordmark', 'icode-wordmark-for-light.svg'),
  'utf8',
);
const drawn = readFileSync(
  join(__dirname, '..', 'webview', 'src', 'controls', 'wordmark.tsx'),
  'utf8',
);

/** The numbers of a list of coordinates, so that 75.00 and 75 count as one. */
const numbers = (text: string): number[] => (text.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);

describe('the wordmark of the panel', () => {
  it('has every letter of the brand file, with its place and shape', () => {
    const letters = [...source.matchAll(/<path transform="([^"]+)" d="([^"]+)"\/>/g)];
    expect(letters).toHaveLength(4);
    for (const [, transform, shape] of letters) {
      expect(drawn).toContain(`transform="${transform ?? ''}"`);
      expect(drawn).toContain(`d="${shape ?? ''}"`);
    }
  });

  it('has the arrow, the dot and the stem of the brand file, and its frame', () => {
    const attribute = (text: string, element: string, name: string, at = 0): number[] => {
      const found = [...text.matchAll(new RegExp(`<${element}[^>]*?\\s${name}="([^"]+)"`, 'g'))];
      return numbers(found[at]?.[1] ?? '');
    };
    const wordmark = drawn.slice(drawn.indexOf('function Wordmark'));
    expect(attribute(wordmark, 'svg', 'viewBox')).toEqual(attribute(source, 'svg', 'viewBox'));
    expect(attribute(wordmark, 'polyline', 'points')).toEqual(
      attribute(source, 'polyline', 'points'),
    );
    for (const name of ['x', 'y', 'width', 'height', 'rx']) {
      for (const at of [0, 1]) {
        expect(attribute(wordmark, 'rect', name, at), `${name} of rect ${String(at)}`).toEqual(
          attribute(source, 'rect', name, at),
        );
      }
    }
  });
});
