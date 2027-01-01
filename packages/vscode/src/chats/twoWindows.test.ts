import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClientConnection, PROTOCOL_VERSION } from '@icode/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatPanelController } from './chatPanel';
import type { PanelPort } from '../views/openPages';
import { ChatSession } from './chatSession';

/** The part of the page's store these tests use. */
interface Page {
  receive(message: unknown): void;
  getState(): {
    readonly chatKey: number | null;
    readonly draft: string;
    readonly pending: { readonly text: string } | null;
    readonly entries: readonly {
      readonly kind: string;
      readonly text: string;
      readonly reply?: string;
    }[];
  };
  setDraft(text: string): void;
  send(): boolean;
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

/** Waits for something the windows come to by themselves. */
async function until(what: string, holds: () => boolean): Promise<void> {
  const from = Date.now();
  while (!holds()) {
    if (Date.now() - from > 30_000) {
      throw new Error(`waited too long: ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** Something the test lets happen when it chooses to. */
function gate() {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

const ends: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) {
    await end();
  }
});

/** A folder where the windows of one test save their chats. */
async function aFolder(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'icode-two-windows-'));
  ends.push(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}

/**
 * A window: its page, the extension and the engine together, which save into
 * the folder. Its model says each of the `replies`. One with `after` reads a
 * file first, says it once that gate is open, and ends before that when stopped.
 * The file is read once `reads` is settled.
 */
async function aWindow(
  root: string,
  replies: readonly { readonly text: string; readonly after?: Promise<void> }[],
  reads: Promise<void> = Promise.resolve(),
) {
  const { serve, ChatStore } = await load();
  const asked: string[] = [];
  let said = 0;
  const model = {
    async *stream({ messages, signal }: { messages: readonly unknown[]; signal: AbortSignal }) {
      asked.push(JSON.stringify(messages));
      const reply = replies[said] ?? { text: 'Nothing more.' };
      const last = JSON.stringify(messages.at(-1));
      if (reply.after !== undefined && !last.includes('tool-result')) {
        const call = { key: 'a', providerId: 'call_a', name: 'read_file' };
        yield { type: 'tool', key: 'a', step: 'start', name: 'read_file' };
        yield { type: 'tool', key: 'a', step: 'end', state: 'complete' };
        const request = { ...call, rawInput: '{}', state: 'valid', input: {} };
        yield { type: 'end', reason: 'tool_use', parts: [{ kind: 'tool-request', request }] };
        return;
      }
      said += 1;
      const stopped = new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          resolve();
        });
      });
      await Promise.race([reply.after, stopped]);
      if (signal.aborted) {
        return;
      }
      yield { type: 'text', text: reply.text };
      yield { type: 'end', reason: 'end', parts: [{ kind: 'text', text: reply.text }] };
    },
  };

  const lines: string[] = [];
  let over = false;
  let wake = (): void => undefined;
  async function* input() {
    for (;;) {
      const line = lines.shift();
      if (line !== undefined) {
        yield line;
      } else if (over) {
        return;
      } else {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
  }
  const holder: { chat?: ChatSession } = {};
  const connection = new ClientConnection({
    write: (text) => {
      lines.push(text);
      wake();
    },
    onNotification: (notification) => holder.chat?.handleNotification(notification),
  });
  let conversations = 0;
  const served = serve({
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
        run: () => reads.then(() => ({ content: 'text' })),
      },
    ],
    createConversationId: () => `c${String((conversations += 1))}`,
    info: { name: 'test-core', version: '0' },
  });
  ends.push(() => {
    over = true;
    wake();
    return served;
  });
  await connection.request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    client: { name: 'test', version: '0' },
    adds: true,
    storage: { root, folders: ['/work/site'] },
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

  const state = () => page.getState();
  await until('the page', () => state().chatKey !== null);
  const shown = (): string[] =>
    state().entries.map(({ kind, text, reply }) =>
      [kind, text, ...(reply === undefined ? [] : [reply])].join(': '),
    );
  return {
    asked,
    state,
    shown,
    last: () => shown().at(-1) ?? '',
    /** Sends a message, and waits until it was answered or came back. */
    send: async (text: string): Promise<void> => {
      page.setDraft(text);
      expect(page.send()).toBe(true);
      // One that came back is an error until the chat is shown as it is now.
      await until(
        `an answer to ${text}`,
        () => state().pending === null && state().entries.at(-1)?.kind !== 'error',
      );
    },
    /** Sends a message, and goes on. */
    begin: (text: string): void => {
      page.setDraft(text);
      expect(page.send()).toBe(true);
    },
    /** Opens the one chat that is saved. */
    openSaved: async (): Promise<void> => {
      await controller.refreshSaved();
      await controller.open(controller.chats()[0]?.key ?? -1);
      await until('the saved chat', () => state().entries.length > 0);
    },
  };
}

const USER = /^(user|exchange): /;

describe('a chat that is open in two windows', { timeout: 60_000 }, () => {
  it('takes the first message sent after the reply of the other window has ended', async () => {
    const root = await aFolder();
    const ready = gate();
    const a = await aWindow(root, [{ text: 'Done here.', after: ready.opened }]);
    a.begin('task one');
    await until('the first step', () => a.asked.length === 2);
    const b = await aWindow(root, [{ text: 'Hello there.' }]);
    await b.openSaved();
    ready.open();
    await until('the end of the reply', () => a.state().pending === null);
    await b.send('task two');

    expect(b.shown().join('\n')).toMatch(
      /^user: task one\nreply: Done here\.\n(user|exchange): task two\b[^]*Hello there\.$/,
    );
    expect(b.state().draft).toBe('');
    // The model was asked with what the other window wrote.
    expect(b.asked).toHaveLength(1);
    expect(b.asked[0]).toMatch(/task one[^]*Done here\.[^]*task two/);
  });

  it('tells once what a message does while the other window still writes, and takes the next', async () => {
    const root = await aFolder();
    const step = gate();
    const ready = gate();
    const a = await aWindow(root, [{ text: 'Done here.', after: ready.opened }], step.opened);
    a.begin('task one');
    await until('the first request', () => a.asked.length === 1);
    const b = await aWindow(root, [{ text: 'Hello there.' }]);
    await b.openSaved();
    // The reply goes on after the chat was opened here.
    step.open();
    await until('the first step', () => a.asked.length === 2);
    await b.send('task two');

    expect(b.last()).toMatch(/^notice: Another window is writing a reply .* was not sent/);
    expect(b.state().draft).toBe('task two');
    expect(b.asked).toHaveLength(0);
    expect(a.state().pending).not.toBeNull();

    await b.send('task two');
    expect(b.asked).toHaveLength(1);
    expect(b.last()).toContain('Hello there.');
    expect(b.shown().join('\n')).not.toContain('still being written');
    ready.open();
    await until('the end of the other reply', () => a.state().pending === null);
    // Only the window that went on with the chat still writes in it.
    const c = await aWindow(root, []);
    await c.openSaved();
    expect(c.shown().join('\n')).toMatch(/task one[^]*task two[^]*Hello there\.$/);
    expect(c.shown().join('\n')).not.toContain('Done here.');
  });

  it('tells it once also in a chat that was opened before the other window wrote', async () => {
    const root = await aFolder();
    const ready = gate();
    const a = await aWindow(root, [{ text: 'Hi.' }, { text: 'Done.', after: ready.opened }]);
    await a.send('task one');
    const b = await aWindow(root, [{ text: 'Hello there.' }]);
    await b.openSaved();
    a.begin('task two');
    await until('the first step', () => a.asked.length === 3);
    await b.send('task three');

    expect(b.last()).toMatch(/^notice: Another window is writing a reply .* was not sent/);
    expect(b.state().draft).toBe('task three');
    await b.send('task three');
    expect(b.asked).toHaveLength(1);
    expect(b.last()).toContain('Hello there.');
    ready.open();
  });

  it('keeps a message sent as the other reply ends, in the chat or in the box', async () => {
    for (let moment = 0; moment < 12; moment += 1) {
      const root = await aFolder();
      const ready = gate();
      const a = await aWindow(root, [{ text: 'Done here.', after: ready.opened }]);
      a.begin('task one');
      await until('the first step', () => a.asked.length === 2);
      const b = await aWindow(root, [{ text: 'Hello there.' }]);
      await b.openSaved();
      ready.open();
      await new Promise((resolve) => setTimeout(resolve, moment));
      const where = `sent after ${String(moment)} ms`;
      let went = false;
      for (let sends = 0; !went; sends += 1) {
        // Each that does not go comes back whole, and says so.
        expect(sends, where).toBeLessThan(3);
        await b.send('task two');
        went = b.asked.length === 1;
        expect(b.state().draft, where).toBe(went ? '' : 'task two');
        expect(b.last(), where).toContain(went ? 'Hello there.' : 'was not sent');
      }
      await until('the end of the reply', () => a.state().pending === null);

      // What is saved holds each message once, and what the model was asked.
      const c = await aWindow(root, []);
      await c.openSaved();
      expect(
        c.shown().filter((entry) => USER.test(entry)),
        where,
      ).toEqual(['user: task one', 'user: task two']);
      const saved = c.shown().join('\n').includes('Done here.');
      expect(b.asked[0]?.includes('Done here.'), where).toBe(saved);
    }
  });
});
