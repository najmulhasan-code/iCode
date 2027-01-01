import * as assert from 'node:assert/strict';
import { type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as vscode from 'vscode';
import { type TestCase, waitFor } from './harness';

const EXTENSION_ID = 'najmulhasan-code.icode';

/** What the extension hands to its tests when VS Code runs it in test mode. */
interface TestApi {
  useModel(model: {
    provider: string;
    apiKey: string;
    baseUrl?: string;
    model?: string;
  }): Promise<void>;
  useNoKey(): void;
  sendMessage(text: string): Promise<{ readonly text: string; readonly stopReason: string }>;
  submitInChatView(text: string): Promise<{
    readonly text?: string;
    readonly stopReason?: string;
    readonly error?: string;
    /** What the page displayed for this message. */
    readonly shown?: string;
  }>;
  /** Answers the command the chat asks about with a message. Gives whether one waited. */
  answerCommand(text: string): boolean;
  newChat(): Promise<string>;
  chats(): { readonly key: number; readonly text: string; readonly current: boolean }[];
  openChat(key: number): Promise<string>;
  deleteChat(key: number): Promise<boolean>;
  stopEngine(): Promise<void>;
  refreshChats(): Promise<void>;
  sideViewVisible(): boolean;
  sidePageOpen(): boolean;
}

interface SeenRequest {
  readonly authorization: string | undefined;
  readonly body: {
    readonly model?: string;
    readonly messages?: unknown;
    readonly tools?: readonly { readonly function?: { readonly name?: string } }[];
  };
}

/** A local server that stands in for an OpenAI-compatible model provider. */
async function startModelServer(respond: (response: ServerResponse) => void) {
  const requests: SeenRequest[] = [];
  const server = createServer((request, response) => {
    let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      text += chunk;
    });
    request.on('end', () => {
      // The extension also asks which models there are. This server has no list of them.
      if (request.method !== 'POST') {
        response.writeHead(404).end();
        return;
      }
      requests.push({
        authorization: request.headers.authorization,
        body: JSON.parse(text) as SeenRequest['body'],
      });
      respond(response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

function streamReply(response: ServerResponse, pieces: readonly string[]): void {
  const chunk = (delta: object, finish: string | null) => ({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'stand-in-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const piece of pieces) {
    response.write(`data: ${JSON.stringify(chunk({ content: piece }, null))}\n\n`);
  }
  response.write(`data: ${JSON.stringify(chunk({}, 'stop'))}\n\n`);
  response.end('data: [DONE]\n\n');
}

/** Answers as a model that asks for one tool and then waits for its result. */
function streamToolRequest(response: ServerResponse, name: string, input: object): void {
  const chunk = (delta: object, finish: string | null) => ({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'stand-in-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const call = {
    index: 0,
    id: 'call_e2e_1',
    type: 'function',
    function: { name, arguments: JSON.stringify(input) },
  };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(`data: ${JSON.stringify(chunk({ tool_calls: [call] }, null))}\n\n`);
  response.write(`data: ${JSON.stringify(chunk({}, 'tool_calls'))}\n\n`);
  response.end('data: [DONE]\n\n');
}

/** The keys the tests gave, by provider. A key is saved once its address is known. */
const givenKeys = new Map<string, string>();

async function api(): Promise<TestApi & { setApiKey(provider: string, apiKey: string): void }> {
  const extension = vscode.extensions.getExtension<TestApi | undefined>(EXTENSION_ID);
  assert.ok(extension, 'the extension is not installed');
  const exported = await extension.activate();
  assert.ok(exported, 'the extension did not hand out its test interface');
  return {
    ...exported,
    setApiKey: (provider, apiKey) => {
      givenKeys.set(provider, apiKey);
    },
  };
}

/** Brings the chat panel into view and waits for its page, which cannot be sent a message before. */
async function openPanel(extension: TestApi): Promise<void> {
  await vscode.commands.executeCommand('icode.chat.focus');
  await waitFor(() => extension.sidePageOpen());
}

/**
 * Runs one test with a provider, an address and a model in use, and with
 * no key in use afterwards. A key is saved together with its address, so a
 * provider that was given no key leaves no key in use.
 */
async function withSettings(
  settings: Readonly<Record<string, string>>,
  run: () => Promise<void>,
): Promise<void> {
  const extension = await api();
  const provider = settings.provider ?? 'anthropic';
  const apiKey = givenKeys.get(provider);
  if (apiKey === undefined) {
    extension.useNoKey();
  } else {
    // Never without an address: a test sends nothing to a real provider.
    assert.ok(settings.baseUrl, 'a test with a key names the address of its server');
    await extension.useModel({
      provider,
      apiKey,
      baseUrl: settings.baseUrl,
      ...(settings.model === undefined ? {} : { model: settings.model }),
    });
  }
  // Every other setting is one of the person's own settings.
  const config = vscode.workspace.getConfiguration('icode');
  const target = vscode.ConfigurationTarget.Global;
  const others = Object.entries(settings).filter(
    ([name]) => !['provider', 'baseUrl', 'model'].includes(name),
  );
  for (const [name, value] of others) {
    await config.update(name, value, target);
  }
  try {
    await run();
  } finally {
    extension.useNoKey();
    for (const [name] of others) {
      await config.update(name, undefined, target);
    }
  }
}

export const engineTests: readonly TestCase[] = [
  {
    name: 'engine: a message reaches the model server and its reply streams back',
    async run() {
      const server = await startModelServer((response) => {
        streamReply(response, ['Hello', ' from', ' the model']);
      });
      try {
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await withSettings(
          { provider: 'openai-compatible', model: 'e2e-model', baseUrl: server.url },
          async () => {
            const reply = await extension.sendMessage('hello');

            assert.deepEqual(reply, { text: 'Hello from the model', stopReason: 'end' });
            assert.equal(server.requests.length, 1);
            const [request] = server.requests;
            assert.ok(request);
            assert.equal(request.authorization, 'Bearer e2e-test-key');
            assert.equal(request.body.model, 'e2e-model');
            // Other tests use the same conversation, so only its end is compared.
            const sentFirst = request.body.messages as unknown[];
            assert.deepEqual(sentFirst.at(-1), { role: 'user', content: 'hello' });

            // A second message reuses the running core and the model it was given,
            // and it carries the first message and its reply.
            const second = await extension.sendMessage('again');
            assert.equal(second.text, 'Hello from the model');
            assert.equal(server.requests.length, 2);
            const sentSecond = server.requests[1]?.body.messages as unknown[];
            assert.deepEqual(sentSecond.slice(-3), [
              { role: 'user', content: 'hello' },
              { role: 'assistant', content: 'Hello from the model' },
              { role: 'user', content: 'again' },
            ]);
            assert.equal(sentSecond.length, sentFirst.length + 2);
          },
        );
      } finally {
        await server.close();
      }
    },
  },
  {
    name: 'engine: a second message is refused while a reply is still being written',
    async run() {
      // The server holds each reply back until the test releases it.
      const held: ServerResponse[] = [];
      const server = await startModelServer((response) => {
        held.push(response);
      });
      try {
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await withSettings(
          { provider: 'openai-compatible', model: 'e2e-model', baseUrl: server.url },
          async () => {
            const first = extension.sendMessage('first');
            await assert.rejects(extension.sendMessage('second'), /still being written/);
            await waitFor(() => held.length > 0);
            for (const response of held) {
              streamReply(response, ['done']);
            }

            assert.deepEqual(await first, { text: 'done', stopReason: 'end' });
            assert.equal(server.requests.length, 1);
          },
        );
      } finally {
        await server.close();
      }
    },
  },
  {
    name: 'chat panel: a message submitted in the panel is answered through the panel',
    async run() {
      const server = await startModelServer((response) => {
        streamReply(response, ['Hello', ' from', ' the panel']);
      });
      try {
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await openPanel(extension);
        await withSettings(
          { provider: 'openai-compatible', model: 'e2e-model', baseUrl: server.url },
          async () => {
            // The panel's own script receives the text, sends it to the
            // extension, and the reply is streamed back into the panel.
            const outcome = await extension.submitInChatView('hello from the panel');

            // `shown` is read back from the page, so the reply was really displayed.
            assert.deepEqual(outcome, {
              text: 'Hello from the panel',
              stopReason: 'end',
              shown: 'Hello from the panel',
            });
            // Earlier tests left turns in the same conversation, so only its end is compared.
            const sent = server.requests.at(-1)?.body.messages as unknown[];
            assert.deepEqual(sent.at(-1), { role: 'user', content: 'hello from the panel' });
          },
        );
      } finally {
        await server.close();
      }
    },
  },
  {
    name: 'chat panel: a failure is reported to the panel in plain words',
    async run() {
      const extension = await api();
      await openPanel(extension);
      await withSettings({ provider: 'anthropic' }, async () => {
        const outcome = await extension.submitInChatView('hello');

        assert.match(outcome.error ?? '', /No API key is in use/);
        assert.match(outcome.shown ?? '', /No API key is in use/);
      });
    },
  },
  {
    name: 'chat panel: a new chat starts an empty conversation, and the chat list opens the old one again',
    async run() {
      const server = await startModelServer((response) => {
        streamReply(response, ['Noted.']);
      });
      try {
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await openPanel(extension);
        await withSettings(
          { provider: 'openai-compatible', model: 'e2e-model', baseUrl: server.url },
          async () => {
            const commands = await vscode.commands.getCommands(true);
            assert.ok(commands.includes('icode.open'));
            const isChat = (tab: vscode.Tab): boolean =>
              tab.input instanceof vscode.TabInputWebview &&
              tab.input.viewType.endsWith('icode.chatTab');
            const tabsOfChats = (): vscode.Tab[] =>
              vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter(isChat);
            const chatTabs = (): number => tabsOfChats().length;
            // The groups that hold a chat tab. The window tells the
            // extension of its tabs a moment later, so each step waits.
            const groupsOfChats = (): vscode.TabGroup[] =>
              vscode.window.tabGroups.all.filter((group) => group.tabs.some(isChat));
            const chatInFront = (): boolean =>
              tabsOfChats().some((tab) => tab.isActive && tab.group.isActive);
            await vscode.window.tabGroups.close(tabsOfChats());
            await waitFor(() => chatTabs() === 0);

            // The button in the title bar of the editor opens one chat, in
            // a column that holds only chats.
            await vscode.commands.executeCommand('icode.open');
            await waitFor(
              () => chatTabs() === 1 && groupsOfChats().every((group) => group.tabs.every(isChat)),
            );

            // A file opened later, with the chat in front and no column
            // named, goes to another group: the column of the chats is
            // locked.
            const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
            assert.ok(folder !== undefined);
            const beside = vscode.Uri.joinPath(folder, 'beside-the-chat-by-test.txt');
            await vscode.workspace.fs.writeFile(beside, Buffer.from('a file\n'));
            const tabsOfFile = (): vscode.Tab[] =>
              vscode.window.tabGroups.all
                .flatMap((group) => group.tabs)
                .filter(
                  (tab) =>
                    tab.input instanceof vscode.TabInputText &&
                    tab.input.uri.toString() === beside.toString(),
                );
            try {
              await waitFor(chatInFront);
              await vscode.window.showTextDocument(beside);
              await waitFor(() => tabsOfFile().length === 1);
              assert.equal(chatTabs(), 1);
              assert.notEqual(
                tabsOfFile()[0]?.group.viewColumn,
                tabsOfChats()[0]?.group.viewColumn,
              );
              assert.ok(groupsOfChats().every((group) => group.tabs.every(isChat)));

              // The button again opens no second chat: the one there comes
              // to the front, in its own column.
              await vscode.commands.executeCommand('icode.open');
              await waitFor(chatInFront);
              assert.equal(chatTabs(), 1);
              assert.ok(groupsOfChats().every((group) => group.tabs.every(isChat)));

              // One more chat, when asked for, opens in the same column.
              await vscode.commands.executeCommand('icode.newChatInTab');
              await waitFor(() => chatTabs() === 2);
              assert.equal(groupsOfChats().length, 1);
              // Each has a type of its own, so that a drawing stuck in one holds up no other.
              const types = tabsOfChats().map(
                ({ input }) => (input as vscode.TabInputWebview).viewType,
              );
              assert.equal(new Set(types).size, 2);
              assert.ok(groupsOfChats().every((group) => group.tabs.every(isChat)));
            } finally {
              // Later tests begin with no chat tab and without the file.
              await vscode.window.tabGroups.close([...tabsOfChats(), ...tabsOfFile()]);
              await waitFor(() => chatTabs() === 0 && tabsOfFile().length === 0);
              await vscode.workspace.fs.delete(beside);
            }
            assert.ok(commands.includes('icode.newChat'));
            assert.ok(commands.includes('icode.chatHistory'));

            // Earlier tests used the same panel, so this test begins its own chat.
            assert.notEqual(await extension.newChat(), 'closed');
            const first = await extension.submitInChatView('the word is apple');
            assert.equal(first.stopReason, 'end');
            assert.equal(await extension.newChat(), 'started');

            // The new chat carries nothing from the old one.
            const second = await extension.submitInChatView('a new topic');
            assert.equal(second.error, undefined);
            // What the model is told about its work comes first, and is not
            // part of the conversation.
            const fresh = server.requests.at(-1)?.body.messages as {
              role: string;
              content: string;
            }[];
            assert.equal(fresh[0]?.role, 'system');
            assert.ok(fresh[0].content.startsWith('You are iCode, a coding agent.'));
            assert.deepEqual(fresh.slice(1), [{ role: 'user', content: 'a new topic' }]);

            const old = extension.chats().find((chat) => chat.text === 'the word is apple');
            assert.ok(old !== undefined && !old.current);
            assert.equal(await extension.openChat(old.key), 'opened');
            await extension.submitInChatView('what was the word?');
            const sent = server.requests.at(-1)?.body.messages as unknown[];
            assert.deepEqual(sent.slice(-3), [
              { role: 'user', content: 'the word is apple' },
              { role: 'assistant', content: 'Noted.' },
              { role: 'user', content: 'what was the word?' },
            ]);
            assert.ok(!JSON.stringify(sent).includes('a new topic'));
          },
        );
      } finally {
        await server.close();
      }
    },
  },
  {
    name: 'chat panel: a chat outlives a restart of the engine, goes on from what was saved, and can be deleted',
    async run() {
      const server = await startModelServer((response) => {
        streamReply(response, ['Noted.']);
      });
      try {
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await openPanel(extension);
        await withSettings(
          { provider: 'openai-compatible', model: 'e2e-model', baseUrl: server.url },
          async () => {
            assert.notEqual(await extension.newChat(), 'closed');
            assert.equal((await extension.submitInChatView('the word is pear')).stopReason, 'end');

            // The engine stops, as when it crashes. The model's history goes with it.
            await extension.stopEngine();
            const refused = await extension.submitInChatView('still there?');
            assert.match(refused.error ?? '', /can no longer be continued/);

            // Picked again, the chat is opened from what the engine saved.
            const saved = extension.chats().find((chat) => chat.text === 'the word is pear');
            assert.ok(saved !== undefined);
            assert.equal(await extension.openChat(saved.key), 'opened');
            assert.equal(
              (await extension.submitInChatView('what was the word?')).stopReason,
              'end',
            );
            const sent = server.requests.at(-1)?.body.messages as unknown[];
            assert.deepEqual(sent.slice(-3), [
              { role: 'user', content: 'the word is pear' },
              { role: 'assistant', content: 'Noted.' },
              { role: 'user', content: 'what was the word?' },
            ]);

            // Once another chat is shown, it can be deleted, and the list no longer has it.
            assert.equal(await extension.newChat(), 'started');
            assert.equal(await extension.deleteChat(saved.key), true);
            // The engine's own list, asked for again, no longer has it.
            await extension.refreshChats();
            assert.ok(!extension.chats().some((chat) => chat.text === 'the word is pear'));
          },
        );
      } finally {
        await server.close();
      }
    },
  },
  {
    name: 'chat panel: the model reads a file of the open folder, and the panel shows the step',
    async run() {
      let asked = 0;
      const server = await startModelServer((response) => {
        asked += 1;
        if (asked === 1) {
          streamToolRequest(response, 'read_file', { path: 'notes.md' });
        } else {
          streamReply(response, ['The word is heron.']);
        }
      });
      try {
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await openPanel(extension);
        await withSettings(
          { provider: 'openai-compatible', model: 'e2e-model', baseUrl: server.url },
          async () => {
            assert.notEqual(await extension.newChat(), 'closed');
            const outcome = await extension.submitInChatView('What is the word of the day?');

            assert.equal(outcome.stopReason, 'end');
            assert.equal(outcome.text, 'The word is heron.');
            // The page drew the step, and then the answer. What was read stays
            // open for a moment, with a count of the files before their names.
            assert.match(outcome.shown ?? '', /Read (1 file)?notes\.md/);
            assert.match(outcome.shown ?? '', /The word is heron\./);
            // The model was offered the tools, with the search program of the editor.
            const [first, second] = server.requests;
            const offered = (first?.body.tools ?? []).map((tool) => tool.function?.name);
            assert.deepEqual(offered, [
              'read_file',
              'edit_file',
              'create_file',
              'search_text',
              'list_files',
              'undo_changes',
              'run_command',
              'command_output',
              'stop_command',
              'do_next',
            ]);
            // What the engine read went back to the model as the result of its request.
            const sent = second?.body.messages as { role: string; content?: string }[];
            const result = sent.find((message) => message.role === 'tool');
            assert.match(result?.content ?? '', /The word of the day is heron\./);
          },
        );
      } finally {
        await server.close();
      }
    },
  },
  {
    name: 'chat panel: a command that only looks runs without a question, and what it wrote reaches the model',
    async run() {
      let asked = 0;
      const server = await startModelServer((response) => {
        asked += 1;
        if (asked === 1) {
          streamToolRequest(response, 'run_command', { command: 'ls' });
        } else {
          streamReply(response, ['The folder holds notes.md.']);
        }
      });
      try {
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await openPanel(extension);
        await withSettings(
          { provider: 'openai-compatible', model: 'e2e-model', baseUrl: server.url },
          async () => {
            assert.notEqual(await extension.newChat(), 'closed');
            const outcome = await extension.submitInChatView('What is in this folder?');

            assert.equal(outcome.stopReason, 'end');
            assert.equal(outcome.text, 'The folder holds notes.md.');
            assert.match(outcome.shown ?? '', /\$ls[\s\S]*passed/);
            // The shell of this system listed the folder, and the model was told.
            const sent = server.requests[1]?.body.messages as { role: string; content?: string }[];
            const result = sent.find((message) => message.role === 'tool');
            assert.match(result?.content ?? '', /Exit code 0\./);
            assert.match(result?.content ?? '', /notes\.md/);
          },
        );
      } finally {
        await server.close();
      }
    },
  },
  {
    name: "chat panel: a command on the person's list runs without a question, and all it wrote over time reaches the model",
    async run() {
      let asked = 0;
      const server = await startModelServer((response) => {
        asked += 1;
        if (asked === 1) {
          streamToolRequest(response, 'run_command', { command: 'node count-by-test.js' });
        } else {
          streamReply(response, ['It counted to three.']);
        }
      });
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
      assert.ok(folder !== undefined);
      const script = vscode.Uri.joinPath(folder, 'count-by-test.js');
      await vscode.workspace.fs.writeFile(
        script,
        Buffer.from(
          "let n = 0;\nconst t = setInterval(() => { n += 1; console.log('count ' + n); if (n === 3) clearInterval(t); }, 400);\n",
        ),
      );
      const config = vscode.workspace.getConfiguration('icode');
      const target = vscode.ConfigurationTarget.Global;
      // The folder as the engine names it; on Windows the drive letter may be written either way.
      const root = folder.fsPath;
      const roots = new Set([
        root,
        root.charAt(0).toUpperCase() + root.slice(1),
        root.charAt(0).toLowerCase() + root.slice(1),
      ]);
      const rule = [['node', 'count-by-test.js']];
      try {
        await config.update(
          'allowedCommands',
          Object.fromEntries([...roots].map((one) => [one, rule])),
          target,
        );
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await openPanel(extension);
        await withSettings(
          { provider: 'openai-compatible', model: 'e2e-model', baseUrl: server.url },
          async () => {
            assert.notEqual(await extension.newChat(), 'closed');
            const outcome = await extension.submitInChatView('Run the counter.');

            assert.equal(outcome.stopReason, 'end');
            assert.equal(outcome.text, 'It counted to three.');
            assert.match(outcome.shown ?? '', /node count-by-test\.js/);
            const sent = server.requests[1]?.body.messages as { role: string; content?: string }[];
            const result = sent.find((message) => message.role === 'tool');
            assert.match(
              result?.content ?? '',
              /Exit code 0\.\r?\ncount 1\r?\ncount 2\r?\ncount 3/,
            );
          },
        );
      } finally {
        await server.close();
        await config.update('allowedCommands', undefined, target);
        await vscode.workspace.fs.delete(script).then(undefined, () => undefined);
      }
    },
  },
  {
    name: 'chat panel: ordinary work runs without a question while changes are made unasked',
    async run() {
      let asked = 0;
      const server = await startModelServer((response) => {
        asked += 1;
        if (asked === 1) {
          streamToolRequest(response, 'run_command', { command: 'node ordinary-by-test.js' });
        } else {
          streamReply(response, ['It ran.']);
        }
      });
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
      assert.ok(folder !== undefined);
      const script = vscode.Uri.joinPath(folder, 'ordinary-by-test.js');
      await vscode.workspace.fs.writeFile(script, Buffer.from("console.log('ordinary work');\n"));
      try {
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await openPanel(extension);
        await withSettings(
          // The command is on no list of the person: only the mode lets it run.
          {
            provider: 'openai-compatible',
            model: 'e2e-model',
            baseUrl: server.url,
            edits: 'auto',
          },
          async () => {
            assert.notEqual(await extension.newChat(), 'closed');
            const outcome = await extension.submitInChatView('Run the script.');

            assert.equal(outcome.stopReason, 'end');
            assert.equal(outcome.text, 'It ran.');
            assert.match(outcome.shown ?? '', /node ordinary-by-test\.js/);
            const sent = server.requests[1]?.body.messages as { role: string; content?: string }[];
            const result = sent.find((message) => message.role === 'tool');
            assert.match(result?.content ?? '', /Exit code 0\.\r?\nordinary work/);
          },
        );
      } finally {
        await server.close();
        await vscode.workspace.fs.delete(script).then(undefined, () => undefined);
      }
    },
  },
  {
    name: 'chat panel: a command that is asked about runs once the person writes yes',
    async run() {
      let asked = 0;
      const server = await startModelServer((response) => {
        asked += 1;
        if (asked === 1) {
          // Code given as text is asked about in every mode.
          streamToolRequest(response, 'run_command', {
            command: 'node -e "console.log(1)"',
            question: 'Shall I print the number one?',
          });
        } else if (asked === 2) {
          // Whether they asked for exactly this already is read first, in a request of its own.
          streamReply(response, ['other']);
        } else if (asked === 3) {
          // So is their answer.
          streamReply(response, ['yes']);
        } else {
          streamReply(response, ['It printed one.']);
        }
      });
      try {
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await openPanel(extension);
        await withSettings(
          { provider: 'openai-compatible', model: 'e2e-model', baseUrl: server.url },
          async () => {
            assert.notEqual(await extension.newChat(), 'closed');
            let ended = false;
            const sending = extension.submitInChatView('Print one.').finally(() => {
              ended = true;
            });
            // Nothing runs until the question is answered, and it can be
            // answered only once it waits.
            let answered = false;
            await waitFor(() => {
              answered ||= extension.answerCommand('yes');
              return answered || ended;
            }, 60_000);
            const outcome = await sending;

            assert.equal(answered, true, 'the command was never asked about');
            assert.equal(outcome.stopReason, 'end');
            assert.equal(outcome.text, 'It printed one.');
            // The page asks in the words of the model.
            assert.match(outcome.shown ?? '', /Shall I print the number one\?/);
            const sent = server.requests[3]?.body.messages as { role: string; content?: string }[];
            const result = sent.find((message) => message.role === 'tool');
            assert.match(result?.content ?? '', /Exit code 0\.\r?\n1/);
          },
        );
      } finally {
        await server.close();
      }
    },
  },
  {
    name: 'chat panel: the model makes a new file, and the panel shows the change',
    async run() {
      let asked = 0;
      const server = await startModelServer((response) => {
        asked += 1;
        if (asked === 1) {
          streamToolRequest(response, 'create_file', {
            path: 'made-by-test.txt',
            content: 'first line\nsecond line\n',
          });
        } else {
          streamReply(response, ['The file is made.']);
        }
      });
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
      assert.ok(folder !== undefined);
      const made = vscode.Uri.joinPath(folder, 'made-by-test.txt');
      try {
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await openPanel(extension);
        await withSettings(
          // In the mode that does not ask: nobody is here to accept the change.
          {
            provider: 'openai-compatible',
            model: 'e2e-model',
            baseUrl: server.url,
            edits: 'auto',
          },
          async () => {
            assert.notEqual(await extension.newChat(), 'closed');
            const outcome = await extension.submitInChatView('Make the file.');

            assert.equal(outcome.stopReason, 'end');
            assert.equal(outcome.text, 'The file is made.');
            const written = Buffer.from(await vscode.workspace.fs.readFile(made)).toString('utf8');
            assert.equal(written, 'first line\nsecond line\n');
            // The page drew the file that was written, and then the answer.
            assert.match(outcome.shown ?? '', /Wrote made-by-test\.txt/);
            assert.match(outcome.shown ?? '', /The file is made\./);
          },
        );
      } finally {
        await server.close();
        // The file this test made, and nothing else.
        await vscode.workspace.fs.delete(made).then(undefined, () => undefined);
      }
    },
  },
  {
    name: 'engine: a missing key is reported in plain words before anything is sent',
    async run() {
      const extension = await api();
      await withSettings({ provider: 'anthropic' }, async () => {
        await assert.rejects(extension.sendMessage('hello'), /No API key is in use/);
      });
    },
  },
  {
    name: 'engine: a rejected key is reported in plain words, without the key',
    async run() {
      const server = await startModelServer((response) => {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'bad key e2e-test-key' } }));
      });
      try {
        const extension = await api();
        extension.setApiKey('openai-compatible', 'e2e-test-key');
        await withSettings(
          { provider: 'openai-compatible', model: 'e2e-model', baseUrl: server.url },
          async () => {
            const failure = await extension.sendMessage('hello').catch((error: unknown) => error);
            assert.ok(failure instanceof Error);
            assert.match(failure.message, /rejected the API key/);
            assert.doesNotMatch(failure.message, /e2e-test-key/);
          },
        );
      } finally {
        await server.close();
      }
    },
  },
];
