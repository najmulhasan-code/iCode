import { type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MAX_ELAPSED_MS } from '@icode/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createAnthropicModel } from '../providers/anthropic.js';
import { takenBackNote } from '../loop/keptMessages.js';
import { Conversation } from '../context/conversation.js';
import { type JournalKind, type JournalRecord, decodeLine, encodeLine } from './journal.js';
import {
  type ChatMessage,
  type MessagePart,
  type Model,
  ModelError,
  sourceOf,
  textMessage,
} from '../providers/model.js';
import { type SessionReading, messagesForRequest, readSession } from './rebuiltChat.js';
import {
  INTERNAL_FAILURE,
  type Redrawn,
  type RequestDescription,
  type Step,
  SessionRecordError,
  type TurnEnd,
  type TurnStart,
  readStep,
  readTurnEnd,
  readTurnStart,
  pendingBody,
  stepBody,
  turnEndBody,
  turnStartBody,
} from './sessionRecords.js';
import { NOT_KNOWN_RESULT, type ToolRequest, unpairedTools } from '../tools/tools.js';

type Body = Readonly<Record<string, unknown>>;
type Line = [JournalKind, Body];

const HEADER: Line = ['header', { format: 1, file: 'file-1' }];
const REQUEST: RequestDescription = {
  adapter: 'anthropic',
  builder: 1,
  endpoint: 'https://api.example',
  model: 'model-a',
};

/**
 * The lines as a journal holds them: written to bytes, each chained to the
 * one before, and read back. So every test reads what a file would give.
 */
function written(lines: readonly Line[]): readonly JournalRecord[] {
  let sum = '';
  return lines.map(([t, body], seq) => {
    const line = encodeLine({ seq, t, body }, sum);
    const read = decodeLine(line.bytes.subarray(0, -1), sum);
    if (typeof read === 'string' || read.record === undefined) {
      throw new Error(`a line is not read back: ${typeof read === 'string' ? read : t}`);
    }
    sum = line.sum;
    return read.record;
  });
}

/** The session the lines hold, after a header. It must hold no damage. */
function reading(lines: readonly Line[]): SessionReading {
  const read = damaged(lines);
  expect(read.damage).toBeUndefined();
  return read;
}

/** The session the lines hold, after a header, whether or not a line is bad. */
function damaged(lines: readonly Line[]): SessionReading {
  const read = readSession(written([HEADER, ...lines]));
  if (typeof read === 'string') {
    throw new Error(read);
  }
  return read;
}

const start = (turn: number, user = `question ${String(turn)}`, at?: number): Line => [
  'turn-start',
  turnStartBody({ turn, user, request: REQUEST, ...(at === undefined ? {} : { at }) }),
];
const end = (ended: TurnEnd): Line => ['turn-end', turnEndBody(ended)];
const text = (value: string): MessagePart => ({ kind: 'text', text: value });

/** A turn that was answered and kept, as plain text. */
const kept = (turn: number, answer = `answer ${String(turn)}`): Line[] => [
  start(turn),
  end({ turn, outcome: 'reply', stopReason: 'end', text: answer, parts: [text(answer)] }),
];
const failed = (turn: number): Line[] => [
  start(turn),
  end({ turn, outcome: 'failed', kind: 'connection', text: '' }),
];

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

const BLOCK = { adapter: 'anthropic', endpoint: 'https://api.example', model: 'model-a' };
const FULL_REPLY: TurnEnd = {
  turn: 0,
  outcome: 'reply',
  stopReason: 'end',
  text: 'Hello.',
  parts: [
    { kind: 'provider', source: { ...BLOCK, block: { type: 'thinking', signature: 'sig' } } },
    { kind: 'text', text: 'Hello.', source: { ...BLOCK, block: { type: 'text', text: 'Hello.' } } },
  ],
  usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 6, cacheWriteTokens: 0 },
  context: { usedTokens: 14, limitTokens: 1000 },
  model: 'model-a',
  elapsedMs: 1200,
  thinking: [{ summary: 'Thought about it.', elapsedMs: 800 }],
  at: 1_700_000_000_000,
};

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

describe('the conversation rebuilt from a journal', () => {
  it('is what a conversation holds after the same turns, for every way a turn can end', () => {
    const conversation = new Conversation();
    const lines: Line[] = [];
    // What the core hands to the conversation for each way, and the line it
    // would write. A declined reply and a failure hand it nothing.
    const ways: ((turn: number) => { parts?: readonly MessagePart[]; ended: TurnEnd })[] = [
      (turn) => ({
        parts: [text('finished')],
        ended: { turn, outcome: 'reply', stopReason: 'end', text: 'finished' },
      }),
      (turn) => ({
        parts: [text('cut at the limit')],
        ended: { turn, outcome: 'reply', stopReason: 'max_tokens', text: 'cut at the limit' },
      }),
      (turn) => ({ ended: { turn, outcome: 'reply', stopReason: 'refusal', text: 'I cannot' } }),
      (turn) => ({
        parts: [text('  ')],
        ended: { turn, outcome: 'reply', stopReason: 'end', text: '  ' },
      }),
      (turn) => ({
        parts: [text('stopped half')],
        ended: { turn, outcome: 'reply', stopReason: 'cancelled', text: 'stopped half' },
      }),
      (turn) => ({
        parts: [text('')],
        ended: { turn, outcome: 'reply', stopReason: 'cancelled', text: '' },
      }),
      (turn) => ({ ended: { turn, outcome: 'failed', kind: 'connection', text: 'partly' } }),
      (turn) => ({ ended: { turn, outcome: 'interrupted', why: 'core-stopped' } }),
      (turn) => ({ ended: { turn, outcome: 'interrupted', why: 'copied' } }),
      (turn) => ({ ended: { turn, outcome: 'not-saved', why: 'too-large' } }),
      (turn) => {
        const { parts, context, ...rest } = FULL_REPLY;
        return { parts: parts ?? [], ended: { ...rest, turn }, context };
      },
    ];
    ways.forEach((way, turn) => {
      const user = `question ${String(turn)}`;
      const live = conversation.begin(user);
      const { parts, ended } = way(turn);
      // The line holds the parts exactly when the conversation kept the turn.
      const line = live.end(parts) ? ({ ...ended, parts } as TurnEnd) : ended;
      lines.push(start(turn, user), end(line));
    });

    const read = reading(lines);

    expect(read.messages).toEqual(conversation.messages);
    expect(read.turnOf).toEqual([0, 0, 1, 1, 4, 4, 10, 10]);
    expect([...read.messages, textMessage('user', 'next')]).toEqual(
      conversation.begin('next').messages,
    );
    expect(read.turns).toHaveLength(ways.length);
    expect(read.open).toBeUndefined();
  });

  it('keeps the parts of a reply in order, each with where it came from', () => {
    const parts: MessagePart[] = [
      { kind: 'provider', source: { ...BLOCK, block: { type: 'thinking', signature: 's1' } } },
      { kind: 'text', text: 'One. ', source: { ...BLOCK, block: { type: 'text', text: 'One. ' } } },
      {
        kind: 'provider',
        source: { adapter: 'anthropic', endpoint: 'https://other.example/v1', block: null },
      },
      { kind: 'text', text: 'Two.' },
      { kind: 'provider', source: { ...BLOCK, model: 'model-b', block: ['a', { b: [1, 2] }] } },
    ];
    const read = reading([
      start(0),
      end({ turn: 0, outcome: 'reply', stopReason: 'end', text: 'One. Two.', parts }),
    ]);

    expect(read.messages).toStrictEqual([
      textMessage('user', 'question 0'),
      { role: 'assistant', parts },
    ]);
    expect(JSON.stringify(read.messages[1]?.parts)).toBe(JSON.stringify(parts));
  });

  it('holds the text of the person exactly', () => {
    const user = '  two  spaces\r\n\ttab \u{1F600} \u2028 "quoted" \\ \u0000';
    const read = reading([start(0, user), ...kept(0).slice(1)]);

    expect(read.messages[0]).toEqual(textMessage('user', user));
  });

  it('cannot be changed through what is read', () => {
    const read = reading([start(0), end(FULL_REPLY)]);
    const block = sourceOf(read.messages[1]?.parts[0])?.block as { signature: string };

    expect(() => {
      block.signature = 'changed';
    }).toThrow(TypeError);
    expect(block.signature).toBe('sig');
  });

  it('holds what the adapters remember, each key as last written', () => {
    const read = reading([
      ['note', { key: 'a', value: 'first' }],
      start(0),
      ['note', { key: 'b', value: 'while a turn is open' }],
      end({ turn: 0, outcome: 'failed', kind: 'connection', text: '' }),
      ['note', { key: 'a', value: 'second' }],
      ['note', { key: 'c', value: 'to be taken away' }],
      ['note', { key: 'c', value: null }],
      ['note', { key: 'never there', value: null }],
      ['note', { key: 'empty', value: '' }],
    ]);

    expect([...read.memory]).toEqual([
      ['a', 'second'],
      ['b', 'while a turn is open'],
      ['empty', ''],
    ]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['no key', { value: 'v' }, 'a note has no key'],
    ['an empty key', { key: '', value: 'v' }, 'a note has no key'],
    ['a key that is a number', { key: 1, value: 'v' }, 'a note has no key'],
    ['no value', { key: 'k' }, 'a note has no value'],
    ['a value that is a number', { key: 'k', value: 1 }, 'a note has no value'],
  ])('stops at a note with %s', (_name, body, reason) => {
    expect(damaged([['note', body]]).damage).toBe(reason);
  });
});

describe('turns that go to the model as their text only', () => {
  const provider: MessagePart = {
    kind: 'provider',
    source: { ...BLOCK, block: { type: 'thinking' } },
  };
  const sourced = (value: string): MessagePart => ({
    kind: 'text',
    text: value,
    source: { ...BLOCK, block: { type: 'text', text: value } },
  });
  const rich = (turn: number): Line[] => [
    start(turn),
    end({
      turn,
      outcome: 'reply',
      stopReason: 'end',
      text: `a${String(turn)} b${String(turn)}`,
      parts: [provider, sourced(`a${String(turn)} `), provider, sourced(`b${String(turn)}`)],
    }),
  ];
  const NOT_THE_LAST = 'a line sends turns as text and does not name the last turn that ended';

  it('are the kept turns up to the line, and no turn after it', () => {
    const read = reading([
      ...rich(0),
      ...failed(1),
      ...rich(2),
      ['text-only', { through: 2 }],
      ...failed(3),
      ...rich(4),
    ]);

    expect(read.textOnlyThrough).toBe(2);
    expect(messagesForRequest(read)).toEqual([
      textMessage('user', 'question 0'),
      textMessage('assistant', 'a0 b0'),
      textMessage('user', 'question 2'),
      textMessage('assistant', 'a2 b2'),
      textMessage('user', 'question 4'),
      read.messages[5],
    ]);
    expect(read.messages[5]?.parts).toHaveLength(4);
  });

  it('count turns by their number when the last turn that ended was not kept', () => {
    const read = reading([...rich(0), ...failed(1), ['text-only', { through: 1 }], ...rich(2)]);

    const sent = messagesForRequest(read);
    expect(sent[1]).toEqual(textMessage('assistant', 'a0 b0'));
    expect(sent[3]).toBe(read.messages[3]);
  });

  it('change one request and nothing of the session', () => {
    const read = reading([...rich(0), ['text-only', { through: 0 }]]);
    const before = JSON.stringify(read.messages);

    messagesForRequest(read);

    expect(JSON.stringify(read.messages)).toBe(before);
    expect(read.messages[1]?.parts).toHaveLength(4);
  });

  it('are none without the line, and the messages are given as they are', () => {
    const read = reading(rich(0));

    expect(read).not.toHaveProperty('textOnlyThrough');
    expect(messagesForRequest(read)).toBe(read.messages);
  });

  it('may be said while a turn is open, for the turns that ended before it', () => {
    const read = reading([
      ...rich(0),
      start(1),
      ['text-only', { through: 0 }],
      ...rich(1).slice(1),
    ]);

    expect(read.textOnlyThrough).toBe(0);
    // The reply of the turn that was open keeps its blocks.
    expect(messagesForRequest(read)[3]).toBe(read.messages[3]);
  });

  it('may be said again further on, and the last line counts', () => {
    const read = reading([
      ...rich(0),
      ['text-only', { through: 0 }],
      ['text-only', { through: 0 }],
      ...rich(1),
      ['text-only', { through: 1 }],
    ]);

    expect(messagesForRequest(read)[3]).toEqual(textMessage('assistant', 'a1 b1'));
  });

  it.each<[string, Line[]]>([
    ['a turn that has not started', [...rich(0), ['text-only', { through: 1 }]]],
    ['a turn when none has started', [['text-only', { through: 0 }]]],
    ['the turn that is open', [...rich(0), start(1), ['text-only', { through: 1 }]]],
    ['the only turn, which is open', [start(0), ['text-only', { through: 0 }]]],
    ['no turn', [...rich(0), ['text-only', {}]]],
    ['a turn below zero', [...rich(0), ['text-only', { through: -1 }]]],
    ['the turn before the first, when none has started', [['text-only', { through: -1 }]]],
    [
      'the turn before the first, when the first is open',
      [start(0), ['text-only', { through: -1 }]],
    ],
    ['an earlier turn than the last', [...rich(0), ...rich(1), ['text-only', { through: 0 }]]],
  ])('stop the reading when they name %s', (_name, lines) => {
    const read = damaged(lines);

    expect(read.damage).toBe(NOT_THE_LAST);
    expect(read).not.toHaveProperty('textOnlyThrough');
  });
});

describe('what a person is shown', () => {
  it('holds every turn, kept or not, in order', () => {
    const read = reading([
      start(0, 'question 0', 100),
      end({ ...FULL_REPLY, turn: 0 }),
      start(1),
      end({
        turn: 1,
        outcome: 'failed',
        kind: 'connection',
        text: 'Half a',
        elapsedMs: 3000,
        thinking: [{ summary: 'Began.', elapsedMs: 100 }],
      }),
      start(2),
      end({ turn: 2, outcome: 'failed', kind: 'authentication', text: '' }),
      start(3),
      end({ turn: 3, outcome: 'reply', stopReason: 'cancelled', text: '', elapsedMs: 40 }),
      start(4),
      end({ turn: 4, outcome: 'interrupted', why: 'core-stopped' }),
      start(5),
      end({ turn: 5, outcome: 'interrupted', why: 'copied' }),
      start(6),
      end({
        turn: 6,
        outcome: 'interrupted',
        why: 'core-stopped',
        text: 'It had written this',
        elapsedMs: 70,
        thinking: [{ summary: 'Began.', elapsedMs: 10 }],
      }),
      start(7),
      end({ turn: 7, outcome: 'not-saved', why: 'too-large' }),
    ]);

    expect(read.display).toStrictEqual([
      { kind: 'user', turn: 0, text: 'question 0', at: 100 },
      {
        kind: 'reply',
        turn: 0,
        text: 'Hello.',
        stopReason: 'end',
        elapsedMs: 1200,
        thinking: [{ summary: 'Thought about it.', elapsedMs: 800 }],
      },
      { kind: 'user', turn: 1, text: 'question 1' },
      { kind: 'reply', turn: 1, text: 'Half a', thinking: [{ summary: 'Began.', elapsedMs: 100 }] },
      { kind: 'error', turn: 1, failure: 'connection', elapsedMs: 3000 },
      { kind: 'user', turn: 2, text: 'question 2' },
      { kind: 'error', turn: 2, failure: 'authentication' },
      { kind: 'user', turn: 3, text: 'question 3' },
      { kind: 'reply', turn: 3, text: '', stopReason: 'cancelled', elapsedMs: 40 },
      { kind: 'user', turn: 4, text: 'question 4' },
      { kind: 'notice', turn: 4, notice: 'interrupted' },
      { kind: 'user', turn: 5, text: 'question 5' },
      { kind: 'notice', turn: 5, notice: 'outcome-unknown' },
      { kind: 'user', turn: 6, text: 'question 6' },
      {
        kind: 'reply',
        turn: 6,
        text: 'It had written this',
        thinking: [{ summary: 'Began.', elapsedMs: 10 }],
      },
      { kind: 'notice', turn: 6, notice: 'interrupted', elapsedMs: 70 },
      { kind: 'user', turn: 7, text: 'question 7' },
      { kind: 'notice', turn: 7, notice: 'not-saved', why: 'too-large' },
    ]);
    // Every turn is also there as it was recorded.
    expect(read.turns.map((turn) => [turn.start.turn, turn.end?.outcome])).toEqual([
      [0, 'reply'],
      [1, 'failed'],
      [2, 'failed'],
      [3, 'reply'],
      [4, 'interrupted'],
      [5, 'interrupted'],
      [6, 'interrupted'],
      [7, 'not-saved'],
    ]);
    expect(read.turns[0]?.end).toStrictEqual({ ...FULL_REPLY, turn: 0 });
    // Only the first turn goes to the model.
    expect(read.turnOf).toEqual([0, 0]);
  });

  it('shows what was thought before a failure when nothing was written', () => {
    const read = reading([
      start(0),
      end({
        turn: 0,
        outcome: 'failed',
        kind: 'connection',
        text: '',
        thinking: [{ summary: 'Began.', elapsedMs: 5 }],
      }),
    ]);

    expect(read.display.slice(1)).toStrictEqual([
      { kind: 'reply', turn: 0, text: '', thinking: [{ summary: 'Began.', elapsedMs: 5 }] },
      { kind: 'error', turn: 0, failure: 'connection' },
    ]);
  });

  it('shows no empty reply before a failure that thought and wrote nothing', () => {
    const read = reading([
      start(0),
      end({ turn: 0, outcome: 'failed', kind: 'connection', text: '', thinking: [] }),
    ]);

    expect(read.display.slice(1)).toStrictEqual([
      { kind: 'error', turn: 0, failure: 'connection' },
    ]);
  });

  it.each(['core-stopped', 'copied'] as const)(
    'tells how long a turn had run when it broke off (%s), and a time of zero is a time',
    (why) => {
      const notice = why === 'copied' ? 'outcome-unknown' : 'interrupted';
      const shown = (elapsedMs?: number) =>
        reading([
          start(0),
          end({
            turn: 0,
            outcome: 'interrupted',
            why,
            ...(elapsedMs === undefined ? {} : { elapsedMs }),
          }),
        ]).display.at(-1);

      expect(shown(123)).toStrictEqual({ kind: 'notice', turn: 0, notice, elapsedMs: 123 });
      expect(shown(0)).toStrictEqual({ kind: 'notice', turn: 0, notice, elapsedMs: 0 });
      expect(shown()).toStrictEqual({ kind: 'notice', turn: 0, notice });
    },
  );

  it('holds no block of a provider, so that it may leave the core', () => {
    const read = reading([start(0), end(FULL_REPLY)]);

    expect(JSON.stringify(read.display)).not.toContain('sig');
    expect(JSON.stringify(read.display)).not.toContain('source');
  });
});

describe('the size of the conversation, as the session leaves it', () => {
  const sized = (turn: number, usedTokens: number): Line[] => [
    start(turn),
    end({
      turn,
      outcome: 'reply',
      stopReason: 'end',
      text: 'a',
      parts: [text('a')],
      context: { usedTokens, limitTokens: 100 },
    }),
  ];

  it('is the size the last turn gave', () => {
    expect(reading([...sized(0, 10), ...sized(1, 20)]).context).toEqual({
      usedTokens: 20,
      limitTokens: 100,
    });
  });

  it('is absent when no turn ever gave one and none was answered', () => {
    expect(reading(failed(0))).not.toHaveProperty('context');
    expect(reading([])).not.toHaveProperty('context');
  });

  it.each<[string, Line[]]>([
    ['a reply that gave none', kept(1)],
    ['a failure', failed(1)],
    ['an interruption', [start(1), end({ turn: 1, outcome: 'interrupted', why: 'copied' })]],
    [
      'an outcome that was not saved',
      [start(1), end({ turn: 1, outcome: 'not-saved', why: 'setting' })],
    ],
  ])('is unavailable after %s: an old size is not kept', (_name, lines) => {
    expect(reading([...sized(0, 10), ...lines]).context).toBe('unavailable');
  });

  it('is unavailable after a first reply that gave none', () => {
    expect(reading(kept(0)).context).toBe('unavailable');
  });

  it.each<[string, Line[]]>([
    ['has no end in the file', [start(1)]],
    ['stayed open when saving stopped', [start(1), ['stopped', { why: 'setting' }]]],
  ])('is unavailable while a turn after it %s, as after the same turn ended', (_name, lines) => {
    expect(reading([...sized(0, 10), ...lines]).context).toBe('unavailable');
  });

  it('stays absent while a first turn has no end', () => {
    expect(reading([start(0)])).not.toHaveProperty('context');
  });

  it('is known again after a later turn gives one', () => {
    expect(reading([...sized(0, 10), ...failed(1), ...sized(2, 30)]).context).toEqual({
      usedTokens: 30,
      limitTokens: 100,
    });
  });
});

describe('the time a session was last used', () => {
  it('is the latest time a line states, of a start or of an end', () => {
    const ended = (turn: number, at?: number): Line =>
      end({
        turn,
        outcome: 'failed',
        kind: 'connection',
        text: '',
        ...(at === undefined ? {} : { at }),
      });

    expect(reading([start(0, 'a', 100), ended(0, 250)]).lastAt).toBe(250);
    expect(reading([start(0, 'a', 100), ended(0, 250), start(1, 'b', 300)]).lastAt).toBe(300);
    expect(reading([start(0, 'a', 100), ended(0)]).lastAt).toBe(100);
  });

  it('is the latest, also when a later line states an earlier time', () => {
    const ended = end({ turn: 0, outcome: 'failed', kind: 'connection', text: '', at: 250 });

    expect(reading([start(0, 'a', 300), ended]).lastAt).toBe(300);
    expect(reading([start(0, 'a', 300), ended, start(1, 'b', 100)]).lastAt).toBe(300);
  });

  it('is absent when no line states a time', () => {
    expect(reading(kept(0))).not.toHaveProperty('lastAt');
  });
});

describe('a turn that has no end in the file', () => {
  it('is shown as open, which claims nothing, and is not sent to the model', () => {
    const read = reading([...kept(0), start(1, 'unanswered')]);

    expect(read.open).toStrictEqual({ turn: 1, user: 'unanswered', request: REQUEST });
    expect(read.turns[1]).toStrictEqual({ start: read.open, steps: [] });
    expect(read.messages).toHaveLength(2);
    expect(read.display.slice(2)).toStrictEqual([
      { kind: 'user', turn: 1, text: 'unanswered' },
      { kind: 'notice', turn: 1, notice: 'open' },
    ]);
    expect(read).not.toHaveProperty('end');
  });

  it('keeps the notes written while it was open', () => {
    const read = reading([start(0), ['note', { key: 'k', value: 'v' }]]);

    expect(read.memory.get('k')).toBe('v');
  });

  it('is still shown as open after a cut', () => {
    const read = reading([start(0), ['cut', { bytes: 3 }]]);

    expect(read.display.at(-1)).toStrictEqual({ kind: 'notice', turn: 0, notice: 'open' });
  });
});

describe('how a file ends', () => {
  it('is not said when the last line is an ordinary one', () => {
    const read = reading(kept(0));

    expect(read).not.toHaveProperty('end');
    expect(read).not.toHaveProperty('open');
  });

  it('sealed: the file is closed, and nothing is said about the chat', () => {
    const read = reading([...kept(0), ['sealed', {}]]);

    expect(read.end).toStrictEqual({ kind: 'sealed' });
    expect(read.display).toHaveLength(2);
  });

  it('sealed with a turn open: the turn is shown as open, since the file does not say more', () => {
    const read = reading([...kept(0), start(1), ['sealed', {}]]);

    expect(read.end).toStrictEqual({ kind: 'sealed' });
    expect(read.open?.turn).toBe(1);
    expect(read.display.at(-1)).toStrictEqual({ kind: 'notice', turn: 1, notice: 'open' });
  });

  it.each(['setting', 'too-large'] as const)(
    'saving stopped (%s): the turns before it are all there',
    (why) => {
      const read = reading([...kept(0), ['stopped', { why }]]);

      expect(read.end).toStrictEqual({ kind: 'stopped', why });
      expect(read.messages).toHaveLength(2);
      expect(read.display).toHaveLength(2);
    },
  );

  it.each(['setting', 'too-large'] as const)(
    'saving stopped (%s) with a turn open: its outcome is shown as not saved, with the reason',
    (why) => {
      const read = reading([...kept(0), start(1), ['stopped', { why }]]);

      expect(read.display.at(-1)).toStrictEqual({
        kind: 'notice',
        turn: 1,
        notice: 'not-saved',
        why,
      });
      expect(read.open?.turn).toBe(1);
    },
  );

  it('shows the same for a turn whose outcome was not saved, where a file continues it', () => {
    const source = reading([...kept(0), start(1), ['stopped', { why: 'too-large' }]]);
    const copy = reading([
      ...kept(0),
      start(1),
      end({ turn: 1, outcome: 'not-saved', why: 'too-large' }),
    ]);

    expect(copy.display).toStrictEqual(source.display);
    expect(copy).not.toHaveProperty('open');
    expect(copy).not.toHaveProperty('end');
  });

  it.each<[string, Record<string, unknown>]>([
    ['no reason', {}],
    ['a reason this format does not know', { why: 'write-failed' }],
    ['a reason that is a number', { why: 1 }],
  ])('stops the reading at a line that says saving stopped with %s', (_name, body) => {
    const read = damaged([...kept(0), ['stopped', body]]);

    expect(read.damage).toBe('a line says saving stopped and not why');
    expect(read).not.toHaveProperty('end');
  });
});

describe('a line that does not hold what its kind must hold', () => {
  it('ends the reading there, and what came before it is given', () => {
    const read = damaged([
      ...kept(0),
      ['note', { key: 'k', value: 'v' }],
      start(1),
      ['turn-end', { turn: 1, outcome: 'reply' }],
      ['note', { key: 'k', value: 'after the bad line' }],
    ]);

    expect(read.damage).toBe('a turn ends without the text that was written');
    expect(read.messages).toHaveLength(2);
    expect(read.memory.get('k')).toBe('v');
    expect(read.open?.turn).toBe(1);
    expect(read.display.at(-1)).toStrictEqual({ kind: 'notice', turn: 1, notice: 'open' });
  });

  it('ends the reading at a turn that starts badly, and the turn is not there', () => {
    const read = damaged([...kept(0), ['turn-start', { turn: 1 }]]);

    expect(read.damage).toBe('a turn starts without its text');
    expect(read.turns).toHaveLength(1);
    expect(read).not.toHaveProperty('open');
  });

  it('is no damage when every line is good', () => {
    expect(reading(kept(0))).not.toHaveProperty('damage');
  });
});

describe('lines that do not come from a journal', () => {
  const header: JournalRecord = { seq: 0, t: 'header', body: { format: 1, file: 'f' } };
  const starts = (seq: number, turn: number): JournalRecord => ({
    seq,
    t: 'turn-start',
    body: turnStartBody({ turn, user: 'a', request: REQUEST }),
  });
  const ends = (seq: number, turn: number): JournalRecord => ({
    seq,
    t: 'turn-end',
    body: turnEndBody({ turn, outcome: 'interrupted', why: 'copied' }),
  });
  const session = (records: JournalRecord[]): SessionReading =>
    readSession(records) as SessionReading;

  it.each<[string, JournalRecord[], string, number]>([
    ['a turn that ends without a start', [header, ends(1, 0)], 'a turn ends that did not start', 0],
    [
      'an end for another turn',
      [header, starts(1, 0), ends(2, 1)],
      'a turn ends that is not the open one',
      1,
    ],
    [
      'a turn that starts while one is open',
      [header, starts(1, 0), starts(2, 1)],
      'a turn starts while another is open',
      1,
    ],
    [
      'a turn with a number that is not the next',
      [header, starts(1, 7)],
      'a turn starts without its number, which is the next',
      0,
    ],
    [
      'a line with a number that is not the next',
      [header, starts(5, 0)],
      'line 1 is numbered 5',
      0,
    ],
    [
      'a second header',
      [header, starts(1, 0), { seq: 2, t: 'header', body: { format: 1, file: 'g' } }],
      'a header is not the first line',
      1,
    ],
    [
      'a line of a kind that is none',
      [header, starts(1, 0), { seq: 2, t: 'later-kind' as JournalKind, body: {} }, ends(3, 0)],
      'a line is of an unknown kind',
      1,
    ],
    [
      'a line after a seal',
      [header, { seq: 1, t: 'sealed', body: {} }, starts(2, 0)],
      'a line follows the last line a file may have',
      0,
    ],
    [
      'a line after saving stopped',
      [header, { seq: 1, t: 'stopped', body: { why: 'setting' } }, starts(2, 0)],
      'a line follows the last line a file may have',
      0,
    ],
  ])('are read as far as they are in order: %s', (_name, records, reason, turns) => {
    const read = session(records);

    expect(read.damage).toBe(reason);
    expect(read.file).toBe('f');
    expect(read.turns).toHaveLength(turns);
  });
});

describe('a journal that names no file', () => {
  it.each<[string, Record<string, unknown>]>([
    ['no name for its file', { format: 1 }],
    ['an empty name for its file', { format: 1, file: '' }],
    ['a name that is a number', { format: 1, file: 7 }],
  ])('is refused for a header with %s', (_name, header) => {
    expect(readSession(written([['header', header]]))).toBe('the header does not name its file');
  });

  it.each([2, 0, '1'])('is refused for a header that states the format %j', (format) => {
    const header: JournalRecord = { seq: 0, t: 'header', body: { format, file: 'f' } };

    expect(readSession([header])).toEqual(expect.any(String));
    expect(readSession([{ ...header, body: { format: 1, file: 'f' } }])).toMatchObject({
      file: 'f',
    });
  });

  it('is refused when it has no line', () => {
    expect(readSession([])).toBe('there is no header');
  });

  it('is refused when its first line is not a header', () => {
    expect(readSession([{ seq: 0, t: 'note', body: { key: 'k', value: 'v' } }])).toBe(
      'the first line is not a header',
    );
  });

  it('reads a cut as nothing of the session', () => {
    const read = reading([...kept(0), ['cut', { bytes: 12 }], ...kept(1)]);

    expect(read.turnOf).toEqual([0, 0, 1, 1]);
    expect(read.display).toHaveLength(4);
  });

  it('names the file', () => {
    expect(reading([]).file).toBe('file-1');
  });
});

describe('lines as format 1 wrote them', () => {
  // Fixed text, which the writers in this code do not make. A change that
  // makes any of these unreadable makes existing files unreadable.
  const lines = [
    '{"format":1,"file":"file-1"}',
    '{"turn":0,"user":"Hello","request":{"adapter":"anthropic","builder":1,"endpoint":"https://api.example","model":"model-a"},"at":1700000000000}',
    '{"key":"anthropic:https://api.example:drop","value":"yes"}',
    '{"turn":0,"outcome":"reply","stopReason":"end","text":"Hi.","parts":[{"kind":"provider","source":{"adapter":"anthropic","endpoint":"https://api.example","model":"model-a","block":{"type":"thinking","thinking":"","signature":"sig"}}},{"kind":"text","text":"Hi.","source":{"adapter":"anthropic","endpoint":"https://api.example","model":"model-a","block":{"type":"text","text":"Hi."}}}],"model":"model-a","usage":{"inputTokens":10,"outputTokens":4,"cacheReadTokens":6,"cacheWriteTokens":0},"context":{"usedTokens":14,"limitTokens":1000000},"elapsedMs":1200,"thinking":[{"summary":"Thought.","elapsedMs":800}],"at":1700000001200}',
    '{"turn":1,"user":"Again","request":{"adapter":"openai-compatible","builder":1}}',
    '{"turn":1,"outcome":"failed","kind":"rate_limit","text":"Par","elapsedMs":604800000}',
    '{"turn":2,"user":"Third","request":{"adapter":"anthropic","builder":1,"endpoint":"http://127.0.0.1:8080/v1","model":"model-a"}}',
    '{"turn":2,"outcome":"reply","stopReason":"cancelled","text":"Half","parts":[{"kind":"text","text":"Half"}]}',
    '{"through":2}',
    '{"turn":3,"user":"Fourth","request":{"adapter":"anthropic","builder":2}}',
    '{"turn":3,"outcome":"reply","stopReason":"refusal","text":"","usage":{"inputTokens":3,"outputTokens":0}}',
    '{"turn":4,"user":"Fifth","request":{"adapter":"anthropic","builder":2}}',
    '{"turn":4,"outcome":"interrupted","why":"core-stopped","text":"It had","elapsedMs":5}',
    '{"turn":5,"user":"Sixth","request":{"adapter":"anthropic","builder":2}}',
    '{"turn":5,"outcome":"interrupted","why":"copied"}',
    '{"turn":6,"user":"Seventh","request":{"adapter":"anthropic","builder":2}}',
    '{"turn":6,"outcome":"not-saved","why":"too-large"}',
    '{"key":"anthropic:https://api.example:drop","value":null}',
    '{"turn":7,"user":"Eighth","request":{"adapter":"anthropic","builder":2}}',
    '{"why":"setting"}',
  ];
  const kinds: JournalKind[] = [
    'header',
    'turn-start',
    'note',
    'turn-end',
    'turn-start',
    'turn-end',
    'turn-start',
    'turn-end',
    'text-only',
    'turn-start',
    'turn-end',
    'turn-start',
    'turn-end',
    'turn-start',
    'turn-end',
    'turn-start',
    'turn-end',
    'note',
    'turn-start',
    'stopped',
  ];

  it('are all read, and give this session', () => {
    const read = readSession(
      written(lines.map((line, index) => [kinds[index] ?? 'note', JSON.parse(line) as Body])),
    ) as SessionReading;

    expect(read.damage).toBeUndefined();
    expect(read.file).toBe('file-1');
    expect(read.turnOf).toEqual([0, 0, 2, 2]);
    expect(read.textOnlyThrough).toBe(2);
    expect(messagesForRequest(read)).toEqual([
      textMessage('user', 'Hello'),
      textMessage('assistant', 'Hi.'),
      textMessage('user', 'Third'),
      textMessage('assistant', 'Half'),
    ]);
    expect(read.messages[1]?.parts).toHaveLength(2);
    expect([...read.memory]).toEqual([]);
    expect(read.context).toBe('unavailable');
    expect(read.lastAt).toBe(1_700_000_001_200);
    expect(read.end).toStrictEqual({ kind: 'stopped', why: 'setting' });
    expect(read.open?.turn).toBe(7);
    expect(read.display.map((entry) => `${String(entry.turn)} ${entry.kind}`)).toEqual([
      '0 user',
      '0 reply',
      '1 user',
      '1 reply',
      '1 error',
      '2 user',
      '2 reply',
      '3 user',
      '3 reply',
      '4 user',
      '4 reply',
      '4 notice',
      '5 user',
      '5 notice',
      '6 user',
      '6 notice',
      '7 user',
      '7 notice',
    ]);
    expect(read.display.at(-1)).toStrictEqual({
      kind: 'notice',
      turn: 7,
      notice: 'not-saved',
      why: 'setting',
    });
  });

  it('are written again as the same text', () => {
    lines.forEach((line, index) => {
      const body = JSON.parse(line) as Body;
      if (kinds[index] === 'turn-start') {
        expect(JSON.stringify(turnStartBody(body as unknown as TurnStart))).toBe(line);
      } else if (kinds[index] === 'turn-end') {
        expect(JSON.parse(JSON.stringify(turnEndBody(body as unknown as TurnEnd)))).toEqual(body);
      }
    });
  });
});

// A rebuilt conversation gives the provider the same request as the live one.

const servers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of servers.splice(0)) {
    await close();
  }
});

/** The events of one streamed reply: a signed block of thinking, then text. */
function streamed(answer: string, signature: string): Record<string, unknown>[] {
  const thinking = { type: 'thinking', thinking: '', signature: '' };
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'model-a',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: thinking },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'reasons' },
    },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: answer } },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 9 },
    },
    { type: 'message_stop' },
  ];
}

/** A local server in place of the provider. It keeps the body of every request. */
async function provider(answer: (count: number, response: ServerResponse) => void) {
  const bodies: Record<string, unknown>[] = [];
  /** Set to make the provider say that the model can think. */
  const says = { thinks: false };
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
      if (request.method === 'GET' && says.thinks) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            type: 'model',
            id: 'model-a',
            display_name: 'Model A',
            created_at: '2026-01-01T00:00:00Z',
            max_input_tokens: 1_000_000,
            capabilities: { thinking: { types: { adaptive: { supported: true } } } },
          }),
        );
        return;
      }
      if (request.method === 'GET') {
        // It does not describe the model, as a plain gateway would not.
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end('{"type":"error","error":{"type":"not_found_error","message":"unknown"}}');
        return;
      }
      bodies.push(JSON.parse(body) as Record<string, unknown>);
      answer(bodies.length, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${String(port)}`, bodies, says };
}

/** Sends the messages and gives the parts of the reply, or the failure. */
async function ask(
  model: Model,
  messages: readonly ChatMessage[],
  memory: Map<string, string>,
): Promise<readonly MessagePart[] | ModelError> {
  const signal = new AbortController().signal;
  try {
    for await (const event of model.stream({ messages, memory, signal })) {
      if (event.type === 'end') {
        return event.parts ?? [];
      }
    }
  } catch (error) {
    if (error instanceof ModelError) {
      return error;
    }
    throw error;
  }
  throw new Error('the reply did not end');
}

describe('a request built from a rebuilt conversation', () => {
  it('is the request the live conversation would send under the same setup, signed thinking included', async () => {
    const api = await provider((count, response) => {
      if (count === 2) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end('{"type":"error","error":{"type":"api_error","message":"down"}}');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of streamed(`answer ${String(count)}`, `signature-${String(count)}`)) {
        response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      response.end();
    });
    const make = (): Model =>
      createAnthropicModel({
        apiKey: 'test-key',
        baseURL: api.url,
        model: 'model-a',
        maxRetries: 0,
      });
    const request: RequestDescription = {
      adapter: 'anthropic',
      builder: 1,
      endpoint: api.url,
      model: 'model-a',
    };

    // Three turns of a live conversation, written down as they end: a reply,
    // a failure, a reply.
    const live = make();
    const conversation = new Conversation();
    const lines: Line[] = [];
    for (let turn = 0; turn < 3; turn += 1) {
      const user = `question ${String(turn)}`;
      const running = conversation.begin(user);
      lines.push(['turn-start', turnStartBody({ turn, user, request })]);
      const outcome = await ask(live, running.messages, conversation.memory);
      if (outcome instanceof ModelError) {
        running.end();
        lines.push(end({ turn, outcome: 'failed', kind: outcome.kind, text: '' }));
      } else {
        expect(running.end(outcome)).toBe(true);
        const shown = outcome.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        lines.push(end({ turn, outcome: 'reply', stopReason: 'end', text: shown, parts: outcome }));
      }
    }
    conversation.memory.set('a note', 'kept with the conversation');
    lines.push(['note', { key: 'a note', value: 'kept with the conversation' }]);
    expect(lines.map(([, body]) => body.outcome)).toEqual([
      undefined,
      'reply',
      undefined,
      'failed',
      undefined,
      'reply',
      undefined,
    ]);

    // After a restart: another adapter, and the conversation from the bytes.
    const read = reading(lines);
    expect(read.memory).toEqual(conversation.memory);
    expect(read.display.map((entry) => ('text' in entry ? entry.text : entry.kind))).toEqual([
      'question 0',
      'answer 1',
      'question 1',
      'error',
      'question 2',
      'answer 3',
    ]);
    await ask(live, conversation.begin('next').messages, conversation.memory);
    await ask(
      make(),
      [...messagesForRequest(read), textMessage('user', 'next')],
      new Map(read.memory),
    );

    const [fromLive, fromRebuilt] = api.bodies.slice(-2);
    expect(api.bodies).toHaveLength(5);
    expect(JSON.stringify(fromRebuilt)).toBe(JSON.stringify(fromLive));
    // The request carries both kept replies with their signed thinking.
    const sent = JSON.stringify(fromRebuilt);
    expect(sent).toContain('"signature":"signature-1"');
    expect(sent).toContain('"signature":"signature-3"');
    expect((fromRebuilt?.messages as unknown[]).length).toBe(5);
  });

  it('has the same messages under another setup, and is then another request', async () => {
    const api = await provider((_count, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of streamed('answer', 'signature')) {
        response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      response.end();
    });
    const make = (setup: { maxTokens?: number; cache?: boolean } = {}): Model =>
      createAnthropicModel({
        apiKey: 'test-key',
        baseURL: api.url,
        model: 'model-a',
        maxRetries: 0,
        ...setup,
      });
    const request: RequestDescription = {
      adapter: 'anthropic',
      builder: 1,
      endpoint: api.url,
      model: 'model-a',
    };
    const conversation = new Conversation();
    const running = conversation.begin('question');
    const parts = (await ask(make(), running.messages, conversation.memory)) as MessagePart[];
    expect(running.end(parts)).toBe(true);
    const read = reading([
      ['turn-start', turnStartBody({ turn: 0, user: 'question', request })],
      end({ turn: 0, outcome: 'reply', stopReason: 'end', text: 'answer', parts }),
    ]);
    const next = [...messagesForRequest(read), textMessage('user', 'next')];
    const sent = async (model: Model): Promise<Record<string, unknown>> => {
      await ask(model, next, new Map(read.memory));
      return api.bodies.at(-1) ?? {};
    };

    const same = await sent(make());
    const smaller = await sent(make({ maxTokens: 1000, cache: false }));
    api.says.thinks = true;
    const thinking = await sent(make());

    // The messages are what the session gives, and they are the same each time.
    const messages = JSON.stringify(same.messages);
    expect(messages).toContain('"signature":"signature"');
    expect(JSON.stringify(smaller.messages)).toBe(messages);
    expect(JSON.stringify(thinking.messages)).toBe(messages);
    // The rest of a request is the setup's and the provider's, and no line holds it.
    expect(smaller.max_tokens).toBe(1000);
    expect(same.max_tokens).not.toBe(1000);
    expect(same).toHaveProperty('cache_control');
    expect(smaller).not.toHaveProperty('cache_control');
    expect(same).not.toHaveProperty('thinking');
    expect(thinking).toHaveProperty('thinking');
    // The line that names whom the turn was asked of is the same in all three.
    expect(Object.keys(read.turns[0]?.start.request ?? {})).toEqual([
      'adapter',
      'builder',
      'endpoint',
      'model',
    ]);
  });
});

describe('a turn with tools, saved step by step', () => {
  const request = (key: string): ToolRequest => ({
    key,
    name: 'read_file',
    rawInput: '{"path":"a.ts"}',
    state: 'valid',
    input: { path: 'a.ts' },
  });
  const asks = (key: string, text = ''): ChatMessage => ({
    role: 'assistant',
    parts: [
      ...(text === '' ? [] : [{ kind: 'text' as const, text }]),
      {
        kind: 'tool-request' as const,
        request: request(key),
        source: { adapter: 'anthropic', endpoint: 'https://api.example', block: { id: key } },
      },
    ],
  });
  const answers = (key: string): ChatMessage => ({
    role: 'user',
    parts: [{ kind: 'tool-result', result: { requestKey: key, content: 'text', failed: false } }],
  });
  const step = (
    turn: number,
    index: number,
    message: ChatMessage,
    extra: Partial<Step> = {},
  ): Line => ['step', stepBody({ turn, index, message, ...extra })];
  const reply = (turn: number, kept: number, stopReason: 'end' | 'cancelled' = 'end'): Line =>
    end({ turn, outcome: 'reply', stopReason, text: '', kept });

  it('reads back as the conversation that ran it holds it, over two rounds of tools', () => {
    const conversation = new Conversation();
    const added = [
      asks('a', 'Looking.'),
      answers('a'),
      asks('b'),
      answers('b'),
      textMessage('assistant', 'Done.'),
    ];
    expect(conversation.begin('fix it').endWith(added, true)).toBe(true);

    const read = reading([
      start(0, 'fix it'),
      ...added.map((message, index) =>
        step(
          0,
          index,
          message,
          message.role === 'user'
            ? { tools: [{ key: index === 1 ? 'a' : 'b', name: 'read_file', state: 'succeeded' }] }
            : {},
        ),
      ),
      reply(0, 5),
    ]);

    expect(read.messages).toEqual(conversation.messages);
    expect(read.turnOf).toEqual([0, 0, 0, 0, 0, 0]);
    expect(read.display.map((entry) => entry.kind)).toEqual([
      'user',
      'reply',
      'tool',
      'tool',
      'reply',
    ]);
  });

  it('answers a request whose tool may have run as not known, and keeps the turn', () => {
    const read = reading([start(0, 'fix it'), step(0, 0, asks('a'))]);

    expect(read.messages).toEqual([
      textMessage('user', 'fix it'),
      asks('a'),
      {
        role: 'user',
        parts: [
          {
            kind: 'tool-result',
            result: { requestKey: 'a', content: NOT_KNOWN_RESULT, failed: true },
          },
        ],
      },
    ]);
    expect(unpairedTools(read.messages)).toBeUndefined();
  });

  it('gives a model that did not write the replies every request with its result', () => {
    const read = reading([
      start(0, 'fix it'),
      step(0, 0, asks('a', 'Looking.')),
      step(0, 1, answers('a')),
      step(0, 2, textMessage('assistant', 'Done.')),
      reply(0, 3),
      ['text-only', { through: 0 }],
    ]);
    const sent = messagesForRequest(read);

    expect(unpairedTools(sent)).toBeUndefined();
    expect(sent[1]).toEqual({
      role: 'assistant',
      parts: [
        { kind: 'text', text: 'Looking.' },
        { kind: 'tool-request', request: request('a') },
      ],
    });
  });

  it('reads a message that joined the results before it as the model was sent it', () => {
    const conversation = new Conversation();
    conversation.begin('fix it').endWith([asks('a'), answers('a')], true);
    conversation.note('The files hold again what they held before.');
    conversation.begin('go on').endWith([textMessage('assistant', 'Going on.')], false);

    const read = reading([
      start(0, 'fix it'),
      step(0, 0, asks('a')),
      step(0, 1, answers('a')),
      reply(0, 2, 'cancelled'),
      ['pending', pendingBody('The files hold again what they held before.')],
      [
        'turn-start',
        turnStartBody({
          turn: 1,
          user: 'go on',
          request: REQUEST,
          notes: ['The files hold again what they held before.'],
          pending: 1,
          joins: true,
        }),
      ],
      step(1, 0, textMessage('assistant', 'Going on.')),
      reply(1, 1),
    ]);

    expect(read.messages).toEqual(conversation.messages);
    expect(read.pending).toEqual([]);
  });

  it('keeps a note not yet told, and a restored conversation tells it next', () => {
    const read = reading([
      start(0, 'fix it'),
      step(0, 0, textMessage('assistant', 'Done.')),
      reply(0, 1),
      ['pending', pendingBody('The files hold again what they held before.')],
    ]);
    const restored = Conversation.restore(read.messages, read.pending);

    expect(read.pending).toEqual(['The files hold again what they held before.']);
    expect(restored.begin('and now').messages.at(-1)).toEqual({
      role: 'user',
      parts: [
        { kind: 'text', text: 'The files hold again what they held before.\n\n' },
        { kind: 'text', text: 'and now' },
      ],
    });
  });

  it('keeps what the person sent during a turn in its place, and shows it there', () => {
    const results: ChatMessage = {
      role: 'user',
      parts: [...answers('a').parts, { kind: 'text', text: 'not for students', sent: 1 }],
    };
    const read = reading([
      start(0, 'fix it'),
      step(0, 0, asks('a')),
      step(0, 1, results),
      step(0, 2, textMessage('assistant', 'Done.')),
      reply(0, 3),
    ]);

    expect(read.damage).toBeUndefined();
    expect(read.messages[2]).toEqual(results);
    expect(read.display).toContainEqual({ kind: 'sent', turn: 0, text: 'not for students' });
  });

  it('shows what became of a message that was kept for later', () => {
    const kept: ChatMessage = {
      role: 'assistant',
      parts: [
        {
          kind: 'tool-request',
          request: {
            key: 'b',
            name: 'do_next',
            rawInput: '{"message":1}',
            state: 'valid',
            input: { message: 1 },
          },
        },
      ],
    };
    const first = [
      start(0, 'fix it'),
      step(0, 0, asks('a')),
      step(0, 1, {
        role: 'user',
        parts: [
          ...answers('a').parts,
          { kind: 'text', text: 'then the README', sent: 1, before: 'a' },
        ],
      }),
      step(0, 2, kept),
      step(0, 3, answers('b')),
      step(0, 4, textMessage('assistant', 'Done.')),
      reply(0, 5),
    ] as const;
    const state = (...after: Parameters<typeof reading>[0]) =>
      reading([...first, ...after]).display.find((entry) => entry.kind === 'sent');

    expect(state()).toEqual({ kind: 'sent', turn: 0, text: 'then the README', state: 'next' });
    expect(state(start(1, 'then the README'))).toMatchObject({ state: 'started' });
    expect(state(['pending', pendingBody(takenBackNote(1))])).toMatchObject({ state: 'taken' });
  });

  it('refuses a message sent before an answer that is not there', () => {
    const wait = { kind: 'text' as const, text: 'wait', sent: 1, before: 'z' };
    expect(() => step(0, 1, { role: 'user', parts: [...answers('a').parts, wait] })).toThrow(
      'came before an answer the step does not hold',
    );
  });

  it('refuses kept steps that end on requests without results', () => {
    const read = damaged([start(0, 'fix it'), step(0, 0, asks('a')), reply(0, 1)]);

    expect(read.damage).toBe('the kept steps of a turn end with requests that have no results');
    expect(read.messages).toEqual([]);
  });

  it('reads a turn that ended at the step limit, and shows how its last reply stopped', () => {
    const read = reading([
      start(0, 'fix it'),
      step(0, 0, asks('a')),
      step(0, 1, answers('a')),
      step(0, 2, textMessage('assistant', 'Still going.')),
      end({
        turn: 0,
        outcome: 'reply',
        stopReason: 'limit',
        text: 'Still going.',
        kept: 3,
        elapsedMs: 5,
      }),
    ]);

    expect(read.messages).toHaveLength(4);
    expect(read.display.at(-1)).toEqual({
      kind: 'reply',
      turn: 0,
      text: 'Still going.',
      stopReason: 'limit',
      elapsedMs: 5,
    });
  });

  it('refuses a turn that does not join the results the conversation ends with', () => {
    const read = damaged([
      start(0, 'fix it'),
      step(0, 0, asks('a')),
      step(0, 1, answers('a')),
      reply(0, 2, 'cancelled'),
      start(1, 'go on'),
      step(1, 0, textMessage('assistant', 'Going on.')),
      reply(1, 1),
    ]);

    expect(read.damage).toBe('a turn does not join the results before it');
  });

  it('refuses a step of results that does not answer the requests before it', () => {
    const read = damaged([start(0, 'fix it'), step(0, 0, asks('a')), step(0, 1, answers('b'))]);

    expect(read.damage).toBe(
      'a step of results does not answer the requests before it, in their order',
    );
  });
});

describe("a step of results with iCode's notes", () => {
  const result = { kind: 'tool-result', result: { requestKey: 'k', content: 'x', failed: false } };
  const note = { kind: 'text', text: 'Rules of web.', note: true };
  const step = (role: string, parts: unknown[]) =>
    readStep({ turn: 0, index: 1, message: { role, parts } });

  it('keeps what the person answered with a result, and reads one that holds no answer', () => {
    const said = (more: object) => ({ ...result, result: { ...result.result, ...more } });
    for (const one of [result, said({ said: 'no' }), said({ said: 'yes', agreed: true })]) {
      expect(step('user', [one])).toMatchObject({ message: { parts: [one] } });
    }
    for (const wrong of [{ said: 7 }, { agreed: true }, { said: 'yes', agreed: 'yes' }]) {
      expect(step('user', [said(wrong)])).toBe(
        'what the person said about a tool request is no text',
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

describe('a turn in which a drawing was corrected', () => {
  const block = (value: string) => `\`\`\`mermaid\n${value}\n\`\`\``;
  const said = (value: string, index: number, redrawn?: readonly Redrawn[]): Line => [
    'step',
    stepBody({
      turn: 0,
      index,
      message: { role: 'assistant', parts: [text(value)] },
      ...(redrawn === undefined ? {} : { redrawn }),
    }),
  ];
  const asks = (index: number): Line => [
    'step',
    stepBody({
      turn: 0,
      index,
      message: { role: 'user', parts: [{ kind: 'text', text: 'Again.', note: true }] },
    }),
  ];
  const ended = (count: number): Line =>
    end({ turn: 0, outcome: 'reply', stopReason: 'end', text: '', kept: count });
  const shown = (lines: readonly Line[]) =>
    reading([start(0), ...lines]).display.flatMap((entry) =>
      entry.kind === 'reply' ? [entry.text] : [],
    );

  it('shows the last correction where the drawing stood, and words beside it after', () => {
    expect(
      shown([
        said(`One\n${block('a')}\n${block('b')}\nEnd`, 0),
        asks(1),
        said(`${block('b 2')}\nSimpler.`, 2, [{ from: 1, to: 0 }]),
        asks(3),
        said(block('b 3'), 4, [{ from: 2, to: 0 }]),
        ended(5),
      ]),
    ).toEqual([`One\n${block('a')}\n${block('b 3')}\nEnd`, 'Simpler.']);
  });

  it('shows a correction as deep in a list as the drawing stood, and closed', () => {
    expect(
      shown([
        said('1. One\n   ```mermaid\n   a\n   ```\n2. Two', 0),
        asks(1),
        said('```mermaid\nb\n c', 2, [{ from: 0, to: 0 }]),
        ended(3),
      ]),
    ).toEqual(['1. One\n   ```mermaid\n   b\n    c\n   ```\n2. Two']);
  });

  it('shows a correction where it was written when what it names is not there', () => {
    expect(
      shown([said(block('a'), 0), asks(1), said(block('b'), 2, [{ from: 5, to: 0 }]), ended(3)]),
    ).toEqual([block('a'), block('b')]);
  });

  it('keeps what was said when the turn broke off before the correction', () => {
    const read = reading([start(0), said(block('a'), 0), asks(1)]);

    expect(read.messages.map(({ role }) => role)).toEqual(['user', 'assistant', 'user']);
  });

  it('says which drawings only on a reply, by their places', () => {
    const step = (role: string, redrawn: unknown) =>
      readStep({
        turn: 0,
        index: 0,
        message: {
          role,
          parts: [{ kind: 'text', text: 'x', ...(role === 'user' && { note: true }) }],
        },
        redrawn,
      });

    expect(step('assistant', [{ from: 0, to: 0 }])).toMatchObject({
      redrawn: [{ from: 0, to: 0 }],
    });
    for (const [role, wrong] of [
      ['user', [{ from: 0, to: 0 }]],
      ['assistant', []],
      ['assistant', [{ from: -1, to: 0 }]],
      ['assistant', 'all'],
    ] as const) {
      expect(step(role, wrong)).toBe('a step does not say which drawings it corrects');
    }
  });
});
