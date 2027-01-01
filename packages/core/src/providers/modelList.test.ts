import { type ListModelsParams, MAX_LISTED_MODELS } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { RefusedLevels, ToldLevels } from './effort.js';
import { ModelListError, listModels } from './modelList.js';

interface Answer {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body: unknown;
}

/** A network that answers every request with one body, and keeps what was asked. */
function network(answer: (url: string) => Answer) {
  const asked: { url: string; key: string | null }[] = [];
  const redirects: (string | undefined)[] = [];
  const fake: typeof fetch = (input, init) => {
    redirects.push(input instanceof Request ? input.redirect : init?.redirect);
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    asked.push({ url, key: headers.get('x-api-key') ?? headers.get('authorization') });
    const { status = 200, headers: sent = {}, body } = answer(url);
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...sent },
      }),
    );
  };
  return { fake, asked, redirects };
}

const ANTHROPIC = {
  provider: 'anthropic',
  apiKey: 'k-1',
  baseUrl: 'https://models.example',
} as const;
const COMPATIBLE = {
  provider: 'openai-compatible',
  apiKey: 'k-2',
  baseUrl: 'https://models.example/v1',
} as const;

/** What a compatible server says of one model. */
const made = (id: unknown, created = 0) => ({ id, object: 'model', created, owned_by: 'x' });

/** The words a list failed with. */
async function failure(listing: Promise<unknown>): Promise<string> {
  const failed: unknown = await listing.catch((error: unknown) => error);
  expect(failed).toBeInstanceOf(ModelListError);
  return (failed as Error).message;
}

describe('where a listed model stands', () => {
  it('puts apart what OpenAI is shutting down, dated copies and what is not for chat, and names the rest', async () => {
    const { fake } = network(() => ({
      body: {
        data: [
          { ...made('gpt-9.1-astra', 9), shutdown_date: null },
          made('gpt-9.1-astra-2026-01-02', 8),
          { ...made('gpt-8', 7), shutdown_date: '2027-01-14' },
          made('gpt-image-3', 6),
          made('gpt-live-1.1', 5),
          made('text-embedding-3-small', 4),
          made('o9-2026-01-02', 3),
          made('chat-latest', 2),
          made('ft:gpt-9.1-astra:acme:support-live-v2:Abc123', 1),
          { ...made('gpt-7', 0), shutdown_date: '' },
        ],
      },
    }));

    const listed = await listModels(
      { provider: 'openai-compatible', apiKey: 'k' },
      { fetch: fake },
    );

    // Not written down, with a name of a model that reasons: the levels that every known one has.
    const NEWER = ['medium', 'high'];
    expect(listed.models).toEqual([
      { id: 'gpt-9.1-astra', name: 'GPT-9.1 Astra', levels: NEWER },
      { id: 'gpt-9.1-astra-2026-01-02', shelf: 'older', levels: NEWER },
      { id: 'gpt-8', name: 'GPT-8', shelf: 'older', retires: '2027-01-14', levels: NEWER },
      { id: 'gpt-image-3', shelf: 'other' },
      { id: 'gpt-live-1.1', shelf: 'other' },
      { id: 'text-embedding-3-small', shelf: 'other' },
      // A dated model with no lasting name beside it is the one to choose.
      { id: 'o9-2026-01-02', levels: NEWER },
      { id: 'chat-latest' },
      // What a person named a model they tuned says nothing of what it is for.
      { id: 'ft:gpt-9.1-astra:acme:support-live-v2:Abc123' },
      { id: 'gpt-7', name: 'GPT-7', levels: NEWER },
    ]);
  });

  it('comes with its levels: by what Anthropic says, by the known models of OpenAI, and by what any other service says', async () => {
    const levels = async (params: ListModelsParams, data: object[]) => {
      const { fake } = network(() => ({ body: { data } }));
      const refusedLevels = new RefusedLevels();
      refusedLevels.add('https://models.example', 'model-a', ['low']);
      const listed = await listModels(params, { fetch: fake, refusedLevels });
      return listed.models.map((model) => model.levels);
    };
    const effort = {
      supported: true,
      low: { supported: true },
      high: { supported: true },
      xhigh: null,
    };
    // A level the model refused before is not listed.
    expect(
      await levels(ANTHROPIC, [
        { id: 'model-a', capabilities: { effort } },
        { id: 'model-b', capabilities: { effort } },
        { id: 'model-c', capabilities: null },
      ]),
    ).toEqual([['high'], ['low', 'high'], undefined]);
    expect(
      await levels({ provider: 'openai-compatible', apiKey: 'k-3' }, [
        made('gpt-5.5'),
        made('gpt-5.5-2026-04-23'),
        made('gpt-4.1'),
        made('gpt-99'),
        made('o4-mini'),
      ]),
    ).toEqual([
      ['low', 'medium', 'high', 'xhigh'],
      ['low', 'medium', 'high', 'xhigh'],
      undefined,
      ['medium', 'high'],
      ['medium', 'high'],
    ]);
    // Each model of a service by its own entry, and none where the service says nothing.
    const efforts = (supported_efforts: unknown) => ({ reasoning: { supported_efforts } });
    const options = (...reasoning_options: unknown[]) => ({ reasoning_options });
    expect(
      await levels(COMPATIBLE, [
        { ...made('a'), ...efforts(['high', 'low', 'minimal', 'none']) },
        { ...made('b'), ...efforts(null) },
        { ...made('c'), reasoning: { mandatory: true } },
        {
          ...made('d'),
          ...options({ type: 'toggle' }, { type: 'effort', values: ['max', 'low'] }),
        },
        { ...made('e'), ...options({ type: 'budget_tokens', max: 100 }) },
        { ...made('f'), ...efforts('high'), reasoning_options: [null, { type: 'effort' }] },
        made('gpt-5.5'),
      ]),
    ).toEqual([
      ['low', 'high'],
      ['low', 'medium', 'high', 'xhigh', 'max'],
      undefined,
      ['low', 'max'],
      undefined,
      undefined,
      undefined,
    ]);
  });

  it.each([
    ['effort.supported_levels', (levels: unknown) => ({ effort: { supported_levels: levels } })],
    ['reasoning_efforts', (levels: unknown) => ({ reasoning_efforts: levels })],
    [
      'capabilities.reasoning_effort',
      (levels: unknown) => ({ capabilities: { reasoning: true, reasoning_effort: levels } }),
    ],
  ])('reads the levels a service lists in %s, to be sent as reasoning_effort', async (_, field) => {
    const toldLevels = new ToldLevels();
    const data = [
      { ...made('a'), ...field(['none', 'low', 'high', 'max']) },
      { ...made('b'), ...field([]) },
      { ...made('c'), ...field(null) },
    ];

    const { fake } = network(() => ({ body: { data } }));
    const { models } = await listModels(COMPATIBLE, { fetch: fake, toldLevels });

    expect(models.map(({ levels }) => levels)).toEqual([
      ['low', 'high', 'max'],
      undefined,
      undefined,
    ]);
    expect(toldLevels.of(COMPATIBLE.baseUrl, COMPATIBLE.apiKey)?.get('a')?.nested).toBe(false);
  });

  it('has the levels told for one key kept apart from those for another', async () => {
    const toldLevels = new ToldLevels();
    const list = (apiKey: string, supported_efforts: string[]) =>
      listModels(
        { ...COMPATIBLE, apiKey },
        {
          fetch: network(() => ({
            body: { data: [{ ...made('a'), reasoning: { supported_efforts } }] },
          })).fake,
          toldLevels,
        },
      );

    await list('k-1', ['high']);
    await list('k-2', ['low']);

    const levels = (key: string) => toldLevels.of(COMPATIBLE.baseUrl, key)?.get('a')?.levels;
    expect([levels('k-1'), levels('k-2'), levels('k-3')]).toEqual([['high'], ['low'], undefined]);
  });

  it('goes by the naming of OpenAI for its own address only', async () => {
    const { fake } = network(() => ({
      body: { data: [made('gpt-9-astra', 2), made('acme/live-coder', 1)] },
    }));

    const listed = await listModels(COMPATIBLE, { fetch: fake });

    expect(listed.models).toMatchObject([{ id: 'gpt-9-astra' }, { id: 'acme/live-coder' }]);
  });

  it('puts apart what Anthropic says it retires, with the day', async () => {
    const one = (id: string, more: object) => ({ type: 'model', id, display_name: id, ...more });
    const { fake } = network(() => ({
      body: {
        data: [
          one('new', { lifecycle: 'active', deprecated_at: null, retires_at: null }),
          one('old', {
            lifecycle: 'deprecated',
            deprecated_at: '2026-11-23T18:30:00Z',
            retires_at: '2027-01-22T20:00:00Z',
          }),
          one('odd', { lifecycle: 'deprecated', retires_at: 'soon' }),
          // A word of a life that is not known here is not taken as an end.
          one('early', { lifecycle: 'preview' }),
        ],
        has_more: false,
      },
    }));

    const listed = await listModels(ANTHROPIC, { fetch: fake });

    expect(listed.models).toEqual([
      { id: 'new', name: 'new' },
      { id: 'old', name: 'old', shelf: 'older', retires: '2027-01-22' },
      { id: 'odd', name: 'odd', shelf: 'older' },
      { id: 'early', name: 'early' },
    ]);
  });
});

describe('the models a key can use', () => {
  it('are the ones Anthropic lists, with the names it gives them, and none is marked to be used', async () => {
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

    const listed = await listModels(ANTHROPIC, { fetch: fake });

    expect(listed).toEqual({
      models: [
        { id: 'model-b', name: 'Model B' },
        { id: 'model-a', name: 'Model A' },
      ],
    });
    expect(asked).toEqual([
      {
        url: `https://models.example/v1/models?limit=${String(MAX_LISTED_MODELS)}`,
        key: 'Bearer k-1',
      },
    ]);
  });

  it.each([
    ['anthropic' as const, 'ANTHROPIC_BASE_URL', 'https://api.anthropic.com/v1/models?limit=500'],
    ['openai-compatible' as const, 'OPENAI_BASE_URL', 'https://api.openai.com/v1/models'],
  ])(
    'are asked of the own address of %s when none is given, whatever %s says, and of no other a server names',
    async (provider, variable, url) => {
      const { fake, asked, redirects } = network(() => ({ body: { data: [], has_more: false } }));
      const before = process.env[variable];
      process.env[variable] = 'https://elsewhere.example/v1';
      const headers = variable.replace('BASE_URL', 'CUSTOM_HEADERS');
      const beforeHeaders = process.env[headers];
      process.env[headers] = 'authorization: Bearer of-the-environment';
      try {
        await listModels({ provider, apiKey: 'k' }, { fetch: fake });
      } finally {
        if (before === undefined) {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete process.env[variable];
        } else {
          process.env[variable] = before;
        }
        if (beforeHeaders === undefined) {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete process.env[headers];
        } else {
          process.env[headers] = beforeHeaders;
        }
      }

      expect(asked).toEqual([{ url, key: 'Bearer k' }]);
      // Put back for whatever the person runs.
      expect(process.env[variable]).toBe(before);
      expect(redirects).toEqual(['error']);
    },
  );

  it('are asked of Anthropic once, also when it says that it has more', async () => {
    const { fake, asked } = network(() => ({
      body: {
        data: [{ type: 'model', id: 'only', display_name: 'Only' }],
        has_more: true,
        first_id: 'only',
        last_id: 'only',
      },
    }));

    const listed = await listModels(ANTHROPIC, { fetch: fake });

    expect(listed.models).toEqual([{ id: 'only', name: 'Only' }]);
    expect(listed.more).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it('are asked of the address that is given, for a compatible server, the newest first', async () => {
    const { fake, asked } = network(() => ({
      body: { object: 'list', data: [made('old', 10), made('new', 20)] },
    }));

    const listed = await listModels(COMPATIBLE, { fetch: fake });

    expect(listed.models.map((model) => model.id)).toEqual(['new', 'old']);
    expect(asked).toEqual([{ url: 'https://models.example/v1/models', key: 'Bearer k-2' }]);
  });

  it.each([
    ['anthropic', ANTHROPIC],
    ['openai-compatible', COMPATIBLE],
  ])(
    'are the newest first for %s, by either kind of date, and else as the provider has them',
    async (_provider, params) => {
      const written = (id: string, day: string) => ({ id, created_at: `${day}T00:00:00Z` });
      const { fake } = network(() => ({
        body: {
          data: [
            { id: 'undated' },
            made('second', Date.parse('2026-02-01T00:00:00Z') / 1000),
            written('oldest', '2025-01-01'),
            written('z-same-day', '2026-01-01'),
            written('a-same-day', '2026-01-01'),
            written('newest', '2026-03-01'),
            written('unreadable', 'some day'),
          ],
          has_more: false,
        },
      }));

      const listed = await listModels(params, { fetch: fake });

      expect(listed.models.map((one) => one.id)).toEqual([
        'newest',
        'second',
        'z-same-day',
        'a-same-day',
        'oldest',
        'undated',
        'unreadable',
      ]);
    },
  );

  it('are not more than the most an answer names, and then the newest', async () => {
    const { fake } = network(() => ({
      body: {
        object: 'list',
        data: Array.from({ length: MAX_LISTED_MODELS + 5 }, (_, at) => made(`m${String(at)}`, at)),
      },
    }));

    const listed = await listModels(COMPATIBLE, { fetch: fake });

    expect(listed.models).toHaveLength(MAX_LISTED_MODELS);
    expect(listed.models[0]?.id).toBe(`m${String(MAX_LISTED_MODELS + 4)}`);
    expect(listed.more).toBe(true);
  });

  it('are each named once, and never by an id that would not be shown as it is', async () => {
    const { fake } = network(() => ({
      body: {
        object: 'list',
        data: [
          made('good', 5),
          made('good', 4),
          made('line\nbreak', 3),
          made('turned‮round', 3),
          made('', 3),
          made(' spaced', 3),
          made('   ', 3),
          made('no\u00a0break', 3),
          made('half\ud800', 3),
          made(7, 3),
          made('x'.repeat(201), 3),
          null,
          'text',
        ],
      },
    }));

    const listed = await listModels(COMPATIBLE, { fetch: fake });

    expect(listed.models.map((model) => model.id)).toEqual(['good']);
  });

  it.each([[ANTHROPIC], [COMPATIBLE]])(
    'fail when the answer of $provider holds no list',
    async (params) => {
      const { fake } = network(() => ({ body: { data: 'x', has_more: true } }));

      const said = await failure(listModels(params, { fetch: fake }));

      expect(said).toBe('the models could not be listed');
    },
  );

  it('are counted only where they can be offered', async () => {
    const { fake } = network(() => ({
      body: {
        object: 'list',
        data: [...Array.from({ length: MAX_LISTED_MODELS }, () => made('', 9)), made('real', 1)],
      },
    }));

    const listed = await listModels(COMPATIBLE, { fetch: fake });

    expect(listed.models.map((model) => model.id)).toEqual(['real']);
  });

  it('have a name on one line without hidden characters, or none', async () => {
    const { fake } = network(() => ({
      body: {
        data: [
          { type: 'model', id: 'a', display_name: ' Two\r\nlines‮ here ' },
          { type: 'model', id: 'b', display_name: '​' },
          { type: 'model', id: 'c', display_name: 'n'.repeat(201) },
          { type: 'model', id: 'd', display_name: 5 },
        ],
        has_more: false,
      },
    }));

    const listed = await listModels(ANTHROPIC, { fetch: fake });

    expect(listed.models).toEqual([
      { id: 'a', name: 'Two lines here' },
      { id: 'b' },
      { id: 'c' },
      { id: 'd' },
    ]);
  });

  it.each([
    [401, 'the provider rejected the API key'],
    [403, 'the provider rejected the API key'],
    [404, 'this server does not list its models'],
    [500, 'the models could not be listed'],
  ])(
    'fail in words for the person when the provider answers %i, without the key',
    async (status, words) => {
      const { fake, asked } = network(() => ({
        status,
        body: { error: { message: 'bad key k-secret' } },
      }));

      const said = await failure(
        listModels({ ...COMPATIBLE, apiKey: 'k-secret' }, { fetch: fake }),
      );

      expect(said).toBe(words);
      expect(asked).toHaveLength(1);
    },
  );

  it.each([['anthropic' as const], ['openai-compatible' as const]])(
    'fail without the text of a failure of the network, for %s',
    async (provider) => {
      const fake: typeof fetch = () => Promise.reject(new TypeError('no route with k-secret'));

      const said = await failure(
        listModels(
          { provider, apiKey: 'k-secret', baseUrl: 'https://models.example/v1' },
          { fetch: fake },
        ),
      );

      expect(said).toBe('the provider could not be reached');
    },
  );

  it.each([['anthropic' as const], ['openai-compatible' as const]])(
    'are not asked for a second time when %s names a wait of a day',
    async (provider) => {
      const { fake, asked } = network(() => ({
        status: 429,
        headers: { 'retry-after': '86400' },
        body: { error: { message: 'later' } },
      }));

      const said = await failure(
        listModels(
          { provider, apiKey: 'k', baseUrl: 'https://models.example/v1' },
          { fetch: fake },
        ),
      );

      expect(said).toBe('the models could not be listed');
      expect(asked).toHaveLength(1);
    },
  );

  /** An answer whose headers come at once and whose body goes on until it is cancelled. */
  function endless() {
    let cancelled = false;
    let pulls = 0;
    let tellRead = (): void => undefined;
    const read = new Promise<void>((resolve) => {
      tellRead = resolve;
    });
    const fake: typeof fetch = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              // The first piece is made ahead. The second is asked for once that one was read.
              if (pulls === 2) {
                tellRead();
              }
              return new Promise((resolve) => {
                setTimeout(() => {
                  if (!cancelled) {
                    controller.enqueue(new TextEncoder().encode(' '));
                  }
                  resolve();
                }, 5);
              });
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    return { fake, cancelled: () => cancelled, read };
  }

  it.each([[ANTHROPIC], [COMPATIBLE]])(
    'fail when the time is up while the answer is still coming, for $provider',
    async (params) => {
      const { fake, cancelled } = endless();

      const said = await failure(listModels(params, { fetch: fake, timeoutMs: 500 }));

      expect(said).toBe('the provider did not answer in time');
      expect(cancelled()).toBe(true);
    },
  );

  it('fail when the time is up before any answer', async () => {
    const fake: typeof fetch = () => new Promise(() => undefined);

    const said = await failure(listModels(COMPATIBLE, { fetch: fake, timeoutMs: 30 }));

    expect(said).toBe('the provider did not answer in time');
  });

  it('close an answer unread that comes after the time is up', async () => {
    let cancelled = false;
    const fake: typeof fetch = () =>
      new Promise((resolve) => {
        setTimeout(() => {
          resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                cancel() {
                  cancelled = true;
                },
              }),
            ),
          );
        }, 60);
      });

    const said = await failure(listModels(COMPATIBLE, { fetch: fake, timeoutMs: 20 }));

    expect(said).toBe('the provider did not answer in time');
    // The answer comes after the failure, and is closed then.
    await expect.poll(() => cancelled, { timeout: 4_000 }).toBe(true);
  });

  it('fail when the answer is larger than may be read', async () => {
    const { fake } = network(() => ({
      body: { object: 'list', data: [made('m'.repeat(150))] },
    }));

    const said = await failure(listModels(COMPATIBLE, { fetch: fake, maxBytes: 100 }));

    expect(said).toBe('the answer of the provider was too large');
  });

  it('end when they are stopped, also while the answer is coming', async () => {
    const { fake, cancelled, read } = endless();
    const stop = new AbortController();
    const listed = failure(listModels(ANTHROPIC, { fetch: fake, signal: stop.signal }));
    await read;
    stop.abort();

    expect(await listed).toBe('listing the models was stopped');
    expect(cancelled()).toBe(true);
  });

  it('are not asked for when they were stopped before', async () => {
    const { fake, asked } = network(() => ({ body: { object: 'list', data: [] } }));

    const said = await failure(
      listModels(COMPATIBLE, { fetch: fake, signal: AbortSignal.abort() }),
    );

    expect(said).toBe('listing the models was stopped');
    expect(asked).toEqual([]);
  });

  it.each([
    ['a query', 'https://models.example/v1?x=1'],
    ['a user name', `https://${['someone', 'models.example'].join('@')}`],
    ['another scheme', 'ftp://models.example'],
  ])(
    'are not asked of an Anthropic address with %s, which a chat would refuse too',
    async (_name, baseUrl) => {
      const { fake, asked } = network(() => ({ body: { data: [], has_more: false } }));

      const said = await failure(
        listModels({ provider: 'anthropic', apiKey: 'k-secret', baseUrl }, { fetch: fake }),
      );

      expect(said).toContain('the address of the API');
      expect(said).not.toContain('models.example');
      expect(asked).toEqual([]);
    },
  );
});
