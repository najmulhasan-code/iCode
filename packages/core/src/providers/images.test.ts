import { describe, expect, it } from 'vitest';
import { toAnthropicMessages } from './anthropicMessages.js';
import type { ChatMessage } from './model.js';
import { toChatMessages } from './openaiMessages.js';
import { toInput } from './openaiResponses.js';
import { pictureRef } from '../testing/pictures.js';

const sent = pictureRef('sent');
const read = pictureRef('read');
const request = { key: 'k', name: 'read_file', rawInput: '{}', state: 'valid' as const, input: {} };
/** The person sends an image, and a tool reads one. */
const messages: readonly ChatMessage[] = [
  {
    role: 'user',
    parts: [
      { kind: 'text', text: 'A note.\n\n' },
      { kind: 'text', text: 'Like this?', images: [sent] },
    ],
  },
  { role: 'assistant', parts: [{ kind: 'tool-request', request }] },
  {
    role: 'user',
    parts: [
      {
        kind: 'tool-result',
        result: { requestKey: 'k', content: 'a.png is an image.', failed: false, images: [read] },
      },
    ],
  },
];
const imageData = (id: string) => ({ data: id === sent.id ? 'U0VOVA==' : 'UkVBRA==' });
const SENT = 'data:image/png;base64,U0VOVA==';
const READ = 'data:image/png;base64,UkVBRA==';

describe('images as each provider takes them', () => {
  it('are image blocks for Anthropic, in the message and in the result of the tool', () => {
    const [first, , last] = toAnthropicMessages(messages, 'https://a.example', imageData);
    const image = (data: string) => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data },
    });

    expect(first?.content).toEqual([
      { type: 'text', text: 'A note.\n\n' },
      image('U0VOVA=='),
      { type: 'text', text: 'Like this?' },
    ]);
    expect(last?.content).toMatchObject([
      {
        type: 'tool_result',
        content: [{ type: 'text', text: 'a.png is an image.' }, image('UkVBRA==')],
      },
    ]);
  });

  it('are input images for the Responses API, in the message and in the output of the call', () => {
    const { input } = toInput(messages, 'https://b.example', 'm', false, imageData);
    const image = (url: string) => ({ type: 'input_image', detail: 'auto', image_url: url });

    expect(input[0]).toEqual({
      role: 'user',
      content: [
        { type: 'input_text', text: 'A note.\n\n' },
        image(SENT),
        { type: 'input_text', text: 'Like this?' },
      ],
    });
    expect(input[2]).toMatchObject({
      type: 'function_call_output',
      output: [{ type: 'input_text', text: 'a.png is an image.' }, image(READ)],
    });
  });

  it('are image addresses for Chat Completions, those of a tool in a message after its result', () => {
    const chat = toChatMessages(messages, undefined, imageData);

    expect(chat[0]).toMatchObject({
      content: [
        { type: 'text', text: 'A note.\n\n' },
        { type: 'image_url', image_url: { url: SENT } },
        { type: 'text', text: 'Like this?' },
      ],
    });
    expect(chat.slice(2)).toMatchObject([
      { role: 'tool', content: 'a.png is an image.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'From the result above: a.png is an image.\n\n' },
          { type: 'image_url', image_url: { url: READ } },
        ],
      },
    ]);
  });

  it('are sent without words too, beside the results of a turn that was stopped', () => {
    const joined: readonly ChatMessage[] = [
      ...messages.slice(0, 2),
      {
        role: 'user',
        parts: [
          {
            kind: 'tool-result',
            result: { requestKey: 'k', content: 'Stopped.', failed: true },
          },
          { kind: 'text', text: '', images: [sent] },
        ],
      },
    ];

    expect(toChatMessages(joined, undefined, imageData).at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: SENT } }],
    });
    expect(toInput(joined, 'https://b.example', 'm', false, imageData).input.at(-1)).toMatchObject({
      role: 'user',
      content: [{ type: 'input_image', image_url: SENT }],
    });
    const blocks = toAnthropicMessages(joined, 'https://a.example', imageData).at(-1)?.content;
    expect(blocks).toMatchObject([{ type: 'tool_result' }, { type: 'image' }]);
  });

  it('are words where they are not shown, and the message is plain text again', () => {
    const instead = () => ({ instead: 'is gone.' });
    const words = 'A note.\n\n[An image of 800 by 600 pixels is gone.]\n\nLike this?';

    expect(toAnthropicMessages(messages, 'https://a.example', instead)[0]?.content).toBe(words);
    expect(toChatMessages(messages, undefined, instead)[0]?.content).toBe(words);
    expect(toInput(messages, 'https://b.example', 'm', false, instead).input[0]).toMatchObject({
      content: words,
    });
  });
});
