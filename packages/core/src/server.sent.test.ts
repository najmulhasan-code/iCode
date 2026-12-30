import {
  CoreErrorCode,
  type Message,
  PROTOCOL_VERSION,
  isChatAddedParams,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import type { Tool } from './agentLoop.js';
import { ModelError, type ModelRequest } from './model.js';
import { SentMessages } from './sentMessages.js';
import { serve } from './server.js';
import { type ScriptedReply, createScriptedModel } from './testing/scriptedModel.js';

/** Something a test waits for, and lets happen. */
function gate() {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** A tool that runs until the test lets it end. */
function slow() {
  const begun = gate();
  const finish = gate();
  const tool: Tool = {
    definition: { name: 'read_file', description: 'Reads.', inputSchema: { type: 'object' } },
    changes: false,
    run: async () => {
      begun.open();
      await finish.opened;
      return { content: 'text' };
    },
  };
  return { tool, begun: begun.opened, finish: finish.open };
}

/** A command that notes whether it ran. */
function command() {
  const made = {
    ran: 0,
    tool: {
      definition: { name: 'run_command', description: 'Runs.', inputSchema: { type: 'object' } },
      changes: true,
      run: () => Promise.resolve({ content: 'never' }),
      prepare: () =>
        Promise.resolve({
          ask: { kind: 'command', command: 'git push', root: '/work' },
          apply: () => {
            made.ran += 1;
            return Promise.resolve({ content: 'pushed' });
          },
        }),
    } satisfies Tool,
  };
  return made;
}

/** A client in a conversation of a core that runs in this process. */
function connect(
  replies: readonly ScriptedReply[],
  tools: readonly Tool[],
  { adds = true, beforeReply }: { adds?: boolean; beforeReply?: (n: number) => Promise<void> } = {},
) {
  const model = createScriptedModel(replies);
  const received: Message[] = [];
  const waiters: (() => void)[] = [];
  const queue: (string | null)[] = [];
  let wake: (() => void) | undefined;
  async function* input(): AsyncIterable<string> {
    for (;;) {
      const next = queue.shift();
      if (next === null) {
        return;
      }
      if (next === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      } else {
        yield next;
      }
    }
  }
  const put = (line: string | null): void => {
    queue.push(line);
    wake?.();
  };
  const closed = serve({
    input: input(),
    write: (text) => {
      received.push(
        ...text
          .split('\n')
          .filter((line) => line !== '')
          .map(parseMessage),
      );
      for (const waiter of waiters.splice(0)) {
        waiter();
      }
    },
    model: {
      ...model,
      async *stream(request: ModelRequest) {
        await beforeReply?.(model.asked.length);
        yield* model.stream(request);
      },
    },
    tools,
    createConversationId: () => 'c1',
    info: { name: 'test-core', version: '0' },
  });
  let made = 0;
  const send = (method: string, params?: unknown): number => {
    made += 1;
    put(`${JSON.stringify({ jsonrpc: '2.0', id: made, method, params })}\n`);
    return made;
  };
  const answer = async (id: number) => {
    for (;;) {
      const found = received.find((message) => isResponse(message) && message.id === id);
      if (found !== undefined) {
        return found as { result?: Record<string, unknown>; error?: { code: number } };
      }
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  send('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    client: { name: 'test', version: '0' },
    approvals: true,
    commands: true,
    adds,
  });
  send('conversation/create');
  return {
    model,
    chat: (text: string) => send('chat/send', { conversationId: 'c1', text }),
    add: (text: string) => answer(send('chat/add', { conversationId: 'c1', text })),
    take: async (message: number) =>
      (await answer(send('chat/take', { conversationId: 'c1', message }))).result?.taken,
    stop: (id: number) => {
      put(`${JSON.stringify({ jsonrpc: '2.0', method: '$/cancel', params: { id } })}\n`);
    },
    answer,
    /** What was told of the messages sent, in order. */
    told: () =>
      received.flatMap((message) => {
        const params = 'method' in message ? message.params : undefined;
        return 'method' in message && message.method === 'chat/added' && isChatAddedParams(params)
          ? [`${String(params.message)} ${params.state}`]
          : [];
      }),
    /** The parts of the last message the model was given. */
    given: () => model.asked.at(-1)?.messages.at(-1)?.parts ?? [],
    end: async () => {
      put(null);
      await closed;
    },
  };
}

const READ: ScriptedReply = { steps: [{ tool: 'read_file' }] };
const DONE: ScriptedReply = { steps: [{ text: 'Done.' }] };

describe('messages sent while a reply is written', () => {
  it('are given to the model together, in order, after the results of the tools that ran', async () => {
    const read = slow();
    const client = connect([READ, DONE], [read.tool]);
    const turn = client.chat('Add a discount.');
    await read.begun;

    expect((await client.add('not for students')).result).toEqual({ message: 1 });
    expect((await client.add('and round it down')).result).toEqual({ message: 2 });
    expect(client.told()).toEqual([]);
    read.finish();
    await client.answer(turn);

    expect(client.given()).toMatchObject([
      { kind: 'tool-result', result: { content: 'text', failed: false } },
      { kind: 'text', text: 'not for students', sent: 1 },
      { kind: 'text', text: 'and round it down', sent: 2 },
    ]);
    expect(client.told()).toEqual(['1 read', '2 read']);
    await client.end();
  });

  it('hold back a command that has not begun, until the model has read them', async () => {
    const read = slow();
    const push = command();
    const client = connect(
      [{ steps: [{ tool: 'read_file' }, { tool: 'run_command' }] }, DONE],
      [read.tool, push.tool],
    );
    const turn = client.chat('Push it.');
    await read.begun;
    await client.add('wait, do not push');
    read.finish();
    await client.answer(turn);

    expect(push.ran).toBe(0);
    expect(client.given()).toMatchObject([
      { result: { failed: false } },
      { result: { failed: true, content: expect.stringContaining('Not run yet') as unknown } },
      { text: 'wait, do not push', sent: 1 },
    ]);
    await client.end();
  });

  it('are not told as read when they came after the last step, and are left to the client', async () => {
    const writing = gate();
    const finish = gate();
    const client = connect([DONE, DONE], [slow().tool], {
      beforeReply: async (number) => {
        if (number === 0) {
          writing.open();
          await finish.opened;
        }
      },
    });
    const turn = client.chat('Add a discount.');
    await writing.opened;
    await client.add('not for students');
    finish.open();
    await client.answer(turn);

    expect(client.told()).toEqual([]);
    expect(await client.take(1)).toBe(false);
    await client.answer(client.chat('not for students'));
    expect(client.given()).toEqual([{ kind: 'text', text: 'not for students' }]);
    await client.end();
  });

  it('can be taken back until they are read, and are refused when no reply is written', async () => {
    const read = slow();
    const client = connect([READ, DONE], [read.tool]);
    expect((await client.add('too early')).error?.code).toBe(CoreErrorCode.NotWorking);
    const turn = client.chat('Add a discount.');
    await read.begun;
    await client.add('not for students');

    expect(await client.take(1)).toBe(true);
    expect(await client.take(1)).toBe(false);
    read.finish();
    await client.answer(turn);

    expect(client.given()).toHaveLength(1);
    expect((await client.add('too late')).error?.code).toBe(CoreErrorCode.NotWorking);
    await client.end();
  });
});

describe('a message that is a job of its own', () => {
  const keeps = (message: number, more = {}): ScriptedReply => ({
    steps: [{ tool: 'do_next', input: { message, ...more } }],
  });

  it('is kept as next by the model, and is there to start once the turn has ended', async () => {
    const read = slow();
    const client = connect([READ, keeps(1), DONE], [read.tool]);
    const turn = client.chat('Add a discount.');
    await read.begun;
    await client.add('after this, update the README');
    read.finish();
    await client.answer(turn);

    expect(client.told()).toEqual(['1 read', '1 next']);
    expect(await client.take(1)).toBe(true);
    await client.end();
  });

  it('is taken out again when the person no longer wants it, and one that was never sent is not kept', async () => {
    const read = slow();
    const client = connect([READ, keeps(1), keeps(1, { drop: true }), keeps(7), DONE], [read.tool]);
    const turn = client.chat('Add a discount.');
    await read.begun;
    await client.add('after this, update the README');
    read.finish();
    await client.answer(turn);

    expect(client.told()).toEqual(['1 read', '1 next', '1 dropped']);
    expect(client.given()).toMatchObject([{ result: { failed: true } }]);
    expect(await client.take(1)).toBe(false);
    await client.end();
  });

  it('is let go when the person stops the turn', async () => {
    const read = slow();
    const again = gate();
    const client = connect([READ, keeps(1), DONE], [read.tool], {
      beforeReply: async (number) => {
        if (number === 2) {
          again.open();
          await new Promise(() => undefined);
        }
      },
    });
    const turn = client.chat('Add a discount.');
    await read.begun;
    await client.add('after this, update the README');
    read.finish();
    await again.opened;
    client.stop(turn);

    expect((await client.answer(turn)).result?.stopReason).toBe('cancelled');
    expect(await client.take(1)).toBe(false);
    await client.end();
  });

  it('is told as read when the reply is stopped or fails before the model answers it', async () => {
    for (const how of ['stopped', 'failed'] as const) {
      const read = slow();
      const again = gate();
      const client = connect(
        [READ, { steps: [], fail: new ModelError('connection', 'gone') }, DONE],
        [read.tool],
        {
          beforeReply: async (number) => {
            if (number === 1) {
              again.open();
              await (how === 'stopped' ? new Promise(() => undefined) : undefined);
            }
          },
        },
      );
      const turn = client.chat('Add a discount.');
      await read.begun;
      await client.add('not for students');
      read.finish();
      await again.opened;
      if (how === 'stopped') {
        client.stop(turn);
      }
      await client.answer(turn);

      // It stays in the conversation, so the client is not to send it again.
      expect(client.told(), how).toEqual(['1 read']);
      await client.end();
    }
  });

  it('is not offered to the model when the client does not start such jobs', async () => {
    const read = slow();
    read.finish();
    const client = connect([DONE], [read.tool], { adds: false });
    await client.answer(client.chat('Add a discount.'));

    expect(client.model.asked[0]?.tools.map((tool) => tool.name)).toEqual(['read_file']);
    await client.end();
  });
});

it('a message taken back while it is next cannot be kept again in the same turn', () => {
  const sent = new SentMessages();
  sent.begin();
  sent.add('after this, update the README');
  sent.read();

  expect(sent.keep(1)).toBe(true);
  expect(sent.take(1)).toBe(true);
  expect(sent.keep(1)).toBe(false);
});
