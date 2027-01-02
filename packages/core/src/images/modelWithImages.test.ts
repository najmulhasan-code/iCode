import { describe, expect, it } from 'vitest';
import { ConversationImages } from './images.js';
import { modelWithImages } from './modelWithImages.js';
import { piecesOf } from './pieces.js';
import { type ChatMessage, type Model, ModelError, type ModelEvent } from '../providers/model.js';
import { picture, pictureRef } from '../testing/pictures.js';

const REFUSED = new ModelError('invalid_request', 'refused', 400);

describe('a model that is given images', () => {
  /**
   * A conversation with a model that refuses what `refuses` says of the names of
   * the pictures it is shown. Notes what it was shown and the words it read.
   */
  function talk(refuses: (shown: readonly string[]) => Error | undefined) {
    const images = new ConversationImages();
    const memory = new Map<string, string>();
    const messages: ChatMessage[] = [];
    const asked: { shown: string[]; words: string }[] = [];
    let told = 0;
    const model: Model = {
      // eslint-disable-next-line @typescript-eslint/require-await -- a model answers step by step.
      async *stream(request): AsyncIterable<ModelEvent> {
        const pieces = request.messages.flatMap(({ parts }) => piecesOf(parts, request.imageData));
        const shown = pieces.flatMap((piece) =>
          'image' in piece
            ? [Buffer.from(piece.image.data, 'base64').subarray(24).toString().replace(/\.+$/, '')]
            : [],
        );
        const words = pieces.map((piece) => ('text' in piece ? piece.text : '')).join('');
        asked.push({ shown, words });
        const failure = refuses(shown);
        if (failure !== undefined) {
          throw failure;
        }
        yield { type: 'text', text: 'I see.' };
        yield { type: 'end', reason: 'end' };
      },
    };
    return {
      asked,
      images,
      memory,
      messages,
      told: () => told,
      say: async (text: string, pictures: readonly string[], who = 'a'): Promise<void> => {
        const added = pictures.map((name) => {
          images.add(picture(name));
          return pictureRef(name);
        });
        messages.push({
          role: 'user',
          parts: [{ kind: 'text', text, ...(added.length === 0 ? {} : { images: added }) }],
        });
        const given = modelWithImages(model, images, {
          who,
          memory,
          onRefused: () => {
            told += 1;
          },
        });
        const reply = given.stream({ messages, signal: new AbortController().signal });
        for (const events = reply[Symbol.asyncIterator](); !(await events.next()).done;);
      },
    };
  }

  it('gets them in the order they were added, before the words of their message', async () => {
    const { say, asked, told } = talk(() => undefined);
    await say('Which is older?', ['first', 'second']);

    expect(asked).toEqual([{ shown: ['first', 'second'], words: 'Which is older?' }]);
    expect(told()).toBe(0);
  });

  it('is asked once more without them when they are refused, and not sent them again', async () => {
    const { say, asked, told } = talk((shown) => (shown.length > 0 ? REFUSED : undefined));
    await say('Look', ['one']);
    expect(asked.map(({ shown }) => shown)).toEqual([['one'], []]);
    expect(asked[1]?.words).toMatch(/An image of 800 by 600 pixels cannot be shown.*\n\nLook$/s);

    await say('And now?', []);
    expect(asked.map(({ shown }) => shown)).toEqual([['one'], [], []]);
    expect(told()).toBe(1);
  });

  it('is refused only the images it has not taken before, and another model gets all', async () => {
    const { say, asked } = talk((shown) => (shown.includes('odd') ? REFUSED : undefined));
    await say('Look', ['good']);
    await say('And this', ['odd']);
    await say('And this', ['fine']);
    expect(asked.map(({ shown }) => shown)).toEqual([
      ['good'],
      ['good', 'odd'],
      ['good'],
      ['good', 'fine'],
    ]);

    await say('You too', [], 'b');
    expect(asked[4]?.shown).toEqual(['good', 'odd', 'fine']);
  });

  it('tells the first failure when the images were not the reason, and keeps sending them', async () => {
    let bad = true;
    const { say, asked, told } = talk(() => (bad ? REFUSED : undefined));
    await expect(say('Look', ['one'])).rejects.toBe(REFUSED);
    bad = false;
    await say('Again', []);

    expect(asked.map(({ shown }) => shown)).toEqual([['one'], [], ['one']]);
    expect(told()).toBe(0);
  });

  it.each([
    ['a busy server', 'overloaded', false],
    ['a conversation that is too long', 'context_overflow', true],
  ] as const)('tells of %s when that is what stays without them', async (_, kind, remembered) => {
    const second = new ModelError(kind, 'second');
    const { say, memory } = talk((shown) => (shown.length > 0 ? REFUSED : second));
    await expect(say('Look', ['one'])).rejects.toBe(second);

    // It was read when it is too long: the images were the reason before.
    expect(memory.size > 0).toBe(remembered);
  });

  it.each<[string, string, string[][]]>([
    ['only the last is odd', 'odd', [['old', 'odd'], ['old']]],
    ['an old one is', 'old', [['old', 'odd'], ['old'], []]],
  ])('blames the images of the last message first: %s', async (_, bad, shown) => {
    const { say, asked, messages, images } = talk((seen) =>
      seen.includes(bad) ? REFUSED : undefined,
    );
    // As a chat that was opened again, in which nobody knows what was taken before.
    images.add(picture('old'));
    messages.push({
      role: 'user',
      parts: [{ kind: 'text', text: 'Look', images: [pictureRef('old')] }],
    });
    await say('And this', ['odd']);

    expect(asked.map((one) => one.shown)).toEqual(shown);
  });

  it.each([
    [
      'a server of its own that says it has no eyes',
      'overloaded',
      'image input is not supported',
      2,
      500,
    ],
    ['a server that is busy', 'overloaded', 'try again later', 1, 500],
    ['a busy server that speaks of images', 'overloaded', 'the vision model is busy', 1, 503],
    ['a wrong key', 'authentication', 'no images for this key', 1, 401],
  ] as const)('is asked again or not after %s', async (_, kind, said, times, status) => {
    const { say, asked } = talk((shown) =>
      shown.length > 0 ? new ModelError(kind, said, status, said) : undefined,
    );
    await say('Look', ['one']).catch(() => undefined);

    expect(asked).toHaveLength(times);
  });

  it('asks for a shorter conversation when all images together are too large', async () => {
    const { say } = talk(() => new ModelError('invalid_request', 'too large', 413));

    await expect(say('Look', ['one'])).rejects.toMatchObject({ kind: 'context_overflow' });
  });
});
