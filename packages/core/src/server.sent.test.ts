import {
  CoreErrorCode,
  type Message,
  PROTOCOL_VERSION,
  isChatAddedParams,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { Tool } from './loop/agentLoop.js';
import { takenBackNote } from './loop/keptMessages.js';
import { ModelError, type ModelRequest, messageText } from './providers/model.js';
import { SentMessages } from './loop/sentMessages.js';
import { serve } from './server.js';
import { picture } from './testing/pictures.js';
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
    received,
    send,
    chat: (text: string) => send('chat/send', { conversationId: 'c1', text }),
    add: (text: string, images?: readonly { data: string }[]) =>
      answer(send('chat/add', { conversationId: 'c1', text, images })),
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

  it('are given with their images', async () => {
    const read = slow();
    const client = connect([READ, DONE], [read.tool]);
    const turn = client.chat('Add a discount.');
    await read.begun;
    await client.add('', [{ data: picture('one').toString('base64') }]);
    read.finish();
    await client.answer(turn);

    expect(client.given()).toMatchObject([
      { kind: 'tool-result' },
      { kind: 'text', text: '', sent: 1, images: [{ type: 'image/png', width: 800 }] },
    ]);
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

describe('whether the person asked for a command', () => {
  type Client = ReturnType<typeof connect>;
  // The one second that is usual can be too short on a busy machine.
  const WAIT = { timeout: 4_000 };
  const RUN: ScriptedReply = { steps: [{ tool: 'run_command' }] };
  const YES: ScriptedReply = { steps: [{ text: 'yes' }] };
  const NO: ScriptedReply = { steps: [{ text: 'other' }] };
  const KEEP: ScriptedReply = { steps: [{ tool: 'do_next', input: { message: 1 } }] };

  const waits = (client: Client) =>
    client.received.flatMap((message) =>
      'method' in message && message.method === 'chat/approval'
        ? [message.params as { approval: string; wanted?: boolean }]
        : [],
    );
  /** Waits for the question of this number, and answers it. */
  const decide = async (client: Client, at: number, answer: object): Promise<void> => {
    await vi.waitFor(() => {
      expect(waits(client).length).toBeGreaterThan(at);
    }, WAIT);
    client.send('chat/approve', { approval: waits(client)[at]?.approval, ...answer });
  };
  /** The messages of the person as they were read before a command. */
  const read = (client: Client): unknown[] =>
    client.model.asked.flatMap(({ messages, tools }) => {
      const [part] = messages.at(-1)?.parts ?? [];
      return tools.length === 0 && part?.kind === 'text' && part.text.includes('"messages"')
        ? [(JSON.parse(part.text) as { messages: unknown }).messages]
        : [];
    });
  const textsGiven = (client: Client, at: number): string =>
    messageText(client.model.asked[at]?.messages.at(-1) ?? { role: 'user', parts: [] });

  it.each<[string, readonly ScriptedReply[], boolean]>([
    ['is kept', [READ, KEEP, RUN, NO, DONE], false],
    [
      'is kept in the very step of the command',
      [READ, { steps: [...KEEP.steps, ...RUN.steps] }, NO, DONE],
      false,
    ],
    [
      'is not needed any more',
      [
        READ,
        KEEP,
        { steps: [{ tool: 'do_next', input: { message: 1, drop: true } }] },
        RUN,
        NO,
        DONE,
      ],
      false,
    ],
    ['was taken back', [READ, KEEP, RUN, YES, DONE], true],
  ])('does not hear the words of a message that %s', async (_name, replies, takes) => {
    const work = slow();
    const held = gate();
    const at = gate();
    const push = command();
    const client = connect(replies, [work.tool, push.tool], {
      beforeReply: async (number) => {
        if (takes && number === 2) {
          at.open();
          await held.opened;
        }
      },
    });
    const turn = client.chat('Add a discount.');
    await work.begun;
    await client.add('after this, git push');
    work.finish();
    if (takes) {
      await at.opened;
      expect(await client.take(1)).toBe(true);
      held.open();
    }
    await decide(client, 0, { decision: 'read' });
    await decide(client, 1, { decision: 'refuse' });
    await client.answer(turn);

    expect(read(client)).toEqual([[{ text: 'Add a discount.' }]]);
    // The model hears it with its next step, and hears it once.
    const told = client.model.asked.map((_, number) => textsGiven(client, number));
    expect(told.filter((text) => text.includes('they took back message 1'))).toHaveLength(
      takes ? 1 : 0,
    );
    await client.end();
  });

  it.each<[string, string, readonly string[]]>([
    ['is asked first when a message kept for later forbids it', 'do not push', ['yes', 'no']],
    ['is asked first when the reading with such a message is not clear', 'later', ['yes', 'hm']],
    ['is not run by a message kept for later alone', 'after this, git push', ['other']],
  ])('%s', async (_name, text, readings) => {
    const work = slow();
    const push = command();
    const client = connect(
      [READ, KEEP, RUN, ...readings.map((word) => ({ steps: [{ text: word }] })), DONE],
      [work.tool, push.tool],
    );
    const turn = client.chat('Fix it, then git push.');
    await work.begun;
    await client.add(text);
    work.finish();
    await decide(client, 0, { decision: 'read' });
    await decide(client, 1, { decision: 'refuse' });
    await client.answer(turn);

    expect(waits(client)[1]?.wanted).not.toBe(true);
    // The kept message is only looked at once the others said yes.
    const own = { text: 'Fix it, then git push.' };
    expect(read(client)).toEqual(
      [[own], [own, { text, meanwhile: true }]].slice(0, readings.length),
    );
    await client.end();
  });

  it('is run when the person asked for it, also with a message kept for later that says nothing of it', async () => {
    const work = slow();
    const client = connect([READ, KEEP, RUN, YES, YES, DONE], [work.tool, command().tool]);
    const turn = client.chat('Fix it, then git push.');
    await work.begun;
    await client.add('after this, update the README');
    work.finish();
    await decide(client, 0, { decision: 'read' });
    await decide(client, 1, { decision: 'refuse' });
    await client.answer(turn);
    expect(waits(client)[1]?.wanted).toBe(true);
    await client.end();
  });

  it('does not hear them after a stop, or a reply that was cut short, and the model is told', async () => {
    for (const how of ['stopped', 'cut'] as const) {
      const work = slow();
      const at = gate();
      const client = connect(
        [
          READ,
          KEEP,
          ...(how === 'cut'
            ? [{ steps: [{ text: 'Do' }], end: 'max_tokens' } satisfies ScriptedReply]
            : [DONE]),
          RUN,
          YES,
          DONE,
        ],
        [work.tool, command().tool],
        {
          beforeReply: async (number) => {
            if (how === 'stopped' && number === 2 && !stopped) {
              at.open();
              await new Promise(() => undefined);
            }
          },
        },
      );
      let stopped = false;
      const turn = client.chat('Add a discount.');
      await work.begun;
      await client.add('after this, git push');
      work.finish();
      if (how === 'stopped') {
        await at.opened;
        stopped = true;
        client.stop(turn);
      }
      await client.answer(turn);
      // It went back to the person, so nothing starts by itself.
      expect(await client.take(1), how).toBe(false);

      if (how === 'stopped') {
        // The reply that was held back is given now.
        await client.answer(client.chat('Hm.'));
      }
      const next = client.chat('Go on.');
      await decide(client, 0, { decision: 'read' });
      await decide(client, 1, { decision: 'refuse' });
      await client.answer(next);
      expect(JSON.stringify(read(client)), how).not.toContain('git push');
      expect(
        client.model.asked.some((_, number) =>
          textsGiven(client, number).startsWith(takenBackNote(1)),
        ),
        how,
      ).toBe(true);
      await client.end();
    }
  });

  it('tells the model of one taken back between two replies, and not of one that starts', async () => {
    for (const starts of [false, true]) {
      const work = slow();
      const client = connect([READ, KEEP, DONE, DONE], [work.tool]);
      const turn = client.chat('Add a discount.');
      await work.begun;
      await client.add('after this, git push');
      work.finish();
      await client.answer(turn);
      const taken = client.send('chat/take', {
        conversationId: 'c1',
        message: 1,
        ...(starts ? { starts } : {}),
      });
      expect((await client.answer(taken)).result?.taken).toBe(true);
      await client.answer(client.chat(starts ? 'after this, git push' : 'Go on.'));
      expect(textsGiven(client, 3).startsWith(takenBackNote(1))).toBe(!starts);
      await client.end();
    }
  });

  it('hears what was sent before an answer as said before it, and never as a yes to what was asked', async () => {
    const push = command();
    const client = connect([RUN, { steps: [{ text: 'no' }] }, RUN, YES, DONE], [push.tool]);
    const turn = client.chat('Tidy up.');
    await vi.waitFor(() => {
      expect(waits(client)).toHaveLength(1);
    }, WAIT);
    // On its way as the question appears.
    await client.add('yes, go ahead');
    await decide(client, 0, { decision: 'refuse', said: 'no, do not push' });
    await decide(client, 1, { decision: 'read' });
    await decide(client, 2, { decision: 'refuse' });
    await client.answer(turn);

    expect(push.ran).toBe(0);
    expect(read(client)).toEqual([
      [
        { text: 'Tidy up.' },
        { text: 'yes, go ahead', meanwhile: true },
        { text: 'no, do not push', answer: true },
      ],
    ]);
    expect(textsGiven(client, 2)).toContain(
      'sent while you worked, before their last answer above',
    );
    await client.end();
  });

  it('hears what was sent after an answer as said after it', async () => {
    const reading = gate();
    const heard = gate();
    const client = connect(
      [RUN, { steps: [{ text: 'other' }] }, RUN, YES, DONE],
      [command().tool],
      {
        beforeReply: async (number) => {
          if (number === 1) {
            reading.open();
            await heard.opened;
          }
        },
      },
    );
    const turn = client.chat('Tidy up.');
    await decide(client, 0, { decision: 'refuse', said: 'not to this server' });
    await reading.opened;
    await client.add('push it to the test server');
    heard.open();
    await decide(client, 1, { decision: 'read' });
    await decide(client, 2, { decision: 'refuse' });
    await client.answer(turn);

    expect(read(client)).toEqual([
      [
        { text: 'Tidy up.' },
        { text: 'not to this server', answer: true },
        { text: 'push it to the test server', meanwhile: true },
      ],
    ]);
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
