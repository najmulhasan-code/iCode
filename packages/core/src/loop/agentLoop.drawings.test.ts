import type { Drawing, DrawingProblem } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { type LoopEvent, type Tool, type TurnOptions, runTurn } from './agentLoop.js';
import { ModelError, messageText, textMessage } from '../providers/model.js';
import { type ScriptedReply, createScriptedModel } from '../testing/scriptedModel.js';

const QUESTION = textMessage('user', 'Show me the flow.');
const block = (text: string, word = 'mermaid') => `\`\`\`${word}\n${text}\n\`\`\``;
const said = (text: string, more: Partial<ScriptedReply> = {}): ScriptedReply => ({
  steps: [{ text }],
  ...more,
});
const READ: Tool = {
  definition: { name: 'read_file', description: 'Reads.', inputSchema: { type: 'object' } },
  changes: false,
  run: () => Promise.resolve({ content: 'x' }),
};

/**
 * Runs a turn whose client cannot draw a text that holds "bad".
 *
 * @param onCheck Called before each answer about drawings.
 */
async function turn(
  replies: readonly ScriptedReply[],
  more: Partial<TurnOptions> = {},
  onCheck: () => void = () => undefined,
) {
  const model = createScriptedModel(replies);
  const events: LoopEvent[] = [];
  const asked: (readonly Drawing[])[] = [];
  const outcome = await runTurn({
    model,
    tools: [READ],
    messages: [QUESTION],
    signal: new AbortController().signal,
    onEvent: (event) => {
      events.push(event);
    },
    drawings: {
      kinds: ['mermaid', 'picture'],
      check: (drawings) => {
        asked.push(drawings);
        onCheck();
        return Promise.resolve(
          drawings.flatMap(({ text }, drawing): DrawingProblem[] =>
            text.includes('bad') ? [{ drawing, problem: 'no such arrow', line: 1 }] : [],
          ),
        );
      },
    },
    ...more,
  });
  return {
    model,
    asked,
    outcome,
    said: outcome.messages.map((message) => messageText(message)),
    /** The text that was told, as the person sees it come. */
    told: events
      .map((event) =>
        event.type === 'model' && event.event.type === 'text' ? event.event.text : '',
      )
      .join(''),
    redrawn: events.flatMap((event) =>
      event.type === 'redrawn'
        ? [{ was: event.was.text, now: event.now.text, from: event.from, to: event.to }]
        : [],
    ),
  };
}

const FAILED = said(`The flow:\n\n${block('bad')}\n\nThat is all.`);

describe('the drawings of a turn', () => {
  it('are checked once the model has finished, also those before a tool ran', async () => {
    const { asked, model, outcome } = await turn([
      { steps: [{ text: block('one') }, { tool: 'read_file' }] },
      said(`${block('const a = 1', 'ts')}\n${block('<svg/>', 'picture')}`),
    ]);

    expect(asked).toEqual([
      [
        { kind: 'mermaid', text: 'one' },
        { kind: 'picture', text: '<svg/>' },
      ],
    ]);
    expect(model.asked).toHaveLength(2);
    expect(outcome).not.toHaveProperty('note');
  });

  it.each<[string, ScriptedReply]>([
    ['has none', said('In words.')],
    ['was cut off', { ...FAILED, end: 'max_tokens' }],
    ['was declined', { ...FAILED, end: 'refusal' }],
  ])('are not asked about when the reply %s', async (_, reply) => {
    const { asked } = await turn([reply]);

    expect(asked).toEqual([]);
  });

  it('end the turn as it is when the client cannot say what came out', async () => {
    const { outcome, model } = await turn([FAILED], {
      drawings: { kinds: ['mermaid'], check: () => Promise.reject(new Error('gone')) },
    });

    expect(outcome.end).toEqual({ kind: 'reply', reason: 'end' });
    expect(model.asked).toHaveLength(1);
  });
});

describe('a drawing that failed', () => {
  it('is corrected by the model in the same turn, and told in place of the failed one', async () => {
    const { model, outcome, redrawn, said: kept, told } = await turn([FAILED, said(block('good'))]);

    expect(outcome.end).toEqual({ kind: 'reply', reason: 'end' });
    expect(redrawn).toEqual([{ was: 'bad', now: 'good', from: 0, to: 0 }]);
    // The person is shown no word of the exchange.
    expect(told).toBe('The flow:\n\n```mermaid\nbad\n```\n\nThat is all.');
    // The model keeps it as it was, so what it was sent before stays the same.
    expect(model.asked[1]?.messages.slice(0, -1)).toEqual([QUESTION, outcome.messages[0]]);
    expect(outcome.messages.map(({ role }) => role)).toEqual(['assistant', 'user', 'assistant']);
    expect(outcome.messages[1]?.parts).toMatchObject([{ kind: 'text', note: true }]);
    expect(kept[1]).toContain('no such arrow');
    expect(outcome).not.toHaveProperty('note');
  });

  it('without a closing fence is asked for with the words it took in, which the person then sees', async () => {
    const open = said('The flow:\n\n```mermaid\nbad\n\nThat is all.');
    const {
      redrawn,
      said: kept,
      told,
    } = await turn([open, said(`${block('good')}\n\nThat is all.`)]);

    expect(kept[1]).toContain('begins with "bad", without a closing fence');
    expect(kept[1]).toContain('write them again after it');
    expect(redrawn).toEqual([{ was: 'bad\n\nThat is all.', now: 'good', from: 0, to: 0 }]);
    expect(told.endsWith('\n\nThat is all.\n\nThat is all.')).toBe(true);
    expect((await turn([FAILED, said(block('good'))])).said[1]).not.toContain('closing fence');
  });

  it('is told apart from those that were drawn, each new one taking the place of its own', async () => {
    const { redrawn, told } = await turn([
      said([block('bad 1'), block('x = 1', 'ts'), block('fine'), block('bad 2')].join('\n')),
      said(`${block('y = 2', 'ts')}\n${block('new 1')}\nAnd:\n${block('<svg/>', 'picture')}`),
    ]);

    expect(redrawn).toEqual([
      { was: 'bad 1', now: 'new 1', from: 0, to: 1 },
      { was: 'bad 2', now: '<svg/>', from: 3, to: 2 },
    ]);
    expect(told.endsWith('\n\n```ts\ny = 2\n```\n\nAnd:')).toBe(true);
  });

  it('is asked for again a bounded number of times, and told with the next message then', async () => {
    const { model, outcome, redrawn } = await turn([
      FAILED,
      said(block('bad again')),
      said(block('bad still')),
    ]);

    expect(model.asked).toHaveLength(3);
    expect(redrawn).toEqual([
      { was: 'bad', now: 'bad again', from: 0, to: 0 },
      { was: 'bad again', now: 'bad still', from: 1, to: 0 },
    ]);
    expect(outcome.end).toEqual({ kind: 'reply', reason: 'end' });
    expect(outcome.note).toContain('bad still');
    expect(outcome.note).not.toContain('bad again');
  });

  it('may be answered in words, which are told, and is then left', async () => {
    const { model, outcome, told } = await turn([FAILED, said('It has no arrows.')]);

    expect(model.asked).toHaveLength(2);
    expect(told.endsWith('That is all.\n\nIt has no arrows.')).toBe(true);
    expect(outcome).not.toHaveProperty('note');
  });

  it('may be corrected after a tool the model needs for it', async () => {
    const { outcome, redrawn } = await turn([
      FAILED,
      { steps: [{ tool: 'read_file' }] },
      said(block('good')),
    ]);

    expect(redrawn).toEqual([{ was: 'bad', now: 'good', from: 0, to: 0 }]);
    expect(outcome.messages).toHaveLength(5);
  });

  it.each<[string, Partial<TurnOptions>]>([
    [
      'the person wrote something meanwhile',
      { sent: { waiting: true, read: () => [], given: () => undefined } },
    ],
    ['it was the last step of the turn', { bounds: { maxSteps: 1 } }],
    ['there is no room for it', { contextTokens: 9_000, size: 0 }],
  ])('is not corrected at once when %s, and told with the next message', async (_, more) => {
    const { model, outcome } = await turn(
      [{ ...FAILED, usage: { inputTokens: 900, outputTokens: 50 } }],
      more,
    );

    expect(model.asked).toHaveLength(1);
    expect(outcome.end).toEqual({ kind: 'reply', reason: 'end' });
    expect(outcome.note).toContain('no such arrow');
  });

  it.each<[string, ScriptedReply]>([
    ['fails', { steps: [{ text: block('go') }], fail: new ModelError('overloaded', 'busy') }],
    ['is too long', { steps: [], fail: new ModelError('context_overflow', 'long') }],
    ['is cut off', said('```mermaid\ngo', { end: 'max_tokens' })],
    ['is declined', said('No.', { end: 'refusal' })],
    ['says nothing', { steps: [] }],
  ])('leaves the reply as it was when its correction %s', async (_, correction) => {
    const { outcome, redrawn, told } = await turn([FAILED, correction], {
      shorten: () => Promise.reject(new Error('never asked for')),
    });

    expect(outcome.end).toEqual({ kind: 'reply', reason: 'end' });
    expect(outcome.messages).toHaveLength(1);
    expect(redrawn).toEqual([]);
    expect(told).toBe('The flow:\n\n```mermaid\nbad\n```\n\nThat is all.');
    expect(outcome.note).toContain('no such arrow');
  });

  it('leaves the reply as it was when the person stops while it is corrected', async () => {
    const stop = new AbortController();
    const model = createScriptedModel([FAILED, said(block('good'))]);
    const outcome = await runTurn({
      model: {
        async *stream(request) {
          for await (const event of model.stream(request)) {
            if (model.asked.length === 2) {
              stop.abort();
            }
            yield event;
          }
        },
      },
      tools: [],
      messages: [QUESTION],
      signal: stop.signal,
      drawings: {
        kinds: ['mermaid'],
        check: () => Promise.resolve([{ drawing: 0, problem: 'no such arrow' }]),
      },
    });

    expect(outcome.end).toEqual({ kind: 'stopped' });
    expect(outcome.messages).toHaveLength(1);
    expect(outcome.note).toContain('no such arrow');
  });

  it('is not waited for once the person stops', async () => {
    const stop = new AbortController();
    const { outcome } = await turn([FAILED], {
      signal: stop.signal,
      drawings: {
        kinds: ['mermaid'],
        check: () => {
          stop.abort();
          return new Promise(() => undefined);
        },
      },
    });

    expect(outcome.messages).toHaveLength(1);
    expect(outcome).not.toHaveProperty('note');
  });
});
