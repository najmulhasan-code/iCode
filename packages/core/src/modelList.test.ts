import { MAX_LISTED_MODELS } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { ModelListError, listModels } from './modelList.js';

/** A network that answers every request with one body, and keeps what was asked. */
function network(answer: (url: string) => { status?: number; body: unknown }) {
  const asked: { url: string; key: string | null }[] = [];
  const fake: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    asked.push({ url, key: headers.get('x-api-key') ?? headers.get('authorization') });
    const { status = 200, body } = answer(url);
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  return { fake, asked };
}

describe('the models a key can use', () => {
  it('are the ones Anthropic lists, with the names it gives them and the model used when none is set', async () => {
    const { fake, asked } = network(() => ({
      body: {
        data: [
          {
            type: 'model',
            id: 'model-b',
            display_name: 'Model B',
            created_at: '2026-01-02T00:00:00Z',
          },
          {
            type: 'model',
            id: 'model-a',
            display_name: 'Model A',
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
        has_more: false,
        first_id: 'model-b',
        last_id: 'model-a',
      },
    }));

    const listed = await listModels({ provider: 'anthropic', apiKey: 'k-1' }, { fetch: fake });

    expect(listed.models).toEqual([
      { id: 'model-b', name: 'Model B' },
      { id: 'model-a', name: 'Model A' },
    ]);
    expect(listed.default).toBeTypeOf('string');
    expect(listed).not.toHaveProperty('more');
    expect(asked[0]?.url).toContain('/v1/models');
    expect(asked[0]?.key).toContain('k-1');
  });

  it('are asked of the address that is given, for a compatible server, the newest first', async () => {
    const { fake, asked } = network(() => ({
      body: {
        object: 'list',
        data: [
          { id: 'old', object: 'model', created: 10, owned_by: 'x' },
          { id: 'new', object: 'model', created: 20, owned_by: 'x' },
        ],
      },
    }));

    const listed = await listModels(
      { provider: 'openai-compatible', apiKey: 'k-2', baseUrl: 'https://models.example/v1' },
      { fetch: fake },
    );

    expect(listed).toEqual({ models: [{ id: 'new' }, { id: 'old' }] });
    expect(asked[0]?.url).toBe('https://models.example/v1/models');
    expect(asked[0]?.key).toBe('Bearer k-2');
  });

  it('are not more than the most an answer names', async () => {
    const { fake } = network(() => ({
      body: {
        object: 'list',
        data: Array.from({ length: MAX_LISTED_MODELS + 5 }, (_, at) => ({
          id: `m${String(at)}`,
          object: 'model',
          created: at,
          owned_by: 'x',
        })),
      },
    }));

    const listed = await listModels(
      { provider: 'openai-compatible', apiKey: 'k', baseUrl: 'https://models.example/v1' },
      { fetch: fake },
    );

    expect(listed.models).toHaveLength(MAX_LISTED_MODELS);
    expect(listed.more).toBe(true);
  });

  it.each([
    [401, 'the provider rejected the API key'],
    [404, 'this server does not list its models'],
    [500, 'the models could not be listed'],
  ])(
    'fail in words for the person when the provider answers %i, without the key',
    async (status, words) => {
      const { fake } = network(() => ({
        status,
        body: { error: { message: 'bad key k-secret' } },
      }));

      const failed = await listModels(
        { provider: 'openai-compatible', apiKey: 'k-secret', baseUrl: 'https://models.example/v1' },
        { fetch: fake },
      ).catch((error: unknown) => error);

      expect(failed).toBeInstanceOf(ModelListError);
      expect((failed as Error).message).toBe(words);
    },
  );
});
