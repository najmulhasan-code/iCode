import { CoreErrorCode, PROTOCOL_VERSION, isNotification, isResponse } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { CREATE, INITIALIZE, chat, runCore } from './testing/runCore.js';
import { standIn } from './testing/standIn.js';

// These tests start a real core process, which takes about a second by
// itself and several when every other test runs beside it.
describe('the core process', { timeout: 30_000 }, () => {
  it('reaches a model server chosen with model/set and streams its reply', async () => {
    const chunk = (delta: object, finish: string | null) => ({
      id: 'c',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'stand-in-model',
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    const api = await standIn((response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const part of [
        chunk({ content: 'Hello' }, null),
        chunk({ content: ' world' }, null),
        chunk({}, 'stop'),
      ]) {
        response.write(`data: ${JSON.stringify(part)}\n\n`);
      }
      response.end('data: [DONE]\n\n');
    });
    const run = await runCore([
      INITIALIZE,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'model/set',
        params: {
          provider: 'openai-compatible',
          apiKey: 'test-key',
          model: 'some-model',
          baseUrl: api.url,
        },
      },
      CREATE,
      chat(3),
      chat(4, 'and again'),
    ]);

    expect(run.exitCode).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.messages[0]).toMatchObject({ id: 1, result: { protocolVersion: PROTOCOL_VERSION } });
    const reply = run.messages
      .filter(isNotification)
      .map((message) => (message.params as { text: string }).text)
      .join('');
    expect(reply).toBe('Hello worldHello world');
    expect(run.messages.at(-1)).toMatchObject({
      jsonrpc: '2.0',
      id: 4,
      result: { stopReason: 'end' },
    });
    // The second request carries the first turn, so the model can refer to it.
    expect(api.requests[1]?.body.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'Hello world' },
      { role: 'user', content: 'and again' },
    ]);
    expect(api.requests[0]?.headers.authorization).toBe('Bearer test-key');
    expect(api.requests[0]?.body).toMatchObject({ model: 'some-model' });
  });

  it('refuses a chat request before a model is chosen, and any provider without its model name', async () => {
    const run = await runCore([
      INITIALIZE,
      CREATE,
      chat(2),
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'model/set',
        params: { provider: 'openai-compatible', apiKey: 'test-key' },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'model/set',
        params: { provider: 'anthropic', apiKey: 'test-key' },
      },
    ]);
    const response = (id: number) =>
      run.messages.find((message) => isResponse(message) && message.id === id);

    expect(run.exitCode).toBe(0);
    expect(response(2)).toMatchObject({ error: { code: CoreErrorCode.ModelNotSet } });
    for (const id of [3, 4]) {
      expect(response(id)).toMatchObject({
        error: { message: 'No model is chosen. Choose one before you send a message.' },
      });
    }
  });
});
