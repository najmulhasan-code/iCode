import { describe, expect, it } from 'vitest';
import { composerTakesFocus, cutShort, enterKey, formatElapsed, stopsReply } from './timing';

describe('formatElapsed', () => {
  it.each([
    [0, '0s'],
    [999, '0s'],
    [1000, '1s'],
    [14_900, '14s'],
    [59_999, '59s'],
    [60_000, '1m 0s'],
    [65_400, '1m 5s'],
    [3_599_999, '59m 59s'],
    [3_600_000, '1h 0m'],
    [3_725_000, '1h 2m'],
    [-500, '0s'],
  ])('writes %i milliseconds as %s', (milliseconds, text) => {
    expect(formatElapsed(milliseconds)).toBe(text);
  });
});

describe('why a reply is not whole', () => {
  it('is said in plain words of the page, which never speak as the model', () => {
    const reasons = ['max_tokens', 'limit', 'refusal'] as const;
    expect(reasons.map(cutShort)).toEqual([
      'This reply reached its length limit.',
      "This reply reached one of iCode's own limits.",
      'The model declined to answer this.',
    ]);
    for (const reason of reasons) {
      expect(cutShort(reason)).not.toMatch(/\b(I|my|me)\b/);
    }
  });

  it('is not said of a reply that ended by itself, or that the person stopped', () => {
    expect(cutShort('end')).toBeUndefined();
    expect(cutShort('cancelled')).toBeUndefined();
    expect(cutShort(undefined)).toBeUndefined();
  });
});

describe('stopsReply', () => {
  const press = (change: object = {}) => ({
    key: 'Escape',
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    ...change,
  });

  it('is Escape while a reply is being written', () => {
    expect(stopsReply(press(), true)).toBe(true);
    expect(stopsReply(press(), false)).toBe(false);
    expect(stopsReply(press({ key: 'Enter' }), true)).toBe(false);
  });

  it('ignores the repeats of a held key, and acts on the next fresh press', () => {
    // Held down: the first event closed the details or the list and was taken.
    expect(stopsReply(press({ defaultPrevented: true }), true)).toBe(false);
    expect(stopsReply(press({ repeat: true }), true)).toBe(false);
    expect(stopsReply(press({ repeat: true }), true)).toBe(false);
    // Released and pressed again.
    expect(stopsReply(press(), true)).toBe(true);
  });

  it('leaves alone a key that finishes a composed character', () => {
    expect(stopsReply(press({ isComposing: true }), true)).toBe(false);
  });

  it('leaves alone a key something else on the page has taken', () => {
    expect(stopsReply(press({ defaultPrevented: true }), true)).toBe(false);
  });
});

describe('composerTakesFocus', () => {
  const page = { name: 'page' };
  const composer = { name: 'composer' };
  const thoughtLine = { name: 'a line of the reply' };

  it('takes the cursor after a reply when nothing else holds it', () => {
    expect(composerTakesFocus(null, page, composer)).toBe(true);
    expect(composerTakesFocus(page, page, composer)).toBe(true);
    expect(composerTakesFocus(composer, page, composer)).toBe(true);
  });

  it('leaves the cursor where the person put it', () => {
    expect(composerTakesFocus(thoughtLine, page, composer)).toBe(false);
  });
});

describe('enterKey', () => {
  const press = (change: object = {}) => ({
    key: 'Enter',
    shiftKey: false,
    repeat: false,
    isComposing: false,
    ...change,
  });

  it('sends on a fresh press of Enter', () => {
    expect(enterKey(press())).toBe('send');
  });

  it('does nothing for the repeats of a held Enter, and sends again after a release', () => {
    expect(enterKey(press({ repeat: true }))).toBe('nothing');
    expect(enterKey(press({ repeat: true }))).toBe('nothing');
    expect(enterKey(press())).toBe('send');
  });

  it('leaves a new line, a composed character and other keys to the text box', () => {
    expect(enterKey(press({ shiftKey: true }))).toBe('other');
    expect(enterKey(press({ shiftKey: true, repeat: true }))).toBe('other');
    expect(enterKey(press({ isComposing: true }))).toBe('other');
    expect(enterKey(press({ key: 'a' }))).toBe('other');
  });
});
