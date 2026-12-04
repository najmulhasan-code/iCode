import { describe, expect, it } from 'vitest';
import {
  type Invocation,
  type LoopEvent,
  type Tool,
  type ToolOutcome,
  type TurnOptions,
  lastReplyText,
  runTurn,
} from './agentLoop.js';
import { type ChatMessage, ModelError, textMessage } from './model.js';
import { type ScriptedReply, createScriptedModel } from './testing/scriptedModel.js';
import { MAX_TOOL_REQUESTS, unpairedTools } from './tools.js';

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
    expect(lastReplyText(outcome.messages)).toBe('Hello.');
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
    expect(content).toContain(
      '[The result was cut here: it was 2000 bytes long and 101 are given.]',
    );
    expect(content).not.toContain('\uFFFD');
  });

  it('runs none of the requests of a reply that asks for more than a reply may', async () => {
    const read = tool('read_file');
    const many = Array.from({ length: MAX_TOOL_REQUESTS + 1 }, () => ({ tool: 'read_file' }));

    const { outcome } = await turn([{ steps: many }, { steps: [{ text: 'Ok.' }] }], [read]);

    expect(read.ran).toEqual([]);
    expect(resultsOf(outcome.messages[1])).toHaveLength(MAX_TOOL_REQUESTS + 1);
    expect(resultsOf(outcome.messages[1]).every((result) => result.failed)).toBe(true);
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

  it('stops a tool that takes longer than it may, and says that what it did is not known', async () => {
    const slow = tool('run_command', {
      changes: true,
      timeoutMs: 20,
      run: () => new Promise(() => undefined),
    });

    const { outcome } = await turn(
      [{ steps: [{ tool: 'run_command' }] }, { steps: [{ text: 'It hung.' }] }],
      [slow],
    );

    expect(states(outcome.invocations)).toEqual(['run_command interrupted']);
    expect(resultsOf(outcome.messages[1])[0]?.content).toContain('took longer than it may');
    expect(outcome.end).toStrictEqual({ kind: 'reply', reason: 'end' });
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
