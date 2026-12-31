import { type Message, isResponse } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { CREATE, INITIALIZE, type Request, chat, runCore } from './testing/runCore.js';

/**
 * Loaded into the core before anything else. It answers every request of the
 * core in place of the network, and writes what was sent to standard error.
 */
const NO_NETWORK = `
globalThis.fetch = (_url, init) => {
  process.stderr.write('SENT ' + init.body + '\\n');
  const piece = (delta, finish_reason) =>
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\\n\\n';
  return Promise.resolve(new Response(
    piece({ reasoning_content: 'Think.' }) + piece({ content: 'Hello' }) + piece({}, 'stop') +
      'data: [DONE]\\n\\n',
    { headers: { 'content-type': 'text/event-stream' } },
  ));
};`;

const setModel = (id: number, accountSecret: string): Request => ({
  jsonrpc: '2.0',
  id,
  method: 'model/set',
  params: {
    provider: 'openai-compatible',
    apiKey: 'test-key',
    model: 'some-model',
    baseUrl: 'https://models.invalid/v1',
    accountSecret,
  },
});

describe('the core process', { timeout: 30_000 }, () => {
  it('names the account of a key by the secret given with model/set', async () => {
    const run = await runCore(
      [
        INITIALIZE,
        CREATE,
        setModel(2, 'one'),
        chat(3),
        setModel(4, 'two'),
        chat(5),
        setModel(6, 'one'),
        chat(7),
      ],
      ['--import', `data:text/javascript,${encodeURIComponent(NO_NETWORK)}`],
    );

    const answered = (id: number): Message | undefined =>
      run.messages.find((message) => isResponse(message) && message.id === id);
    expect(answered(7)).toMatchObject({ result: { stopReason: 'end' } });
    // The first reply was made for the account named by the first secret.
    const first = run.stderr
      .split('\n')
      .filter((line) => line.startsWith('SENT '))
      .map((line) => (JSON.parse(line.slice(5)) as { messages: object[] }).messages[1]);
    expect(first).toEqual([
      undefined,
      { role: 'assistant', content: 'Hello' },
      { role: 'assistant', content: 'Hello', reasoning_content: 'Think.' },
    ]);
  });
});
