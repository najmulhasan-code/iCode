import { type ImageRef, MAX_IMAGES, MAX_MESSAGE_IMAGE_BYTES } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { joinDraft, whyNotSent } from './shownWaiting';

const images = (count: number, size = 1): readonly ImageRef[] =>
  Array.from({ length: count }, () => ({
    id: 'a'.repeat(64),
    type: 'image/png',
    width: 1,
    height: 1,
    size,
  }));

describe('why a message with images is not sent', () => {
  it('is that they are too many or too large together', () => {
    expect(whyNotSent({ text: '', images: images(MAX_IMAGES) }, [])).toBeUndefined();
    expect(whyNotSent({ text: '', images: images(MAX_IMAGES + 1) }, [])).toContain('at most 10');
    const large = images(2, MAX_MESSAGE_IMAGE_BYTES / 2 + 1);
    expect(whyNotSent({ text: '', images: large }, [])).toContain('too large together');
  });

  it('is that those that wait leave no room, since all that waits can become one message', () => {
    const waiting = [{ text: 'one', images: images(6) }];
    expect(whyNotSent({ text: '', images: images(4) }, waiting)).toBeUndefined();
    expect(whyNotSent({ text: '', images: images(5) }, waiting)).toContain('when they are read');
  });
});

it('joins what comes back with the draft, and adds no line where either has no words', () => {
  const [back, draft] = [images(1, 1), images(1, 2)];
  expect(joinDraft({ text: '', images: back }, { text: 'more', images: draft })).toEqual({
    text: 'more',
    images: [...back, ...draft],
  });
  expect(joinDraft({ text: 'one' }, { text: 'two' })).toEqual({ text: 'one\ntwo' });
});
