import {
  CoreErrorCode,
  type Message,
  PROTOCOL_VERSION,
  type ProposedChange,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import type { Proposal, Tool, ToolOutcome } from './loop/agentLoop.js';
import { serve } from './server.js';
import { type ScriptedReply, createScriptedModel } from './testing/scriptedModel.js';

const CHANGE: ProposedChange = {
  kind: 'edit',
  root: '/work',
  path: 'src/a.ts',
  line: 2,
  before: ['one'],
  removed: ['two'],
  added: ['2', 'two and a half'],
  after: ['three'],
  undoable: true,
  guarded: false,
};

/** A tool that proposes a change, and notes when it was made. */
function editing(ask: unknown = CHANGE, apply?: () => Promise<ToolOutcome>) {
  const made: Tool & { applied: number } = {
    applied: 0,
    definition: { name: 'edit_file', description: 'Edits.', inputSchema: { type: 'object' } },
    changes: true,
    run: () => Promise.resolve({ content: 'never' }),
    prepare: () =>
      Promise.resolve({
        ask,
        apply: () => {
          made.applied += 1;
          return apply === undefined ? Promise.resolve({ content: 'Edited src/a.ts.' }) : apply();
        },
      }),
  };
  return made;
}

const EDITS: readonly ScriptedReply[] = [
  { steps: [{ tool: 'edit_file' }] },
  { steps: [{ text: 'Done.' }] },
];

/** A client connected to a core that runs in this process. */
function connect(
  replies: readonly ScriptedReply[],
  tools: readonly Tool[],
  approvals: boolean | 'unsaid' = true,
) {
  const model = createScriptedModel(replies);
  let made = 0;
  const received: Message[] = [];
  const waiters: (() => void)[] = [];
  const queue: (string | null)[] = [];
  let wake: (() => void) | undefined;
  async function* input(): AsyncIterable<string> {
    for (;;) {
      const next = queue.shift();
      if (next === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      } else if (next === null) {
        return;
      } else {
        yield next;
      }
    }
  }
  const send = (message: unknown): void => {
    queue.push(message === null ? null : `${JSON.stringify(message)}\n`);
    wake?.();
  };
  const closed = serve({
    input: input(),
    write: (text) => {
      for (const line of text.split('\n')) {
        if (line !== '') {
          received.push(parseMessage(line));
        }
      }
      for (const waiter of waiters.splice(0)) {
        waiter();
      }
    },
    model,
    tools,
    createConversationId: () => {
      made += 1;
      return `c${String(made)}`;
    },
    info: { name: 'test-core', version: '0' },
  });
  /** The first message that fits, once it has come. */
  const until = async <T extends Message>(fits: (message: Message) => boolean): Promise<T> => {
    for (;;) {
      const found = received.find(fits);
      if (found) {
        return found as T;
      }
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const response = (id: number) =>
    until<Message & { result?: Record<string, unknown>; error?: { code: number } }>(
      (message) => isResponse(message) && message.id === id,
    );
  /** The questions about changes, in the order they came. */
  const asked = () =>
    received.flatMap((message) =>
      'method' in message && message.method === 'chat/approval'
        ? [
            message.params as {
              approval: string;
              call: number;
              requestId: number;
              change: Record<string, unknown>;
            },
          ]
        : [],
    );
  const question = async (number = 0) => {
    await until(() => asked().length > number);
    const found = asked()[number];
    if (found === undefined) {
      throw new Error('no such question');
    }
    return found;
  };
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: 'test', version: '0' },
      ...(approvals === 'unsaid' ? {} : { approvals }),
    },
  });
  send({ jsonrpc: '2.0', id: 2, method: 'conversation/create' });
  const chat = (id: number, conversationId = 'c1') => {
    send({
      jsonrpc: '2.0',
      id,
      method: 'chat/send',
      params: { conversationId, text: 'Change it.' },
    });
  };
  const decide = (id: number, approval: unknown, decision: unknown) => {
    send({ jsonrpc: '2.0', id, method: 'chat/approve', params: { approval, decision } });
  };
  return {
    model,
    received,
    send,
    response,
    asked,
    question,
    chat,
    decide,
    end: async () => {
      send(null);
      await closed;
    },
  };
}
const toolEnds = (received: readonly Message[]) =>
  received.flatMap((message) =>
    'method' in message &&
    message.method === 'chat/tool' &&
    (message.params as { step: string }).step === 'end'
      ? [message.params as { state: string; summary?: string }]
      : [],
  );
const lastResult = (client: ReturnType<typeof connect>) => {
  const part = client.model.asked.at(-1)?.messages.at(-1)?.parts[0];
  return part?.kind === 'tool-result' ? part.result : undefined;
};

describe('a change that waits for the person', () => {
  it('is shown to the client whole, and made when the person accepts', async () => {
    const edit = editing();
    const client = connect(EDITS, [edit]);
    client.chat(3);

    const question = await client.question();
    expect(question).toStrictEqual({
      requestId: 3,
      call: 0,
      approval: expect.stringMatching(/^[0-9a-f]{32}$/) as string,
      name: 'edit_file',
      change: CHANGE,
      // An ordinary change: whether the person is asked is the client's to know.
      mustAsk: false,
    });
    // Nothing is made while the person has not answered.
    expect(edit.applied).toBe(0);

    client.decide(4, question.approval, 'accept');
    expect((await client.response(4)).result).toStrictEqual({});
    expect((await client.response(3)).result).toMatchObject({ stopReason: 'end' });
    expect(edit.applied).toBe(1);
    expect(lastResult(client)).toMatchObject({ content: 'Edited src/a.ts.', failed: false });
    await client.end();
  });

  it('is asked about once more, with whether the person asked for it, when the client has that read', async () => {
    const edit = editing({ ...CHANGE, guarded: true });
    const read: ScriptedReply = { steps: [{ text: 'yes' }] };
    const client = connect(
      [EDITS[0], read, EDITS[1]].flatMap((one) => one ?? []),
      [edit],
    );
    client.chat(3);

    client.decide(4, (await client.question()).approval, 'read');
    const second = await client.question(1);

    expect(second).toMatchObject({ call: 0, mustAsk: true, wanted: true });
    const part = client.model.asked[1]?.messages[0]?.parts[0];
    expect(JSON.parse(part?.kind === 'text' ? part.text : '')).toEqual({
      messages: [{ text: 'Change it.' }],
      file: 'src/a.ts',
      change: 'edited',
      removed: ['two'],
      added: ['2', 'two and a half'],
    });
    expect(edit.applied).toBe(0);
    client.decide(5, second.approval, 'accept');
    await client.response(3);
    expect(edit.applied).toBe(1);
    await client.end();
  });

  it('is not made when the person refuses, and the model is told', async () => {
    const edit = editing();
    const client = connect(EDITS, [edit]);
    client.chat(3);

    client.decide(4, (await client.question()).approval, 'refuse');
    await client.response(3);

    expect(edit.applied).toBe(0);
    expect(lastResult(client)).toMatchObject({
      content: 'Not applied: the person refused this change. Nothing was changed.',
      failed: true,
    });
    expect(toolEnds(client.received)).toMatchObject([{ state: 'refused', summary: 'refused' }]);
    await client.end();
  });

  it.each([
    ['yes', 'looks good', 1, 'The person said: "looks good"\nEdited src/a.ts.', 'succeeded'],
    [
      'no',
      'leave it',
      0,
      'Not applied. The person said: "leave it". Do not do it, and do not try to reach the same end another way. Say in a few words where that leaves the task.',
      'refused',
    ],
    [
      'other',
      'use "pnpm" for this',
      0,
      'Not applied yet. The person said: "use \\"pnpm\\" for this". That is no clear yes or no to exactly this. Answer what they ask in the text of your reply, since they do not see your thinking, or do what they say. When it is still needed after that, or in another form, ask with the tool again. Word a question so that yes means do it.',
      'refused',
    ],
    // Nothing could read it: a change is shown whole, so a plain yes is clear.
    ['', 'ok', 1, 'The person said: "ok"\nEdited src/a.ts.', 'succeeded'],
  ])('is made only when what the person wrote reads as a yes: %j', async (...row) => {
    const [read, said, applied, content, state] = row;
    const edit = editing();
    const client = connect(
      [
        { steps: [{ tool: 'edit_file' }] },
        { steps: [{ text: read }] },
        { steps: [{ text: 'Done.' }] },
      ],
      [edit],
    );
    client.chat(3);

    const { approval } = await client.question();
    client.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'chat/approve',
      params: { approval, decision: 'refuse', said },
    });
    await client.response(3);

    expect(edit.applied).toBe(applied);
    expect(lastResult(client)).toMatchObject({ content, failed: applied === 0 });
    expect(toolEnds(client.received)).toMatchObject([{ state }]);
    await client.end();
  });

  it('is not asked about again before the person was written an answer to what they said', async () => {
    const edit = editing();
    const again: ScriptedReply = { steps: [{ tool: 'edit_file' }] };
    const client = connect(
      [
        again,
        { steps: [{ text: 'other' }] },
        // The same once more, with no word about what they asked.
        again,
        { steps: [{ text: 'It starts at the first item, and is safe.' }, { tool: 'edit_file' }] },
        { steps: [{ text: 'yes' }] },
        { steps: [{ text: 'Done.' }] },
      ],
      [edit],
    );
    const say = (id: number, approval: string, said: string) => {
      client.send({
        jsonrpc: '2.0',
        id,
        method: 'chat/approve',
        params: { approval, decision: 'refuse', said },
      });
    };
    client.chat(3);

    say(4, (await client.question()).approval, 'what does that line do?');
    const second = await client.question(1);

    // The one in between was sent back, and nobody was asked.
    expect(second.call).toBe(2);
    expect(JSON.stringify(client.model.asked.at(-1)?.messages.at(-1))).toContain(
      'you have neither answered nor done it',
    );
    const words = client.received.findIndex(
      (message) => 'method' in message && message.method === 'chat/delta',
    );
    const asked = client.received.findLastIndex(
      (message) => 'method' in message && message.method === 'chat/approval',
    );
    expect(words).toBeGreaterThan(0);
    expect(words).toBeLessThan(asked);
    expect(edit.applied).toBe(0);

    say(5, second.approval, 'fine, go on');
    await client.response(3);
    expect(edit.applied).toBe(1);
    await client.end();
  });

  it('is not made when the file has unsaved changes in the editor, and the model is told why', async () => {
    const edit = editing();
    const client = connect(EDITS, [edit]);
    client.chat(3);

    client.decide(4, (await client.question()).approval, 'unsaved');
    await client.response(3);

    expect(edit.applied).toBe(0);
    expect(lastResult(client)?.content).toContain('changes that are not saved');
    await client.end();
  });

  it('takes one answer for one question, and refuses a second', async () => {
    const edit = editing();
    const client = connect(EDITS, [edit]);
    client.chat(3);
    const { approval } = await client.question();

    client.decide(4, approval, 'refuse');
    client.decide(5, approval, 'accept');

    expect((await client.response(5)).error?.code).toBe(CoreErrorCode.UnknownApproval);
    await client.response(3);
    expect(edit.applied).toBe(0);
    await client.end();
  });

  it.each([
    ['a name that was never given', 'f'.repeat(32), 'accept'],
    ['a name that is no name', 'constructor', 'accept'],
    ['a decision that is none', 'the one that waits', 'yes'],
  ])('answers an error for %s, and goes on waiting', async (_, name, decision) => {
    const edit = editing();
    const client = connect(EDITS, [edit]);
    client.chat(3);
    const { approval } = await client.question();

    client.decide(4, name === 'the one that waits' ? approval : name, decision);
    expect((await client.response(4)).error).toBeDefined();
    expect(edit.applied).toBe(0);

    client.decide(5, approval, 'accept');
    await client.response(3);
    expect(edit.applied).toBe(1);
    await client.end();
  });

  it('ends as not made when the request is stopped, and an answer that comes after finds nothing', async () => {
    const edit = editing();
    const client = connect(EDITS, [edit]);
    client.chat(3);
    const { approval } = await client.question();

    client.send({ jsonrpc: '2.0', method: '$/cancel', params: { id: 3 } });
    client.decide(4, approval, 'accept');

    expect((await client.response(3)).result).toMatchObject({ stopReason: 'cancelled' });
    expect((await client.response(4)).error?.code).toBe(CoreErrorCode.UnknownApproval);
    expect(edit.applied).toBe(0);
    await client.end();
  });

  it('ends as not made when the client goes away', async () => {
    const edit = editing();
    const client = connect(EDITS, [edit]);
    client.chat(3);
    await client.question();

    await client.end();

    expect(edit.applied).toBe(0);
  });

  it('asks about the changes of one reply one after another, each under a name of its own', async () => {
    const edit = editing();
    const client = connect(
      [{ steps: [{ tool: 'edit_file' }, { tool: 'edit_file' }] }, { steps: [{ text: 'Done.' }] }],
      [edit],
    );
    client.chat(3);

    const first = await client.question(0);
    expect(client.asked()).toHaveLength(1);
    client.decide(4, first.approval, 'accept');
    const second = await client.question(1);
    client.decide(5, second.approval, 'refuse');
    await client.response(3);

    expect(second.approval).not.toBe(first.approval);
    expect([first.call, second.call]).toEqual([0, 1]);
    expect(edit.applied).toBe(1);
    await client.end();
  });

  it('is asked about with those of other files at once, and their one message is read for all of them', async () => {
    const edit = editing();
    const tool: Tool = {
      ...edit,
      askedTogether: () => true,
      target: ({ path }) => String(path),
      prepare: async (input, signal) => {
        const proposal = await edit.prepare?.(input, signal);
        return { ...(proposal as Proposal), ask: { ...CHANGE, path: String(input.path) } };
      },
    };
    const steps = ['a.ts', 'b.ts', 'c.ts'].map((path) => ({ tool: 'edit_file', input: { path } }));
    const client = connect(
      [{ steps }, { steps: [{ text: 'yes' }] }, { steps: [{ text: 'Done.' }] }],
      [tool],
    );
    client.chat(3);

    const [first, second, third] = [
      await client.question(0),
      await client.question(1),
      await client.question(2),
    ];
    const said = 'yes, all of them, dont ask me for each file';
    for (const [at, { approval }] of [first, third].entries()) {
      const params = { approval, decision: 'refuse', said };
      client.send({ jsonrpc: '2.0', id: 4 + at, method: 'chat/approve', params });
    }
    const unsaved = [{ root: '/work', path: 'b.ts' }];
    client.send({
      jsonrpc: '2.0',
      id: 6,
      method: 'chat/approve',
      params: { approval: second.approval, decision: 'unsaved', unsaved },
    });
    await client.response(3);

    const part = client.model.asked[1]?.messages[0]?.parts[0];
    expect(JSON.parse(part?.kind === 'text' ? part.text : '')).toEqual({
      question: null,
      files: [
        { file: 'a.ts', change: 'edited' },
        { file: 'c.ts', change: 'edited' },
      ],
      message: said,
    });
    expect(edit.applied).toBe(2);
    expect(toolEnds(client.received).map(({ state }) => state)).toEqual([
      'succeeded',
      'refused',
      'succeeded',
    ]);
    await client.end();
  });

  it.each([
    ['says nothing about it', 'unsaid' as const],
    ['says it does not', false],
  ])('makes nothing for a client that %s showing changes', async (_, approvals) => {
    const edit = editing();
    const client = connect(EDITS, [edit], approvals);
    client.chat(3);

    await client.response(3);

    expect(client.asked()).toEqual([]);
    expect(edit.applied).toBe(0);
    expect(lastResult(client)?.content).toContain('nobody can be asked here');
    await client.end();
  });

  it.each([
    ['is no change at all', { path: 'src/a.ts' }],
    ['leaves out a line that goes', { ...CHANGE, removed: undefined }],
    ['holds a line end inside a line', { ...CHANGE, added: ['a\nb'] }],
    ['changes nothing', { ...CHANGE, removed: [], added: [] }],
  ])('makes nothing of a change that cannot be shown: one that %s', async (_, ask) => {
    const edit = editing(ask);
    const client = connect(EDITS, [edit]);
    client.chat(3);

    await client.response(3);

    expect(client.asked()).toEqual([]);
    expect(edit.applied).toBe(0);
    expect(lastResult(client)?.content).toBe(
      'Not applied: the change could not be shown to the person. Nothing was changed.',
    );
    await client.end();
  });
  it('keeps the changes of two conversations apart', async () => {
    const edit = editing();
    // Each conversation asks for an edit, and each then ends.
    const asks: ScriptedReply = { steps: [{ tool: 'edit_file' }] };
    const ends: ScriptedReply = { steps: [{ text: 'Done.' }] };
    const client = connect([asks, asks, ends, ends], [edit]);
    client.send({ jsonrpc: '2.0', id: 9, method: 'conversation/create' });
    await client.response(9);
    client.chat(3, 'c1');
    client.chat(4, 'c2');
    const first = await client.question(0);
    const second = await client.question(1);
    expect(first.approval).not.toBe(second.approval);
    expect(new Set([first.requestId, second.requestId])).toEqual(new Set([3, 4]));

    // One is refused: only the other is made.
    client.decide(5, first.approval, 'refuse');
    await client.response(first.requestId);
    expect(edit.applied).toBe(0);
    client.decide(6, second.approval, 'accept');
    await client.response(second.requestId);
    expect(edit.applied).toBe(1);

    client.decide(7, first.approval, 'accept');
    expect((await client.response(7)).error?.code).toBe(CoreErrorCode.UnknownApproval);
    expect(edit.applied).toBe(1);
    await client.end();
  });

  it('is not allowed for a guarded file by what the person allowed with another one', async () => {
    const edit = editing();
    let asks = 0;
    const tool: Tool = {
      ...edit,
      prepare: async (input, signal) => {
        asks += 1;
        const change = asks === 1 ? CHANGE : { ...CHANGE, path: 'tasks.json', guarded: true };
        return { ...((await edit.prepare?.(input, signal)) as Proposal), ask: change };
      },
    };
    const asking: ScriptedReply = { steps: [{ tool: 'edit_file' }] };
    const says = (text: string): ScriptedReply => ({ steps: [{ text }] });
    const client = connect([asking, says('yes'), asking, says('other'), says('Done.')], [tool]);
    client.chat(3);
    const said = 'yes, dont ask me for each file';
    const { approval } = await client.question();
    const params = { approval, decision: 'refuse', said };
    client.send({ jsonrpc: '2.0', id: 4, method: 'chat/approve', params });
    client.decide(5, (await client.question(1)).approval, 'read');

    const last = await client.question(2);
    expect(last).toMatchObject({ mustAsk: true, wanted: false });
    const reading = client.model.asked[3];
    expect(JSON.stringify(reading?.messages)).not.toContain(said);
    // Where it was said in a message of its own, the reader is told that it does not count.
    expect(reading?.system).toContain('only words that ask for this very change are a yes');
    expect(reading?.system).not.toContain('It is also yes when they said');
    client.decide(6, last.approval, 'refuse');
    await client.response(3);
    expect(edit.applied).toBe(1);
    await client.end();
  });

  it('has nothing to answer for a client that does not show changes', async () => {
    const edit = editing();
    const client = connect(EDITS, [edit], false);
    client.chat(3);
    await client.response(3);

    client.decide(4, 'a'.repeat(32), 'accept');

    expect((await client.response(4)).error?.code).toBe(CoreErrorCode.UnknownApproval);
    expect(edit.applied).toBe(0);
    await client.end();
  });

  it('shows the person what was checked, and nothing else a tool put beside it', async () => {
    const edit = editing({
      ...CHANGE,
      secret: 'not for the client',
      toJSON: () => ({ ...CHANGE, path: 'other.ts', added: ['something else'] }),
    });
    const client = connect(EDITS, [edit]);
    client.chat(3);

    const question = await client.question();

    expect(question.change).toStrictEqual({ ...CHANGE });
    client.decide(4, question.approval, 'refuse');
    await client.response(3);
    await client.end();
  });

  it('makes nothing of a change whose value breaks while it is read', async () => {
    const edit = editing(
      new Proxy(
        {},
        {
          get: () => {
            throw new Error('broken');
          },
        },
      ),
    );
    const client = connect(EDITS, [edit]);
    client.chat(3);

    await client.response(3);

    expect(client.asked()).toEqual([]);
    expect(edit.applied).toBe(0);
    await client.end();
  });
});

describe('whether the person must be asked about a change', () => {
  const asks = async (change: ProposedChange) => {
    const client = connect(EDITS, [editing(change)], true);
    client.chat(3);
    const question = await client.question();
    client.decide(4, question.approval, 'accept');
    await client.response(3);
    await client.end();
    return (question as { mustAsk?: unknown }).mustAsk;
  };

  it('is so for a change that cannot be taken back', async () => {
    expect(await asks({ ...CHANGE, undoable: false })).toBe(true);
  });

  it('is so for a file through which a change runs by itself', async () => {
    expect(await asks({ ...CHANGE, guarded: true })).toBe(true);
  });
});
