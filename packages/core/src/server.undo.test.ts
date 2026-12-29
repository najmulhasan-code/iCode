import {
  CoreErrorCode,
  ErrorCode,
  type Message,
  PROTOCOL_VERSION,
  isChatTurnFileResult,
  isChatTurnReviewResult,
  isChatUndoFilesResult,
  isChatUndoResult,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openBuiltinTools } from './builtinTools.js';
import { serve } from './server.js';
import { type ScriptedReply, createScriptedModel } from './testing/scriptedModel.js';

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true });
  }
});

const READS: ScriptedReply = { steps: [{ tool: 'read_file', input: { path: 'src/a.ts' } }] };
const EDITS: ScriptedReply = {
  steps: [{ tool: 'edit_file', input: { path: 'src/a.ts', old_text: 'one', new_text: 'two' } }],
};
const ENDS: ScriptedReply = { steps: [{ text: 'Done.' }] };
/** One turn that reads the file and changes it. */
const CHANGES = [READS, EDITS, ENDS];

/**
 * A client connected to a core that runs in this process, on a folder of
 * its own with the tools that change files. It accepts every change it is
 * asked about, unless told to hold them.
 */
async function connect(replies: readonly ScriptedReply[], hold = false) {
  const root = await mkdtemp(join(tmpdir(), 'icode-undo-server-'));
  folders.push(root);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'a.ts'), 'one\n');
  const model = createScriptedModel(replies);
  let made = 0;
  let nextId = 100;
  const received: Message[] = [];
  const held: string[] = [];
  /** Whether each change waited for the person, in the order they came. */
  const asks: boolean[] = [];
  /** Done once, at the moment a message that fits is written. */
  const hooks: { fits: (message: Message) => boolean; act: () => void }[] = [];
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
  const accept = (approval: string): void => {
    nextId += 1;
    send({
      jsonrpc: '2.0',
      id: nextId,
      method: 'chat/approve',
      params: { approval, decision: 'accept' },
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
        for (const hook of hooks.splice(0)) {
          if (hook.fits(message)) {
            hook.act();
          } else {
            hooks.push(hook);
          }
        }
        if ('method' in message && message.method === 'chat/approval') {
          const { approval, mustAsk } = message.params as {
            approval: string;
            mustAsk: boolean;
          };
          asks.push(mustAsk);
          if (hold) {
            held.push(approval);
          } else {
            accept(approval);
          }
        }
      }
      for (const waiter of waiters.splice(0)) {
        waiter();
      }
    },
    model,
    // The tools as the engine itself makes them for a client that shows changes.
    openTools: (config, offer) => openBuiltinTools(config, undefined, offer),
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
    held,
    accept,
    until,
    response,
    text: () => readFile(join(root, 'src', 'a.ts'), 'utf8'),
    write: (content: string) => writeFile(join(root, 'src', 'a.ts'), content),
    /** Sends a message and waits for the turn to end. */
    chat: async (id: number | string, conversationId = 'c1') => {
      send({ jsonrpc: '2.0', id, method: 'chat/send', params: { conversationId, text: 'Go.' } });
      return response(id);
    },
    /** Sends a message at the very moment the answer to a request is written. */
    chatOnAnswerTo: (answered: number, id: number) => {
      hooks.push({
        fits: (message) => isResponse(message) && message.id === answered,
        act: () => {
          send({
            jsonrpc: '2.0',
            id,
            method: 'chat/send',
            params: { conversationId: 'c1', text: 'Go.' },
          });
        },
      });
    },
    create: async (id: number) => {
      send({ jsonrpc: '2.0', id, method: 'conversation/create' });
      return response(id);
    },
    begin: (id: number, conversationId = 'c1') => {
      send({ jsonrpc: '2.0', id, method: 'chat/send', params: { conversationId, text: 'Go.' } });
    },
    /** Asks for a turn to be taken back. Where a turn is named, the files that are not saved are added. */
    undo: async (id: number, params: unknown, unsaved: readonly unknown[] = []) => {
      let whole = params;
      if (typeof params === 'object' && params !== null && 'requestId' in params) {
        // As a client does: the files are asked for first, and their name given back.
        send({ jsonrpc: '2.0', id: `files-${String(id)}`, method: 'chat/undoFiles', params });
        const kept = await response(`files-${String(id)}`);
        whole = { ...params, checkpoint: kept.result?.checkpoint ?? 'none', unsaved };
      }
      send({ jsonrpc: '2.0', id, method: 'chat/undo', params: whole });
      return response(id);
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

describe('taking a turn back at the request of the client', () => {
  it('works with the tools the engine offers a client that shows changes', async () => {
    const client = await connect(CHANGES);

    expect(client.opened.result?.tools).toEqual(['read_file', 'edit_file', 'create_file']);
    await client.chat(3);
    expect(client.model.asked[0]?.system).toContain('When the person asks for a change, make it');
    await client.end();
  });

  it('puts the files back, and answers what became of each', async () => {
    const client = await connect(CHANGES);
    // The answer to the turn says how many files it changed, and that this
    // engine keeps the changes of one turn only.
    expect((await client.chat(3)).result).toMatchObject({
      stopReason: 'end',
      changes: { files: 1, only: true },
    });
    expect(await client.text()).toBe('two\n');

    const answer = await client.undo(4, { conversationId: 'c1', requestId: 3 });

    expect(answer.result).toStrictEqual({
      files: [{ root: client.root, path: 'src/a.ts', state: 'restored' }],
      again: false,
    });
    expect(isChatUndoResult(answer.result)).toBe(true);
    expect(await client.text()).toBe('one\n');
    await client.end();
  });

  it('tells the model with the next message which files were put back', async () => {
    const client = await connect([...CHANGES, ENDS]);
    await client.chat(3);
    await client.undo(4, { conversationId: 'c1', requestId: 3 });

    await client.chat(5);

    const said = client.model.asked.at(-1)?.messages.at(-1);
    expect(said?.role).toBe('user');
    expect(said?.parts).toHaveLength(2);
    expect(said?.parts[0]).toMatchObject({ kind: 'text' });
    const note = said?.parts[0]?.kind === 'text' ? said.parts[0].text : '';
    expect(note).toContain('src/a.ts');
    expect(note).toContain('Read a file again');
    expect(said?.parts[1]).toStrictEqual({ kind: 'text', text: 'Go.' });
    await client.end();
  });

  it('has the file read again before the model edits it once more', async () => {
    const client = await connect([...CHANGES, EDITS, ENDS]);
    await client.chat(3);
    await client.undo(4, { conversationId: 'c1', requestId: 3 });

    await client.chat(5);

    expect(await client.text()).toBe('one\n');
    await client.end();
  });

  it('leaves a file the person changed since, says why, and tells the model nothing', async () => {
    const client = await connect([...CHANGES, ENDS]);
    await client.chat(3);
    await client.write('two\nmine\n');

    const answer = await client.undo(4, { conversationId: 'c1', requestId: 3 });

    expect(answer.result).toStrictEqual({
      files: [
        {
          root: client.root,
          path: 'src/a.ts',
          state: 'left',
          why: 'it was changed since the turn',
        },
      ],
      again: false,
    });
    expect(await client.text()).toBe('two\nmine\n');
    await client.chat(5);
    expect(client.model.asked.at(-1)?.messages.at(-1)?.parts).toHaveLength(1);
    await client.end();
  });

  it('names the files kept of a turn, and changes nothing by that', async () => {
    const client = await connect(CHANGES);
    await client.chat(3);
    const turn = { conversationId: 'c1', requestId: 3 };

    const answer = await client.ask(4, 'chat/undoFiles', turn);

    expect(answer.result).toStrictEqual({
      checkpoint: expect.stringMatching(/^[0-9a-f]{24}$/) as unknown,
      files: [{ root: client.root, path: 'src/a.ts' }],
    });
    expect(isChatUndoFilesResult(answer.result)).toBe(true);
    expect(await client.text()).toBe('two\n');
    // Still kept: the turn can be taken back afterwards.
    expect((await client.undo(5, turn)).result).toMatchObject({ files: [{ state: 'restored' }] });
    await client.end();
  });

  it('names no files of a turn that is not kept, of no conversation, or asked for badly', async () => {
    const client = await connect(CHANGES);
    await client.chat(3);
    const code = async (id: number, params: unknown) =>
      (await client.ask(id, 'chat/undoFiles', params)).error?.code;

    expect(await code(4, { conversationId: 'c1', requestId: 9 })).toBe(CoreErrorCode.NothingToUndo);
    expect(await code(5, { conversationId: 'c9', requestId: 3 })).toBe(
      CoreErrorCode.UnknownConversation,
    );
    expect(await code(6, { conversationId: 'c1' })).toBe(ErrorCode.InvalidParams);
    await client.end();
  });

  it('leaves a file that is open with changes that are not saved, and keeps it', async () => {
    const client = await connect([...CHANGES, ENDS]);
    await client.chat(3);
    const turn = { conversationId: 'c1', requestId: 3 };
    const file = { root: client.root, path: 'src/a.ts' };

    const first = await client.undo(4, turn, [file]);

    expect(first.result).toStrictEqual({
      files: [{ ...file, state: 'left', why: 'it has unsaved changes in the editor' }],
      again: true,
    });
    expect(await client.text()).toBe('two\n');
    // Nothing was put back, so the model is told nothing.
    await client.chat(5);
    expect(JSON.stringify(client.model.asked.at(-1)?.messages)).not.toContain('took back');
    // Asked again once nothing is unsaved, it is put back.
    const second = await client.undo(6, turn);
    expect(second.result).toMatchObject({ files: [{ state: 'restored' }], again: false });
    expect(await client.text()).toBe('one\n');
    await client.end();
  });

  it('takes nothing back when it is not said which files are not saved', async () => {
    const client = await connect(CHANGES);
    await client.chat(3);

    const turn = { conversationId: 'c1', requestId: 3 };
    const kept = await client.ask(4, 'chat/undoFiles', turn);
    const checkpoint = kept.result?.checkpoint;

    const unsaid = await client.ask(5, 'chat/undo', { ...turn, checkpoint });
    const unnamed = await client.ask(6, 'chat/undo', { ...turn, unsaved: [] });

    expect(unsaid.error?.code).toBe(ErrorCode.InvalidParams);
    expect(unnamed.error?.code).toBe(ErrorCode.InvalidParams);
    expect(await client.text()).toBe('two\n');
    await client.end();
  });

  it('takes nothing back with a list of files that was looked at before another undo', async () => {
    const client = await connect(CHANGES);
    await client.chat(3);
    const turn = { conversationId: 'c1', requestId: 3 };
    const file = { root: client.root, path: 'src/a.ts' };
    const looked = (await client.ask(4, 'chat/undoFiles', turn)).result?.checkpoint;
    // Taken back once with the file left as unsaved: what is kept has a new name.
    await client.undo(5, turn, [file]);

    const late = await client.ask(6, 'chat/undo', { ...turn, checkpoint: looked, unsaved: [] });
    const wrong = await client.undo(7, turn, [{ root: client.root, path: 'src/other.ts' }]);

    expect(late.error?.code).toBe(CoreErrorCode.UndoOutOfDate);
    expect(wrong.error?.code).toBe(CoreErrorCode.UndoOutOfDate);
    expect(await client.text()).toBe('two\n');
    // Looked at again, it is taken back.
    expect((await client.undo(8, turn)).result).toMatchObject({ files: [{ state: 'restored' }] });
    await client.end();
  });

  it('says when asking again can put more back', async () => {
    const client = await connect(CHANGES);
    await client.chat(3);
    // Something stands in its place for a moment that is no file.
    await rm(join(client.root, 'src', 'a.ts'));
    await mkdir(join(client.root, 'src', 'a.ts'));

    const first = await client.undo(4, { conversationId: 'c1', requestId: 3 });
    expect(first.result).toMatchObject({ files: [{ state: 'left' }], again: true });
    await rm(join(client.root, 'src', 'a.ts'), { recursive: true });
    await client.write('two\n');
    const second = await client.undo(5, { conversationId: 'c1', requestId: 3 });

    expect(second.result).toMatchObject({ files: [{ state: 'restored' }], again: false });
    expect(await client.text()).toBe('one\n');
    await client.end();
  });

  it('takes a turn back once, and no turn that changed nothing or is not known', async () => {
    const client = await connect([...CHANGES, ENDS]);
    await client.chat(3);
    expect((await client.chat(4)).result).not.toHaveProperty('changes');

    // The turn of request 4 changed nothing, and what request 3 changed is still kept.
    for (const requestId of [4, 99, '3']) {
      const answer = await client.undo(10 + Number(requestId), { conversationId: 'c1', requestId });
      expect(answer.error?.code).toBe(CoreErrorCode.NothingToUndo);
    }
    expect(await client.text()).toBe('two\n');
    expect((await client.undo(5, { conversationId: 'c1', requestId: 3 })).result).toBeDefined();
    expect((await client.undo(6, { conversationId: 'c1', requestId: 3 })).error?.code).toBe(
      CoreErrorCode.NothingToUndo,
    );
    expect(await client.text()).toBe('one\n');
    await client.end();
  });

  it('keeps the turns of two conversations apart', async () => {
    const client = await connect(CHANGES);
    await client.create(3);
    await client.chat(4);

    expect((await client.undo(5, { conversationId: 'c2', requestId: 4 })).error?.code).toBe(
      CoreErrorCode.NothingToUndo,
    );
    expect((await client.undo(6, { conversationId: 'c9', requestId: 4 })).error?.code).toBe(
      CoreErrorCode.UnknownConversation,
    );
    expect(await client.text()).toBe('two\n');
    await client.end();
  });

  it('keeps the changes of a turn that begins the moment the one before is answered', async () => {
    const again: ScriptedReply = {
      steps: [
        { tool: 'edit_file', input: { path: 'src/a.ts', old_text: 'two', new_text: 'three' } },
      ],
    };
    const client = await connect([...CHANGES, again, ENDS]);
    client.chatOnAnswerTo(3, 4);
    await client.chat(3);
    await client.response(4);
    expect(await client.text()).toBe('three\n');

    const answer = await client.undo(5, { conversationId: 'c1', requestId: 4 });

    expect(answer.result).toMatchObject({ files: [{ state: 'restored' }] });
    expect(await client.text()).toBe('two\n');
    await client.end();
  });

  it('takes a file away that the turn made, and tells the model that it is gone', async () => {
    const creates: ScriptedReply = {
      steps: [{ tool: 'create_file', input: { path: 'src/new, [1].ts', content: 'x\n' } }],
    };
    const client = await connect([creates, ENDS, ENDS]);
    await client.chat(3);

    const answer = await client.undo(4, { conversationId: 'c1', requestId: 3 });

    expect(answer.result).toStrictEqual({
      files: [{ root: client.root, path: 'src/new, [1].ts', state: 'removed' }],
      again: false,
    });
    await client.chat(5);
    const said = client.model.asked.at(-1)?.messages.at(-1)?.parts[0];
    expect(said).toStrictEqual({
      kind: 'text',
      text: '[The person took back the changes of an earlier turn. These files, which that turn made, are gone: "src/new, [1].ts".]\n\n',
    });
    await client.end();
  });

  it('takes nothing back while a turn of the conversation runs', async () => {
    const client = await connect([...CHANGES, READS, EDITS, ENDS], true);
    client.begin(3);
    await client.until(() => client.held.length === 1);
    client.accept(client.held[0] ?? '');
    await client.response(3);
    expect(await client.text()).toBe('two\n');
    // The next turn waits for the person, and is not over.
    client.begin(4);
    await client.until(() => client.model.asked.length === 5);

    const answer = await client.undo(5, { conversationId: 'c1', requestId: 3 });

    expect(answer.error?.code).toBe(CoreErrorCode.ConversationBusy);
    expect(await client.text()).toBe('two\n');
    await client.end();
  });

  it.each([
    ['nothing', undefined],
    ['no turn', { conversationId: 'c1' }],
    ['no conversation', { requestId: 3 }],
  ])('refuses a request with %s', async (_, params) => {
    const client = await connect([]);

    expect((await client.undo(3, params)).error?.code).toBe(ErrorCode.InvalidParams);
    await client.end();
  });
});

describe('reviewing a turn at the request of the client', () => {
  it('names each file as it was before and is now, and gives what it held before', async () => {
    const client = await connect(CHANGES);
    await client.chat(3);
    const turn = { conversationId: 'c1', requestId: 3 };

    const review = await client.ask(4, 'chat/turnReview', turn);

    expect(isChatTurnReviewResult(review.result)).toBe(true);
    expect(review.result).toStrictEqual({
      checkpoint: expect.stringMatching(/^[0-9a-f]{24}$/) as unknown,
      files: [
        {
          root: client.root,
          path: 'src/a.ts',
          before: { state: 'file', size: 4, text: true },
          now: { state: 'file', size: 4, text: true },
        },
      ],
      more: 0,
    });
    const file = { ...turn, checkpoint: review.result?.checkpoint, root: client.root };
    const before = await client.ask(5, 'chat/turnFile', { ...file, path: 'src/a.ts' });
    expect(isChatTurnFileResult(before.result)).toBe(true);
    expect(Buffer.from(String(before.result?.content), 'base64').toString()).toBe('one\n');
    expect(await client.text()).toBe('two\n');
    await client.end();
  });

  it('gives nothing of another file, an old list, or a turn taken back', async () => {
    const client = await connect(CHANGES);
    await client.chat(3);
    const turn = { conversationId: 'c1', requestId: 3 };
    const review = await client.ask(4, 'chat/turnReview', turn);
    const file = { ...turn, checkpoint: review.result?.checkpoint, root: client.root };
    const code = async (id: number, params: unknown) =>
      (await client.ask(id, 'chat/turnFile', params)).error?.code;

    expect(await code(5, { ...file, path: 'src/other.ts' })).toBe(CoreErrorCode.FileNotKept);
    expect(await code(6, { ...file, path: '../outside.ts' })).toBe(ErrorCode.InvalidParams);
    expect(await code(7, { ...file, checkpoint: 'old', path: 'src/a.ts' })).toBe(
      CoreErrorCode.UndoOutOfDate,
    );
    await client.undo(8, turn);
    expect(await code(9, { ...file, path: 'src/a.ts' })).toBe(CoreErrorCode.NothingToUndo);
    expect((await client.ask(10, 'chat/turnReview', turn)).error?.code).toBe(
      CoreErrorCode.NothingToUndo,
    );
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
  });
});
