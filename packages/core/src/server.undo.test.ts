import {
  CoreErrorCode,
  type Message,
  type ProposedCommand,
  PROTOCOL_VERSION,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openBuiltinTools } from './tools/builtinTools.js';
import { serve } from './server.js';
import { type ScriptedReply, createScriptedModel } from './testing/scriptedModel.js';

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    // A file may be held for a moment on Windows.
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

const READS: ScriptedReply = { steps: [{ tool: 'read_file', input: { path: 'src/a.ts' } }] };
const EDITS: ScriptedReply = {
  steps: [{ tool: 'edit_file', input: { path: 'src/a.ts', old_text: 'one', new_text: 'two' } }],
};
const ENDS: ScriptedReply = { steps: [{ text: 'Done.' }] };
/** One turn that reads the file and changes it. */
const CHANGES = [READS, EDITS, ENDS];
const undo = (input: object): ScriptedReply => ({ steps: [{ tool: 'undo_changes', input }] });
const says = (text: string): ScriptedReply => ({ steps: [{ text }] });

interface Options {
  /** What the client answers when files are to be put back, or nothing to let it wait. */
  readonly answers?: (asked: ProposedCommand) => object | undefined;
  /** The client shows commands. By default it does. */
  readonly commands?: boolean;
  /** Changes are found by snapshots, as with a storage of the client. */
  readonly snapshots?: boolean;
}

/** As the extension answers: at once when nothing can be lost, and else what the person wrote. */
const asPerson = (asked: ProposedCommand): object =>
  asked.ordinary === true ? { decision: 'accept' } : { decision: 'refuse', said: 'sure, whatever' };

/**
 * A client connected to a core that runs in this process, on a folder of
 * its own with the tools that change files. It accepts every change and
 * command it is asked about.
 */
async function connect(replies: readonly ScriptedReply[], options: Options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'icode-undo-server-'));
  folders.push(root);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'a.ts'), 'one\n');
  const beside = await mkdtemp(join(tmpdir(), 'icode-undo-kept-'));
  folders.push(beside);
  const model = createScriptedModel(replies);
  /** What was asked about putting files back, in order. */
  const asked: ProposedCommand[] = [];
  let made = 0;
  let nextId = 100;
  const received: Message[] = [];
  /** Whether each change waited for the person, in the order they came. */
  const asks: boolean[] = [];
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
  const approve = (approval: string, answer: object): void => {
    nextId += 1;
    send({
      jsonrpc: '2.0',
      id: nextId,
      method: 'chat/approve',
      params: { approval, ...answer },
    });
  };
  const closed = serve({
    input: input(),
    write: (text) => {
      for (const line of text.split('\n')) {
        if (line === '') {
          continue;
        }
        const message = parseMessage(line);
        received.push(message);
        if ('method' in message && message.method === 'chat/approval') {
          const { approval, mustAsk, command } = message.params as {
            approval: string;
            mustAsk: boolean;
            command?: ProposedCommand;
          };
          if (command?.restores !== undefined) {
            asked.push(command);
            const answer = (options.answers ?? asPerson)(command);
            if (answer !== undefined) {
              approve(approval, answer);
            }
          } else {
            asks.push(mustAsk);
            approve(approval, { decision: 'accept' });
          }
        }
      }
      for (const waiter of waiters.splice(0)) {
        waiter();
      }
    },
    model,
    // The tools as the engine itself makes them for a client that shows changes.
    openTools: (config, offer) =>
      openBuiltinTools(config, undefined, {
        ...offer,
        ...(options.snapshots === true ? { snapshots: beside } : {}),
      }),
    createConversationId: () => {
      made += 1;
      return `c${String(made)}`;
    },
    info: { name: 'test-core', version: '0' },
  });
  const until = async (fits: (message: Message) => boolean): Promise<Message> => {
    for (;;) {
      const found = received.find(fits);
      if (found) {
        return found;
      }
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const response = async (id: number | string) =>
    (await until((message) => isResponse(message) && message.id === id)) as Message & {
      result?: Record<string, unknown>;
      error?: { code: number };
    };
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: 'test', version: '0' },
      workspace: { folders: [root] },
      approvals: true,
      ...(options.commands === false ? {} : { commands: true }),
    },
  });
  // Opening the workspace takes a moment, and nothing else is taken before it.
  const opened = await response(1);
  send({ jsonrpc: '2.0', id: 2, method: 'conversation/create' });
  // The workspace is open and the conversation is there before anything else is asked.
  await response(2);
  return {
    root,
    opened,
    asks,
    model,
    asked,
    until,
    response,
    text: () => readFile(join(root, 'src', 'a.ts'), 'utf8'),
    write: (content: string, path = 'src/a.ts') => writeFile(join(root, path), content),
    /** The last message a request to the model held, by default of the latest request. */
    told: (request = -1) =>
      JSON.stringify(model.asked.at(request)?.messages.at(-1)).replaceAll('\\"', '"'),
    /** Sends a message and waits for the turn to end. */
    chat: async (id: number | string, text = 'Go.', conversationId = 'c1') => {
      send({ jsonrpc: '2.0', id, method: 'chat/send', params: { conversationId, text } });
      return response(id);
    },
    create: async (id: number) => {
      send({ jsonrpc: '2.0', id, method: 'conversation/create' });
      return response(id);
    },
    begin: (id: number, conversationId = 'c1') => {
      send({ jsonrpc: '2.0', id, method: 'chat/send', params: { conversationId, text: 'Go.' } });
    },
    tell: (method: string, params: unknown) => {
      send({ jsonrpc: '2.0', method, params });
    },
    /** Sends a request as it is given. */
    ask: async (id: number, method: string, params: unknown) => {
      send({ jsonrpc: '2.0', id, method, params });
      return response(id);
    },
    end: async () => {
      send(null);
      await closed;
    },
  };
}

describe('getting back what files held before an earlier reply', { timeout: 60_000 }, () => {
  it('is offered as one tool, to a client that shows what is asked about', async () => {
    const client = await connect(CHANGES);
    const other = await connect([], { commands: false });

    const tools = client.opened.result?.tools as string[];
    expect(tools.filter((name) => name.includes('changes'))).toEqual(['undo_changes']);
    expect(other.opened.result?.tools).toEqual(['read_file', 'edit_file', 'create_file']);
    await client.chat(3);
    expect(client.model.asked[0]?.system).toContain('When the person asks for a change, make it');
    await client.end();
    await other.end();
  });

  it('puts the files back at once, tells what became of them, and can be undone itself', async () => {
    const client = await connect([
      ...CHANGES,
      undo({}),
      undo({ replies: [1] }),
      ENDS,
      undo({ replies: [2] }),
      ENDS,
    ]);
    const changes = { files: 1, named: [{ root: client.root, path: 'src/a.ts' }] };
    expect((await client.chat(3, 'Make it two')).result).toMatchObject({ changes });

    const answer = await client.chat(4, 'hmm, the old one was better');

    expect(client.told(4)).toContain('Reply 1 to "Make it two":\\n- src/a.ts');
    expect(client.told()).toContain('src/a.ts: restored');
    expect(await client.text()).toBe('one\n');
    // The client is told that nothing of the person can be lost, and which files these are.
    expect(client.asked).toEqual([
      {
        kind: 'command',
        command: 'Put back to before reply 1:\nsrc/a.ts',
        root: client.root,
        ordinary: true,
        restores: changes.named,
      },
    ]);
    // Putting back is a change of the reply that does it, so it can be taken back too.
    expect(answer.result).toMatchObject({ changes });
    await client.chat(5, 'no, bring it back');
    expect(await client.text()).toBe('two\n');
    await client.end();
  });

  it('puts back only the files that are named, or those of a folder', async () => {
    const creates = (path: string): ScriptedReply => ({
      steps: [{ tool: 'create_file', input: { path, content: 'x\n' } }],
    });
    const client = await connect([
      READS,
      EDITS,
      creates('web/one.css'),
      creates('page.html'),
      ENDS,
      undo({ replies: [1], files: ['./web/'] }),
      ENDS,
    ]);
    await mkdir(join(client.root, 'web'));
    await client.chat(3);

    await client.chat(4, 'put back only the css');

    expect(client.told()).toContain('web/one.css: removed');
    expect(await readdir(join(client.root, 'web'))).toEqual([]);
    expect(await readdir(client.root)).toContain('page.html');
    expect(await client.text()).toBe('two\n');
    await client.end();
  });

  it('goes back past several replies in one call', async () => {
    const again: ScriptedReply = {
      steps: [
        { tool: 'edit_file', input: { path: 'src/a.ts', old_text: 'two', new_text: 'three' } },
      ],
    };
    const client = await connect([
      ...CHANGES,
      again,
      ENDS,
      undo({ replies: [1] }),
      undo({ replies: [1, 2] }),
      ENDS,
    ]);
    await client.chat(3);
    await client.chat(4);

    await client.chat(5, 'go back to before all of this');

    expect(client.told(6)).toContain('src/a.ts: left as it is, it was changed since');
    expect(await client.text()).toBe('one\n');
    await client.end();
  });

  it('changes nothing for a reply or a file that is not known, or in another chat', async () => {
    const client = await connect([
      ...CHANGES,
      undo({ replies: [7] }),
      undo({ replies: [1], files: ['src/other.ts'] }),
      ENDS,
      undo({}),
      undo({ replies: [1] }),
      ENDS,
    ]);
    await client.chat(3);
    await client.chat(4);
    expect(client.told(4)).toContain('no changes of reply 7 are kept');
    expect(client.told(5)).toContain('no change of such a file is kept of those replies');
    await client.create(5);

    await client.chat(6, 'undo that', 'c2');

    expect(client.told(7)).toContain('No changes of earlier replies are kept in this chat.');
    expect(client.told()).toContain('no changes of reply 1 are kept');
    expect(await client.text()).toBe('two\n');
    await client.end();
  });

  it('puts nothing back when the client says that a file is not saved', async () => {
    const client = await connect([...CHANGES, undo({ replies: [1] }), ENDS], {
      answers: (asked) => ({ decision: 'unsaved', unsaved: asked.restores }),
    });
    await client.chat(3);

    await client.chat(4, 'undo that');

    expect(client.told()).toContain(
      'src/a.ts is open in the editor with changes that are not saved',
    );
    expect(await client.text()).toBe('two\n');
    await client.end();
  });

  it('takes a plain yes of a person who is asked first, also when nothing could read it', async () => {
    const client = await connect(
      [...CHANGES, undo({ replies: [1] }), says('Well, let me see'), ENDS],
      {
        answers: () => ({ decision: 'refuse', said: 'yes' }),
      },
    );
    await client.chat(3);

    await client.chat(4, 'undo that');

    expect(client.told()).toContain('src/a.ts: restored');
    expect(await client.text()).toBe('one\n');
    await client.end();
  });

  it('puts nothing back once the reply is stopped while the person is asked', async () => {
    const client = await connect([...CHANGES, undo({ replies: [1], question: 'Sure?' })], {
      answers: () => undefined,
    });
    await client.chat(3);
    client.begin(4);
    await client.until(
      (message) =>
        'method' in message &&
        message.method === 'chat/approval' &&
        JSON.stringify(message.params).includes('Sure?'),
    );

    client.tell('$/cancel', { id: 4 });

    expect((await client.response(4)).result).toMatchObject({ stopReason: 'cancelled' });
    expect(await client.text()).toBe('two\n');
    await client.end();
  });
});

describe('a file that may hold work of the person', { timeout: 60_000 }, () => {
  const question = 'You changed a.ts after me. Put the old one back anyway?';
  const asks = undo({ replies: [1], question });

  it('is left without a question, and put back on a yes to one that shows the files', async () => {
    const client = await connect([
      ...CHANGES,
      undo({ replies: [1] }),
      asks,
      says('yes'),
      ENDS,
      undo({ replies: [2] }),
      ENDS,
    ]);
    await client.chat(3);
    await client.write('mine\n');

    await client.chat(4, 'undo that');

    expect(client.told(4)).toContain('src/a.ts: left as it is, it was changed since');
    expect(client.asked.at(-1)).toMatchObject({
      question,
      command: 'Put back to before reply 1, and lose what is in them now:\nsrc/a.ts',
    });
    expect(client.asked.at(-1)).not.toHaveProperty('ordinary');
    // The answer is read by the same reader as one about a command.
    const [reading] = client.model.asked[5]?.messages[0]?.parts ?? [];
    expect(JSON.stringify(reading)).toContain('sure, whatever');
    expect(await client.text()).toBe('one\n');
    // What the person had written there was kept, and comes back.
    await client.chat(5, 'oh, I need mine after all');
    expect(await client.text()).toBe('mine\n');
    await client.end();
  });

  it('is left when their answer is no yes', async () => {
    const client = await connect([...CHANGES, asks, says('other'), ENDS]);
    await client.chat(3);
    await client.write('mine\n');

    await client.chat(4, 'undo that');

    expect(client.told()).toContain('sure, whatever');
    expect(await client.text()).toBe('mine\n');
    await client.end();
  });

  it('is so when it changed while a command ran, and what the project ignores is not kept', async () => {
    const runs: ScriptedReply = {
      steps: [{ tool: 'run_command', input: { command: 'node change.js' } }],
    };
    const client = await connect(
      [runs, ENDS, undo({}), undo({ replies: [1] }), asks, says('yes'), ENDS],
      { snapshots: true },
    );
    await client.write(
      [
        "const fs = require('node:fs');",
        "fs.writeFileSync('src/a.ts', 'two\\n');",
        "fs.rmSync('gone.ts');",
        "fs.writeFileSync('ignored.log', 'two\\n');",
      ].join('\n'),
      'change.js',
    );
    await client.write('*.log\n', '.gitignore');
    await client.write('one\n', 'ignored.log');
    await client.write('old\n', 'gone.ts');
    await client.chat(3, 'Run it');

    await client.chat(4, 'get that file back');

    expect(client.told(3)).toContain('- src/a.ts');
    expect(client.told(3)).not.toContain('ignored.log');
    expect(client.told(4)).toContain('src/a.ts: left as it is, it changed while a command ran');
    // A deleted file has nothing left in it to lose: it comes back at once.
    expect(client.told(4)).toContain('gone.ts: restored');
    expect(await readFile(join(client.root, 'gone.ts'), 'utf8')).toBe('old\n');
    expect(await client.text()).toBe('one\n');
    expect(await readFile(join(client.root, 'ignored.log'), 'utf8')).toBe('two\n');
    await client.end();
  });
});

describe('whether the person must be asked about a change of the real tools', () => {
  const creates = (path: string): ScriptedReply => ({
    steps: [{ tool: 'create_file', input: { path, content: '{}' } }],
  });

  it('is not so for an ordinary file, and is for a guarded one', async () => {
    const client = await connect([...CHANGES, creates('app.code-workspace'), ENDS]);
    await client.chat(3);
    await client.chat(4);

    expect(client.asks).toEqual([false, true]);
    await client.end();
  }, 60_000);
});

describe('showing what an earlier reply changed', () => {
  it.each([true, false])(
    'names its files and gives the lines of one, with snapshots %s',
    async (snapshots) => {
      const creates: ScriptedReply = {
        steps: [{ tool: 'create_file', input: { path: 'b.ts', content: 'b\n' } }],
      };
      const client = await connect([READS, EDITS, creates, ENDS, ENDS], { snapshots });
      await client.chat(3);
      await client.chat(4);
      const turn = { conversationId: 'c1', requestId: 3 };
      const file = { ...turn, root: client.root, path: 'src/a.ts' };

      const review = await client.ask(5, 'chat/turnReview', turn);
      expect(review.result).toEqual({
        files: [
          {
            root: client.root,
            path: 'b.ts',
            change: 'new',
            lines: { added: 1, removed: 0 },
            before: { state: 'absent' },
            now: { state: 'file', size: 2, text: true },
          },
          {
            root: client.root,
            path: 'src/a.ts',
            change: 'edited',
            lines: { added: 1, removed: 1 },
            before: { state: 'file', size: 4, text: true },
            now: { state: 'file', size: 4, text: true },
          },
        ],
        more: 0,
      });
      expect((await client.ask(6, 'chat/turnFile', file)).result).toEqual({
        content: Buffer.from('one\n').toString('base64'),
      });
      expect((await client.ask(7, 'chat/turnLines', file)).result).toEqual({
        added: 1,
        removed: 1,
        parts: [
          [
            { kind: 'removed', number: 1, text: 'one' },
            { kind: 'added', number: 1, text: 'two' },
          ],
        ],
      });

      const refused = async (id: number, method: string, params: object) =>
        (await client.ask(id, method, params)).error?.code;
      // A file that was not there has nothing from before, and one of no turn has nothing at all.
      expect(await refused(8, 'chat/turnFile', { ...file, path: 'b.ts' })).toBe(
        CoreErrorCode.FileNotKept,
      );
      expect(await refused(9, 'chat/turnLines', { ...file, path: 'c.ts' })).toBe(
        CoreErrorCode.FileNotKept,
      );
      expect(await refused(10, 'chat/turnReview', { ...turn, requestId: 4 })).toBe(
        CoreErrorCode.NothingKept,
      );
      expect(await refused(11, 'chat/turnReview', { ...turn, conversationId: 'c9' })).toBe(
        CoreErrorCode.UnknownConversation,
      );
      await client.end();
    },
    60_000,
  );
});
