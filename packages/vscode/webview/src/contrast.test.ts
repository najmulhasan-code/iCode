import { describe, expect, it } from 'vitest';
import { type Colour, clearness, contrast, over, readable, readableColours } from './contrast';

const grey = (part: number, alpha = 1): Colour => [part, part, part, alpha];

describe('a colour of text', () => {
  it('is measured as WCAG does', () => {
    expect(contrast(grey(0), grey(255))).toBeCloseTo(21, 5);
    expect(contrast(grey(0x76), grey(255))).toBeCloseTo(4.54, 2);
  });

  it('stays as the theme has it when it can be read, also when it lets the ground through', () => {
    const text = grey(255, 0.7);
    expect(readable(text, [{ colour: grey(0), least: 7 }])).toBe(text);
  });

  it('is moved just far enough, and keeps its hue', () => {
    const ground = [{ colour: grey(24), least: 7 }];
    const now = readable([80, 90, 140, 1], ground);
    expect(clearness(now, ground)).toBeGreaterThanOrEqual(1);
    expect(clearness(now, ground)).toBeLessThan(1.02);
    expect(now[2]).toBeGreaterThan(now[1]);
    expect(now[1]).toBeGreaterThan(now[0]);
  });

  it('can be read on each of its grounds, and on a fill made of its own colour', () => {
    const grounds = [
      { colour: grey(255), least: 7 },
      { colour: grey(230), least: 7, tint: 0.12 },
    ];
    expect(clearness(readable(grey(120), grounds), grounds)).toBeGreaterThanOrEqual(1);
  });

  it('is white or black, whichever is clearer, where no colour is clear enough', () => {
    expect(readable([200, 220, 255, 1], [{ colour: [0, 96, 192, 1], least: 7 }])).toEqual(
      grey(255),
    );
    expect(readable(grey(90), [{ colour: grey(130), least: 7 }])).toEqual(grey(0));
  });
});

describe('the colours of a theme', () => {
  const theme = (colours: Record<string, Colour>, page: Colour) =>
    readableColours((name) => colours[name], page);

  it('leave a hint fainter than what is typed', () => {
    const page = grey(25);
    const changed = theme(
      { 'input-foreground': grey(100), 'input-placeholderForeground': grey(85) },
      page,
    );
    const on = (name: string): number => contrast(changed.get(name) ?? page, page);
    expect(on('input-placeholderForeground')).toBeGreaterThanOrEqual(4.5);
    expect(on('input-placeholderForeground')).toBeLessThan(4.7);
    expect(on('input-foreground')).toBeGreaterThanOrEqual(7);
  });

  it('keep the words of a button, and change its fill', () => {
    const words = grey(255);
    const changed = theme(
      { 'button-foreground': words, 'button-background': [0, 140, 220, 1] },
      grey(255),
    );
    expect([...changed.keys()]).toEqual(['button-background']);
    expect(contrast(changed.get('button-background') ?? words, words)).toBeGreaterThanOrEqual(4.5);
  });

  it('keep a fill that lets the page through, when its words can be read there', () => {
    const colours = {
      'button-foreground': grey(255),
      'button-background': [42, 161, 152, 0.6] as Colour,
    };
    expect([...theme(colours, grey(24)).keys()]).toEqual([]);
    // On a light page the same fill is too light for them.
    const fill = theme(colours, grey(250)).get('button-background') ?? grey(255);
    expect(contrast(fill, grey(255))).toBeGreaterThanOrEqual(4.5);
    expect(fill[2]).toBeGreaterThan(fill[0]);
  });

  it('change the fill of a chosen line whose words are white already', () => {
    const words = grey(255);
    const changed = theme(
      {
        'list-activeSelectionForeground': words,
        'list-activeSelectionBackground': [117, 113, 94, 1],
      },
      grey(39),
    );
    expect([...changed.keys()]).toEqual(['list-activeSelectionBackground']);
    const fill = changed.get('list-activeSelectionBackground') ?? words;
    expect(contrast(fill, words)).toBeGreaterThanOrEqual(7);
  });

  it('can be read in themes of any colours', () => {
    const parts = [0, 60, 120, 180, 255];
    const all = parts.flatMap((r) => parts.flatMap((g) => parts.map((b): Colour => [r, g, b, 1])));
    for (const page of all) {
      for (const text of all) {
        const now = theme({ descriptionForeground: text }, page).get('descriptionForeground');
        const best = Math.max(contrast(grey(0), page), contrast(grey(255), page));
        expect(contrast(over(now ?? text, page), page)).toBeGreaterThanOrEqual(Math.min(7, best));
      }
    }
  });
});
