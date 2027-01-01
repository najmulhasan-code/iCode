import { describe, expect, it } from 'vitest';
import { personsWords } from '../context/conversation.js';
import { keptIn, takenBackNote } from './keptMessages.js';
import {
  type ChatMessage,
  type MessagePart,
  messageText,
  textMessage,
} from '../providers/model.js';
import { leadFor } from '../context/shortening.js';
import { NOT_KNOWN_RESULT } from '../tools/tools.js';

let made = 0;
/** A request to keep a message for later, or to take it out again, and its answer. */
function keeps(message: number, more: object = {}, result: object = {}): ChatMessage[] {
  made += 1;
  const key = `k${String(made)}`;
  const input = { message, ...more };
  return [
    {
      role: 'assistant',
      parts: [
        {
          kind: 'tool-request',
          request: {
            key,
            name: 'do_next',
            rawInput: JSON.stringify(input),
            state: 'valid',
            input,
          },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          kind: 'tool-result',
          result: { requestKey: key, content: 'Told.', failed: false, ...result },
        },
      ],
    },
  ];
}

const sent = (number: number, text: string, more: object = {}): MessagePart => ({
  kind: 'text',
  text,
  sent: number,
  ...more,
});
const result = (key: string, more: object = {}): MessagePart => ({
  kind: 'tool-result',
  result: { requestKey: key, content: 'x', failed: false, ...more },
});
const said = (messages: readonly ChatMessage[], kept?: ReadonlySet<number>) =>
  personsWords(messages, kept).map(({ message }) => message.text);

describe('a message kept as a job of its own', () => {
  const push = sent(1, 'after this, git push');
  const begun: ChatMessage[] = [
    textMessage('user', 'Add a discount.'),
    { role: 'user', parts: [result('a'), push, sent(2, 'not for students')] },
  ];
  const note: MessagePart = { kind: 'text', text: `${takenBackNote(1)}\n\n`, note: true };

  it('asks for nothing from then on, whatever becomes of it, until it is a message again', () => {
    const others = ['Add a discount.', 'not for students'];
    expect(said(begun)).toEqual(['Add a discount.', 'after this, git push', 'not for students']);
    // Kept in this very step, which the conversation does not hold yet.
    expect(said(begun, new Set([1]))).toEqual(others);

    const kept = [...begun, ...keeps(1)];
    const back: ChatMessage[] = [...kept, { role: 'user', parts: [result('b'), note] }];
    expect(said(kept)).toEqual(others);
    expect(said([...kept, ...keeps(1, { drop: true })])).toEqual(others);
    expect(said(back)).toEqual(others);
    expect(said([...kept, textMessage('user', 'after this, git push')])).toEqual([
      ...others,
      'after this, git push',
    ]);
    // The same number in another part of the chat is another message.
    expect(
      said([...kept, { role: 'user', parts: [result('c'), sent(1, 'round it down')] }]),
    ).toEqual([...others, 'round it down']);
  });

  it('is read again where it was written, unless the person took it back or it began', () => {
    const again = (messages: readonly ChatMessage[], taken: readonly number[] = []) =>
      personsWords(messages, new Set([1]), { taken: new Set(taken) }).map(
        ({ message }) => message.text,
      );
    const all = ['Add a discount.', 'after this, git push', 'not for students'];
    const others = ['Add a discount.', 'not for students'];
    const kept = [...begun, ...keeps(1)];
    expect(again(begun)).toEqual(all);
    expect(again(kept)).toEqual(all);
    expect(again([...kept, ...keeps(1, { drop: true })])).toEqual(all);
    expect(again(kept, [1])).toEqual(others);
    expect(again([...kept, { role: 'user', parts: [result('b'), note] }])).toEqual(others);
    const start = 'after this, git push';
    expect(again([...kept, textMessage('user', start)])).toEqual([...others, start]);
  });

  it('is one that was really kept, or may have been', () => {
    const failed = (content: string) =>
      keptIn([...begun, ...keeps(1, {}, { failed: true, content })]);
    expect(failed('There is no message 1 that was sent during this task.').size).toBe(0);
    expect(failed('Not run: the person stopped the turn first.').size).toBe(0);
    expect(failed(NOT_KNOWN_RESULT).get(push)).toBe('next');
  });

  it('says what became of it', () => {
    const state = (...after: ChatMessage[]) => keptIn([...begun, ...keeps(1), ...after]).get(push);
    expect(keptIn(begun).get(push)).toBeUndefined();
    expect(state()).toBe('next');
    expect(state(...keeps(1, { drop: true }))).toBe('dropped');
    expect(state({ role: 'user', parts: [result('b'), note] })).toBe('taken');
    expect(state(textMessage('user', 'Another thing.'))).toBe('next');
    expect(state(textMessage('user', 'after this, git push'))).toBe('started');
    // Words of a person that look like the note are theirs.
    expect(state(textMessage('user', takenBackNote(1)))).toBe('next');
    // Told with their next message, before their words.
    const { text } = note;
    const next = [
      { kind: 'text' as const, text },
      { kind: 'text' as const, text: 'Go on.' },
    ];
    expect(state({ role: 'user', parts: next })).toBe('taken');
  });

  it('is not told again as a wish when the conversation is made shorter', () => {
    const record = leadFor([...begun, ...keeps(1), ...keeps(1, { drop: true })], 'Note.', 90_000);
    expect(record.join('')).not.toContain('git push');
    expect(record.join('')).toContain('not for students');
    expect(record.join('')).toContain('is not wanted any more');
  });
});

describe('a message sent before the person answered a question', () => {
  const step: ChatMessage = {
    role: 'user',
    parts: [
      result('a', { said: 'use the test server', failed: true }),
      result('b', { said: 'no, do not push', failed: true }),
      sent(1, 'yes, go ahead', { before: 'b' }),
      sent(2, 'and round it down'),
    ],
  };

  it('stands before that answer, also when the conversation is made shorter', () => {
    expect(personsWords([step]).map(({ message }) => message)).toEqual([
      { text: 'use the test server', answer: true },
      { text: 'yes, go ahead', meanwhile: true },
      { text: 'no, do not push', answer: true },
      { text: 'and round it down', meanwhile: true },
    ]);
    const record = leadFor([step], 'Note.', 90_000).join('');
    expect(record.indexOf('yes, go ahead')).toBeLessThan(record.indexOf('no, do not push'));
    // The model reads the results first, so it is told.
    expect(messageText(step)).toBe(
      'Message 1 from the person, sent while you worked, before their last answer above:\nyes, go ahead\n\nMessage 2 from the person, sent while you worked:\nand round it down\n\n',
    );
  });

  it('is no yes by itself, since they saw no question', () => {
    expect(said([{ role: 'user', parts: [result('a'), sent(1, 'Go ahead!')] }])).toEqual([]);
  });
});
