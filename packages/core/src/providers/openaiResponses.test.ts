import type { ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { RefusedLevels } from './effort.js';
import {
  type ChatMessage,
  type Effort,
  type ModelEvent,
  ModelError,
  textMessage,
} from './model.js';
import { createOpenAIResponsesModel } from './openaiResponses.js';
import { type Behaviour, describeModelContract } from '../testing/modelContract.js';
import { standIn } from '../testing/standIn.js';
import { MAX_TOOL_INPUT_BYTES, type ToolDefinition, toolRequestsOf } from '../tools/tools.js';

type Body = Record<string, unknown>;

const READ: ToolDefinition = {
  name: 'read_file',
  description: 'Returns lines of a file.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};
const QUESTION = textMessage('user', 'Read a.ts');

function send(response: ServerResponse, events: readonly Body[], finish = true): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) {
    response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  if (finish) {
    response.end();
  }
}

const USAGE = {
  input_tokens: 12,
  output_tokens: 7,
  input_tokens_details: { cached_tokens: 5, cache_write_tokens: 0 },
};
const words = (delta: string, place = 0): Body => ({
  type: 'response.output_text.delta',
  output_index: place,
  delta,
});
const completed: Body = {
  type: 'response.completed',
  response: { model: 'stand-in', status: 'completed', usage: USAGE },
};
const cut = (reason: string): Body => ({
  type: 'response.incomplete',
  response: { model: 'stand-in', status: 'incomplete', incomplete_details: { reason } },
});
/** A tool request at a place of the reply, written in the given pieces. */
const call = (place: number, id: string, name: string, pieces: readonly string[]): Body[] => [
  {
    type: 'response.output_item.added',
    output_index: place,
    item: { type: 'function_call', call_id: id, name, arguments: '' },
  },
  ...pieces.map((delta) => ({
    type: 'response.function_call_arguments.delta',
    output_index: place,
    delta,
  })),
];
/** An item of thinking at a place of the reply, with a summary in two parts. */
const thought = (place: number, id: string, content: string | null): Body[] => [
  { type: 'response.output_item.added', output_index: place, item: { type: 'reasoning', id } },
  { type: 'response.reasoning_summary_part.added', output_index: place, summary_index: 0 },
  { type: 'response.reasoning_summary_text.delta', output_index: place, delta: 'Look' },
  { type: 'response.reasoning_summary_part.added', output_index: place, summary_index: 1 },
  { type: 'response.reasoning_summary_text.delta', output_index: place, delta: 'Read' },
  {
    type: 'response.output_item.done',
    output_index: place,
    item: {
      type: 'reasoning',
      id,
      summary: [
        { type: 'summary_text', text: 'Look' },
        { type: 'summary_text', text: 'Read' },
      ],
      encrypted_content: content,
      extra: 'not kept',
    },
  },
];

const modelFor = (url: string, retries = 0, model = 'some-model') =>
  createOpenAIResponsesModel({ apiKey: 'test-key', model, baseURL: url, maxRetries: retries });

async function ask(
  model: ReturnType<typeof modelFor>,
  messages: readonly ChatMessage[],
  tools: readonly ToolDefinition[] = [READ],
): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of model.stream({
    system: 'Be brief.',
    messages,
    signal: new AbortController().signal,
    tools,
  })) {
    events.push(event);
  }
  return events;
}
const partsOf = (events: readonly ModelEvent[]) => {
  const end = events.at(-1);
  return end?.type === 'end' ? (end.parts ?? []) : [];
};

/** The standing instructions as they are sent: the first message of every request. */
const STANDING = { role: 'developer', content: 'Be brief.' };

describeModelContract('OpenAI Responses adapter', {
  apiKey: 'test-key',
  createModel: modelFor,
  respond(response: ServerResponse, behaviour: Behaviour): void {
    if ('reply' in behaviour) {
      const last =
        behaviour.stop === 'end'
          ? completed
          : cut(behaviour.stop === 'max_tokens' ? 'max_output_tokens' : 'content_filter');
      send(response, [...behaviour.reply.map((piece) => words(piece)), last]);
    } else if ('stall' in behaviour) {
      send(
        response,
        behaviour.stall.map((piece) => words(piece)),
        false,
      );
    } else {
      response.writeHead(behaviour.status, {
        'content-type': 'application/json',
        'retry-after-ms': '1',
      });
      response.end(JSON.stringify({ error: { message: behaviour.message ?? 'stand-in failure' } }));
    }
  },
});

describe('the OpenAI Responses adapter', () => {
  it('asks the Responses API, stores nothing there, and offers each tool as a function', async () => {
    const api = await standIn((response) => {
      send(response, [words('ok'), completed]);
    });

    const events = await ask(modelFor(api.url), [QUESTION]);

    expect(api.requests[0]?.url).toBe('/responses');
    expect(api.requests[0]?.body).toMatchObject({
      model: 'some-model',
      input: [STANDING, { role: 'user', content: 'Read a.ts' }],
      tools: [
        {
          type: 'function',
          name: 'read_file',
          description: READ.description,
          parameters: READ.inputSchema,
          strict: false,
        },
      ],
      stream: true,
      store: false,
      reasoning: { summary: 'auto' },
      include: ['reasoning.encrypted_content'],
    });
    // In a field of their own the instructions would never be read from the cache.
    expect(api.requests[0]?.body).not.toHaveProperty('instructions');
    // A reply of text alone is kept as the text it streamed.
    expect(events).toEqual([
      { type: 'text', text: 'ok' },
      {
        type: 'end',
        reason: 'end',
        model: 'stand-in',
        usage: { inputTokens: 12, outputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 0 },
      },
    ]);
  });

  it('tells the thinking as it is summarised, and keeps it, the text and the request in their order', async () => {
    const api = await standIn((response) => {
      send(response, [
        ...thought(0, 'rs_1', 'sealed'),
        words('I will read it.', 1),
        ...call(2, 'call_1', 'read_file', ['{"path":', '"a.ts"}']),
        completed,
      ]);
    });

    const events = await ask(modelFor(api.url), [QUESTION]);

    expect(events.slice(0, 6)).toEqual([
      { type: 'thinking', block: 0, step: 'start' },
      { type: 'thinking', block: 0, step: 'text', text: 'Look' },
      { type: 'thinking', block: 0, step: 'text', text: '\n\n' },
      { type: 'thinking', block: 0, step: 'text', text: 'Read' },
      { type: 'thinking', block: 0, step: 'end' },
      { type: 'text', text: 'I will read it.' },
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'end', reason: 'tool_use' });
    const parts = partsOf(events);
    expect(parts.map((part) => part.kind)).toEqual(['provider', 'text', 'tool-request']);
    // Only what goes back is kept of an item of thinking.
    expect(parts[0]).toMatchObject({
      source: {
        adapter: 'openai-responses',
        endpoint: api.url,
        model: 'some-model',
        block: {
          type: 'reasoning',
          id: 'rs_1',
          summary: [
            { type: 'summary_text', text: 'Look' },
            { type: 'summary_text', text: 'Read' },
          ],
          encrypted_content: 'sealed',
        },
      },
    });
    expect(JSON.stringify(parts[0])).not.toContain('not kept');
    expect(toolRequestsOf(parts)).toMatchObject([
      { providerId: 'call_1', name: 'read_file', state: 'valid', input: { path: 'a.ts' } },
    ]);
  });

  it('tells how far the content of a file is written, the last of it before the end of its request', async () => {
    const api = await standIn((response) => {
      send(response, [
        ...call(0, 'call_1', 'create_file', [
          '{"path":"game.js","con',
          'tent":"one\\ntwo',
          '\\nthree\\n"}',
        ]),
        completed,
      ]);
    });

    const events = await ask(modelFor(api.url), [QUESTION]);

    const steps = events.flatMap((event) => (event.type === 'tool' ? [event] : []));
    expect(steps.at(0)?.step).toBe('start');
    expect(steps.at(-1)?.step).toBe('end');
    // How often it is told depends on the time the pieces take: once or more.
    const told = steps.flatMap((step) => (step.step === 'input' ? [step] : []));
    expect(told.length).toBeGreaterThanOrEqual(1);
    expect(told.at(-1)).toStrictEqual({
      type: 'tool',
      key: steps[0]?.key,
      step: 'input',
      name: 'create_file',
      target: 'game.js',
      lines: 3,
      tail: 'one\ntwo\nthree',
    });
  });

  it('sends the thinking back before what it led to, each request and result naming the other, to the same model only', async () => {
    const api = await standIn((response, _request, count) => {
      send(
        response,
        count === 1
          ? [
              ...thought(0, 'rs_1', 'sealed'),
              ...call(1, 'call_1', 'read_file', ['{"path":"a.ts"}']),
              completed,
            ]
          : [words('done'), completed],
      );
    });
    const first = await ask(modelFor(api.url), [QUESTION]);
    const parts = partsOf(first);
    const key = toolRequestsOf(parts)[0]?.key ?? '';
    const history: ChatMessage[] = [
      QUESTION,
      { role: 'assistant', parts },
      {
        role: 'user',
        parts: [
          {
            kind: 'tool-result',
            result: { requestKey: key, content: 'no such file', failed: true },
          },
        ],
      },
    ];

    await ask(modelFor(api.url), history);
    await ask(modelFor(api.url, 0, 'another-model'), history);

    const items = [
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ERROR: no such file' },
    ];
    expect(api.requests[1]?.body.input).toEqual([
      STANDING,
      { role: 'user', content: 'Read a.ts' },
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: expect.any(Array) as unknown,
        encrypted_content: 'sealed',
      },
      ...items,
    ]);
    expect(api.requests[2]?.body.input).toEqual([
      STANDING,
      { role: 'user', content: 'Read a.ts' },
      ...items,
    ]);
  });

  it("sends iCode's notes after results as a developer message, before the person's words", async () => {
    const api = await standIn((response) => {
      send(response, [words('done'), completed]);
    });
    const request = {
      key: 'r0-0',
      providerId: 'call_1',
      name: 'read_file',
      rawInput: '{"path":"a.ts"}',
      state: 'valid' as const,
      input: { path: 'a.ts' },
    };
    const results: ChatMessage = {
      role: 'user',
      parts: [
        { kind: 'tool-result', result: { requestKey: 'r0-0', content: 'x', failed: false } },
        { kind: 'text', text: 'Rules of web.', note: true },
      ],
    };
    const asked: ChatMessage = { role: 'assistant', parts: [{ kind: 'tool-request', request }] };

    // In a turn: the notes after the results, as the model goes on.
    await ask(modelFor(api.url), [QUESTION, asked, results]);
    // A stopped turn the person goes on from: results, the notes, then the person.
    await ask(modelFor(api.url), [
      QUESTION,
      asked,
      { role: 'user', parts: [...results.parts, { kind: 'text', text: 'Go on.' }] },
    ]);
    // What the person sent while the model worked, as a message of theirs.
    await ask(modelFor(api.url), [
      QUESTION,
      asked,
      { role: 'user', parts: [...results.parts, { kind: 'text', text: 'Not b.ts.', sent: 1 }] },
    ]);
    expect((api.requests[2]?.body.input as unknown[]).at(-1)).toEqual({
      role: 'user',
      content: 'Message 1 from the person, sent while you worked:\nNot b.ts.\n\n',
    });

    const output = { type: 'function_call_output', call_id: 'call_1', output: 'x' };
    const developer = { role: 'developer', content: 'Rules of web.' };
    expect((api.requests[0]?.body.input as unknown[]).slice(-2)).toEqual([output, developer]);
    expect((api.requests[1]?.body.input as unknown[]).slice(-3)).toEqual([
      output,
      developer,
      { role: 'user', content: 'Go on.' },
    ]);
  });

  it('keeps no thinking that cannot go back: one without its sealed content, or one of a reply that was cut off', async () => {
    const api = await standIn((response, _request, count) => {
      send(
        response,
        count === 1
          ? [...thought(0, 'rs_1', null), ...call(1, 'call_1', 'read_file', ['{}']), completed]
          : [
              ...thought(0, 'rs_2', 'sealed'),
              ...call(1, 'call_2', 'read_file', ['{"pa']),
              cut('max_output_tokens'),
            ],
      );
    });

    const unsealed = await ask(modelFor(api.url), [QUESTION]);
    const cutOff = await ask(modelFor(api.url), [QUESTION]);

    expect(partsOf(unsealed).map((part) => part.kind)).toEqual(['tool-request']);
    expect(cutOff.at(-1)).toMatchObject({ type: 'end', reason: 'max_tokens' });
    expect(partsOf(cutOff).map((part) => part.kind)).toEqual(['tool-request']);
    // A request the output limit cut off is not acted on.
    expect(toolRequestsOf(partsOf(cutOff))[0]?.state).toBe('incomplete');
  });

  it('asks for less of the thinking when a field is refused, the summary first, and from there on', async () => {
    const refuse = (response: ServerResponse, param: string): void => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Unsupported parameter.', param } }));
    };
    const noSummary = await standIn((response, request) => {
      if ('reasoning' in request.body) {
        refuse(response, 'reasoning.summary');
      } else {
        send(response, [words('ok'), completed]);
      }
    });
    const noThinking = await standIn((response, request) => {
      if ('reasoning' in request.body) {
        refuse(response, 'reasoning.summary');
      } else if ('include' in request.body) {
        refuse(response, 'include');
      } else {
        send(response, [words('ok'), completed]);
      }
    });
    const lines: string[] = [];
    const first = createOpenAIResponsesModel({
      apiKey: 'test-key',
      model: 'some-model',
      baseURL: noSummary.url,
      maxRetries: 0,
      log: (line) => lines.push(line),
    });
    const second = modelFor(noThinking.url);

    await ask(first, [QUESTION]);
    await ask(first, [QUESTION]);
    await ask(second, [QUESTION]);

    const asked = (body: Body) =>
      `${'reasoning' in body ? 'summary ' : ''}${'include' in body ? 'sealed' : ''}`;
    // The sealed item is what the model goes on from, so it is kept when only the summary is refused.
    expect(noSummary.requests.map((request) => asked(request.body))).toEqual([
      'summary sealed',
      'sealed',
      'sealed',
    ]);
    expect(noThinking.requests.map((request) => asked(request.body))).toEqual([
      'summary sealed',
      'sealed',
      '',
    ]);
    expect(lines).toHaveLength(1);
  });

  describe('the effort the person chose', () => {
    const refuse = (response: ServerResponse, param?: string): void => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          error: { message: 'Unsupported value.', ...(param === undefined ? {} : { param }) },
        }),
      );
    };
    const choose = async (
      model: ReturnType<typeof modelFor>,
      effort: Effort,
      more: { effortIsOwn?: true } = {},
    ): Promise<ModelEvent[]> => {
      const events: ModelEvent[] = [];
      for await (const event of model.stream({
        messages: [QUESTION],
        signal: new AbortController().signal,
        effort,
        ...more,
      })) {
        events.push(event);
      }
      return events;
    };
    const withLevels = (
      baseURL: string,
      model: string,
      more: { log?: (line: string) => void; refusedLevels?: RefusedLevels } = {},
    ) => createOpenAIResponsesModel({ apiKey: 'test-key', model, baseURL, maxRetries: 0, ...more });
    const reasoningOf = (body: Body) => (body as { reasoning?: unknown }).reasoning;

    it('sends a level the model has as asked, and leaves out one it does not have', async () => {
      const api = await standIn((response) => {
        send(response, [words('ok'), completed]);
      });
      const lines: string[] = [];
      const model = withLevels(api.url, 'gpt-5.5-pro', { log: (line) => lines.push(line) });
      expect(await model.effortLevels?.()).toEqual(['medium', 'high', 'xhigh']);

      await choose(model, 'xhigh');
      await choose(model, 'max');
      await choose(model, 'max');

      expect(api.requests.map(({ body }) => reasoningOf(body))).toEqual([
        { summary: 'auto', effort: 'xhigh' },
        { summary: 'auto' },
        { summary: 'auto' },
      ]);
      expect(lines).toEqual(['the effort max was left out: the model is not known to take it']);
    });

    it('leaves out a level the person did not choose: it could turn thinking on', async () => {
      const api = await standIn((response) => {
        send(response, [words('ok'), completed]);
      });
      await choose(withLevels(api.url, 'gpt-5.1'), 'medium', { effortIsOwn: true });

      expect(reasoningOf(api.requests[0]?.body ?? {})).toEqual({ summary: 'auto' });
    });

    it('is sent again once without a refused level, keeping the other fields and the other levels', async () => {
      const api = await standIn((response, request) => {
        const reasoning = reasoningOf(request.body) as { effort?: unknown } | undefined;
        if (reasoning?.effort === undefined) {
          send(response, [words('ok'), completed]);
        } else {
          refuse(response, 'reasoning.effort');
        }
      });
      const refusedLevels = new RefusedLevels();
      const model = withLevels(api.url, 'gpt-5.5-pro', { refusedLevels });

      expect((await choose(model, 'high')).at(-1)).toMatchObject({ type: 'end' });
      await choose(model, 'high');

      expect(await model.effortLevels?.()).toEqual(['medium', 'xhigh']);
      // The same model set anew remembers it, and another model is not touched.
      const again = withLevels(api.url, 'gpt-5.5-pro', { refusedLevels });
      expect(await again.effortLevels?.()).toEqual(['medium', 'xhigh']);
      const other = withLevels(api.url, 'gpt-5.1', { refusedLevels });
      expect(await other.effortLevels?.()).toEqual(['low', 'medium', 'high']);

      expect(api.requests).toHaveLength(3);
      for (const request of api.requests.slice(1)) {
        expect(reasoningOf(request.body)).toEqual({ summary: 'auto' });
        expect(request.body.include).toEqual(['reasoning.encrypted_content']);
      }
    });

    it('is left out with the summary when the whole of reasoning is refused, keeping the item', async () => {
      const api = await standIn((response, request) => {
        if ('reasoning' in request.body) {
          refuse(response, 'reasoning');
        } else {
          send(response, [words('ok'), completed]);
        }
      });

      await choose(withLevels(api.url, 'gpt-5.5'), 'high');

      expect(api.requests).toHaveLength(2);
      expect(api.requests[1]?.body).not.toHaveProperty('reasoning');
      expect(api.requests[1]?.body.include).toEqual(['reasoning.encrypted_content']);
    });

    it.each([
      ['names no field', undefined],
      ['names another field', 'tools'],
    ])('is not sent again after a refusal that %s', async (_name, param) => {
      const api = await standIn((response) => {
        refuse(response, param);
      });

      const failed = await choose(modelFor(api.url), 'high').catch((error: unknown) => error);

      expect(api.requests).toHaveLength(1);
      expect(failed).toBeInstanceOf(ModelError);
    });
  });

  it('sends a conversation again without its kept thinking when that is refused, and from there on', async () => {
    const api = await standIn((response, request) => {
      if (JSON.stringify(request.body.input).includes('sealed')) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'The item could not be verified.' } }));
        return;
      }
      send(response, [words('ok'), completed]);
    });
    const history: ChatMessage[] = [
      QUESTION,
      {
        role: 'assistant',
        parts: [
          {
            kind: 'provider',
            source: {
              adapter: 'openai-responses',
              endpoint: api.url,
              model: 'some-model',
              block: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'sealed' },
            },
          },
          { kind: 'text', text: 'It holds a function.' },
        ],
      },
      textMessage('user', 'Which one?'),
    ];
    const memory = new Map<string, string>();
    const model = modelFor(api.url);
    const run = async (): Promise<void> => {
      for await (const event of model.stream({
        messages: history,
        signal: new AbortController().signal,
        memory,
      })) {
        expect(event.type).not.toBe('tool');
      }
    };

    await run();
    await run();

    // Refused once, sent again without, and never with it again in this conversation.
    expect(api.requests).toHaveLength(3);
    expect(memory.size).toBe(1);
    // A refusal that no kept thinking explains is told as it is.
    const other = await standIn((response) => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Bad request for test-key.' } }));
    });
    const failed = await ask(modelFor(other.url), [QUESTION]).catch((error: unknown) => error);
    expect(other.requests).toHaveLength(1);
    expect(failed).toMatchObject({ kind: 'invalid_request', said: 'Bad request for [redacted].' });
  });

  it('sends back the phase of a message, and no thinking that nothing of its reply follows', async () => {
    const api = await standIn((response, _request, count) => {
      send(
        response,
        count === 1
          ? [
              words('Done.', 0),
              {
                type: 'response.output_item.done',
                output_index: 0,
                item: { type: 'message', phase: 'final_answer' },
              },
              ...thought(1, 'rs_last', 'sealed'),
              completed,
            ]
          : [words('ok'), completed],
      );
    });
    const first = await ask(modelFor(api.url), [QUESTION]);

    await ask(modelFor(api.url), [
      QUESTION,
      { role: 'assistant', parts: partsOf(first) },
      textMessage('user', 'And then?'),
    ]);

    expect(api.requests[1]?.body.input).toEqual([
      STANDING,
      { role: 'user', content: 'Read a.ts' },
      { role: 'assistant', content: 'Done.', phase: 'final_answer' },
      { role: 'user', content: 'And then?' },
    ]);
  });

  it('tells an input that is too large as invalid, and a refusal as text of a reply that was refused', async () => {
    const api = await standIn((response, _request, count) => {
      send(
        response,
        count === 1
          ? [...call(0, 'call_1', 'read_file', ['x'.repeat(MAX_TOOL_INPUT_BYTES + 1)]), completed]
          : [{ type: 'response.refusal.delta', output_index: 0, delta: 'No.' }, completed],
      );
    });

    const large = await ask(modelFor(api.url), [QUESTION]);
    const refused = await ask(modelFor(api.url), [QUESTION]);

    expect(toolRequestsOf(partsOf(large))[0]?.state).toBe('invalid');
    expect(refused).toEqual([
      { type: 'text', text: 'No.' },
      expect.objectContaining({ type: 'end', reason: 'refusal' }) as unknown,
    ]);
  });

  it('reports a failure told inside the stream by its kind, and a reply that never said how it ended', async () => {
    const api = await standIn((response, _request, count) => {
      send(
        response,
        count === 1
          ? [
              {
                type: 'response.failed',
                response: { error: { code: 'rate_limit_exceeded', message: 'slow down test-key' } },
              },
            ]
          : [words('half')],
      );
    });

    const failed = await ask(modelFor(api.url), [QUESTION]).catch((error: unknown) => error);
    const open = await ask(modelFor(api.url), [QUESTION]).catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(ModelError);
    expect(failed).toMatchObject({ kind: 'rate_limit' });
    expect((failed as Error).message).not.toContain('test-key');
    expect(open).toMatchObject({ name: 'ModelError', kind: 'unexpected' });
  });

  it('passes over events and items of a shape it does not know', async () => {
    const api = await standIn((response) => {
      send(response, [
        { type: 'response.something.new', output_index: 0, delta: 'x' },
        { type: 'response.output_item.added', output_index: -1, item: { type: 'function_call' } },
        { type: 'response.output_item.added', output_index: 0, item: null },
        { type: 'response.output_text.delta', output_index: 'first', delta: 'lost' },
        words('kept', 1),
        completed,
      ]);
    });

    const events = await ask(modelFor(api.url), [QUESTION]);

    expect(events[0]).toEqual({ type: 'text', text: 'kept' });
    expect(events).toHaveLength(2);
  });
});
