import {
  type ChatDrawingsParams,
  ErrorCode,
  type Message,
  PROTOCOL_VERSION,
  isChatDrawingsParams,
  isChatRedrawnParams,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { CHAT_DRAWS, instructionsFor } from './tools/builtinTools.js';
import { messageText } from './providers/model.js';
import { type ServerOptions, serve } from './server.js';
import { type ScriptedReply, createScriptedModel } from './testing/scriptedModel.js';

const block = (text: string) => `\`\`\`mermaid\n${text}\n\`\`\``;
const FAILED: ScriptedReply = { steps: [{ text: `The flow:\n${block('bad')}` }] };
const GOOD: ScriptedReply = { steps: [{ text: block('good') }] };

/** A client that draws, in a conversation of a core that runs in this process. */
function connect(
  replies: readonly ScriptedReply[],
  { drawings = ['mermaid'], ...more }: { drawings?: string[] } & Partial<ServerOptions> = {},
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
  const put = (message: object | null): void => {
    queue.push(message === null ? null : `${JSON.stringify(message)}\n`);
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
    model,
    createConversationId: () => 'c1',
    info: { name: 'test-core', version: '0' },
    ...more,
  });
  /** Waits for what a look at the messages so far finds. */
  const found = async <T>(look: () => T | undefined): Promise<T> => {
    for (;;) {
      const now = look();
      if (now !== undefined) {
        return now;
      }
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const paramsOf = (method: string): unknown[] =>
    received.flatMap((message) =>
      'method' in message && message.method === method ? [message.params] : [],
    );
  let made = 0;
  const send = (method: string, params?: unknown): number => {
    made += 1;
    put({ jsonrpc: '2.0', id: made, method, params });
    return made;
  };
  send('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    client: { name: 'test', version: '0' },
    workspace: { folders: ['/work'] },
    drawings,
  });
  send('conversation/create');
  return {
    model,
    chat: (text: string) => send('chat/send', { conversationId: 'c1', text }),
    drawn: (params: unknown) => send('chat/drawn', params),
    stop: (id: number) => {
      put({ jsonrpc: '2.0', method: '$/cancel', params: { id } });
    },
    answer: (id: number) =>
      found(
        () =>
          received.find((message) => isResponse(message) && message.id === id) as
            { result?: { stopReason?: string }; error?: { code: number } } | undefined,
      ),
    /** The question about drawings with this number, once it has come. */
    asked: (number = 0): Promise<ChatDrawingsParams> =>
      found(() => paramsOf('chat/drawings').filter(isChatDrawingsParams)[number]),
    told: paramsOf,
    end: async () => {
      put(null);
      await closed;
    },
  };
}

describe('the drawings of a reply', () => {
  it('are asked about by the turn, and what failed is corrected before it ends', async () => {
    const client = connect([FAILED, GOOD]);
    const turn = client.chat('Show me the flow.');
    const first = await client.asked();
    client.drawn({ check: first.check, problems: [{ drawing: 0, problem: 'no arrow', line: 1 }] });
    const second = await client.asked(1);
    client.drawn({ check: second.check, problems: [] });

    expect((await client.answer(turn)).result?.stopReason).toBe('end');
    expect(first).toMatchObject({
      requestId: turn,
      drawings: [{ kind: 'mermaid', text: 'bad' }],
    });
    const redrawn = client.told('chat/redrawn');
    expect(redrawn.every(isChatRedrawnParams)).toBe(true);
    expect(redrawn).toEqual([
      {
        requestId: turn,
        was: { kind: 'mermaid', text: 'bad' },
        now: { kind: 'mermaid', text: 'good' },
      },
    ]);
    expect(client.told('chat/delta')).toHaveLength(1);
    await client.end();
  });

  it('that stay as they were are told to the model with the next message, once', async () => {
    const client = connect([FAILED, { steps: [] }, GOOD, GOOD]);
    const turn = client.chat('Show me the flow.');
    const { check } = await client.asked();
    client.drawn({ check, problems: [{ drawing: 0, problem: 'no arrow' }] });
    await client.answer(turn);
    for (const number of [1, 2]) {
      const next = client.chat('Go on.');
      client.drawn({ check: (await client.asked(number)).check, problems: [] });
      await client.answer(next);
    }

    const given = client.model.asked.slice(2).map(({ messages }) => {
      const last = messages.at(-1);
      return last === undefined ? '' : messageText(last);
    });
    expect(given[0]).toContain('no arrow');
    expect(given[0]?.endsWith('Go on.')).toBe(true);
    expect(given[1]).toBe('Go on.');
    await client.end();
  });

  it('are not waited for longer than a limit, and a late answer changes nothing', async () => {
    const client = connect([FAILED], { drawingsWaitMs: 1 });
    const turn = client.chat('Show me the flow.');
    const { check } = await client.asked();

    expect((await client.answer(turn)).result?.stopReason).toBe('end');
    const late = client.drawn({ check, problems: [{ drawing: 0, problem: 'no arrow' }] });
    expect((await client.answer(late)).result).toEqual({});
    expect(client.model.asked).toHaveLength(1);
    await client.end();
  });

  it('are not waited for once the person stops the reply', async () => {
    const client = connect([FAILED]);
    const turn = client.chat('Show me the flow.');
    await client.asked();
    client.stop(turn);

    expect((await client.answer(turn)).result?.stopReason).toBe('cancelled');
    await client.end();
  });

  it('are not asked about with a client that draws none', async () => {
    const client = connect([FAILED], { drawings: [] });

    await client.answer(client.chat('Show me the flow.'));
    expect(client.told('chat/drawings')).toEqual([]);
    await client.end();
  });

  it('are answered in a form that can be read', async () => {
    const client = connect([]);
    const wrong = client.drawn({ check: 'x', problems: [{ drawing: 0 }] });

    expect((await client.answer(wrong)).error?.code).toBe(ErrorCode.InvalidParams);
    await client.end();
  });

  it('are offered to the tools of a workspace, for the instructions', async () => {
    let offered: unknown;
    const client = connect([GOOD], {
      openTools: (_, offer) => {
        offered = offer.drawings;
        return Promise.resolve({ names: [], forConversation: () => ({ tools: [] }) });
      },
    });
    await client.answer(2);

    expect(offered).toEqual(['mermaid']);
    await client.end();
  });
});

describe('what the model is told of drawings', () => {
  it('names how each kind begins that the client draws, and no other', () => {
    const both = instructionsFor(['read_file'], false, ['mermaid', 'picture', 'scene']);
    const one = instructionsFor(['read_file'], false, ['picture']);

    expect(both).toContain('```mermaid');
    expect(both).toContain('```picture');
    expect(both).toContain('```scene');
    expect(both).not.toContain(CHAT_DRAWS);
    expect(one).toContain('```picture');
    expect(one.toLowerCase()).not.toMatch(/mermaid|scene|three/);
    expect(instructionsFor(['read_file'])).toContain(CHAT_DRAWS);
  });

  it('says how wide an SVG can be to be read whole, where the model writes one itself', () => {
    expect(instructionsFor(['read_file'], false, ['picture'])).toContain('viewBox about 360 wide');
    expect(instructionsFor(['read_file'], false, ['mermaid'])).not.toContain('viewBox');
  });
});
