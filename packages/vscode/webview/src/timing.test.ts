import { describe, expect, it } from 'vitest';
import {
  composerTakesFocus,
  endNote,
  enterKey,
  failureNote,
  formatElapsed,
  headline,
  stopsReply,
  thoughtNote,
} from './timing';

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

describe('endNote', () => {
  it('says a time under a second in words', () => {
    expect(endNote('end', 0)).toBe('Worked for less than 1s');
    expect(endNote('cancelled', 999)).toBe('Stopped after less than 1s');
    expect(endNote('end', 1000)).toBe('Worked for 1s');
  });

  it('says "Worked for" only for a reply that finished', () => {
    expect(endNote('end', 14_400)).toBe('Worked for 14s');
    expect(endNote('cancelled', 6_000)).toBe('Stopped after 6s');
    expect(endNote('max_tokens', 65_000)).toBe('Reached the length limit after 1m 5s');
    expect(endNote('refusal', 3_000)).toBe('Declined by the model after 3s');
    for (const reason of ['cancelled', 'max_tokens', 'refusal'] as const) {
      expect(endNote(reason, 1000)).not.toContain('Worked');
    }
  });

  it('keeps the plain words for a reply whose time is not known', () => {
    expect(endNote('end', undefined)).toBeUndefined();
    expect(endNote('cancelled', undefined)).toBe('Stopped.');
    expect(endNote('max_tokens', undefined)).toBe('The reply reached the length limit.');
    expect(endNote('refusal', undefined)).toBe('The model declined this request.');
  });

  it('says nothing for the part of a reply written before a failure', () => {
    expect(endNote(undefined, 5_000)).toBeUndefined();
  });
});

describe('thoughtNote', () => {
  it('says how long the model thought', () => {
    expect(thoughtNote(9_400)).toBe('Thought for 9s');
    expect(thoughtNote(300)).toBe('Thought for less than 1s');
  });
});

describe('headline', () => {
  it('is nothing while there is nothing worth showing', () => {
    expect(headline('')).toBeUndefined();
    expect(headline('  \n ')).toBeUndefined();
    expect(headline('Hm')).toBeUndefined();
    expect(headline('The loop in')).toBeUndefined();
    expect(headline('The loop in parser ')).toBe('The loop in parser');
  });

  it('is a short sentence whole, without its full stop', () => {
    expect(headline('Reading the parser.')).toBe('Reading the parser');
  });

  it('is the start of a long sentence, cut at a word', () => {
    expect(
      headline(
        'The interval runs from 9:40 to 13:05, which works out to 3 hours and 25 minutes.\n\n',
      ),
    ).toBe('The interval runs from 9:40 to 13:05, which…');
  });

  it('follows the latest sentence, once that has got going', () => {
    const first = 'Reading the parser first.';
    expect(headline(`${first} Now`)).toBe('Reading the parser first');
    expect(headline(`${first} Now checking the tokenizer.`)).toBe('Now checking the tokenizer');
  });

  it('never exceeds its length, also for one long word', () => {
    expect(headline(`${'x'.repeat(200)} `)?.length).toBeLessThanOrEqual(49);
  });

  it('changes word by word, never letter by letter', () => {
    const text = 'Reading the parser file now.';
    const seen = new Set<string | undefined>();
    for (let length = 1; length <= text.length; length += 1) {
      seen.add(headline(text.slice(0, length)));
    }
    expect([...seen]).toEqual([
      undefined,
      'Reading the parser',
      'Reading the parser file',
      'Reading the parser file now',
    ]);
  });

  it('treats line breaks like spaces', () => {
    expect(headline('Reading\nthe   parser.')).toBe('Reading the parser');
  });
});

describe('failureNote', () => {
  it('says how long a failed request took, when that is known', () => {
    expect(failureNote(2_500)).toBe('Failed after 2s');
    expect(failureNote(400)).toBe('Failed after less than 1s');
    expect(failureNote(undefined)).toBeUndefined();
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
