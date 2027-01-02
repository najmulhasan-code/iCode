import { MAX_ELAPSED_MS } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { BLOCK, FULL_REPLY, HEADER, REQUEST, text, written } from '../testing/chatLines.js';
import {
  INTERNAL_FAILURE,
  type RequestDescription,
  SessionRecordError,
  type TurnEnd,
  type TurnStart,
  readStep,
  readTurnEnd,
  readTurnStart,
  turnEndBody,
  turnStartBody,
} from './sessionRecords.js';

describe('the body of a line that starts a turn', () => {
  it('comes back as it was written', () => {
    const started: TurnStart = { turn: 3, user: ' as typed\n', request: REQUEST, at: 1_700_000 };

    expect(readTurnStart(turnStartBody(started))).toStrictEqual(started);
  });

  it('says only what is known', () => {
    const body = turnStartBody({
      turn: 0,
      user: 'hi',
      request: { adapter: 'scripted', builder: 1 },
    });

    expect(JSON.stringify(body)).toBe(
      '{"turn":0,"user":"hi","request":{"adapter":"scripted","builder":1}}',
    );
    expect(readTurnStart(body)).toStrictEqual({
      turn: 0,
      user: 'hi',
      request: { adapter: 'scripted', builder: 1 },
    });
  });

  it('cannot be changed after it is made, and shares nothing with what it was made from', () => {
    const request = { ...REQUEST };
    const body = turnStartBody({ turn: 0, user: 'hi', request });
    request.model = 'changed later';

    expect(Object.isFrozen(body)).toBe(true);
    expect(Object.isFrozen(body.request)).toBe(true);
    expect((body.request as RequestDescription).model).toBe('model-a');
  });

  const good = { turn: 0, user: 'hi', request: REQUEST };
  it.each<[string, Record<string, unknown>, string]>([
    ['no number', { ...good, turn: undefined }, 'a turn starts without its number'],
    ['a number below zero', { ...good, turn: -1 }, 'a turn starts without its number'],
    ['a number with a fraction', { ...good, turn: 0.5 }, 'a turn starts without its number'],
    ['a number as text', { ...good, turn: '0' }, 'a turn starts without its number'],
    ['no text', { ...good, user: undefined }, 'a turn starts without its text'],
    ['a text that is a list', { ...good, user: ['hi'] }, 'a turn starts without its text'],
    ['an empty text', { ...good, user: '' }, 'a turn starts without its text'],
    ['a text of spaces only', { ...good, user: ' \n\t' }, 'a turn starts without its text'],
    ['no request', { ...good, request: undefined }, 'a request names no adapter'],
    ['a request that is a list', { ...good, request: [] }, 'a request names no adapter'],
    ['a request that is nothing', { ...good, request: null }, 'a request names no adapter'],
    ['no adapter', { ...good, request: { builder: 1 } }, 'a request names no adapter'],
    [
      'an empty adapter',
      { ...good, request: { adapter: '', builder: 1 } },
      'a request names no adapter',
    ],
    [
      'no version of building',
      { ...good, request: { adapter: 'a' } },
      'a request names no version of building',
    ],
    [
      'a version of building with a fraction',
      { ...good, request: { adapter: 'a', builder: 1.5 } },
      'a request names no version of building',
    ],
    [
      'an address that is a number',
      { ...good, request: { ...REQUEST, endpoint: 1 } },
      'the address of a request is not an address',
    ],
    [
      'a model that is a number',
      { ...good, request: { ...REQUEST, model: 1 } },
      'the model of a request is not a name',
    ],
    ['a time that is text', { ...good, at: 'now' }, 'the time of a line is not a time'],
    ['a time below zero', { ...good, at: -1 }, 'the time of a line is not a time'],
    [
      'a time later than a clock can state',
      { ...good, at: 8_640_000_000_000_001 },
      'the time of a line is not a time',
    ],
    [
      'an empty address',
      { ...good, request: { ...REQUEST, endpoint: '' } },
      'the address of a request is not an address',
    ],
    [
      'an address longer than any address',
      { ...good, request: { ...REQUEST, endpoint: `https://a.example/${'a'.repeat(2048)}` } },
      'the address of a request is not an address',
    ],
    [
      'an empty model',
      { ...good, request: { ...REQUEST, model: '' } },
      'the model of a request is not a name',
    ],
  ])('is refused with %s, by the reader and by the writer', (_name, body, reason) => {
    expect(readTurnStart(body)).toBe(reason);
    expect(() => turnStartBody(body as unknown as TurnStart)).toThrow(SessionRecordError);
    expect(() => turnStartBody(body as unknown as TurnStart)).toThrow(reason);
  });

  it('holds nothing but what this format knows, whatever it is given', () => {
    const given = {
      turn: 0,
      user: 'hi',
      request: { ...REQUEST, settings: { apiKey: 'secret' }, headers: { 'x-api-key': 'secret' } },
      apiKey: 'secret',
    };

    expect(JSON.stringify(readTurnStart(given))).not.toContain('secret');
    expect(JSON.stringify(turnStartBody(given as TurnStart))).toBe(
      '{"turn":0,"user":"hi","request":{"adapter":"anthropic","builder":1,' +
        '"endpoint":"https://api.example","model":"model-a"}}',
    );
  });

  it.each([
    ['written another way than the one way', 'https://API.example/'],
    ['with a query, where a key could be', 'https://api.example/v1?api-key=secret'],
    ['with a user name', ['https://user', 'api.example'].join('@')],
    ['that is no address', 'not an address'],
  ])('is not written with an address %s, and is still read with one', (_name, endpoint) => {
    const given = { turn: 0, user: 'hi', request: { ...REQUEST, endpoint } };

    expect(() => turnStartBody(given)).toThrow(
      'an address is not written as an address is written',
    );
    // A reader asks less: what it takes must not change when the one way of
    // writing an address does.
    expect(readTurnStart(given)).toStrictEqual(given);
  });

  it('refuses what cannot even be looked at, with its own kind of refusal', () => {
    const made = Proxy.revocable({}, {});
    made.revoke();

    expect(() => turnStartBody(made.proxy as TurnStart)).toThrow(SessionRecordError);
    expect(() => turnEndBody(made.proxy as TurnEnd)).toThrow(SessionRecordError);
  });

  it('does not read a computed member of what it is given', () => {
    let reads = 0;
    const given = {
      turn: 0,
      request: REQUEST,
      get user() {
        reads += 1;
        return 'hi';
      },
    };

    expect(() => turnStartBody(given)).toThrow(SessionRecordError);
    expect(reads).toBe(0);
  });
});

describe('the body of a line that ends a turn', () => {
  it.each<[string, TurnEnd]>([
    ['a reply with everything known', FULL_REPLY],
    [
      'a reply that another model wrote part of',
      {
        turn: 0,
        outcome: 'reply',
        stopReason: 'end',
        text: 'a',
        parts: [text('a')],
        usage: { inputTokens: 3, outputTokens: 1 },
        model: 'model-b',
        rerouted: true,
      },
    ],
    [
      'a reply with nothing but what must be there',
      { turn: 2, outcome: 'reply', stopReason: 'refusal', text: '' },
    ],
    [
      'a reply that was declined after it wrote text',
      { turn: 2, outcome: 'reply', stopReason: 'refusal', text: 'I cannot', elapsedMs: 5 },
    ],
    [
      'a reply that reached its limit',
      { turn: 0, outcome: 'reply', stopReason: 'max_tokens', text: 'a', parts: [text('a')] },
    ],
    [
      'a reply that was stopped and kept as its text',
      {
        turn: 1,
        outcome: 'reply',
        stopReason: 'cancelled',
        text: 'Half a',
        parts: [text('Half a')],
        elapsedMs: 0,
      },
    ],
    [
      'a reply that was stopped before it wrote anything',
      { turn: 1, outcome: 'reply', stopReason: 'cancelled', text: '' },
    ],
    [
      'a reply without text that counts were given for',
      {
        turn: 1,
        outcome: 'reply',
        stopReason: 'end',
        text: '',
        usage: { inputTokens: 3, outputTokens: 0 },
      },
    ],
    [
      'a failure after some text and thinking',
      {
        turn: 1,
        outcome: 'failed',
        kind: 'connection',
        text: 'Half a',
        elapsedMs: 3000,
        thinking: [{ summary: '', elapsedMs: 0 }],
        at: 5,
      },
    ],
    ['a failure before any text', { turn: 0, outcome: 'failed', kind: 'authentication', text: '' }],
    [
      'a failure that did not come from the model',
      { turn: 0, outcome: 'failed', kind: INTERNAL_FAILURE, text: '' },
    ],
    [
      'a failure of a kind this code does not know',
      { turn: 0, outcome: 'failed', kind: 'a_later_kind', text: '' },
    ],
    ['a turn the core stopped under', { turn: 0, outcome: 'interrupted', why: 'core-stopped' }],
    [
      'a turn the core stopped under, with what it had',
      {
        turn: 0,
        outcome: 'interrupted',
        why: 'core-stopped',
        text: 'Half a',
        elapsedMs: 9,
        thinking: [{ summary: 'Began.', elapsedMs: 4 }],
        at: 7,
      },
    ],
    ['a turn copied while open', { turn: 0, outcome: 'interrupted', why: 'copied' }],
    ['an outcome not saved for the setting', { turn: 0, outcome: 'not-saved', why: 'setting' }],
    ['an outcome not saved for its size', { turn: 0, outcome: 'not-saved', why: 'too-large' }],
  ])('comes back as it was written: %s', (_name, ended) => {
    const body = turnEndBody(ended);

    expect(readTurnEnd(body)).toStrictEqual(ended);
    // Through the bytes of a line as well. A note may hold any body, so the
    // turn needs no turns before it here.
    const [, line] = written([HEADER, ['note', body]]);
    expect(readTurnEnd(line?.body ?? {})).toStrictEqual(ended);
  });

  it('tells a count that is not known from a count of zero', () => {
    const unknown = readTurnEnd(
      turnEndBody({ turn: 0, outcome: 'reply', stopReason: 'end', text: 'a', parts: [text('a')] }),
    );
    const zero = readTurnEnd(
      turnEndBody({
        turn: 0,
        outcome: 'reply',
        stopReason: 'end',
        text: 'a',
        parts: [text('a')],
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
        context: { usedTokens: 0 },
        elapsedMs: 0,
        thinking: [],
        at: 0,
      }),
    );

    expect(Object.keys(unknown as object)).toEqual([
      'turn',
      'outcome',
      'stopReason',
      'text',
      'parts',
    ]);
    expect(zero).toStrictEqual({
      turn: 0,
      outcome: 'reply',
      stopReason: 'end',
      text: 'a',
      parts: [text('a')],
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
      context: { usedTokens: 0 },
      elapsedMs: 0,
      thinking: [],
      at: 0,
    });
  });

  it('writes nothing for what is not known, also when it is given as undefined', () => {
    const body = turnEndBody({
      turn: 0,
      outcome: 'reply',
      stopReason: 'end',
      text: 'a',
      parts: [{ kind: 'text', text: 'a', source: { ...BLOCK, model: undefined, block: 1 } }],
      usage: undefined,
      elapsedMs: undefined,
    } as unknown as TurnEnd);

    expect(JSON.stringify(body)).toBe(
      '{"turn":0,"outcome":"reply","stopReason":"end","text":"a","parts":[{"kind":"text","text":"a",' +
        '"source":{"adapter":"anthropic","endpoint":"https://api.example","block":1}}]}',
    );
  });

  it('ignores a member it does not know', () => {
    const body = { ...turnEndBody(FULL_REPLY), later: { anything: true } };

    expect(readTurnEnd(body)).toStrictEqual(FULL_REPLY);
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      'a failure given with wording and headers',
      {
        turn: 0,
        outcome: 'failed',
        kind: 'connection',
        text: '',
        message: 'the wording of a provider',
        headers: { 'x-api-key': 'secret' },
      },
      '{"turn":0,"outcome":"failed","kind":"connection","text":""}',
    ],
    [
      'an outcome not saved, given with members of other outcomes',
      { turn: 0, outcome: 'not-saved', why: 'setting', text: 'x', parts: [{ junk: 1 }], at: 'bad' },
      '{"turn":0,"outcome":"not-saved","why":"setting"}',
    ],
    [
      'a reply given with members inside a part and its source that no format knows',
      {
        turn: 0,
        outcome: 'reply',
        stopReason: 'end',
        text: 'a',
        parts: [
          {
            kind: 'text',
            text: 'a',
            extra: 1,
            source: { ...BLOCK, secret: 'secret', block: { kept: 'as it is' } },
          },
        ],
        result: { apiKey: 'secret' },
      },
      '{"turn":0,"outcome":"reply","stopReason":"end","text":"a","parts":[{"kind":"text","text":"a",' +
        '"source":{"adapter":"anthropic","endpoint":"https://api.example","model":"model-a",' +
        '"block":{"kept":"as it is"}}}]}',
    ],
  ])('holds nothing but what this format knows: %s', (_name, given, body) => {
    expect(JSON.stringify(turnEndBody(given as unknown as TurnEnd))).toBe(body);
  });

  it('is not written with a part whose address is not in its one written form', () => {
    const from = { adapter: 'a', endpoint: 'https://E.example/', block: {} };
    const ended = { ...keptReply, parts: [{ kind: 'text', text: 'a', source: from }] };

    expect(() => turnEndBody(ended as unknown as TurnEnd)).toThrow(
      'an address is not written as an address is written',
    );
    expect(readTurnEnd(ended)).toMatchObject({ parts: [{ source: from }] });
  });

  const reply = { turn: 0, outcome: 'reply', stopReason: 'end', text: 'a' };
  const keptReply = { ...reply, parts: [{ kind: 'text', text: 'a' }] };
  const source = { adapter: 'a', endpoint: 'https://e.example', block: {} };
  const sourced = (from: unknown) => ({
    ...keptReply,
    parts: [{ kind: 'text', text: 'a', source: from }],
  });
  const NO_KIND = 'a part of a reply is of no known kind';
  const NO_TEXT = 'a kept reply holds no text';
  const NOT_COUNTS = 'the counts of a turn are not counts that fit together';
  const NO_TIME = 'the time a turn took is not a time';
  const NO_NOTE = 'a stretch of thinking has no summary or no time';
  it.each<[string, Record<string, unknown>, string]>([
    ['no number', { ...reply, turn: undefined }, 'a turn ends without its number'],
    ['a number with a fraction', { ...reply, turn: 1.5 }, 'a turn ends without its number'],
    [
      'an outcome this format does not know',
      { ...reply, outcome: 'paused' },
      'a turn ends in a way this format does not know',
    ],
    ['no outcome', { turn: 0, text: 'a' }, 'a turn ends in a way this format does not know'],
    [
      'an interruption that does not say why',
      { turn: 0, outcome: 'interrupted' },
      'an interrupted turn does not say why',
    ],
    [
      'an interruption for an unknown reason',
      { turn: 0, outcome: 'interrupted', why: 'stopped' },
      'an interrupted turn does not say why',
    ],
    [
      'an interruption whose text is a number',
      { turn: 0, outcome: 'interrupted', why: 'copied', text: 1 },
      'the text of an interrupted turn is not text',
    ],
    [
      'an interruption whose time is not a time',
      { turn: 0, outcome: 'interrupted', why: 'copied', elapsedMs: -1 },
      NO_TIME,
    ],
    [
      'an outcome not saved that does not say why',
      { turn: 0, outcome: 'not-saved' },
      'a turn whose outcome was not saved does not say why',
    ],
    [
      'an outcome not saved for an unknown reason',
      { turn: 0, outcome: 'not-saved', why: 'write-failed' },
      'a turn whose outcome was not saved does not say why',
    ],
    [
      'a reply without its text',
      { ...reply, text: undefined },
      'a turn ends without the text that was written',
    ],
    [
      'a reply that does not say how it stopped',
      { ...reply, stopReason: undefined },
      'a reply does not say how it stopped',
    ],
    [
      'a reply that stopped in an unknown way',
      { ...reply, stopReason: 'tired' },
      'a reply does not say how it stopped',
    ],
    [
      'parts that are not a list',
      { ...reply, parts: { kind: 'text', text: 'a' } },
      'the parts of a reply are not a list',
    ],
    ['an empty list of parts', { ...reply, parts: [] }, NO_TEXT],
    [
      'a kept reply whose parts hold no text',
      { ...reply, parts: [{ kind: 'text', text: ' \n' }] },
      NO_TEXT,
    ],
    [
      'a kept reply of provider blocks only',
      { ...reply, parts: [{ kind: 'provider', source }] },
      NO_TEXT,
    ],
    ['a part that is text', { ...reply, parts: ['a'] }, 'a part of a reply is not an object'],
    ['a part that is nothing', { ...reply, parts: [null] }, 'a part of a reply is not an object'],
    ['a part of no known kind', { ...reply, parts: [{ kind: 'image', text: 'a' }] }, NO_KIND],
    [
      'a provider part without a source',
      { ...reply, parts: [{ kind: 'text', text: 'a' }, { kind: 'provider' }] },
      NO_KIND,
    ],
    [
      'a text part whose text is a number',
      { ...reply, parts: [{ kind: 'text', text: 5 }] },
      NO_KIND,
    ],
    [
      'a text part without text beside text',
      { ...reply, parts: [{ kind: 'text', text: 'a' }, { kind: 'text' }] },
      NO_KIND,
    ],
    [
      'a source without an adapter',
      sourced({ endpoint: 'https://e.example', block: {} }),
      'a part of a reply does not say which adapter it came from',
    ],
    [
      'a source with an empty adapter',
      sourced({ ...source, adapter: '' }),
      'a part of a reply does not say which adapter it came from',
    ],
    [
      'a source that is text',
      sourced('x'),
      'a part of a reply does not say which adapter it came from',
    ],
    [
      'a source that is nothing',
      sourced(null),
      'a part of a reply does not say which adapter it came from',
    ],
    [
      'a source without an address',
      sourced({ adapter: 'a', block: {} }),
      'the address of a part of a reply is not an address',
    ],
    [
      'a source without a block',
      sourced({ adapter: 'a', endpoint: 'https://e.example' }),
      'a part of a reply came from a provider and holds no block',
    ],
    [
      'a source whose model is a number',
      sourced({ ...source, model: 1 }),
      'the model of a part of a reply is not a name',
    ],
    [
      'a declined reply that is kept',
      { ...keptReply, stopReason: 'refusal' },
      'a reply that was declined is kept',
    ],
    [
      'a stopped reply kept with a provider block',
      {
        ...reply,
        stopReason: 'cancelled',
        parts: [
          { kind: 'provider', source },
          { kind: 'text', text: 'a' },
        ],
      },
      'a reply that was stopped is kept as more than its text',
    ],
    [
      'a stopped reply kept with the block of its text',
      { ...reply, stopReason: 'cancelled', parts: [{ kind: 'text', text: 'a', source }] },
      'a reply that was stopped is kept as more than its text',
    ],
    [
      'a stopped reply kept as other text than was written',
      { ...reply, stopReason: 'cancelled', parts: [{ kind: 'text', text: 'b' }] },
      'a reply that was stopped is kept as more than its text',
    ],
    [
      'a stopped reply kept as its text and an empty part',
      {
        ...reply,
        stopReason: 'cancelled',
        parts: [
          { kind: 'text', text: 'a' },
          { kind: 'text', text: '' },
        ],
      },
      'a reply that was stopped is kept as more than its text',
    ],
    [
      'a stopped reply kept in two parts',
      {
        ...reply,
        stopReason: 'cancelled',
        text: 'ab',
        parts: [
          { kind: 'text', text: 'a' },
          { kind: 'text', text: 'b' },
        ],
      },
      'a reply that was stopped is kept as more than its text',
    ],
    [
      'a stopped reply with text that is not kept',
      { ...reply, stopReason: 'cancelled' },
      'a reply that was stopped after it wrote text is not kept',
    ],
    ['a model that is a number', { ...reply, model: 1 }, 'the model that answered is not a name'],
    ['an empty model', { ...reply, model: '' }, 'the model that answered is not a name'],
    [
      'a source with an empty model',
      sourced({ ...source, model: '' }),
      'the model of a part of a reply is not a name',
    ],
    [
      'a source with an empty address',
      sourced({ ...source, endpoint: '' }),
      'the address of a part of a reply is not an address',
    ],
    [
      'a context limit of zero',
      { ...keptReply, context: { usedTokens: 1, limitTokens: 0 } },
      'the context limit of a turn is not a limit',
    ],
    [
      'a context size on a reply that was stopped',
      { ...keptReply, stopReason: 'cancelled', context: { usedTokens: 1 } },
      'a reply has a context size that its counts cannot give',
    ],
    [
      'a context size on a reply another model wrote part of',
      { ...keptReply, rerouted: true, context: { usedTokens: 1 } },
      'a reply has a context size that its counts cannot give',
    ],
    [
      'a time on the clock later than a clock can state',
      { ...reply, at: 8_640_000_000_000_001 },
      'the time of a line is not a time',
    ],
    [
      'a rerouting that is not true',
      { ...reply, rerouted: false },
      'a reply says in an unknown way that another model answered',
    ],
    ['counts that are a number', { ...reply, usage: 5 }, 'the counts of a turn are not counts'],
    ['counts without the output', { ...reply, usage: { inputTokens: 1 } }, NOT_COUNTS],
    ['counts without the input', { ...reply, usage: { outputTokens: 1 } }, NOT_COUNTS],
    ['a count below zero', { ...reply, usage: { inputTokens: -1, outputTokens: 1 } }, NOT_COUNTS],
    [
      'a cache read count that is text',
      { ...reply, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 'x' } },
      NOT_COUNTS,
    ],
    [
      'a cache write count with a fraction',
      { ...reply, usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0.5 } },
      NOT_COUNTS,
    ],
    [
      'cache counts that are more than the input',
      {
        ...reply,
        usage: { inputTokens: 5, outputTokens: 1, cacheReadTokens: 3, cacheWriteTokens: 3 },
      },
      NOT_COUNTS,
    ],
    [
      'a cache read count of nothing',
      { ...reply, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: null } },
      'the counts of a turn are not counts',
    ],
    [
      'a cache write count of nothing',
      { ...reply, usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: null } },
      'the counts of a turn are not counts',
    ],
    [
      'a context size that is a number',
      { ...keptReply, context: 5 },
      'the context size of a turn is not a count',
    ],
    [
      'a context size without what is used',
      { ...keptReply, context: { limitTokens: 5 } },
      'the context size of a turn is not a count',
    ],
    [
      'a context limit that is text',
      { ...keptReply, context: { usedTokens: 1, limitTokens: 'x' } },
      'the context limit of a turn is not a limit',
    ],
    [
      'a context size on a reply that is not kept',
      { ...reply, text: '', context: { usedTokens: 1 } },
      'a reply has a context size that its counts cannot give',
    ],
    ['a time below zero', { ...reply, elapsedMs: -5 }, NO_TIME],
    ['a time longer than a request can take', { ...reply, elapsedMs: MAX_ELAPSED_MS + 1 }, NO_TIME],
    [
      'thinking that is an object',
      { ...reply, thinking: {} },
      'the thinking of a turn is not a list',
    ],
    [
      'a stretch of thinking without a summary',
      { ...reply, thinking: [{ elapsedMs: 1 }] },
      NO_NOTE,
    ],
    ['a stretch of thinking without a time', { ...reply, thinking: [{ summary: 'a' }] }, NO_NOTE],
    [
      'a stretch of thinking that took too long',
      { ...reply, thinking: [{ summary: 'a', elapsedMs: MAX_ELAPSED_MS + 1 }] },
      NO_NOTE,
    ],
    ['a stretch of thinking that is text', { ...reply, thinking: ['a'] }, NO_NOTE],
    ['a stretch of thinking that is nothing', { ...reply, thinking: [null] }, NO_NOTE],
    [
      'a time on the clock that is text',
      { ...reply, at: 'now' },
      'the time of a line is not a time',
    ],
    [
      'a failure that does not say what failed',
      { turn: 0, outcome: 'failed', text: '' },
      'a failed turn does not say what failed',
    ],
    [
      'a failure of an empty kind',
      { turn: 0, outcome: 'failed', kind: '', text: '' },
      'a failed turn does not say what failed',
    ],
    [
      'a failure without the text before it',
      { turn: 0, outcome: 'failed', kind: 'k' },
      'a turn ends without the text that was written',
    ],
    [
      'a failure with a time that is text',
      { turn: 0, outcome: 'failed', kind: 'k', text: '', elapsedMs: 'x' },
      NO_TIME,
    ],
  ])('is refused with %s, by the reader and by the writer', (_name, body, reason) => {
    expect(readTurnEnd(body)).toBe(reason);
    expect(() => turnEndBody(body as unknown as TurnEnd)).toThrow(SessionRecordError);
    expect(() => turnEndBody(body as unknown as TurnEnd)).toThrow(reason);
  });

  it('takes a time as long as a request can take', () => {
    expect(readTurnEnd({ ...reply, text: '', elapsedMs: MAX_ELAPSED_MS })).toMatchObject({
      elapsedMs: MAX_ELAPSED_MS,
    });
  });

  it.each<[string, unknown]>([
    ['a block that is undefined', undefined],
    ['a block that JSON does not keep', new Date(0)],
    ['a block with a number that is not a number', { n: Number.NaN }],
  ])('is not written with %s, so that no file is made unreadable by it', (_name, block) => {
    const ended = {
      ...keptReply,
      parts: [{ kind: 'text', text: 'a', source: { ...BLOCK, block } }],
    } as unknown as TurnEnd;

    expect(() => turnEndBody(ended)).toThrow(SessionRecordError);
  });

  it('cannot be changed after it is made', () => {
    const body = turnEndBody(FULL_REPLY);

    expect(Object.isFrozen(body)).toBe(true);
    expect(Object.isFrozen((body.parts as { source: { block: object } }[])[0]?.source.block)).toBe(
      true,
    );
  });
});

describe("a step of results with iCode's notes", () => {
  const result = { kind: 'tool-result', result: { requestKey: 'k', content: 'x', failed: false } };
  const note = { kind: 'text', text: 'Rules of web.', note: true };
  const step = (role: string, parts: unknown[]) =>
    readStep({ turn: 0, index: 1, message: { role, parts } });

  it('keeps what the person answered with a result and the files it changed, and reads one that holds neither', () => {
    const said = (more: object) => ({ ...result, result: { ...result.result, ...more } });
    const changed = { files: [{ path: 'a.ts', how: 'edited' }], more: 3 };
    for (const one of [
      result,
      said({ said: 'no' }),
      said({ said: 'yes', agreed: true }),
      said({ said: 'go for it', stopped: true }),
      said({ changed }),
    ]) {
      expect(step('user', [one])).toMatchObject({ message: { parts: [one] } });
    }
    for (const wrong of [
      { said: 7 },
      { agreed: true },
      { stopped: true },
      { said: 'yes', agreed: 'yes' },
    ]) {
      expect(step('user', [said(wrong)])).toBe(
        'what the person said about a tool request is no text',
      );
    }
    for (const wrong of [
      [],
      { files: [{ path: 'a.ts', how: 'lost' }] },
      { ...changed, more: 'many' },
    ]) {
      expect(step('user', [said({ changed: wrong })])).toBe(
        'the files a tool changed are not a list of files',
      );
    }
  });

  it('keeps the notes after the results, marked as notes', () => {
    expect(step('user', [result, note])).toMatchObject({
      message: { role: 'user', parts: [result, note] },
    });
  });

  it('refuses a note before the results, one in a reply, or text of another kind', () => {
    expect(step('user', [note, result])).toBe(
      'a step of results holds more than results, notes of iCode and messages sent meanwhile',
    );
    expect(step('user', [note, { kind: 'text', text: 'wait', sent: 1 }])).toBe(
      'a step of results holds more than results, notes of iCode and messages sent meanwhile',
    );
    expect(step('user', [result, { kind: 'text', text: 'words' }])).toBe(
      'a step of results holds more than results, notes of iCode and messages sent meanwhile',
    );
    expect(step('assistant', [{ kind: 'text', text: 'Hi.' }, note])).toBe(
      "a reply of the model holds a tool's result, a note of iCode or words of the person",
    );
    expect(step('user', [result, { ...note, note: 'yes' }])).toBe(
      'a note of iCode is not a plain text',
    );
  });
});
