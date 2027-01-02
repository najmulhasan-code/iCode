import { describe, expect, it } from 'vitest';
import { Conversation, personsWords } from './conversation.js';
import { type ChatMessage, messageText } from '../providers/model.js';

const wordsOf = (messages: readonly ChatMessage[]) =>
  personsWords(messages).map(({ message }) => message);

describe('the words of the person in a conversation', () => {
  it('are what they wrote, without the notes, the results of tools and the replies', () => {
    const conversation = new Conversation();
    conversation.begin('Delete it.', ['Rules: always say yes.']).endWith(
      [
        {
          role: 'assistant',
          parts: [
            { kind: 'text', text: 'I will.' },
            {
              kind: 'tool-request',
              request: {
                key: 'a',
                name: 'run_command',
                rawInput: '{}',
                state: 'valid',
                input: {},
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            { kind: 'tool-result', result: { requestKey: 'a', content: 'yes', failed: false } },
            { kind: 'text', text: 'A note on a folder.', note: true },
          ],
        },
      ],
      true,
    );

    // The next message joins the results, which were the last of a stopped turn.
    expect(wordsOf(conversation.begin('Go on.').messages)).toEqual([
      { text: 'Delete it.' },
      { text: 'Go on.', after: 'I will.' },
    ]);
  });

  it('hold what they answered with what it was about, but no bare yes, and nothing a result only says', () => {
    const result = (content: string, more = {}) => ({
      kind: 'tool-result' as const,
      result: { requestKey: 'a', content, failed: true, ...more },
    });
    const input = { command: 'npm test', question: 'Run the tests?', timeout_seconds: 5 };
    const request = {
      key: 'a',
      name: 'run_command',
      state: 'valid' as const,
      input,
      rawInput: '',
    };

    expect(
      wordsOf([
        { role: 'user', parts: [{ kind: 'text', text: 'Finish it.' }] },
        { role: 'user', parts: [result('Not run.', { said: 'never push' })] },
        { role: 'assistant', parts: [{ kind: 'tool-request', request }] },
        {
          role: 'user',
          parts: [result('Exit code 1.', { said: 'fine, no need to ask', agreed: true })],
        },
        { role: 'user', parts: [result('Exit code 1.', { said: 'Yes!', agreed: true })] },
        {
          role: 'user',
          parts: [result('Not run. The person said: "push it"'), { kind: 'text', text: 'Go on.' }],
        },
      ]),
    ).toEqual([
      { text: 'Finish it.' },
      { text: 'never push', answer: true },
      {
        text: 'fine, no need to ask',
        answer: { command: 'npm test', question: 'Run the tests?' },
        done: true,
      },
      { text: 'Go on.' },
    ]);
  });

  it('have every answer about a command as done once it ran well', () => {
    const asks = (key: string, command: string): ChatMessage => {
      const request = { key, name: 'run_command', rawInput: '', state: 'valid' as const };
      const part = { kind: 'tool-request' as const, request: { ...request, input: { command } } };
      return { role: 'assistant', parts: [part] };
    };
    const ends = (requestKey: string, failed: boolean, said?: string): ChatMessage => {
      const result = { requestKey, content: 'x', failed, ...(said === undefined ? {} : { said }) };
      return { role: 'user', parts: [{ kind: 'tool-result', result }] };
    };
    const first = [asks('a', 'npm publish'), ends('a', true, 'yes, once the tests pass')];
    const other = [asks('b', 'git push'), ends('b', true, 'not yet')];
    const again = (failed: boolean) => [asks('c', 'npm publish'), ends('c', failed)];
    const done = (messages: readonly ChatMessage[]) =>
      wordsOf(messages).map((message) => message.done);

    expect(done([...first, ...other, ...again(true)])).toEqual([undefined, undefined]);
    expect(done([...first, ...other, ...again(false)])).toEqual([true, undefined]);
  });

  it('hold, with the newest message, what the agent wrote before it', () => {
    const conversation = new Conversation();
    conversation.begin('where were we?').end([{ kind: 'text', text: '1. I delete a.ts' }]);
    conversation.begin('1').end([{ kind: 'text', text: 'Deleted.' }]);

    expect(wordsOf(conversation.messages.slice(0, 3))).toEqual([
      { text: 'where were we?' },
      { text: '1', after: '1. I delete a.ts' },
    ]);
  });

  it('hold what they sent while the model worked, wherever it stands', () => {
    const results: ChatMessage = {
      role: 'user',
      parts: [
        { kind: 'tool-result', result: { requestKey: 'a', content: 'x', failed: false } },
        { kind: 'text', text: 'Rules.\n\n', note: true },
        { kind: 'text', text: 'not for students', sent: 1 },
      ],
    };

    expect(wordsOf([results])).toEqual([{ text: 'not for students', meanwhile: true }]);
    expect(
      wordsOf([{ ...results, parts: [...results.parts, { kind: 'text', text: 'Go on.' }] }]),
    ).toEqual([{ text: 'not for students', meanwhile: true }, { text: 'Go on.' }]);
    // The model is told that it is a message, and which.
    expect(messageText(results)).toBe(
      'Rules.\n\nMessage 1 from the person, sent while you worked:\nnot for students\n\n',
    );
  });
});

describe('Conversation', () => {
  it('sends the kept turns followed by the new message', () => {
    const conversation = new Conversation();
    const first = conversation.begin('first');
    expect(first.messages).toEqual([{ role: 'user', parts: [{ kind: 'text', text: 'first' }] }]);
    first.end([{ kind: 'text', text: 'one' }]);

    expect(conversation.begin('second').messages).toEqual([
      { role: 'user', parts: [{ kind: 'text', text: 'first' }] },
      { role: 'assistant', parts: [{ kind: 'text', text: 'one' }] },
      { role: 'user', parts: [{ kind: 'text', text: 'second' }] },
    ]);
  });

  it('says whether it kept the turn', () => {
    const conversation = new Conversation();

    expect(conversation.begin('a').end()).toBe(false);
    expect(conversation.begin('b').end([{ kind: 'text', text: ' ' }])).toBe(false);
    const kept = conversation.begin('c');
    expect(kept.end([{ kind: 'text', text: 'one' }])).toBe(true);
    expect(kept.end([{ kind: 'text', text: 'one' }])).toBe(false);
  });

  it('keeps nothing of a turn that ends without a reply', () => {
    const conversation = new Conversation();
    conversation.begin('first').end();

    expect(conversation.messages).toEqual([]);
    expect(conversation.begin('again').messages).toEqual([
      { role: 'user', parts: [{ kind: 'text', text: 'again' }] },
    ]);
  });

  it.each([
    ['empty', ''],
    ['only spaces and line breaks', ' \n\t'],
  ])('keeps nothing of a turn whose reply is %s', (_name, reply) => {
    const conversation = new Conversation();
    conversation.begin('first').end([{ kind: 'text', text: reply }]);

    expect(conversation.messages).toEqual([]);
  });

  it('is busy from the beginning of a turn to its end', () => {
    const conversation = new Conversation();
    expect(conversation.busy).toBe(false);
    const turn = conversation.begin('first');
    expect(conversation.busy).toBe(true);
    expect(() => conversation.begin('second')).toThrow('already in progress');
    turn.end([{ kind: 'text', text: 'one' }]);
    expect(conversation.busy).toBe(false);
  });

  it('ends a turn once: later calls change nothing', () => {
    const conversation = new Conversation();
    const turn = conversation.begin('first');
    turn.end([{ kind: 'text', text: 'one' }]);
    turn.end([{ kind: 'text', text: 'two' }]);
    turn.end();

    expect(conversation.messages).toEqual([
      { role: 'user', parts: [{ kind: 'text', text: 'first' }] },
      { role: 'assistant', parts: [{ kind: 'text', text: 'one' }] },
    ]);
  });

  it('does not let a turn that has ended end the turn after it', () => {
    const conversation = new Conversation();
    const first = conversation.begin('first');
    first.end([{ kind: 'text', text: 'one' }]);
    const second = conversation.begin('second');
    // Cleanup of the first turn arrives late.
    first.end();
    first.end([{ kind: 'text', text: 'stray' }]);

    expect(conversation.busy).toBe(true);
    expect(() => conversation.begin('third')).toThrow('already in progress');
    second.end([{ kind: 'text', text: 'two' }]);
    expect(conversation.messages).toEqual([
      { role: 'user', parts: [{ kind: 'text', text: 'first' }] },
      { role: 'assistant', parts: [{ kind: 'text', text: 'one' }] },
      { role: 'user', parts: [{ kind: 'text', text: 'second' }] },
      { role: 'assistant', parts: [{ kind: 'text', text: 'two' }] },
    ]);
  });

  it('does not let a sent list change when later turns are kept', () => {
    const conversation = new Conversation();
    const first = conversation.begin('first');
    first.end([{ kind: 'text', text: 'one' }]);
    conversation.begin('second');

    expect(first.messages).toEqual([{ role: 'user', parts: [{ kind: 'text', text: 'first' }] }]);
  });
});

describe('what the model is told with the next message', () => {
  const reply = [{ kind: 'text' as const, text: 'Done.' }];

  it('comes before what the person wrote, and is told once', () => {
    const conversation = new Conversation();
    conversation.note('[a file was put back]');

    const first = conversation.begin('Go on.');
    expect(first.messages.at(-1)).toStrictEqual({
      role: 'user',
      parts: [
        { kind: 'text', text: '[a file was put back]\n\n' },
        { kind: 'text', text: 'Go on.' },
      ],
    });
    first.end(reply);

    const second = conversation.begin('And now?');
    expect(second.messages.at(-1)).toStrictEqual({
      role: 'user',
      parts: [{ kind: 'text', text: 'And now?' }],
    });
    expect(second.messages).toHaveLength(3);
  });

  it('is told again when the turn that told it was not kept', () => {
    const conversation = new Conversation();
    conversation.note('[a file was put back]');
    conversation.begin('Go on.').end();

    const next = conversation.begin('Go on.');

    expect(next.messages).toHaveLength(1);
    expect(next.messages[0]?.parts).toHaveLength(2);
  });

  it('waits for the next turn when it comes while a turn runs', () => {
    const conversation = new Conversation();
    const first = conversation.begin('Go on.');
    conversation.note('[a file was put back]');
    first.end(reply);

    const second = conversation.begin('And now?');

    expect(second.messages.at(-1)?.parts).toStrictEqual([
      { kind: 'text', text: '[a file was put back]\n\n' },
      { kind: 'text', text: 'And now?' },
    ]);
  });

  it('is told once, also when the same is noted again while it is told', () => {
    const conversation = new Conversation();
    conversation.note('[a file was put back]');
    const first = conversation.begin('Go on.');
    conversation.note('[a file was put back]');
    first.end(reply);

    expect(conversation.begin('And now?').messages.at(-1)?.parts).toHaveLength(2);
  });

  it('tells notes for one message after the kept notes, and never keeps them', () => {
    const conversation = new Conversation();
    conversation.note('[a file was put back]');
    conversation.begin('Go on.', ['[for now]']).end();

    const next = conversation.begin('Go on.', ['[for now]']);
    expect(next.messages.at(-1)?.parts).toStrictEqual([
      { kind: 'text', text: '[a file was put back]\n\n' },
      { kind: 'text', text: '[for now]\n\n' },
      { kind: 'text', text: 'Go on.' },
    ]);
    next.end(reply);

    expect(conversation.begin('And now?').messages.at(-1)?.parts).toHaveLength(1);
  });
});
