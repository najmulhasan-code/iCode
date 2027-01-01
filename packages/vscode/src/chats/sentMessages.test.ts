import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClientConnection, PROTOCOL_VERSION } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { ChatPanelController } from './chatPanel';
import type { PanelPort } from '../views/openPages';
import { ChatSession } from './chatSession';
import type { SentNote } from './shownWaiting';
import type { SentPart } from '../panelProtocol';

/** The part of the page's store these tests use. */
interface Page {
  receive(message: unknown): void;
  getState(): {
    readonly draft: string;
    readonly pending: { readonly text: string; readonly parts: readonly { kind: string }[] } | null;
    readonly waiting: readonly SentNote[];
    readonly entries: readonly {
      readonly kind: string;
      readonly text: string;
      readonly parts?: readonly { kind: string }[];
    }[];
  };
  setDraft(text: string): void;
  send(): boolean;
  stop(): void;
  takeBack(key: number, edit: boolean): void;
}

interface Request {
  readonly messages: readonly unknown[];
  readonly signal: AbortSignal;
}

/** The engine and the page, run as they are. Their own packages check their types. */
async function load() {
  const engine = (await import(
    pathToFileURL(require.resolve('@icode/core/dist/server.js')).href
  )) as { serve: (options: object) => Promise<void> };
  const page = (await import(
    pathToFileURL(path.join(__dirname, '../../webview/src/store.ts')).href
  )) as { ChatStore: new (post: (message: unknown) => void) => Page };
  return { serve: engine.serve, ChatStore: page.ChatStore };
}

/** One turn of the event loop. Messages between the page, the extension and the engine take one each. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function turns(count: number): Promise<void> {
  for (let made = 0; made < count; made += 1) {
    await turn();
  }
}

/** A message the model below keeps for later. */
const LATER = 'then the README';

/**
 * A page, the extension and the engine together, with a model that reads
 * one file in its first reply and answers in words after that. The message
 * `LATER` it keeps for later once it has read it.
 */
async function together() {
  const { serve, ChatStore } = await load();
  const asked: string[] = [];
  const model = {
    async *stream({ messages, signal }: Request) {
      asked.push(JSON.stringify(messages));
      const first = asked.length === 1;
      const all = asked.at(-1) ?? '';
      const keeps = all.includes(LATER) && !all.includes('do_next');
      await turns(3);
      if (signal.aborted) {
        return;
      }
      yield { type: 'text', text: 'On it.' };
      const parts: object[] = [{ kind: 'text', text: 'On it.' }];
      if (first) {
        const call = { key: 'a', providerId: 'call_a', name: 'read_file' };
        yield { type: 'tool', key: 'a', step: 'start', name: 'read_file' };
        yield { type: 'tool', key: 'a', step: 'end', state: 'complete' };
        parts.push({
          kind: 'tool-request',
          request: { ...call, rawInput: '{}', state: 'valid', input: {} },
        });
      }
      await turns(2);
      if (keeps) {
        const input = { message: 1 };
        const call = { key: 'b', providerId: 'call_b', name: 'do_next' };
        parts.push({
          kind: 'tool-request',
          request: { ...call, rawInput: JSON.stringify(input), state: 'valid', input },
        });
      }
      yield { type: 'end', reason: first || keeps ? 'tool_use' : 'end', parts };
    },
  };

  const lines: string[] = [];
  let wake = (): void => undefined;
  async function* input() {
    for (;;) {
      const line = lines.shift();
      if (line === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      } else {
        yield line;
      }
    }
  }
  const holder: { chat?: ChatSession } = {};
  const connection = new ClientConnection({
    write: (text) => {
      setImmediate(() => {
        lines.push(text);
        wake();
      });
    },
    onNotification: (notification) => holder.chat?.handleNotification(notification),
  });
  let conversations = 0;
  void serve({
    input: input(),
    write: (text: string) => {
      setImmediate(() => {
        connection.receive(text);
      });
    },
    createModel: () => model,
    tools: [
      {
        definition: { name: 'read_file', description: 'Reads.', inputSchema: { type: 'object' } },
        changes: false,
        run: async () => {
          await turns(3);
          return { content: 'text' };
        },
      },
    ],
    createConversationId: () => `c${String((conversations += 1))}`,
    info: { name: 'test-core', version: '0' },
  });
  await connection.request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    client: { name: 'test', version: '0' },
    adds: true,
  });
  const chat = new ChatSession({
    core: { session: () => Promise.resolve({ connection, generation: 1 }) },
    readModel: () => Promise.resolve({ provider: 'anthropic', apiKey: 'the-test-credential' }),
  });
  holder.chat = chat;

  const controller = new ChatPanelController(chat);
  const port: PanelPort = {
    post: (message) => {
      setImmediate(() => {
        page.receive(message);
      });
    },
  };
  const page = new ChatStore((message) => {
    setImmediate(() => {
      controller.handle(port, message);
    });
  });
  controller.attach(port);
  await turns(4);

  const state = () => page.getState();
  const send = (text: string): void => {
    page.setDraft(text);
    expect(page.send()).toBe(true);
  };
  /** Waits until nothing is written and nothing waits, and stays so. */
  const rest = async (): Promise<void> => {
    for (let quiet = 0, made = 0; quiet < 30; made += 1) {
      await turn();
      quiet = state().pending === null && state().waiting.length === 0 ? quiet + 1 : 0;
      if (made > 5000) {
        throw new Error('the chat did not come to rest');
      }
    }
  };
  /** Every message of the person in the conversation, in the order the page shows them. */
  const shown = (): string[] =>
    state().entries.flatMap((entry) => [
      ...(entry.kind === 'user' || entry.kind === 'exchange' ? [entry.text] : []),
      ...(entry.parts ?? [])
        .filter((part): part is SentPart => part.kind === 'sent')
        .map(({ text }) => text),
    ]);
  /** How often each text stands in what the model was asked last. */
  const read = (texts: readonly string[]): number[] =>
    texts.map((text) => (asked.at(-1) ?? '').split(text).length - 1);
  return { page, state, send, rest, shown, read, asked };
}

/** Each moment of a reply, from the message that begins it until after its end. */
const MOMENTS = Array.from({ length: 26 }, (_, moment) => moment);

/** How often a text stands in a list of them, where several may stand in one. */
const times = (text: string, within: readonly string[]): number =>
  within.join('\n').split(text).length - 1;

describe('a message sent at any moment of a reply', { timeout: 60_000 }, () => {
  it('is in the chat once, and read by the model once', async () => {
    for (const moment of MOMENTS) {
      const { send, rest, shown, read, state } = await together();
      send('task one');
      await turns(moment);
      send('not for students');
      await rest();
      const where = `sent after ${String(moment)}`;
      expect(shown(), where).toEqual(['task one', 'not for students']);
      expect(read(['task one', 'not for students']), where).toEqual([1, 1]);
      expect(state().draft, where).toBe('');
    }
  });

  it('keeps its order with one sent right after it', async () => {
    for (const moment of MOMENTS) {
      const { send, rest, shown, read } = await together();
      send('task one');
      await turns(moment);
      send('not for students');
      await turns(moment % 3);
      send('round it down');
      await rest();
      const where = `sent after ${String(moment)}`;
      // Two that were not read begin the next reply as one message.
      expect(shown().join('\n\n'), where).toBe('task one\n\nnot for students\n\nround it down');
      expect(read(['not for students', 'round it down']), where).toEqual([1, 1]);
    }
  });

  it('is either taken back or read, and never both or neither', async () => {
    const outcomes = new Set<string>();
    for (const moment of MOMENTS) {
      const { page, send, rest, shown, read, state } = await together();
      send('task one');
      await turns(2);
      send('not for students');
      await turns(moment);
      const waits = state().waiting[0];
      if (waits !== undefined) {
        page.takeBack(waits.key, true);
      }
      await rest();
      const where = `taken after ${String(moment)}`;
      const back = state().draft === 'not for students';
      outcomes.add(back ? 'back' : 'read');
      expect(state().draft, where).toBe(back ? 'not for students' : '');
      expect(times('not for students', shown()), where).toBe(back ? 0 : 1);
      expect(read(['not for students']), where).toEqual([back ? 0 : 1]);
    }
    expect(outcomes).toEqual(new Set(['back', 'read']));
  });

  it('is back in the message box after a stop unless the model has read it', async () => {
    const outcomes = new Set<string>();
    for (const moment of MOMENTS) {
      const { page, send, rest, shown, read, state } = await together();
      send('task one');
      await turns(2);
      send('not for students');
      await turns(moment);
      page.setDraft('typed');
      if (state().pending !== null) {
        page.stop();
      }
      await rest();
      const where = `stopped after ${String(moment)}`;
      const back = times('not for students', [state().draft]);
      outcomes.add(back === 1 ? 'back' : 'read');
      expect(back + times('not for students', shown()), where).toBe(1);
      expect(state().draft, where).toBe(back === 1 ? 'not for students\ntyped' : 'typed');

      // What the page shows as read is what the model knows of.
      send(`${state().draft}\ngo on`);
      await rest();
      expect(read(['not for students', 'go on']), where).toEqual([1, 1]);
      expect(times('not for students', shown()), where).toBe(1);
    }
    expect(outcomes).toEqual(new Set(['back', 'read']));
  });

  it('that is kept for later starts, or is taken back and the model knows, and never both or neither', async () => {
    const outcomes = new Set<string>();
    for (const how of ['remove', 'stop'] as const) {
      for (const moment of [...MOMENTS, ...MOMENTS.map((later) => later + MOMENTS.length)]) {
        const { page, send, rest, state, asked } = await together();
        send('task one');
        await turns(2);
        send(LATER);
        await turns(moment);
        const waits = state().waiting[0];
        if (how === 'stop' && waits !== undefined) {
          page.stop();
        } else if (waits !== undefined) {
          page.takeBack(waits.key, false);
        }
        await rest();
        page.setDraft('');
        send('go on');
        await rest();
        const where = `${how} after ${String(moment)}`;
        const started = state().entries.some(({ kind, text }) => kind === 'user' && text === LATER);
        const last = asked.at(-1) ?? '';
        const told = last.split('they took back message 1,').length - 1;
        const kept = last.includes('starts by itself as its own task');
        // The model hears of it once, when it had kept the message and it did not start.
        expect(told, where).toBe(kept && !started ? 1 : 0);
        outcomes.add(started ? 'started' : kept ? 'told' : 'never kept');
      }
    }
    expect(outcomes).toContain('told');
    expect(outcomes).toContain('started');
  });
});
