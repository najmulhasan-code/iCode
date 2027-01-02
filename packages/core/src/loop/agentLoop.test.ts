import { describe, expect, it } from 'vitest';
import {
  type ApprovalDecision,
  type ApprovalRequest,
  type Invocation,
  type LoopEvent,
  type Tool,
  type ToolOutcome,
  type TurnOptions,
  runTurn,
} from './agentLoop.js';
import {
  type ChatMessage,
  type MessagePart,
  type Model,
  type ModelEvent,
  ModelError,
  textMessage,
} from '../providers/model.js';
import { type ScriptedReply, createScriptedModel } from '../testing/scriptedModel.js';
import type { SentMessage } from './sentMessages.js';
import { MAX_TOOL_REQUESTS, unpairedTools } from '../tools/tools.js';

const QUESTION = textMessage('user', 'Do the task.');

/** A tool that notes how it was run. */
function tool(
  name: string,
  more: Partial<Pick<Tool, 'changes' | 'timeoutMs' | 'check'>> & {
    run?: (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<ToolOutcome>;
  } = {},
) {
  const ran: Readonly<Record<string, unknown>>[] = [];
  const made: Tool = {
    definition: { name, description: `The tool ${name}.`, inputSchema: { type: 'object' } },
    changes: more.changes ?? false,
    ...(more.timeoutMs === undefined ? {} : { timeoutMs: more.timeoutMs }),
    ...(more.check === undefined ? {} : { check: more.check }),
    run: async (input, signal) => {
      ran.push(input);
      return more.run === undefined ? { content: `${name} done` } : more.run(input, signal);
    },
  };
  return Object.assign(made, { ran });
}

async function turn(
  replies: readonly ScriptedReply[],
  tools: readonly Tool[],
  more: Partial<TurnOptions> = {},
) {
  const model = createScriptedModel(replies);
  const events: LoopEvent[] = [];
  const outcome = await runTurn({
    model,
    tools,
    messages: [QUESTION],
    signal: new AbortController().signal,
    onEvent: (event) => {
      events.push(event);
    },
    ...more,
  });
  return { model, events, outcome };
}
const states = (invocations: readonly Invocation[]) =>
  invocations.map((invocation) => `${invocation.name} ${invocation.state}`);
const resultsOf = (message: ChatMessage | undefined) =>
  (message?.parts ?? []).flatMap((part) => (part.kind === 'tool-result' ? [part.result] : []));
/** What the turn kept can always be sent to a model again. */
const sendable = (messages: readonly ChatMessage[]) => unpairedTools([QUESTION, ...messages]);

describe('a turn without tools', () => {
  it('ends with the reply of the model, and keeps it', async () => {
    const { outcome, model } = await turn([{ steps: [{ text: 'Hello.' }] }], []);

    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
    expect(outcome.messages).toStrictEqual([
      { role: 'assistant', parts: [{ kind: 'text', text: 'Hello.' }] },
    ]);
    expect(outcome.invocations).toEqual([]);
    expect(model.asked[0]?.tools).toEqual([]);
  });
});

describe('the standing instructions of a turn', () => {
  it('go with every request to the model, unchanged, and are left out when there are none', async () => {
    const read = tool('read_file');
    const model = createScriptedModel([
      { steps: [{ tool: 'read_file', input: { path: 'a.ts' } }] },
      { steps: [{ text: 'Done.' }] },
      { steps: [{ text: 'Hello.' }] },
    ]);
    const signal = new AbortController().signal;

    await runTurn({ model, tools: [read], system: 'Look first.', messages: [QUESTION], signal });
    await runTurn({ model, tools: [], messages: [QUESTION], signal });

    expect(model.asked.map((asked) => asked.system)).toEqual([
      'Look first.',
      'Look first.',
      undefined,
    ]);
  });
});

describe('the effort of a turn', () => {
  it('goes with every request of the turn under one reply name, and is left out when none was chosen', async () => {
    const read = tool('read_file');
    const model = createScriptedModel([
      { steps: [{ tool: 'read_file', input: { path: 'a.ts' } }] },
      { steps: [{ text: 'Done.' }] },
      { steps: [{ text: 'Hello.' }] },
    ]);
    const signal = new AbortController().signal;

    await runTurn({ model, tools: [read], effort: 'high', messages: [QUESTION], signal });
    await runTurn({ model, tools: [], messages: [QUESTION], signal });

    expect(model.asked.map((asked) => asked.effort)).toEqual(['high', 'high', undefined]);
    expect(model.asked[2]).not.toHaveProperty('effort');
    // The requests of one turn are one reply; another turn is another.
    const [first, second, third] = model.asked.map((asked) => asked.reply);
    expect(first).toEqual(expect.any(String));
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });
});

describe('a turn with tools', () => {
  it('runs what the model asks for, sends the result back, and goes on until the model is done', async () => {
    const read = tool('read_file', { run: () => Promise.resolve({ content: '1: x' }) });

    const { outcome, model, events } = await turn(
      [
        { steps: [{ text: 'I will look.' }, { tool: 'read_file', input: { path: 'a.ts' } }] },
        { steps: [{ text: 'It says x.' }] },
      ],
      [read],
    );

    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
    expect(read.ran).toEqual([{ path: 'a.ts' }]);
    expect(outcome.messages.map((message) => message.role)).toEqual([
      'assistant',
      'user',
      'assistant',
    ]);
    expect(resultsOf(outcome.messages[1])).toStrictEqual([
      { requestKey: 'r0-1', content: '1: x', failed: false },
    ]);
    expect(states(outcome.invocations)).toEqual(['read_file succeeded']);
    // The second request carried the first reply and its result, paired.
    expect(model.asked[1]?.messages).toHaveLength(3);
    expect(unpairedTools(model.asked[1]?.messages ?? [])).toBeUndefined();
    expect(model.asked[1]?.tools.map((definition) => definition.name)).toEqual(['read_file']);
    expect(sendable(outcome.messages)).toBeUndefined();
    expect(events.filter((event) => event.type !== 'model').map((event) => event.type)).toEqual([
      'tool-started',
      'tool-ended',
    ]);
  });

  it('answers a request that was written badly without running anything, so the model can correct it', async () => {
    const read = tool('read_file');

    const { outcome } = await turn(
      [
        { steps: [{ tool: 'read_file', raw: '{"path": ' }, { tool: 'delete_all' }] },
        { steps: [{ text: 'Sorry.' }] },
      ],
      [read],
    );

    expect(read.ran).toEqual([]);
    expect(resultsOf(outcome.messages[1])).toMatchObject([
      { content: 'Not run: the input is not valid JSON.', failed: true },
      { content: 'Not run: there is no tool named "delete_all".', failed: true },
    ]);
    expect(states(outcome.invocations)).toEqual(['read_file refused', 'delete_all refused']);
    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
  });

  it('does not run a tool whose own check refuses the input', async () => {
    const read = tool('read_file', {
      check: (input) => (typeof input.path === 'string' ? undefined : 'path must be a text'),
    });

    const { outcome } = await turn(
      [{ steps: [{ tool: 'read_file', input: { path: 7 } }] }, { steps: [{ text: 'Ok.' }] }],
      [read],
    );

    expect(read.ran).toEqual([]);
    expect(resultsOf(outcome.messages[1])).toMatchObject([
      { content: 'Not run: path must be a text.', failed: true },
    ]);
  });

  it('runs tools that change nothing side by side, a few at once, and one that changes something alone and in its place', async () => {
    let running = 0;
    let most = 0;
    const order: string[] = [];
    const slow = (name: string) => async (): Promise<ToolOutcome> => {
      running += 1;
      most = Math.max(most, running);
      order.push(`${name} starts with ${String(running)} running`);
      await new Promise((resolve) => setTimeout(resolve, 15));
      running -= 1;
      return { content: name };
    };
    const read = tool('read_file', { run: slow('read') });
    const edit = tool('edit_file', { changes: true, run: slow('edit') });

    const { outcome } = await turn(
      [
        {
          steps: [
            { tool: 'read_file', input: { n: 1 } },
            { tool: 'read_file', input: { n: 2 } },
            { tool: 'read_file', input: { n: 3 } },
            { tool: 'edit_file' },
            { tool: 'read_file', input: { n: 4 } },
          ],
        },
        { steps: [{ text: 'Done.' }] },
      ],
      [read, edit],
      { bounds: { maxParallel: 2 } },
    );

    expect(most).toBe(2);
    expect(order[3]).toBe('edit starts with 1 running');
    // One result for each request, in the order the model asked.
    expect(resultsOf(outcome.messages[1]).map((result) => result.requestKey)).toEqual([
      'r0-0',
      'r0-1',
      'r0-2',
      'r0-3',
      'r0-4',
    ]);
    expect(resultsOf(outcome.messages[1]).every((result) => !result.failed)).toBe(true);
  });

  it('tells a tool that broke as failed, and nothing of what it threw', async () => {
    const broken = tool('read_file', {
      run: () => Promise.reject(new Error('ENOENT: C:/secret/path')),
    });

    const { outcome } = await turn(
      [{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'Ok.' }] }],
      [broken],
    );

    expect(resultsOf(outcome.messages[1])).toStrictEqual([
      { requestKey: 'r0-0', content: 'The tool failed.', failed: true },
    ]);
    expect(states(outcome.invocations)).toEqual(['read_file failed']);
  });

  it('cuts a result that is longer than a result may be, and says so', async () => {
    const big = tool('read_file', { run: () => Promise.resolve({ content: 'é'.repeat(1000) }) });

    const { outcome } = await turn(
      [{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'Ok.' }] }],
      [big],
      { bounds: { maxResultBytes: 101 } },
    );

    const content = resultsOf(outcome.messages[1])[0]?.content ?? '';
    expect(content.startsWith('é'.repeat(50))).toBe(true);
    expect(content).toContain('[The result was cut here: 160 of its 2000 bytes are given.]');
    expect(content).not.toContain('\uFFFD');
    // The words that say so are counted, and no result keeps less than the least.
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(256);
  });

  it('runs the first requests of a reply that asks for more than are run at once, and goes on', async () => {
    const read = tool('read_file');
    const many = Array.from({ length: MAX_TOOL_REQUESTS + 3 }, () => ({ tool: 'read_file' }));

    const { outcome } = await turn([{ steps: many }, { steps: [{ text: 'Ok.' }] }], [read]);

    expect(read.ran).toHaveLength(MAX_TOOL_REQUESTS);
    const results = resultsOf(outcome.messages[1]);
    expect(results).toHaveLength(MAX_TOOL_REQUESTS + 3);
    expect(results.map((result) => result.failed)).toEqual([
      ...Array.from({ length: MAX_TOOL_REQUESTS }, () => false),
      true,
      true,
      true,
    ]);
    expect(results.at(-1)?.content).toContain('Ask for it again');
    expect(sendable(outcome.messages)).toBeUndefined();
  });
});

describe('a reply that did not end by waiting for tools', () => {
  it.each(['max_tokens', 'end'] as const)(
    'runs none of its requests when it ended with %s, and keeps its text without them',
    async (end) => {
      const edit = tool('edit_file', { changes: true });

      const { outcome } = await turn(
        [
          {
            steps: [{ text: 'I will change it.' }, { tool: 'edit_file', raw: '{"pa', cut: true }],
            end,
          },
        ],
        [edit],
      );

      expect(edit.ran).toEqual([]);
      expect(outcome.end).toStrictEqual({ kind: 'reply', reason: end });
      expect(outcome.messages).toStrictEqual([
        { role: 'assistant', parts: [{ kind: 'text', text: 'I will change it.' }] },
      ]);
      expect(outcome.invocations).toEqual([]);
    },
  );

  it('keeps nothing of a reply the provider declined, and keeps the steps before it', async () => {
    const read = tool('read_file');

    const { outcome } = await turn(
      [{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'I cannot.' }], end: 'refusal' }],
      [read],
    );

    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'refusal' });
    expect(outcome.messages.map((message) => message.role)).toEqual(['assistant', 'user']);
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it('ends when the model says it waits for tools and asks for none', async () => {
    const { outcome } = await turn(
      [{ steps: [{ text: 'Hm.' }], end: 'tool_use' }],
      [tool('read_file')],
    );

    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
    expect(outcome.messages).toHaveLength(1);
  });
});

describe('a turn the person stops', () => {
  it('keeps what the model had written, and runs nothing', async () => {
    const stop = new AbortController();
    const edit = tool('edit_file', { changes: true });

    const { outcome } = await turn(
      [{ steps: [{ text: 'I will ' }, { text: 'change it.' }, { tool: 'edit_file' }] }],
      [edit],
      {
        signal: stop.signal,
        onEvent: (event) => {
          if (event.type === 'model' && event.event.type === 'text') {
            stop.abort();
          }
        },
      },
    );

    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
    expect(edit.ran).toEqual([]);
    expect(outcome.messages).toStrictEqual([
      { role: 'assistant', parts: [{ kind: 'text', text: 'I will ' }] },
    ]);
  });

  it('gives every request a truthful result when it is stopped while a tool runs', async () => {
    const stop = new AbortController();
    const first = tool('edit_file', {
      changes: true,
      run: (_input, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
          stop.abort();
        }),
    });
    const second = tool('create_file', { changes: true });

    const { outcome, model } = await turn(
      [{ steps: [{ tool: 'edit_file' }, { tool: 'create_file' }] }],
      [first, second],
      { signal: stop.signal },
    );

    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
    expect(second.ran).toEqual([]);
    expect(states(outcome.invocations)).toEqual(['edit_file interrupted', 'create_file cancelled']);
    expect(resultsOf(outcome.messages[1])).toMatchObject([
      {
        content: 'Stopped by the person while it ran. What it had done until then is not known.',
        failed: true,
      },
      { content: 'Not run: the person stopped the turn first.', failed: true },
    ]);
    expect(sendable(outcome.messages)).toBeUndefined();
    // The model was not asked again.
    expect(model.asked).toHaveLength(1);
  });

  it('is not held open by a tool that ignores the stop', async () => {
    const stop = new AbortController();
    const deaf = tool('run_command', {
      changes: true,
      run: () => {
        stop.abort();
        return new Promise(() => undefined);
      },
    });

    const { outcome } = await turn([{ steps: [{ tool: 'run_command' }] }], [deaf], {
      signal: stop.signal,
    });

    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
    expect(states(outcome.invocations)).toEqual(['run_command interrupted']);
  });

  it('does nothing at all when it was stopped before it began', async () => {
    const stop = new AbortController();
    stop.abort();

    const { outcome, model } = await turn([{ steps: [{ text: 'Hello.' }] }], [], {
      signal: stop.signal,
    });

    expect(outcome).toStrictEqual({ end: { kind: 'stopped' }, messages: [], invocations: [] });
    expect(model.asked).toEqual([]);
  });
});

describe('the bounds of a turn', () => {
  const again: ScriptedReply = { steps: [{ tool: 'read_file' }] };

  it('ends a turn that takes more steps than it may, with every request answered', async () => {
    const read = tool('read_file');

    const { outcome, model } = await turn(
      Array.from({ length: 10 }, () => again),
      [read],
      {
        bounds: { maxSteps: 3 },
      },
    );

    expect(outcome.end).toStrictEqual({ kind: 'bound', bound: 'steps' });
    expect(model.asked).toHaveLength(3);
    expect(read.ran).toHaveLength(3);
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it('ends a turn in which no tool succeeds for several steps in a row, and counts anew after a success', async () => {
    let calls = 0;
    const flaky = tool('read_file', {
      run: () => {
        calls += 1;
        // The third run succeeds; every other fails.
        return Promise.resolve(calls === 3 ? { content: 'ok' } : { content: 'no', failed: true });
      },
    });

    const { outcome } = await turn(
      Array.from({ length: 10 }, () => again),
      [flaky],
      {
        bounds: { maxFailedSteps: 3 },
      },
    );

    expect(outcome.end).toStrictEqual({ kind: 'bound', bound: 'failed-steps' });
    // Two failures, a success, then three failures in a row.
    expect(calls).toBe(6);
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it('ends a turn before a request that would leave no room for a reply', async () => {
    const read = tool('read_file');

    const { outcome, model } = await turn(
      [
        { steps: [{ tool: 'read_file' }], usage: { inputTokens: 900, outputTokens: 50 } },
        { steps: [{ text: 'never asked' }] },
      ],
      [read],
      { contextTokens: 1000, bounds: { replyReserveTokens: 100 } },
    );

    expect(outcome.end).toStrictEqual({ kind: 'bound', bound: 'context' });
    expect(model.asked).toHaveLength(1);
    expect(outcome.usage).toStrictEqual({ inputTokens: 900, outputTokens: 50 });
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it('tells with the end of a tool what it got, for the person to read', async () => {
    const search = tool('search_text', {
      run: () => Promise.resolve({ content: 'all of it', summary: '1 line', output: 'a.ts:1:x' }),
    });

    const { events } = await turn(
      [{ steps: [{ tool: 'search_text' }] }, { steps: [{ text: 'Found.' }] }],
      [search],
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool-ended', summary: '1 line', output: 'a.ts:1:x' }),
    );
  });

  it('stops a tool that takes longer than it may, and says that what it did is not known', async () => {
    const slow = tool('run_command', {
      changes: true,
      timeoutMs: 20,
      run: () => new Promise(() => undefined),
    });

    const { outcome, events } = await turn(
      [{ steps: [{ tool: 'run_command' }] }, { steps: [{ text: 'It hung.' }] }],
      [slow],
    );

    expect(states(outcome.invocations)).toEqual(['run_command interrupted']);
    // Nobody stopped it, so the person is told why it ended.
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool-ended', summary: 'took too long' }),
    );
    expect(resultsOf(outcome.messages[1])[0]?.content).toContain('took longer than it may');
    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
  });
});

describe('a conversation that has grown long', () => {
  const read = () => tool('read_file');
  const step = (inputTokens: number): ScriptedReply => ({
    steps: [{ tool: 'read_file' }],
    usage: { inputTokens, outputTokens: 10 },
  });
  const SHORT = [textMessage('user', 'In place of all before.')];
  const tooLong = new ModelError('context_overflow', 'too long');
  const own = (events: readonly LoopEvent[]) =>
    events.flatMap((event) =>
      event.type === 'tool-ended' && event.invocation.name === 'shorten_chat'
        ? [[event.invocation.state, event.summary]]
        : [],
    );

  it('is made shorter between two steps of a task when only room for a note is left, and the task goes on', async () => {
    const given: [string, number][] = [];
    const { outcome, model, events } = await turn(
      [
        step(100),
        step(80_000),
        { steps: [{ text: 'My note.' }] },
        step(500),
        { steps: [{ text: 'Done.' }], usage: { inputTokens: 600, outputTokens: 10 } },
      ],
      [read()],
      {
        contextTokens: 100_000,
        shorten: (note, added) => {
          given.push([note, added.length]);
          return Promise.resolve(SHORT);
        },
      },
    );

    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
    expect(given).toEqual([['My note.', 4]]);
    // The note is asked for after all that was sent, so the provider can use what it holds of it.
    const [, second, note, next, last] = model.asked;
    expect(note?.messages.slice(0, 3)).toEqual(second?.messages);
    expect(note).toMatchObject({ tools: second?.tools, reply: second?.reply });
    expect(note?.messages.at(-1)?.parts.map(({ kind }) => kind)).toEqual(['tool-result', 'text']);
    expect(next?.messages).toEqual(SHORT);
    expect(last?.messages).toHaveLength(3);
    // The turn itself keeps every step, and the size is that of what is sent now.
    expect(outcome.messages).toHaveLength(7);
    expect(outcome.size).toBe(610);
    expect(states(outcome.invocations)).toHaveLength(3);
    expect(own(events)).toEqual([['succeeded', undefined]]);
  });

  it('is made shorter and asked again when the provider refuses it as too long, once for a request', async () => {
    const { outcome, model } = await turn(
      [
        step(100),
        { steps: [], fail: tooLong },
        { steps: [{ text: 'My note.' }] },
        { steps: [], fail: tooLong },
      ],
      [read()],
      { shorten: () => Promise.resolve(SHORT) },
    );

    expect(outcome.end).toStrictEqual({ kind: 'failed', error: tooLong });
    // The note is written from a record: what was refused is not sent again.
    expect(model.asked[2]).toMatchObject({ tools: [], messages: [{ role: 'user' }] });
    expect(model.asked).toHaveLength(4);
    expect(outcome.messages).toHaveLength(2);
  });

  it.each<[string, readonly ScriptedReply[], string]>([
    [
      'the request for the note fails',
      [{ steps: [], fail: new ModelError('overloaded', 'busy') }],
      'the request for the note failed',
    ],
    [
      'the note is not shorter',
      [{ steps: [{ text: 'My note.' }] }],
      'the note did not make it shorter',
    ],
  ])(
    'stays as it is when %s, and the task goes on while there is room',
    async (_name, note, why) => {
      const { outcome, model, events } = await turn(
        [step(80_000), ...note, step(81_000), step(99_000)],
        [read()],
        { contextTokens: 100_000, shorten: () => Promise.resolve(undefined) },
      );

      // Tried once in the turn, which ends at the limit as it does without a note.
      expect(own(events)).toEqual([['failed', why]]);
      expect(outcome.end).toStrictEqual({ kind: 'bound', bound: 'context' });
      expect(model.asked).toHaveLength(4);
      expect(model.asked[2]?.messages).toHaveLength(3);
    },
  );

  it('stays as it is when the person stops while the note is written', async () => {
    const stop = new AbortController();
    const ended: unknown[] = [];
    let shortened = false;
    const { outcome } = await turn([step(80_000), { steps: [{ text: 'My note.' }] }], [read()], {
      contextTokens: 100_000,
      signal: stop.signal,
      shorten: () => {
        shortened = true;
        return Promise.resolve(SHORT);
      },
      onEvent: (event) => {
        if (event.type === 'tool-started' && event.name === 'shorten_chat') {
          stop.abort();
        }
        if (event.type === 'tool-ended') {
          ended.push(event.invocation.state);
        }
      },
    });

    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
    expect(shortened).toBe(false);
    expect(ended).toEqual(['succeeded', 'interrupted']);
    expect(outcome.messages).toHaveLength(2);
  });
});

describe('a turn in which the model fails', () => {
  it('ends with the failure, and keeps the steps that were done before it', async () => {
    const edit = tool('edit_file', { changes: true });
    const failure = new ModelError('overloaded', 'the provider is busy');

    const { outcome } = await turn(
      [{ steps: [{ tool: 'edit_file' }] }, { steps: [{ text: 'So' }], fail: failure }],
      [edit],
    );

    expect(outcome.end).toStrictEqual({ kind: 'failed', error: failure });
    expect(edit.ran).toHaveLength(1);
    expect(outcome.messages.map((message) => message.role)).toEqual(['assistant', 'user']);
    expect(states(outcome.invocations)).toEqual(['edit_file succeeded']);
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it.each(['tool_use', 'end', 'max_tokens'] as const)(
    'ends with a failure, and keeps nothing, when no tool was offered and the model asks for one and ends with %s',
    async (end) => {
      const { outcome, model } = await turn(
        [{ steps: [{ text: 'I will look.' }, { tool: 'read_file' }], end }],
        [],
      );

      expect(outcome.end).toMatchObject({ kind: 'failed' });
      expect(outcome.messages).toEqual([]);
      expect(model.asked).toHaveLength(1);
    },
  );

  it('never rejects, also when the model gives no end', async () => {
    const { outcome } = await turn([], []);

    expect(outcome.end.kind).toBe('failed');
    expect(outcome.messages).toEqual([]);
  });
});

/** A model that answers each request with the events a function gives for it. */
function modelOf(reply: (asked: number) => readonly ModelEvent[]): Model & { asked: number } {
  const model = {
    asked: 0,
    async *stream(): AsyncIterable<ModelEvent> {
      const events = reply(model.asked);
      model.asked += 1;
      await Promise.resolve();
      yield* events;
    },
  };
  return model;
}
const asks = (key: string, name: string, state: 'valid' | 'incomplete' = 'valid'): MessagePart => ({
  kind: 'tool-request',
  request:
    state === 'valid'
      ? { key, name, rawInput: '{}', state, input: {} }
      : { key, name, rawInput: '{', state, problem: 'cut' },
});
const ends = (reason: 'end' | 'tool_use', parts: MessagePart[]): ModelEvent => ({
  type: 'end',
  reason,
  parts,
});
const run = (model: Model, tools: readonly Tool[], more: Partial<TurnOptions> = {}) =>
  runTurn({ model, tools, messages: [QUESTION], signal: new AbortController().signal, ...more });

describe('a turn always comes to an answer', () => {
  it('keeps what a tool changed when a later tool breaks while its input is checked', async () => {
    const edit = tool('edit_file', { changes: true });
    const read = tool('read_file', {
      check: (input) => ((input.path as string).startsWith('/') ? 'no' : undefined),
    });

    const { outcome } = await turn(
      [
        { steps: [{ tool: 'edit_file' }] },
        { steps: [{ tool: 'read_file' }] },
        { steps: [{ text: 'Done.' }] },
      ],
      [edit, read],
    );

    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
    expect(states(outcome.invocations)).toEqual(['edit_file succeeded', 'read_file refused']);
    expect(resultsOf(outcome.messages[3])[0]?.content).toBe(
      'Not run: its input could not be checked.',
    );
    expect(read.ran).toEqual([]);
  });

  it('is not undone by a listener that fails', async () => {
    const edit = tool('edit_file', { changes: true });

    const { outcome } = await turn(
      [{ steps: [{ tool: 'edit_file' }] }, { steps: [{ text: 'Done.' }] }],
      [edit],
      {
        onEvent: () => {
          throw new Error('the listener broke');
        },
      },
    );

    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
    expect(states(outcome.invocations)).toEqual(['edit_file succeeded']);
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it('keeps the steps before a model that breaks the moment it is asked', async () => {
    const edit = tool('edit_file', { changes: true });
    let asked = 0;
    const model: Model = {
      stream() {
        asked += 1;
        if (asked === 2) {
          throw new Error('broke at once');
        }
        return (async function* (): AsyncIterable<ModelEvent> {
          await Promise.resolve();
          yield ends('tool_use', [asks('a', 'edit_file')]);
        })();
      },
    };

    const outcome = await run(model, [edit]);

    expect(outcome.end.kind).toBe('failed');
    expect(states(outcome.invocations)).toEqual(['edit_file succeeded']);
    expect(outcome.messages.map((message) => message.role)).toEqual(['assistant', 'user']);
  });

  it('answers a tool that breaks the moment it is run', async () => {
    const broken: Tool = {
      definition: { name: 'read_file', description: 'x', inputSchema: {} },
      changes: false,
      run: () => {
        throw new Error('broke at once');
      },
    };

    const { outcome } = await turn(
      [{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'Ok.' }] }],
      [broken],
    );

    expect(states(outcome.invocations)).toEqual(['read_file failed']);
    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
  });

  it('fails before the model is asked when two tools have one name, or a name is none', async () => {
    const model = createScriptedModel([{ steps: [{ text: 'Hello.' }] }]);

    expect((await run(model, [tool('read_file'), tool('read_file')])).end.kind).toBe('failed');
    expect((await run(model, [tool('read file')])).end.kind).toBe('failed');
    expect(model.asked).toEqual([]);
  });
});

describe('what a turn keeps can always be sent again', () => {
  it('runs nothing of a reply that waits for tools and holds a request that was cut off', async () => {
    const edit = tool('edit_file', { changes: true });
    const model = modelOf(() => [
      ends('tool_use', [
        { kind: 'text', text: 'I will change it.' },
        asks('a', 'edit_file'),
        asks('b', 'edit_file', 'incomplete'),
      ]),
    ]);

    const outcome = await run(model, [edit]);

    expect(edit.ran).toEqual([]);
    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'max_tokens' });
    expect(outcome.messages).toStrictEqual([
      { role: 'assistant', parts: [{ kind: 'text', text: 'I will change it.' }] },
    ]);
    expect(outcome.invocations).toEqual([]);
  });

  it.each([
    ['two requests with one key', [asks('a', 'edit_file'), asks('a', 'edit_file')]],
    ['a request without a key', [asks('', 'edit_file')]],
  ])('fails, runs nothing and keeps only the text of a reply with %s', async (_name, requests) => {
    const edit = tool('edit_file', { changes: true });
    const model = modelOf(() => [
      ends('tool_use', [{ kind: 'text', text: 'Changing.' }, ...requests]),
    ]);

    const outcome = await run(model, [edit]);

    expect(edit.ran).toEqual([]);
    expect(outcome.end.kind).toBe('failed');
    expect(outcome.messages).toStrictEqual([
      { role: 'assistant', parts: [{ kind: 'text', text: 'Changing.' }] },
    ]);
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it.each([[[]], [[tool('read_file')]]])(
    'fails and keeps nothing of a reply that holds the result of a tool',
    async (tools) => {
      const model = modelOf(() => [
        ends('end', [
          { kind: 'text', text: 'Here.' },
          { kind: 'tool-result', result: { requestKey: 'x', content: 'made up', failed: false } },
        ]),
      ]);

      const outcome = await run(model, tools);

      expect(outcome.end.kind).toBe('failed');
      expect(outcome.messages).toEqual([]);
    },
  );

  it('keeps no reply that holds nothing but white space, also after a tool ran', async () => {
    const edit = tool('edit_file', { changes: true });

    const { outcome } = await turn(
      [{ steps: [{ tool: 'edit_file' }] }, { steps: [{ text: ' \n' }] }],
      [edit],
    );

    expect(outcome.messages.map((message) => message.role)).toEqual(['assistant', 'user']);

    const stop = new AbortController();
    const stopped = await turn(
      [{ steps: [{ tool: 'edit_file' }] }, { steps: [{ text: '\n\n' }, { text: 'more' }] }],
      [edit],
      {
        signal: stop.signal,
        onEvent: (event) => {
          if (event.type === 'model' && event.step === 1 && event.event.type === 'text') {
            stop.abort();
          }
        },
      },
    );
    expect(stopped.outcome.end).toStrictEqual({ kind: 'stopped' });
    expect(stopped.outcome.messages.map((message) => message.role)).toEqual(['assistant', 'user']);
  });

  it('leaves white space out of a reply that asks for tools', async () => {
    const model = modelOf((asked) =>
      asked === 0
        ? [ends('tool_use', [{ kind: 'text', text: '  ' }, asks('a', 'read_file')])]
        : [ends('end', [{ kind: 'text', text: 'Done.' }])],
    );

    const outcome = await run(model, [tool('read_file')]);

    expect(outcome.messages[0]?.parts.map((part) => part.kind)).toEqual(['tool-request']);
  });
});

describe('a stop is a stop', () => {
  it('runs no tool when the stop comes while its start is being told', async () => {
    const stop = new AbortController();
    const edit = tool('edit_file', { changes: true });

    const { outcome } = await turn([{ steps: [{ tool: 'edit_file' }] }], [edit], {
      signal: stop.signal,
      onEvent: async (event) => {
        if (event.type === 'tool-started') {
          stop.abort();
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      },
    });

    expect(edit.ran).toEqual([]);
    expect(states(outcome.invocations)).toEqual(['edit_file cancelled']);
    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
  });

  it('is not held open by a listener that never comes back after a stop', async () => {
    const stop = new AbortController();
    const read = tool('read_file');

    const { outcome } = await turn([{ steps: [{ tool: 'read_file' }] }], [read], {
      signal: stop.signal,
      onEvent: (event) => {
        if (event.type === 'tool-ended') {
          stop.abort();
          return new Promise(() => undefined);
        }
        return undefined;
      },
    });

    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it('does not take the answer of a tool that was stopped as a result', async () => {
    const stop = new AbortController();
    const polite = tool('run_command', {
      changes: true,
      run: (_input, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            resolve({ content: 'partial output' });
          });
          stop.abort();
        }),
    });

    const { outcome } = await turn([{ steps: [{ tool: 'run_command' }] }], [polite], {
      signal: stop.signal,
    });

    expect(states(outcome.invocations)).toEqual(['run_command interrupted']);
    expect(resultsOf(outcome.messages[1])[0]).toMatchObject({
      failed: true,
      content: 'Stopped by the person while it ran. What it had done until then is not known.',
    });
  });

  it('starts nothing that changes anything beside a tool that was stopped and has not ended', async () => {
    let release: (() => void) | undefined;
    const deaf = tool('run_command', {
      changes: true,
      timeoutMs: 15,
      run: () =>
        new Promise((resolve) => {
          release = () => {
            resolve({ content: 'late' });
          };
        }),
    });
    const edit = tool('edit_file', { changes: true });
    const read = tool('read_file');
    const unsettled = new Set<Promise<unknown>>();

    const first = await turn(
      [
        { steps: [{ tool: 'run_command' }, { tool: 'edit_file' }, { tool: 'read_file' }] },
        { steps: [{ text: 'Hm.' }] },
      ],
      [deaf, edit, read],
      { unsettled },
    );

    expect(states(first.outcome.invocations)).toEqual([
      'run_command interrupted',
      'edit_file refused',
      'read_file succeeded',
    ]);
    expect(resultsOf(first.outcome.messages[1])[1]?.content).toBe(
      'Not run: a tool that was stopped earlier has not ended yet, and this one changes something.',
    );
    expect(edit.ran).toEqual([]);

    // The same holds in the next turn of the conversation, until that run has ended.
    const second = await turn(
      [{ steps: [{ tool: 'edit_file' }] }, { steps: [{ text: 'Hm.' }] }],
      [deaf, edit, read],
      { unsettled },
    );
    expect(states(second.outcome.invocations)).toEqual(['edit_file refused']);

    release?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(unsettled.size).toBe(0);
    const third = await turn(
      [{ steps: [{ tool: 'edit_file' }] }, { steps: [{ text: 'Done.' }] }],
      [deaf, edit, read],
      { unsettled },
    );
    expect(states(third.outcome.invocations)).toEqual(['edit_file succeeded']);
  });
});

describe('the room for results', () => {
  const big = (bytes: number) =>
    tool('read_file', { run: () => Promise.resolve({ content: 'r'.repeat(bytes) }) });

  it('gives the results of one step no more room together than a step has', async () => {
    const { outcome } = await turn(
      [
        { steps: [{ tool: 'read_file' }, { tool: 'read_file' }, { tool: 'read_file' }] },
        { steps: [{ text: 'Ok.' }] },
      ],
      [big(1500)],
      { bounds: { maxStepResultBytes: 2900 } },
    );

    const contents = resultsOf(outcome.messages[1]).map((result) => result.content);
    expect(contents[0]).toHaveLength(1500);
    // The second is cut to what is left, and for the third next to nothing is.
    expect(contents[1]).toContain('[The result was cut here');
    expect(contents[2]).toBe(
      'The tool ran. Its result is left out: there is no room left for it in this step.',
    );
    expect(Buffer.byteLength(contents.join(''))).toBeLessThanOrEqual(2900);
    expect(resultsOf(outcome.messages[1]).every((result) => !result.failed)).toBe(true);
  });

  it('lets in no more than the model has room for after its last reply, and ends the turn when a reply would not fit', async () => {
    const { outcome, model } = await turn(
      [
        { steps: [{ tool: 'read_file' }], usage: { inputTokens: 100, outputTokens: 10 } },
        { steps: [{ tool: 'read_file' }], usage: { inputTokens: 2600, outputTokens: 10 } },
        { steps: [{ text: 'never asked' }] },
      ],
      [big(60_000)],
      { contextTokens: 3000, bounds: { replyReserveTokens: 500 } },
    );

    // After the first reply 2,390 tokens are free, which is counted as 7,170 bytes.
    const first = resultsOf(outcome.messages[1])[0]?.content ?? '';
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(7170);
    expect(Buffer.byteLength(first)).toBeGreaterThan(6000);
    expect(first).toContain('[The result was cut here');
    // So the second request fits and is made. After its reply nothing is free:
    // its result is named and left out, and no third request is made.
    expect(model.asked).toHaveLength(2);
    expect(resultsOf(outcome.messages[3])[0]).toStrictEqual({
      requestKey: 'r1-0',
      content: 'The tool ran. Its result is left out: there is no room left for it in this step.',
      failed: false,
    });
    expect(outcome.end).toStrictEqual({ kind: 'bound', bound: 'context' });
    expect(sendable(outcome.messages)).toBeUndefined();
  });
});

describe('bounds and order', () => {
  it('takes a bound that is no whole number above zero as not given', async () => {
    const read = tool('read_file', {
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { content: 'ok' };
      },
    });

    const { outcome } = await turn(
      [{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'Done.' }] }],
      [read],
      {
        bounds: {
          maxSteps: Number.NaN,
          maxParallel: 0,
          maxFailedSteps: -1,
          toolTimeoutMs: Number.POSITIVE_INFINITY,
          maxResultBytes: 1.5,
        },
      },
    );

    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
    expect(states(outcome.invocations)).toEqual(['read_file succeeded']);
  });

  it('does not end a tool at once whose own time is longer than a timer takes', async () => {
    const slow = tool('read_file', {
      timeoutMs: Number.MAX_SAFE_INTEGER,
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { content: 'ok' };
      },
    });

    const { outcome } = await turn(
      [{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'Done.' }] }],
      [slow],
    );

    expect(states(outcome.invocations)).toEqual(['read_file succeeded']);
  });

  it('records what was asked in the order it was asked, whichever ended first', async () => {
    const wait = (ms: number) => () =>
      new Promise<ToolOutcome>((resolve) => {
        setTimeout(() => {
          resolve({ content: 'ok' });
        }, ms);
      });
    const slow = tool('slow', { run: wait(25) });
    const fast = tool('fast', { run: wait(1) });

    const { outcome } = await turn(
      [{ steps: [{ tool: 'slow' }, { tool: 'fast' }] }, { steps: [{ text: 'Done.' }] }],
      [slow, fast],
    );

    expect(states(outcome.invocations)).toEqual(['slow succeeded', 'fast succeeded']);
  });

  it('gives the counts of the last reply only when the turn ended with it', async () => {
    const stop = new AbortController();
    const read = tool('read_file');

    const { outcome } = await turn(
      [
        { steps: [{ tool: 'read_file' }], usage: { inputTokens: 10, outputTokens: 2 } },
        { steps: [{ text: 'So ' }, { text: 'then.' }] },
      ],
      [read],
      {
        signal: stop.signal,
        onEvent: (event) => {
          if (event.type === 'model' && event.step === 1 && event.event.type === 'text') {
            stop.abort();
          }
        },
      },
    );

    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
    expect(outcome).not.toHaveProperty('usage');
  });
});

describe('a result told as given whole', () => {
  const noting = (bytes: number, told: string[]) => {
    let made = 0;
    return tool('read_file', {
      run: () => {
        const name = `result ${String(made)}`;
        made += 1;
        return Promise.resolve({
          content: 'r'.repeat(bytes),
          delivered: () => {
            told.push(name);
          },
        });
      },
    });
  };

  it('is told once, after the step, when it goes to the model as the tool gave it', async () => {
    const told: string[] = [];
    const { outcome } = await turn(
      [{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'Ok.' }] }],
      [noting(100, told)],
    );

    expect(told).toEqual(['result 0']);
    expect(resultsOf(outcome.messages[1])[0]?.content).toHaveLength(100);
  });

  it('is not told when it was cut or left out for the room of a step', async () => {
    const told: string[] = [];
    await turn(
      [
        { steps: [{ tool: 'read_file' }, { tool: 'read_file' }, { tool: 'read_file' }] },
        { steps: [{ text: 'Ok.' }] },
      ],
      [noting(1500, told)],
      { bounds: { maxStepResultBytes: 2600 } },
    );

    expect(told).toEqual(['result 0']);
  });

  it('is not told when it was larger than one result may be', async () => {
    const told: string[] = [];
    await turn(
      [{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'Ok.' }] }],
      [noting(5000, told)],
      { bounds: { maxResultBytes: 2048 } },
    );

    expect(told).toEqual([]);
  });

  it('is not told for a tool that failed', async () => {
    const told: string[] = [];
    const failing = tool('read_file', {
      run: () =>
        Promise.resolve({
          content: 'Not read.',
          failed: true,
          delivered: () => {
            told.push('failed');
          },
        }),
    });
    await turn([{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'Ok.' }] }], [failing]);

    expect(told).toEqual([]);
  });

  it('gives the result all the same when telling it breaks', async () => {
    const breaking = tool('read_file', {
      run: () =>
        Promise.resolve({
          content: 'the lines',
          delivered: () => {
            throw new Error('broken');
          },
        }),
    });
    const { outcome } = await turn(
      [{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'Ok.' }] }],
      [breaking],
    );

    expect(resultsOf(outcome.messages[1])[0]).toStrictEqual({
      requestKey: 'r0-0',
      content: 'the lines',
      failed: false,
    });
    expect(outcome.end).toMatchObject({ kind: 'reply' });
  });
});

describe('the room for results, counted on what is given', () => {
  const sixteen = Array.from({ length: 16 }, () => ({ tool: 'read_file' }));
  const sizes = (message: ChatMessage | undefined) =>
    resultsOf(message).map((result) => Buffer.byteLength(result.content));
  const sum = (numbers: readonly number[]) => numbers.reduce((total, one) => total + one, 0);

  it.each([
    ['failed', true],
    ['succeeded', false],
  ])('keeps sixteen %s results within the room of a step', async (_, failed) => {
    const long = tool('read_file', {
      run: () => Promise.resolve({ content: 'w'.repeat(3000), failed }),
    });
    const { outcome } = await turn([{ steps: sixteen }, { steps: [{ text: 'Ok.' }] }], [long], {
      bounds: { maxStepResultBytes: 16 * 256, maxResultBytes: 2048 },
    });

    const given = sizes(outcome.messages[1]);
    expect(given).toHaveLength(16);
    expect(given.every((size) => size > 0 && size <= 2048)).toBe(true);
    expect(sum(given)).toBeLessThanOrEqual(16 * 256);
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it('gives each request a short result of its own when no room is left at all', async () => {
    const long = tool('read_file', {
      run: () => Promise.resolve({ content: 'Not read: '.concat('w'.repeat(3000)), failed: true }),
    });
    const { outcome } = await turn(
      [
        { steps: sixteen, usage: { inputTokens: 2600, outputTokens: 10 } },
        { steps: [{ text: 'never asked' }] },
      ],
      [long],
      { contextTokens: 3000, bounds: { replyReserveTokens: 500 } },
    );

    const results = resultsOf(outcome.messages[1]);
    expect(results).toHaveLength(16);
    expect(results.every((result) => result.content.startsWith('Not read: '))).toBe(true);
    // No more than the least for each: that is all the room there is over.
    expect(sizes(outcome.messages[1]).every((size) => size <= 256)).toBe(true);
    expect(outcome.end).toStrictEqual({ kind: 'bound', bound: 'context' });
  });

  it('does not let an early result take what a later one needs', async () => {
    let made = 0;
    const uneven = tool('read_file', {
      run: () => {
        made += 1;
        return Promise.resolve({ content: made === 1 ? 'w'.repeat(4000) : 'short' });
      },
    });
    const { outcome } = await turn(
      [
        { steps: [{ tool: 'read_file' }, { tool: 'read_file' }, { tool: 'read_file' }] },
        { steps: [{ text: 'Ok.' }] },
      ],
      [uneven],
      { bounds: { maxStepResultBytes: 2000 } },
    );

    const contents = resultsOf(outcome.messages[1]).map((result) => result.content);
    expect(contents[0]).toContain('[The result was cut here');
    expect(contents.slice(1)).toEqual(['short', 'short']);
    expect(Buffer.byteLength(contents.join(''))).toBeLessThanOrEqual(2000);
  });
});

describe('a model that goes silent', () => {
  /** A model that sends some events and then nothing, until it is given up. */
  function stalling(replies: readonly (readonly ModelEvent[] | 'stall-after-text' | 'stall')[]) {
    const seen = { asked: 0, givenUp: 0 };
    const model: Model = {
      async *stream(request): AsyncIterable<ModelEvent> {
        const reply = replies[seen.asked] ?? 'stall';
        seen.asked += 1;
        await Promise.resolve();
        if (typeof reply !== 'string') {
          yield* reply;
          return;
        }
        if (reply === 'stall-after-text') {
          yield { type: 'text', text: 'Half a' };
        }
        await new Promise<void>((resolve) => {
          request.signal.addEventListener(
            'abort',
            () => {
              seen.givenUp += 1;
              resolve();
            },
            { once: true },
          );
        });
      },
    };
    return Object.assign(model, { seen });
  }
  const quick = { bounds: { modelSilenceMs: 40 } };

  it('ends the turn as a failure of the model when nothing ever comes', async () => {
    const model = stalling(['stall']);

    const outcome = await run(model, [], quick);

    expect(outcome.end).toMatchObject({ kind: 'failed', error: { kind: 'connection' } });
    expect(outcome.end.kind === 'failed' && outcome.end.error).toBeInstanceOf(ModelError);
    expect(outcome.messages).toEqual([]);
    expect(model.seen).toEqual({ asked: 1, givenUp: 1 });
  });

  it('ends it too when the model stops in the middle of a reply, and keeps nothing of that reply', async () => {
    const model = stalling(['stall-after-text']);

    const outcome = await run(model, [], quick);

    expect(outcome.end).toMatchObject({ kind: 'failed', error: { kind: 'connection' } });
    expect(outcome.messages).toEqual([]);
    expect(model.seen.givenUp).toBe(1);
  });

  it('keeps what a tool did before, and asks nothing again by itself', async () => {
    const edit = tool('edit_file', { changes: true });
    const model = stalling([[ends('tool_use', [asks('k1', 'edit_file')])], 'stall']);

    const outcome = await run(model, [edit], quick);

    expect(outcome.end).toMatchObject({ kind: 'failed', error: { kind: 'connection' } });
    expect(edit.ran).toHaveLength(1);
    expect(states(outcome.invocations)).toEqual(['edit_file succeeded']);
    expect(outcome.messages).toHaveLength(2);
    expect(sendable(outcome.messages)).toBeUndefined();
    expect(model.seen.asked).toBe(2);
  });

  it('does not count the time a tool takes, nor a reply that keeps coming', async () => {
    const slow = tool('read_file', {
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        return { content: 'ok' };
      },
    });
    const model: Model = {
      async *stream(request): AsyncIterable<ModelEvent> {
        if (request.messages.length === 1) {
          yield ends('tool_use', [asks('k1', 'read_file')]);
          return;
        }
        for (let piece = 0; piece < 6; piece += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          yield { type: 'text', text: 'word ' };
        }
        yield ends('end', [{ kind: 'text', text: 'word word word word word word ' }]);
      },
    };

    // The tool and the whole reply take longer than this, and each piece far less.
    const outcome = await run(model, [slow], { bounds: { modelSilenceMs: 500 } });

    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
  });

  it('is a stop, and no failure, when the person stops it while it is silent', async () => {
    const model = stalling(['stall']);
    const stop = new AbortController();
    setTimeout(() => {
      stop.abort();
    }, 10);

    const outcome = await run(model, [], { signal: stop.signal, bounds: { modelSilenceMs: 5000 } });

    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
    expect(model.seen.givenUp).toBe(1);
  });
});

describe('a change the person approves first', () => {
  /** A tool that works out a change, and notes when it was worked out and when it was made. */
  function editing(
    more: {
      prepare?: (signal: AbortSignal) => Promise<unknown>;
      apply?: () => Promise<ToolOutcome>;
      timeoutMs?: number;
      /** The edits of one file in a row are one change, without those whose text is `wrong`. */
      joined?: boolean;
    } = {},
  ) {
    const log: string[] = [];
    const made: Tool = {
      ...(more.joined === true ? { joins: (before, input) => before.path === input.path } : {}),
      definition: { name: 'edit_file', description: 'Edits.', inputSchema: { type: 'object' } },
      changes: true,
      ...(more.timeoutMs === undefined ? {} : { timeoutMs: more.timeoutMs }),
      run: () => {
        log.push('run');
        return Promise.resolve({ content: 'never' });
      },
      prepare: async (input, signal, others = []) => {
        log.push('prepared');
        if (more.prepare !== undefined) {
          return (await more.prepare(signal)) as ToolOutcome;
        }
        if (more.joined === true) {
          const all = [input, ...others].map(({ text }) => text);
          const fit = all.filter((text) => text !== 'wrong');
          const wrong = { content: 'Not edited: it does not fit.', failed: true };
          return {
            ask: fit,
            leftOut: new Map(
              all.flatMap((text, at) => (text === 'wrong' ? [[at, wrong] as const] : [])),
            ),
            apply: () => {
              log.push(`applied ${fit.join(' ')}`);
              return Promise.resolve({ content: 'Edited a.ts.', summary: 'made' });
            },
          };
        }
        return {
          ask: { path: 'a.ts', input },
          apply: async () => {
            log.push('applied');
            return more.apply === undefined ? { content: 'Edited a.ts.' } : more.apply();
          },
        };
      },
    };
    return Object.assign(made, { log });
  }
  const ASKS: readonly ScriptedReply[] = [
    { steps: [{ tool: 'edit_file', input: { path: 'a.ts' } }] },
    { steps: [{ text: 'Done.' }] },
  ];
  const answering = (decision: ApprovalDecision) => {
    const asked: ApprovalRequest[] = [];
    const approve = (request: ApprovalRequest): Promise<ApprovalDecision> => {
      asked.push(request);
      return Promise.resolve(decision);
    };
    return Object.assign(approve, { asked });
  };

  it('is worked out, shown to the person, and made after their yes', async () => {
    const edit = editing();
    const approve = answering({ accept: true });

    const { outcome } = await turn(ASKS, [edit], { approve });

    expect(edit.log).toEqual(['prepared', 'applied']);
    expect(approve.asked).toMatchObject([
      { key: 'r0-0', name: 'edit_file', step: 0, ask: { path: 'a.ts', input: { path: 'a.ts' } } },
    ]);
    expect(resultsOf(outcome.messages[1])).toStrictEqual([
      { requestKey: 'r0-0', content: 'Edited a.ts.', failed: false },
    ]);
    expect(states(outcome.invocations)).toEqual(['edit_file succeeded']);
  });

  const edits = (...wanted: readonly (readonly [string, string])[]): ScriptedReply => ({
    steps: wanted.map(([path, text]) => ({ tool: 'edit_file', input: { path, text } })),
  });
  const DONE: ScriptedReply = { steps: [{ text: 'Done.' }] };
  const AS_ONE =
    'Part of one change with an earlier edit of this file, the first in this row that fits: the result of that one counts for this one too.';

  it('is asked about once for all edits of one file in a row, and for no others', async () => {
    const edit = editing({ joined: true });
    const approve = answering({ accept: true });

    const { outcome, events } = await turn(
      [
        edits(['a.ts', 'one'], ['a.ts', 'two'], ['b.ts', 'three'], ['a.ts', 'four']),
        // What is asked for after the yes is not covered by it.
        edits(['a.ts', 'five']),
        DONE,
      ],
      [edit],
      { approve },
    );

    expect(approve.asked.map(({ key, ask }) => [key, ask])).toEqual([
      ['r0-0', ['one', 'two']],
      ['r0-2', ['three']],
      ['r0-3', ['four']],
      ['r1-0', ['five']],
    ]);
    expect(edit.log.filter((line) => line !== 'prepared')).toEqual([
      'applied one two',
      'applied three',
      'applied four',
      'applied five',
    ]);
    expect(resultsOf(outcome.messages[1]).map(({ content }) => content)).toEqual([
      'Edited a.ts.',
      AS_ONE,
      'Edited a.ts.',
      'Edited a.ts.',
    ]);
    expect(events.filter((event) => event.type === 'tool-ended').slice(0, 2)).toMatchObject([
      { invocation: { key: 'r0-0' }, summary: 'made' },
      { invocation: { key: 'r0-1' }, summary: 'as one with the step before it' },
    ]);
  });

  it('is not made at all when the person says no to several edits', async () => {
    const edit = editing({ joined: true });

    const { outcome } = await turn([edits(['a.ts', 'one'], ['a.ts', 'two']), DONE], [edit], {
      approve: answering({ accept: false }),
    });

    expect(edit.log).toEqual(['prepared']);
    expect(states(outcome.invocations)).toEqual(['edit_file refused', 'edit_file refused']);
    expect(resultsOf(outcome.messages[1])).toMatchObject([
      { content: expect.stringContaining('refused this change') as string, failed: true },
      { content: AS_ONE, failed: true },
    ]);
  });

  it('asks only about those of several edits that fit, and tells the model of each other one', async () => {
    const edit = editing({ joined: true });
    const approve = answering({ accept: true });

    const { outcome, events } = await turn(
      [edits(['a.ts', 'wrong'], ['a.ts', 'one'], ['a.ts', 'wrong'], ['a.ts', 'two']), DONE],
      [{ ...edit, target: () => 'a.ts' }],
      { approve },
    );

    expect(approve.asked).toMatchObject([{ key: 'r0-1', ask: ['one', 'two'] }]);
    expect(resultsOf(outcome.messages[1])).toStrictEqual([
      { requestKey: 'r0-0', content: 'Not edited: it does not fit.', failed: true },
      { requestKey: 'r0-1', content: 'Edited a.ts.', failed: false },
      { requestKey: 'r0-2', content: 'Not edited: it does not fit.', failed: true },
      { requestKey: 'r0-3', content: AS_ONE, failed: false },
    ]);
    // A chat that is opened again knows which file each of them was about.
    expect(events.filter((event) => event.type === 'tool-started')).toMatchObject([
      { key: 'r0-0', target: 'a.ts' },
      { key: 'r0-2', target: 'a.ts' },
      { key: 'r0-1', target: 'a.ts' },
    ]);
  });

  /** A tool whose changes are asked about together, but for a file named `hook`. It fails on `gone`. */
  function files(failing = 'none') {
    const made: string[] = [];
    const tool: Tool = {
      definition: { name: 'create_file', description: 'Makes.', inputSchema: { type: 'object' } },
      changes: true,
      run: () => Promise.resolve({ content: 'never' }),
      target: ({ path }) => String(path),
      askedTogether: (ask) => ask !== 'hook',
      prepare: ({ path }) =>
        Promise.resolve(
          path === 'gone'
            ? { content: 'Not made.', failed: true }
            : {
                ask: path,
                apply: () => {
                  const failed = path === failing;
                  made.push(...(failed ? [] : [String(path)]));
                  return Promise.resolve({ content: failed ? 'Changed since.' : 'Made.', failed });
                },
              },
        ),
    };
    return Object.assign(tool, { made });
  }
  const writes = (...paths: readonly string[]): ScriptedReply => ({
    steps: paths.map((path) => ({ tool: 'create_file', input: { path } })),
  });
  /** Gives the same decision for everything that is asked at once, and keeps what each question held. */
  const answeringAll = (decision: ApprovalDecision) => {
    const asked: unknown[][] = [];
    const approve = (
      first: ApprovalRequest,
      _: AbortSignal,
      more: readonly ApprovalRequest[],
    ): Promise<readonly ApprovalDecision[]> => {
      asked.push([first, ...more].map(({ ask }) => ask));
      return Promise.resolve([decision, ...more.map(() => decision)]);
    };
    return Object.assign(approve, { asked });
  };

  it('is asked about together with those of other files right after it, but for what needs its own question', async () => {
    const tool = files('b');
    const approve = answeringAll({ accept: true });

    const { outcome } = await turn(
      [writes('a', 'gone', 'b', 'c', 'hook', 'd', 'e', 'd'), DONE],
      [tool],
      { approve },
    );

    expect(approve.asked).toEqual([['a', 'b', 'c'], ['hook'], ['d', 'e'], ['d']]);
    // One that changed while the question waited is left, and the others are made.
    expect(tool.made).toEqual(['a', 'c', 'hook', 'd', 'e', 'd']);
    expect(resultsOf(outcome.messages[1]).map(({ content }) => content)).toEqual([
      'Made.',
      'Not made.',
      'Changed since.',
      ...['Made.', 'Made.', 'Made.', 'Made.', 'Made.'],
    ]);
  });

  it('is not made, and nor is any other asked about with it, after one no', async () => {
    const tool = files();
    const approve = answeringAll({ accept: false, said: 'no', meant: 'no' });

    const { outcome } = await turn([writes('a', 'b', 'c'), DONE], [tool], { approve });

    expect(approve.asked).toEqual([['a', 'b', 'c']]);
    expect(tool.made).toEqual([]);
    expect(states(outcome.invocations)).toEqual(Array(3).fill('create_file refused'));
  });

  it('is not made when it may no longer go ahead after the yes, and the model is told why', async () => {
    const edit = editing();
    const order: string[] = [];
    const approve = (): Promise<ApprovalDecision> => {
      order.push('approved');
      return Promise.resolve({ accept: true });
    };
    const beforeChange = (): Promise<string> => {
      order.push('asked');
      return Promise.resolve('the chat was taken over in another window');
    };

    const { outcome } = await turn(ASKS, [edit], { approve, beforeChange });

    expect(order).toEqual(['approved', 'asked']);
    expect(edit.log).toEqual(['prepared']);
    expect(resultsOf(outcome.messages[1])).toStrictEqual([
      {
        requestKey: 'r0-0',
        content: 'Not applied: the chat was taken over in another window. Nothing was changed.',
        failed: true,
      },
    ]);
  });

  it('is not made when the person refuses, and the model is told so', async () => {
    const edit = editing();

    const { outcome, events } = await turn(ASKS, [edit], {
      approve: answering({ accept: false }),
    });

    expect(edit.log).toEqual(['prepared']);
    expect(resultsOf(outcome.messages[1])).toStrictEqual([
      {
        requestKey: 'r0-0',
        content: 'Not applied: the person refused this change. Nothing was changed.',
        failed: true,
      },
    ]);
    expect(states(outcome.invocations)).toEqual(['edit_file refused']);
    expect(events.find((event) => event.type === 'tool-ended')).toMatchObject({
      summary: 'refused',
    });
    // The model goes on after a refusal.
    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
  });

  it('gives the model the reason when one comes with the refusal', async () => {
    const edit = editing();

    const { outcome } = await turn(ASKS, [edit], {
      approve: answering({ accept: false, why: 'the file has unsaved changes in the editor' }),
    });

    expect(resultsOf(outcome.messages[1])[0]?.content).toBe(
      'Not applied: the file has unsaved changes in the editor. Nothing was changed.',
    );
    expect(edit.log).toEqual(['prepared']);
  });

  it.each([
    ['nothing', undefined],
    ['a word', 'accept'],
    ['a yes that is no plain yes', { accept: 'true' }],
    ['a number', { accept: 1 }],
  ])('takes %s for an answer as no yes', async (_, answer) => {
    const edit = editing();

    const { outcome } = await turn(ASKS, [edit], {
      approve: () => Promise.resolve(answer as unknown as ApprovalDecision),
    });

    expect(edit.log).toEqual(['prepared']);
    expect(states(outcome.invocations)).toEqual(['edit_file refused']);
  });

  it('makes nothing where nobody can be asked', async () => {
    const edit = editing();

    const { outcome } = await turn(ASKS, [edit]);

    expect(edit.log).toEqual(['prepared']);
    expect(resultsOf(outcome.messages[1])[0]).toMatchObject({
      content:
        'Not applied: a change needs the approval of the person, and nobody can be asked here.',
      failed: true,
    });
  });

  it('makes nothing when asking breaks', async () => {
    const edit = editing();

    const { outcome } = await turn(ASKS, [edit], {
      approve: () => {
        throw new Error('C:\\secret\\path');
      },
    });

    expect(edit.log).toEqual(['prepared']);
    expect(resultsOf(outcome.messages[1])[0]?.content).toBe(
      'Not applied: the person could not be asked. Nothing was changed.',
    );
  });

  it('asks nobody when the tool finds the change cannot be made', async () => {
    const edit = editing({
      prepare: () => Promise.resolve({ content: 'Not edited: read it again.', failed: true }),
    });
    const approve = answering({ accept: true });

    const { outcome } = await turn(ASKS, [edit], { approve });

    expect(approve.asked).toEqual([]);
    expect(resultsOf(outcome.messages[1])).toStrictEqual([
      { requestKey: 'r0-0', content: 'Not edited: read it again.', failed: true },
    ]);
    expect(states(outcome.invocations)).toEqual(['edit_file failed']);
  });

  it('waits for the person longer than a tool may take', async () => {
    const edit = editing({ timeoutMs: 30 });

    const { outcome } = await turn(ASKS, [edit], {
      approve: async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { accept: true };
      },
    });

    expect(edit.log).toEqual(['prepared', 'applied']);
    expect(states(outcome.invocations)).toEqual(['edit_file succeeded']);
  });

  it('is not made when the turn is stopped while the person is asked, whatever is answered then', async () => {
    const edit = editing();
    const stop = new AbortController();
    const seen: boolean[] = [];

    const { outcome } = await turn(ASKS, [edit], {
      signal: stop.signal,
      approve: async (_, signal) => {
        signal.addEventListener('abort', () => seen.push(true), { once: true });
        stop.abort();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { accept: true };
      },
    });

    expect(edit.log).toEqual(['prepared']);
    expect(seen).toEqual([true]);
    expect(states(outcome.invocations)).toEqual(['edit_file cancelled']);
    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it('is not made when the stop and the yes come together', async () => {
    const edit = editing();
    const stop = new AbortController();

    const { outcome } = await turn(ASKS, [edit], {
      signal: stop.signal,
      approve: () => {
        stop.abort();
        return Promise.resolve({ accept: true });
      },
    });

    expect(edit.log).toEqual(['prepared']);
    expect(states(outcome.invocations)).toEqual(['edit_file cancelled']);
  });

  it('is told as it really ended when the turn is stopped while it is made', async () => {
    const stop = new AbortController();
    const edit = editing({
      apply: async () => {
        stop.abort();
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { content: 'Edited a.ts.' };
      },
    });

    const { outcome } = await turn(ASKS, [edit], {
      signal: stop.signal,
      approve: answering({ accept: true }),
    });

    // The change was made, and that is what is kept: no "outcome not known".
    expect(resultsOf(outcome.messages[1])).toStrictEqual([
      { requestKey: 'r0-0', content: 'Edited a.ts.', failed: false },
    ]);
    expect(states(outcome.invocations)).toEqual(['edit_file succeeded']);
    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
  });

  it('is told as not known when making it takes longer than it may', async () => {
    const edit = editing({
      timeoutMs: 30,
      apply: () => new Promise<ToolOutcome>(() => undefined),
    });

    const { outcome } = await turn(ASKS, [edit], { approve: answering({ accept: true }) });

    expect(states(outcome.invocations)).toEqual(['edit_file interrupted']);
    expect(resultsOf(outcome.messages[1])[0]?.content).toContain('is not known');
  });

  it('is told as not known when making it breaks', async () => {
    const edit = editing({
      apply: () => Promise.reject(new Error('C:\\secret\\path')),
    });

    const { outcome } = await turn(ASKS, [edit], { approve: answering({ accept: true }) });

    expect(resultsOf(outcome.messages[1])[0]).toStrictEqual({
      requestKey: 'r0-0',
      content:
        'The tool failed while it made the change. What it had done until then is not known.',
      failed: true,
    });
  });

  it('says that nothing was changed when working it out breaks or takes too long', async () => {
    const breaking = editing({ prepare: () => Promise.reject(new Error('broken')) });
    const slow = editing({
      timeoutMs: 30,
      prepare: () => new Promise(() => undefined),
    });

    const first = await turn(ASKS, [breaking], { approve: answering({ accept: true }) });
    const second = await turn(ASKS, [slow], { approve: answering({ accept: true }) });

    expect(resultsOf(first.outcome.messages[1])[0]?.content).toBe(
      'The tool failed. Nothing was changed.',
    );
    expect(resultsOf(second.outcome.messages[1])[0]?.content).toBe(
      'Not applied: working out the change took longer than it may. Nothing was changed.',
    );
  });

  it('asks about one change at a time, in the order the model asked, after the reads before it', async () => {
    const order: string[] = [];
    const read = tool('read_file', {
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('read');
        return { content: 'ok' };
      },
    });
    const edit = editing();
    let open = 0;

    await turn(
      [
        { steps: [{ tool: 'read_file' }, { tool: 'edit_file' }, { tool: 'edit_file' }] },
        { steps: [{ text: 'Done.' }] },
      ],
      [read, edit],
      {
        approve: async (asked) => {
          open += 1;
          order.push(`asked ${asked.key} with ${String(open)} open`);
          await new Promise((resolve) => setTimeout(resolve, 10));
          open -= 1;
          return { accept: true };
        },
      },
    );

    expect(order).toEqual(['read', 'asked r0-1 with 1 open', 'asked r0-2 with 1 open']);
    expect(edit.log).toEqual(['prepared', 'applied', 'prepared', 'applied']);
  });

  it('is not made when the stop comes after the yes and before the change begins', async () => {
    const edit = editing();
    const stop = new AbortController();

    const { outcome } = await turn(ASKS, [edit], {
      signal: stop.signal,
      // The yes wins the wait, and the stop lands before it is acted on.
      approve: () =>
        ({
          then: (resolve: (decision: ApprovalDecision) => void) => {
            resolve({ accept: true });
            queueMicrotask(() => {
              stop.abort();
            });
          },
        }) as unknown as Promise<ApprovalDecision>,
    });

    expect(edit.log).toEqual(['prepared']);
    expect(states(outcome.invocations)).toEqual(['edit_file cancelled']);
  });

  it.each([1, 2, 3, 4, 5, 6])(
    'is never begun once the turn is stopped, however late the stop comes: %i steps after the yes',
    async (hops) => {
      const stop = new AbortController();
      const seen: boolean[] = [];
      const edit = editing({
        apply: () => {
          seen.push(stop.signal.aborted);
          return Promise.resolve({ content: 'Edited a.ts.' });
        },
      });

      await turn(ASKS, [edit], {
        signal: stop.signal,
        approve: () =>
          ({
            then: (resolve: (decision: ApprovalDecision) => void) => {
              resolve({ accept: true });
              let left = hops;
              const hop = (): void => {
                left -= 1;
                if (left === 0) {
                  stop.abort();
                } else {
                  queueMicrotask(hop);
                }
              };
              queueMicrotask(hop);
            },
          }) as unknown as Promise<ApprovalDecision>,
      });

      // Either it was not begun, or it began before the stop.
      expect(seen.every((stopped) => !stopped)).toBe(true);
    },
  );

  it('ends the wait for the person at a stop, when no answer ever comes', async () => {
    const edit = editing();
    const stop = new AbortController();
    setTimeout(() => {
      stop.abort();
    }, 20);

    const { outcome } = await turn(ASKS, [edit], {
      signal: stop.signal,
      approve: () => new Promise<ApprovalDecision>(() => undefined),
    });

    expect(edit.log).toEqual(['prepared']);
    expect(states(outcome.invocations)).toEqual(['edit_file cancelled']);
    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
  });

  it('leaves the working out behind at a stop, and makes nothing of what it gives later', async () => {
    const stop = new AbortController();
    const edit = editing();
    const late = editing({
      prepare: async () => {
        stop.abort();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          ask: {},
          apply: () => {
            late.log.push('applied');
            return Promise.resolve({ content: 'never' });
          },
        };
      },
    });
    const approve = answering({ accept: true });

    const { outcome } = await turn(ASKS, [late], { signal: stop.signal, approve });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(late.log).toEqual(['prepared']);
    expect(approve.asked).toEqual([]);
    expect(resultsOf(outcome.messages[1])[0]?.content).toBe(
      'Not applied: the person stopped the turn first. Nothing was changed.',
    );
    expect(edit.log).toEqual([]);
  });

  it('starts no other change beside one that is still being made past its time', async () => {
    let calls = 0;
    const edit = editing({
      timeoutMs: 30,
      apply: () => {
        calls += 1;
        return calls === 1
          ? new Promise<ToolOutcome>(() => undefined)
          : Promise.resolve({ content: 'Edited a.ts.' });
      },
    });

    const { outcome } = await turn(
      [{ steps: [{ tool: 'edit_file' }, { tool: 'edit_file' }] }, { steps: [{ text: 'Done.' }] }],
      [edit],
      { approve: answering({ accept: true }) },
    );

    expect(states(outcome.invocations)).toEqual(['edit_file interrupted', 'edit_file refused']);
    expect(edit.log).toEqual(['prepared', 'applied']);
  });

  it('runs alone and in order also when the tool says it changes nothing', async () => {
    const order: string[] = [];
    const read = tool('read_file', {
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('read');
        return { content: 'ok' };
      },
    });
    const edit = Object.assign(editing(), { changes: false });

    await turn(
      [{ steps: [{ tool: 'read_file' }, { tool: 'edit_file' }] }, { steps: [{ text: 'Done.' }] }],
      [read, edit],
      {
        approve: () => {
          order.push('asked');
          return Promise.resolve({ accept: true });
        },
      },
    );

    expect(order).toEqual(['read', 'asked']);
  });

  it.each([
    ['nothing', null],
    ['a text', 'done'],
    ['a function', () => undefined],
    ['what is no function to make it with', { ask: {}, apply: 5 }],
  ])('takes %s from the working out as a failure, and makes nothing', async (_, answer) => {
    const edit = editing({ prepare: () => Promise.resolve(answer) });
    const approve = answering({ accept: true });

    const { outcome } = await turn(ASKS, [edit], { approve });

    expect(approve.asked).toEqual([]);
    expect(resultsOf(outcome.messages[1])[0]).toMatchObject({
      content: 'The tool failed. Nothing was changed.',
      failed: true,
    });
  });

  it('does not say that nothing was changed when the making of it answers with nothing', async () => {
    const edit = editing({ apply: () => Promise.resolve(undefined as unknown as ToolOutcome) });

    const { outcome } = await turn(ASKS, [edit], { approve: answering({ accept: true }) });

    expect(resultsOf(outcome.messages[1])[0]?.content).toBe(
      'The tool failed while it made the change. What it had done until then is not known.',
    );
  });

  it('takes an answer that is only a word as a refusal, also the word of a stop', async () => {
    const edit = editing();

    const { outcome } = await turn(ASKS, [edit], {
      approve: () => Promise.resolve('aborted' as unknown as ApprovalDecision),
    });

    expect(states(outcome.invocations)).toEqual(['edit_file refused']);
    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
  });

  it('ends the turn when the person refuses every change of several steps in a row', async () => {
    const edit = editing();
    const asking: ScriptedReply = { steps: [{ tool: 'edit_file' }] };

    const { outcome } = await turn([asking, asking, asking, asking, asking, asking], [edit], {
      approve: answering({ accept: false }),
      bounds: { maxFailedSteps: 3 },
    });

    // A model that keeps proposing what the person refuses is stopped like one whose tools keep failing.
    expect(outcome.end).toStrictEqual({ kind: 'bound', bound: 'failed-steps' });
    expect(edit.log).toEqual(['prepared', 'prepared', 'prepared']);
  });

  it.each([
    // A talk about a command is no row of failures. A model that goes on after a no is.
    ['other', { kind: 'reply', reason: 'end' }],
    ['unread', { kind: 'reply', reason: 'end' }],
    ['no', { kind: 'bound', bound: 'failed-steps' }],
  ] as const)('goes on or ends after answers in words that mean %s', async (meant, end) => {
    const asking: ScriptedReply = { steps: [{ tool: 'edit_file' }] };

    const { outcome } = await turn(
      [asking, asking, asking, { steps: [{ text: 'Done.' }] }],
      [editing()],
      {
        approve: answering({ accept: false, said: 'what is it for?', meant }),
        bounds: { maxFailedSteps: 3 },
      },
    );

    expect(outcome.end).toStrictEqual(end);
  });

  it('keeps what the person answered beside the result, and whether it was a yes', async () => {
    const answers: ApprovalDecision[] = [
      { accept: false, said: 'not that one', meant: 'no' },
      { accept: true, said: 'go' },
      { accept: true },
    ];
    const asking: ScriptedReply = { steps: [{ tool: 'edit_file' }] };

    const { outcome } = await turn(
      [asking, asking, asking, { steps: [{ text: 'Done.' }] }],
      [editing()],
      { approve: () => Promise.resolve(answers.shift() ?? { accept: false }) },
    );

    const kept = outcome.messages.flatMap(resultsOf).map(({ said, agreed }) => [said, agreed]);
    expect(kept).toEqual([
      ['not that one', undefined],
      ['go', true],
      [undefined, undefined],
    ]);
  });

  it.each<[string, ApprovalDecision]>([
    ...(['no', 'other', 'unread'] as const).map((meant): [string, ApprovalDecision] => [
      meant,
      { accept: false, said: 'wait', meant },
    ]),
    ['something that is not answered yet', { accept: false, unanswered: true }],
  ])(
    'changes nothing more in a step once the person answered a command with %s, and still reads',
    async (_, decision) => {
      const edit = editing();
      const read = tool('read_file');
      let asked = 0;

      const { outcome } = await turn(
        [
          { steps: [{ tool: 'edit_file' }, { tool: 'read_file' }, { tool: 'edit_file' }] },
          { steps: [{ text: 'Done.' }] },
        ],
        [edit, read],
        {
          approve: () => {
            asked += 1;
            return Promise.resolve(decision);
          },
        },
      );

      expect(asked).toBe(1);
      expect(edit.log).toEqual(['prepared']);
      expect(states(outcome.invocations)).toEqual([
        'edit_file refused',
        'read_file succeeded',
        'edit_file refused',
      ]);
      expect(resultsOf(outcome.messages[1])[2]?.content).toBe(
        'Not done: the person answered an earlier question first. Ask again if it is still needed.',
      );
    },
  );
});

describe('the hooks of a turn', () => {
  it('tells each message as it is added, a reply that asks for a tool before the tool runs', async () => {
    const order: string[] = [];
    const told: ChatMessage[] = [];
    const read = tool('read_file', {
      run: () => {
        order.push('ran');
        return Promise.resolve({ content: '1: x' });
      },
    });

    const { outcome } = await turn(
      [
        { steps: [{ tool: 'read_file', input: { path: 'a.ts' } }] },
        { steps: [{ text: 'It says x.' }] },
      ],
      [read],
      {
        onMessage: (message) => {
          order.push(message.role);
          told.push(message);
        },
      },
    );

    expect(order).toEqual(['assistant', 'ran', 'user', 'assistant']);
    expect(told).toStrictEqual(outcome.messages);
  });

  it("adds iCode's notes after the results of a step, and nothing when asking for them fails", async () => {
    const read = tool('read_file');
    const asked: string[] = [];

    const { outcome, model } = await turn(
      [
        { steps: [{ tool: 'read_file', input: { path: 'web/a.ts' } }] },
        { steps: [{ tool: 'read_file', input: { path: 'web/b.ts' } }] },
        { steps: [{ text: 'Done.' }] },
      ],
      [read],
      {
        notesAfter: (requests, results) => {
          asked.push(`${requests[0]?.name ?? ''} ${String(results[0]?.failed)}`);
          return asked.length === 1
            ? Promise.resolve(['Rules of web.'])
            : Promise.reject(new Error('no rules'));
        },
      },
    );

    expect(asked).toEqual(['read_file false', 'read_file false']);
    expect(outcome.messages[1]?.parts).toEqual([
      { kind: 'tool-result', result: expect.any(Object) as unknown },
      { kind: 'text', text: 'Rules of web.\n\n', note: true },
    ]);
    expect(outcome.messages[3]?.parts.map((part) => part.kind)).toEqual(['tool-result']);
    // The model was sent the note with the results.
    expect(model.asked[1]?.messages.at(-1)).toEqual(outcome.messages[1]);
  });

  it('can be stopped while it waits for a message to be told', async () => {
    const stop = new AbortController();
    const write = tool('write_file', { changes: true });

    const { outcome } = await turn(
      [
        { steps: [{ tool: 'write_file', input: { path: 'a.ts' } }] },
        { steps: [{ text: 'Done.' }] },
      ],
      [write],
      {
        signal: stop.signal,
        onMessage: () => {
          stop.abort();
          return new Promise<void>(() => undefined);
        },
      },
    );

    expect(outcome.end).toStrictEqual({ kind: 'stopped' });
    expect(write.ran).toEqual([]);
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it('runs no tool that changes something when it may not go ahead, and asks nothing for one that changes nothing', async () => {
    const read = tool('read_file');
    const write = tool('write_file', { changes: true });
    let asked = 0;
    const beforeChange = (): Promise<string> => {
      asked += 1;
      return Promise.resolve('the chat was taken over in another window');
    };

    const { outcome } = await turn(
      [
        {
          steps: [
            { tool: 'read_file', input: { path: 'a.ts' } },
            { tool: 'write_file', input: { path: 'a.ts' } },
          ],
        },
        { steps: [{ text: 'Done.' }] },
      ],
      [read, write],
      { beforeChange },
    );

    expect(asked).toBe(1);
    expect(read.ran).toHaveLength(1);
    expect(write.ran).toEqual([]);
    expect(resultsOf(outcome.messages[1])[1]).toStrictEqual({
      requestKey: 'r0-1',
      content: 'Not run: the chat was taken over in another window.',
      failed: true,
    });
  });
});

/** Messages of the person that wait, with what the loop said was given. */
function mailbox() {
  const waiting: SentMessage[] = [];
  const given: number[] = [];
  let count = 0;
  return {
    given,
    put: (text: string) => {
      count += 1;
      waiting.push({ number: count, text });
    },
    sent: {
      get waiting() {
        return waiting.length > 0;
      },
      read: () => waiting.splice(0),
      given: (messages: readonly SentMessage[]) => {
        given.push(...messages.map(({ number }) => number));
      },
    },
  };
}

describe('a message sent while a command is about to run', () => {
  const RUNS: readonly ScriptedReply[] = [
    { steps: [{ tool: 'run_command' }, { tool: 'run_command' }] },
    { steps: [{ text: 'Not pushed.' }] },
  ];
  /** A command that gets something ready before it begins, and then notes that it ran. */
  const command = (ready?: () => void) => {
    const made = { ran: 0 };
    return Object.assign(made, {
      tool: {
        ...tool('run_command', { changes: true }),
        prepare: () =>
          Promise.resolve({
            ask: { kind: 'command' },
            apply: async (_stop?: AbortSignal, _told?: unknown, mayBegin?: () => boolean) => {
              await Promise.resolve();
              ready?.();
              if (mayBegin?.() === false) {
                throw new Error('not begun');
              }
              made.ran += 1;
              return { content: 'pushed' };
            },
          }),
      } satisfies Tool,
    });
  };

  it('holds it back, though it was allowed, with what follows it in the step', async () => {
    const mail = mailbox();
    const run = command();
    const { outcome } = await turn(RUNS, [run.tool], {
      approve: () => {
        mail.put('wait');
        return Promise.resolve({ accept: true, said: 'yes, to the test server' });
      },
      sent: mail.sent,
    });

    expect(run.ran).toBe(0);
    expect(states(outcome.invocations)).toEqual(['run_command refused', 'run_command refused']);
    // What they agreed with is not lost.
    expect(resultsOf(outcome.messages[1])[0]?.content).toContain('yes, to the test server');
    expect(outcome.messages[1]?.parts.at(-1)).toEqual({ kind: 'text', text: 'wait', sent: 1 });
    expect(sendable(outcome.messages)).toBeUndefined();
  });

  it('holds it back until the very moment it begins', async () => {
    const mail = mailbox();
    const run = command(() => {
      mail.put('wait');
    });
    const { outcome } = await turn(RUNS, [run.tool], {
      approve: () => Promise.resolve({ accept: true }),
      sent: mail.sent,
    });

    expect(run.ran).toBe(0);
    expect(resultsOf(outcome.messages[1])[0]?.content).toContain('Not run yet');
  });

  it('leaves a refusal a refusal', async () => {
    const mail = mailbox();
    const { outcome } = await turn(RUNS, [command().tool], {
      approve: () => {
        mail.put('fix the typo too');
        return Promise.resolve({ accept: false });
      },
      sent: mail.sent,
    });

    expect(resultsOf(outcome.messages[1])[0]?.content).toContain('the person refused');
  });
});

describe('a message no request of the turn can hold', () => {
  const READS: readonly ScriptedReply[] = [
    { steps: [{ tool: 'read_file' }] },
    { steps: [{ tool: 'read_file' }] },
  ];

  it('is left waiting in the last step', async () => {
    const mail = mailbox();
    const read = tool('read_file', {
      run: () => {
        mail.put('and b.ts');
        return Promise.resolve({ content: 'x' });
      },
    });
    const { outcome } = await turn(READS, [read], { sent: mail.sent, bounds: { maxSteps: 2 } });

    expect(outcome.end).toEqual({ kind: 'bound', bound: 'steps' });
    expect(mail.given).toEqual([1]);
    expect(mail.sent.waiting).toBe(true);
  });

  it('is not told as given when the request with it fails', async () => {
    const mail = mailbox();
    const read = tool('read_file', {
      run: () => {
        mail.put('and b.ts');
        return Promise.resolve({ content: 'x' });
      },
    });
    const { outcome } = await turn(
      [
        { steps: [{ tool: 'read_file' }] },
        { steps: [], fail: new ModelError('connection', 'gone') },
      ],
      [read],
      { sent: mail.sent },
    );

    expect(outcome.end.kind).toBe('failed');
    expect(mail.given).toEqual([]);
  });
});
