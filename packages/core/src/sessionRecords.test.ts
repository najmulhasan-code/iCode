import { type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createAnthropicModel } from './anthropic.js';
import { Conversation } from './conversation.js';
import { type JournalKind, type JournalRecord, encodeLine, readJournal } from './journal.js';
import {
  type ChatMessage,
  type MessagePart,
  type Model,
  ModelError,
  textMessage,
} from './model.js';
import {
  type RequestDescription,
  type SessionReading,
  type TurnEnd,
  type TurnStart,
  canContinue,
  messagesForRequest,
  readSession,
  readTurnEnd,
  readTurnStart,
  turnEndBody,
  turnStartBody,
} from './sessionRecords.js';

type Line = [JournalKind, Record<string, unknown>];

const HEADER: Line = ['header', { format: 1, file: 'file-1' }];
const REQUEST: RequestDescription = {
  adapter: 'anthropic',
  builder: 1,
  endpoint: 'https://api.example',
  model: 'model-a',
  settings: { thinking: 'adaptive' },
};

/**
 * The lines as a journal holds them: written to bytes, each chained to the
 * one before, and read back. So every test reads what a file would give.
 */
function written(lines: readonly Line[]): readonly JournalRecord[] {
  let sum = '';
  const chunks: Uint8Array[] = [];
  lines.forEach(([t, body], seq) => {
    const line = encodeLine({ seq, t, body }, sum);
    sum = line.sum;
    chunks.push(line.bytes);
  });
  const read = readJournal(Buffer.concat(chunks));
  expect(read.end, read.reason).toBe('clean');
  expect(read.records).toHaveLength(lines.length);
  return read.records;
}

function reading(lines: readonly Line[]): SessionReading {
  const read = readSession(written([HEADER, ...lines]));
  if (typeof read === 'string') {
    throw new Error(read);
  }
  return read;
}

function refusal(lines: readonly Line[]): string {
  const read = readSession(written([HEADER, ...lines]));
  expect(read).toBeTypeOf('string');
  return read as string;
}

const start = (turn: number, user = `question ${String(turn)}`): Line => [
  'turn-start',
  turnStartBody({ turn, user, request: REQUEST }),
];
const end = (ended: TurnEnd): Line => ['turn-end', turnEndBody(ended)];
const text = (value: string): MessagePart => ({ kind: 'text', text: value });

/** A turn that was answered and kept, as plain text. */
const kept = (turn: number, answer = `answer ${String(turn)}`): Line[] => [
  start(turn),
  end({
    turn,
    outcome: 'reply',
    stopReason: 'end',
    text: answer,
    kept: true,
    parts: [text(answer)],
  }),
];

describe('the body of a line that starts a turn', () => {
  it('comes back as it was written', () => {
    const started: TurnStart = { turn: 3, user: ' as typed\n', request: REQUEST };

    expect(readTurnStart(turnStartBody(started))).toEqual(started);
  });

  it('says only what is known about the request', () => {
    const body = turnStartBody({
      turn: 0,
      user: 'hi',
      request: { adapter: 'scripted', builder: 1 },
    });

    expect(body).toEqual({ turn: 0, user: 'hi', request: { adapter: 'scripted', builder: 1 } });
    expect(Object.keys(body.request as object)).toEqual(['adapter', 'builder']);
    expect(readTurnStart(body)).toEqual({
      turn: 0,
      user: 'hi',
      request: { adapter: 'scripted', builder: 1 },
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['no number', { user: 'hi', request: REQUEST }],
    ['a number that is not a count', { turn: -1, user: 'hi', request: REQUEST }],
    ['a number as text', { turn: '0', user: 'hi', request: REQUEST }],
    ['no text', { turn: 0, request: REQUEST }],
    ['a text that is not text', { turn: 0, user: ['hi'], request: REQUEST }],
    ['no request', { turn: 0, user: 'hi' }],
    ['a request that is a list', { turn: 0, user: 'hi', request: [] }],
    ['a request without an adapter', { turn: 0, user: 'hi', request: { builder: 1 } }],
    ['a request without a version of building', { turn: 0, user: 'hi', request: { adapter: 'a' } }],
    [
      'a version of building that is not a count',
      { turn: 0, user: 'hi', request: { adapter: 'a', builder: 1.5 } },
    ],
    ['an address that is not text', { turn: 0, user: 'hi', request: { ...REQUEST, endpoint: 1 } }],
    ['a model that is not text', { turn: 0, user: 'hi', request: { ...REQUEST, model: 1 } }],
    ['settings that are a list', { turn: 0, user: 'hi', request: { ...REQUEST, settings: [] } }],
    ['settings that are text', { turn: 0, user: 'hi', request: { ...REQUEST, settings: 'x' } }],
  ])('is refused with %s', (_name, body) => {
    expect(readTurnStart(body)).toBeTypeOf('string');
  });
});

const BLOCK = { adapter: 'anthropic', endpoint: 'https://api.example', model: 'model-a' };
const FULL_REPLY: TurnEnd = {
  turn: 0,
  outcome: 'reply',
  stopReason: 'end',
  text: 'Hello.',
  kept: true,
  parts: [
    { kind: 'provider', source: { ...BLOCK, block: { type: 'thinking', signature: 'sig' } } },
    { kind: 'text', text: 'Hello.', source: { ...BLOCK, block: { type: 'text', text: 'Hello.' } } },
  ],
  usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 6, cacheWriteTokens: 0 },
  context: { usedTokens: 14, limitTokens: 1000 },
  model: 'model-a',
  rerouted: true,
  elapsedMs: 1200,
  thinking: [{ summary: 'Thought about it.', elapsedMs: 800 }],
};

describe('the body of a line that ends a turn', () => {
  it.each<[string, TurnEnd]>([
    ['a reply with everything known', FULL_REPLY],
    [
      'a reply with nothing but what must be there',
      { turn: 2, outcome: 'reply', stopReason: 'refusal', text: '', kept: false },
    ],
    [
      'a reply that was stopped and kept as its text',
      {
        turn: 1,
        outcome: 'reply',
        stopReason: 'cancelled',
        text: 'Half a',
        kept: true,
        parts: [text('Half a')],
        elapsedMs: 0,
      },
    ],
    [
      'a failure after some text and thinking',
      {
        turn: 1,
        outcome: 'failed',
        kind: 'network',
        message: 'The connection was lost.',
        text: 'Half a',
        elapsedMs: 3000,
        thinking: [{ summary: '', elapsedMs: 0 }],
      },
    ],
    [
      'a failure before any text',
      { turn: 0, outcome: 'failed', kind: 'auth', message: 'The key was refused.', text: '' },
    ],
    ['a turn the core stopped under', { turn: 0, outcome: 'interrupted', why: 'stopped' }],
    ['a turn copied while open', { turn: 0, outcome: 'interrupted', why: 'copied' }],
  ])('comes back as it was written: %s', (_name, ended) => {
    const body = turnEndBody(ended);

    expect(readTurnEnd(body)).toEqual(ended);
    // Through the bytes of a line as well. A note may hold any body, so the
    // turn needs no turns before it here.
    const [, line] = written([HEADER, ['note', body]]);
    expect(readTurnEnd(line?.body ?? {})).toEqual(ended);
  });

  it('tells a count that is not known from a count of zero', () => {
    const unknown = readTurnEnd(
      turnEndBody({ turn: 0, outcome: 'reply', stopReason: 'end', text: 'a', kept: false }),
    );
    const zero = readTurnEnd(
      turnEndBody({
        turn: 0,
        outcome: 'reply',
        stopReason: 'end',
        text: 'a',
        kept: false,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
        context: { usedTokens: 0 },
        elapsedMs: 0,
        thinking: [],
      }),
    );

    for (const member of ['usage', 'context', 'elapsedMs', 'thinking', 'model', 'rerouted']) {
      expect(unknown).not.toHaveProperty(member);
    }
    expect(zero).toMatchObject({
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
      context: { usedTokens: 0 },
      elapsedMs: 0,
      thinking: [],
    });
    expect((zero as { usage: object }).usage).not.toHaveProperty('cacheWriteTokens');
    expect((zero as { context: object }).context).not.toHaveProperty('limitTokens');
  });

  it('writes nothing for what is not known', () => {
    const body = turnEndBody({
      turn: 0,
      outcome: 'reply',
      stopReason: 'end',
      text: 'a',
      kept: false,
    });

    expect(Object.keys(body)).toEqual(['turn', 'outcome', 'stopReason', 'text', 'kept']);
  });

  const reply = { turn: 0, outcome: 'reply', stopReason: 'end', text: 'a', kept: false };
  const keptReply = { ...reply, kept: true, parts: [{ kind: 'text', text: 'a' }] };
  const source = { adapter: 'a', endpoint: 'e', block: {} };
  it.each<[string, Record<string, unknown>]>([
    ['no number', { outcome: 'interrupted', why: 'stopped' }],
    ['an outcome this format does not know', { ...reply, outcome: 'paused' }],
    ['no outcome', { turn: 0, text: 'a' }],
    ['an interruption that does not say why', { turn: 0, outcome: 'interrupted' }],
    ['an interruption for an unknown reason', { turn: 0, outcome: 'interrupted', why: 'x' }],
    ['a reply without its text', { turn: 0, outcome: 'reply', stopReason: 'end', kept: false }],
    ['a reply that does not say how it stopped', { ...reply, stopReason: undefined }],
    ['a reply that stopped in an unknown way', { ...reply, stopReason: 'tired' }],
    ['a reply that does not say whether it was kept', { ...reply, kept: undefined }],
    ['a kept reply without parts', { ...reply, kept: true }],
    ['a reply that is not kept and holds parts', { ...keptReply, kept: false }],
    ['parts that are not a list', { ...keptReply, parts: { kind: 'text', text: 'a' } }],
    ['an empty list of parts', { ...keptReply, parts: [] }],
    [
      'a kept reply whose parts hold no text',
      { ...keptReply, parts: [{ kind: 'text', text: ' \n' }] },
    ],
    [
      'a kept reply of provider blocks only',
      { ...keptReply, parts: [{ kind: 'provider', source }] },
    ],
    ['a part that is not an object', { ...keptReply, parts: ['a'] }],
    ['a part that is nothing', { ...keptReply, parts: [null] }],
    [
      'a provider part without a source beside text',
      { ...keptReply, parts: [{ kind: 'text', text: 'a' }, { kind: 'provider' }] },
    ],
    ['a text part whose text is a number', { ...keptReply, parts: [{ kind: 'text', text: 5 }] }],
    [
      'a text part without text beside text',
      { ...keptReply, parts: [{ kind: 'text', text: 'a' }, { kind: 'text' }] },
    ],
    [
      'a source that is nothing',
      { ...keptReply, parts: [{ kind: 'text', text: 'a', source: null }] },
    ],
    ['a request that is nothing in a stretch of thinking', { ...reply, thinking: [null] }],
    ['a part of no known kind', { ...keptReply, parts: [{ kind: 'image', text: 'a' }] }],
    ['a text part without text', { ...keptReply, parts: [{ kind: 'text' }] }],
    ['a provider part without a source', { ...keptReply, parts: [{ kind: 'provider' }] }],
    [
      'a source without an adapter',
      { ...keptReply, parts: [{ kind: 'text', text: 'a', source: { endpoint: 'e', block: {} } }] },
    ],
    [
      'a source without an address',
      { ...keptReply, parts: [{ kind: 'text', text: 'a', source: { adapter: 'a', block: {} } }] },
    ],
    [
      'a source without a block',
      {
        ...keptReply,
        parts: [{ kind: 'text', text: 'a', source: { adapter: 'a', endpoint: 'e' } }],
      },
    ],
    [
      'a source whose model is not text',
      { ...keptReply, parts: [{ kind: 'text', text: 'a', source: { ...source, model: 1 } }] },
    ],
    ['a source that is text', { ...keptReply, parts: [{ kind: 'text', text: 'a', source: 'x' }] }],
    ['a model that is not text', { ...reply, model: 1 }],
    ['a rerouting that is not true', { ...reply, rerouted: false }],
    ['counts that are not an object', { ...reply, usage: 5 }],
    ['counts without the output', { ...reply, usage: { inputTokens: 1 } }],
    ['a count below zero', { ...reply, usage: { inputTokens: -1, outputTokens: 1 } }],
    [
      'a cache read count that is not a count',
      { ...reply, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 'x' } },
    ],
    [
      'a cache write count that is not a count',
      { ...reply, usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0.5 } },
    ],
    ['a context size that is not an object', { ...reply, context: 5 }],
    ['a context size without what is used', { ...reply, context: { limitTokens: 5 } }],
    [
      'a context limit that is not a count',
      { ...reply, context: { usedTokens: 1, limitTokens: 'x' } },
    ],
    ['a time that is not a count', { ...reply, elapsedMs: -5 }],
    ['thinking that is not a list', { ...reply, thinking: {} }],
    ['a stretch of thinking without a summary', { ...reply, thinking: [{ elapsedMs: 1 }] }],
    ['a stretch of thinking without a time', { ...reply, thinking: [{ summary: 'a' }] }],
    ['a stretch of thinking that is text', { ...reply, thinking: ['a'] }],
    [
      'a failure that does not say what failed',
      { turn: 0, outcome: 'failed', message: 'm', text: '' },
    ],
    ['a failure without its words', { turn: 0, outcome: 'failed', kind: 'network', text: '' }],
    [
      'a failure without the text before it',
      { turn: 0, outcome: 'failed', kind: 'k', message: 'm' },
    ],
    [
      'a failure with a time that is not a count',
      { turn: 0, outcome: 'failed', kind: 'k', message: 'm', text: '', elapsedMs: 'x' },
    ],
  ])('is refused with %s', (_name, body) => {
    expect(readTurnEnd(body)).toBeTypeOf('string');
  });
});

describe('the conversation rebuilt from a journal', () => {
  it('is what a conversation holds after the same turns, for every way a turn can end', () => {
    const conversation = new Conversation();
    const lines: Line[] = [];
    const ways: ((turn: number) => { parts?: MessagePart[]; ended: TurnEnd })[] = [
      (turn) => ({
        parts: [text('finished')],
        ended: { turn, outcome: 'reply', stopReason: 'end', text: 'finished', kept: true },
      }),
      (turn) => ({
        parts: [text('cut at the limit')],
        ended: {
          turn,
          outcome: 'reply',
          stopReason: 'max_tokens',
          text: 'cut at the limit',
          kept: true,
        },
      }),
      (turn) => ({
        parts: [text('  ')],
        ended: { turn, outcome: 'reply', stopReason: 'refusal', text: '  ', kept: false },
      }),
      (turn) => ({
        parts: [text('stopped half')],
        ended: {
          turn,
          outcome: 'reply',
          stopReason: 'cancelled',
          text: 'stopped half',
          kept: true,
        },
      }),
      (turn) => ({
        ended: { turn, outcome: 'reply', stopReason: 'cancelled', text: '', kept: false },
      }),
      (turn) => ({
        ended: { turn, outcome: 'failed', kind: 'network', message: 'Lost.', text: 'partly' },
      }),
      (turn) => ({ ended: { turn, outcome: 'interrupted', why: 'stopped' } }),
      (turn) => ({ ended: { turn, outcome: 'interrupted', why: 'copied' } }),
      (turn) => ({
        parts: FULL_REPLY.parts as MessagePart[],
        ended: { ...FULL_REPLY, turn, parts: undefined } as unknown as TurnEnd,
      }),
    ];
    ways.forEach((way, turn) => {
      const user = `question ${String(turn)}`;
      const live = conversation.begin(user);
      const { parts, ended } = way(turn);
      const wasKept = live.end(parts);
      // The line is written from what the conversation did, as the core will write it.
      expect(ended.outcome === 'reply' && ended.kept).toBe(wasKept);
      const line = { ...ended, ...(wasKept ? { parts } : {}) } as TurnEnd;
      lines.push(start(turn, user), end(line));
    });

    const read = reading(lines);

    expect(read.messages).toEqual(conversation.messages);
    expect(read.keptTurns).toEqual([0, 1, 3, 8]);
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
        source: { adapter: 'anthropic', endpoint: 'https://other.example', block: null },
      },
      { kind: 'text', text: 'Two.' },
      { kind: 'provider', source: { ...BLOCK, model: 'model-b', block: ['a', { b: [1, 2] }] } },
    ];
    const read = reading([
      start(0),
      end({ turn: 0, outcome: 'reply', stopReason: 'end', text: 'One. Two.', kept: true, parts }),
    ]);

    expect(read.messages).toEqual([
      textMessage('user', 'question 0'),
      { role: 'assistant', parts },
    ]);
    const rebuilt = read.messages[1]?.parts ?? [];
    expect(rebuilt[2]?.source).not.toHaveProperty('model');
    expect(rebuilt[3]).not.toHaveProperty('source');
    expect(JSON.stringify(rebuilt.map((part) => part.source?.block))).toBe(
      JSON.stringify(parts.map((part) => part.source?.block)),
    );
  });

  it('holds the text of the person exactly', () => {
    const user = '  two  spaces\r\n\ttab \u{1F600}   "quoted" \\ \u0000';
    const read = reading([start(0, user), ...kept(0).slice(1)]);

    expect(read.messages[0]).toEqual(textMessage('user', user));
  });

  it('holds what the adapters remember, each key as last written', () => {
    const read = reading([
      ['note', { key: 'a', value: 'first' }],
      start(0),
      ['note', { key: 'b', value: 'while a turn is open' }],
      end({ turn: 0, outcome: 'failed', kind: 'network', message: 'Lost.', text: '' }),
      ['note', { key: 'a', value: 'second' }],
    ]);

    expect([...read.memory]).toEqual([
      ['a', 'second'],
      ['b', 'while a turn is open'],
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['no key', { value: 'v' }],
    ['no value', { key: 'k' }],
    ['a value that is not text', { key: 'k', value: 1 }],
    ['a key that is not text', { key: 1, value: 'v' }],
  ])('refuses a note with %s', (_name, body) => {
    expect(refusal([['note', body]])).toContain('note');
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
      kept: true,
      parts: [provider, sourced(`a${String(turn)} `), provider, sourced(`b${String(turn)}`)],
    }),
  ];
  const failed = (turn: number): Line[] => [
    start(turn),
    end({ turn, outcome: 'failed', kind: 'network', message: 'Lost.', text: '' }),
  ];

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

  it('counts turns by their number when turns between were not kept', () => {
    const read = reading([...rich(0), ...failed(1), ...rich(2), ['text-only', { through: 1 }]]);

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

  it('may be said while a turn is open, for the turns that have started', () => {
    const read = reading([...rich(0), start(1), ['text-only', { through: 1 }]]);

    expect(read.textOnlyThrough).toBe(1);
  });

  it('may be said again further on, and the last line counts', () => {
    const read = reading([
      ...rich(0),
      ['text-only', { through: 0 }],
      ...rich(1),
      ['text-only', { through: 0 }],
      ['text-only', { through: 1 }],
    ]);

    expect(messagesForRequest(read)[3]).toEqual(textMessage('assistant', 'a1 b1'));
  });

  it.each<[string, Line[]]>([
    ['a turn that has not started', [...rich(0), ['text-only', { through: 1 }]]],
    ['a turn when none has started', [['text-only', { through: 0 }]]],
    ['no turn', [...rich(0), ['text-only', {}]]],
    ['a turn that is not a count', [...rich(0), ['text-only', { through: -1 }]]],
    [
      'an earlier turn than before',
      [...rich(0), ...rich(1), ['text-only', { through: 1 }], ['text-only', { through: 0 }]],
    ],
  ])('are refused for %s', (_name, lines) => {
    expect(refusal(lines)).toContain('as text');
  });
});

describe('what a person is shown', () => {
  it('holds every turn, kept or not, in order', () => {
    const read = reading([
      start(0),
      end({ ...FULL_REPLY, turn: 0 }),
      start(1),
      end({
        turn: 1,
        outcome: 'failed',
        kind: 'network',
        message: 'The connection was lost.',
        text: 'Half a',
        elapsedMs: 3000,
        thinking: [{ summary: 'Began.', elapsedMs: 100 }],
      }),
      start(2),
      end({ turn: 2, outcome: 'failed', kind: 'auth', message: 'The key was refused.', text: '' }),
      start(3),
      end({
        turn: 3,
        outcome: 'reply',
        stopReason: 'cancelled',
        text: '',
        kept: false,
        elapsedMs: 40,
      }),
      start(4),
      end({ turn: 4, outcome: 'interrupted', why: 'stopped' }),
      start(5),
      end({ turn: 5, outcome: 'interrupted', why: 'copied' }),
    ]);

    expect(read.display).toEqual([
      { kind: 'user', turn: 0, text: 'question 0' },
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
      { kind: 'error', turn: 1, text: 'The connection was lost.', elapsedMs: 3000 },
      { kind: 'user', turn: 2, text: 'question 2' },
      { kind: 'error', turn: 2, text: 'The key was refused.' },
      { kind: 'user', turn: 3, text: 'question 3' },
      { kind: 'reply', turn: 3, text: '', stopReason: 'cancelled', elapsedMs: 40 },
      { kind: 'user', turn: 4, text: 'question 4' },
      { kind: 'notice', turn: 4, notice: 'interrupted' },
      { kind: 'user', turn: 5, text: 'question 5' },
      { kind: 'notice', turn: 5, notice: 'outcome-unknown' },
    ]);
    // Every turn is also there as it was recorded.
    expect(read.turns.map((turn) => [turn.start.turn, turn.end?.outcome])).toEqual([
      [0, 'reply'],
      [1, 'failed'],
      [2, 'failed'],
      [3, 'reply'],
      [4, 'interrupted'],
      [5, 'interrupted'],
    ]);
    expect(read.turns[0]?.end).toEqual({ ...FULL_REPLY, turn: 0 });
    // Only the first turn goes to the model.
    expect(read.keptTurns).toEqual([0]);
  });

  it('shows what was thought before a failure when nothing was written', () => {
    const read = reading([
      start(0),
      end({
        turn: 0,
        outcome: 'failed',
        kind: 'network',
        message: 'Lost.',
        text: '',
        thinking: [{ summary: 'Began.', elapsedMs: 5 }],
      }),
    ]);

    expect(read.display.slice(1)).toEqual([
      { kind: 'reply', turn: 0, text: '', thinking: [{ summary: 'Began.', elapsedMs: 5 }] },
      { kind: 'error', turn: 0, text: 'Lost.' },
    ]);
  });

  it('says only what is known of a reply', () => {
    const read = reading(kept(0));

    expect(Object.keys(read.display[1] ?? {})).toEqual(['kind', 'turn', 'text', 'stopReason']);
  });
});

describe('a turn that has no end in the file', () => {
  it('is shown as interrupted, is not sent to the model, and can be gone on from', () => {
    const read = reading([...kept(0), start(1, 'unanswered')]);

    expect(read.open).toEqual({ turn: 1, user: 'unanswered', request: REQUEST });
    expect(read.turns[1]).toEqual({ start: read.open });
    expect(read.messages).toHaveLength(2);
    expect(read.display.slice(2)).toEqual([
      { kind: 'user', turn: 1, text: 'unanswered' },
      { kind: 'notice', turn: 1, notice: 'interrupted' },
    ]);
    expect(read).not.toHaveProperty('end');
    expect(canContinue(read)).toBe(true);
  });

  it('keeps the notes written while it was open', () => {
    const read = reading([start(0), ['note', { key: 'k', value: 'v' }]]);

    expect(read.memory.get('k')).toBe('v');
  });
});

describe('how a file ends', () => {
  it('is not said when the last line is an ordinary one', () => {
    const read = reading(kept(0));

    expect(read).not.toHaveProperty('end');
    expect(read).not.toHaveProperty('open');
    expect(canContinue(read)).toBe(true);
  });

  it('sealed: the file is closed and the chat can be gone on with', () => {
    const read = reading([...kept(0), ['sealed', {}]]);

    expect(read.end).toEqual({ kind: 'sealed' });
    expect(canContinue(read)).toBe(true);
    expect(read.display).toHaveLength(2);
  });

  it('sealed with a turn open: the turn is shown as interrupted and the chat can be gone on with', () => {
    const read = reading([...kept(0), start(1), ['sealed', {}]]);

    expect(read.end).toEqual({ kind: 'sealed' });
    expect(read.open?.turn).toBe(1);
    expect(read.display.at(-1)).toEqual({ kind: 'notice', turn: 1, notice: 'interrupted' });
    expect(canContinue(read)).toBe(true);
  });

  it.each(['setting', 'write-failed', 'too-large'] as const)(
    'saving stopped (%s): the chat is not known to its end and cannot be gone on with',
    (why) => {
      const read = reading([...kept(0), ['stopped', { why }]]);

      expect(read.end).toEqual({ kind: 'stopped', why });
      expect(canContinue(read)).toBe(false);
      expect(read.messages).toHaveLength(2);
      expect(read.display).toHaveLength(2);
    },
  );

  it.each(['setting', 'write-failed', 'too-large'] as const)(
    'saving stopped (%s) with a turn open: its outcome is shown as not saved, with the reason, never as interrupted',
    (why) => {
      const read = reading([...kept(0), start(1), ['stopped', { why }]]);

      expect(read.display.at(-1)).toEqual({ kind: 'notice', turn: 1, notice: 'not-saved', why });
      expect(read.open?.turn).toBe(1);
      expect(canContinue(read)).toBe(false);
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ['no reason', {}],
    ['a reason this format does not know', { why: 'bored' }],
    ['a reason that is not text', { why: 1 }],
  ])('refuses a line that says saving stopped with %s', (_name, body) => {
    expect(refusal([['stopped', body]])).toContain('saving stopped');
  });
});

describe('a journal that does not hold a session', () => {
  it.each<[string, Record<string, unknown>]>([
    ['no name for its file', { format: 1 }],
    ['an empty name for its file', { format: 1, file: '' }],
    ['a name that is not text', { format: 1, file: 7 }],
  ])('is refused for a header with %s', (_name, header) => {
    expect(readSession(written([['header', header]]))).toContain('header');
  });

  it('is refused when it has no line', () => {
    expect(readSession([])).toContain('header');
  });

  it.each<[string, Line[]]>([
    ['a turn that starts badly', [['turn-start', { turn: 0 }]]],
    ['a turn that ends badly', [start(0), ['turn-end', { turn: 0, outcome: 'reply' }]]],
  ])('is refused for %s, though every line is well written and chained', (_name, lines) => {
    expect(refusal(lines)).toBeTypeOf('string');
  });

  it('is refused when a turn ends that is not the open one, whoever gives the lines', () => {
    const header = { seq: 0, t: 'header' as const, body: { format: 1, file: 'f' } };
    const ended = turnEndBody({ turn: 0, outcome: 'interrupted', why: 'stopped' });

    expect(readSession([header, { seq: 1, t: 'turn-end', body: ended }])).toContain('not the open');
    expect(
      readSession([
        header,
        { seq: 1, t: 'turn-start', body: turnStartBody({ turn: 0, user: 'a', request: REQUEST }) },
        { seq: 2, t: 'turn-end', body: { ...ended, turn: 1 } },
      ]),
    ).toContain('not the open');
  });

  it('reads a cut as nothing of the session', () => {
    const read = reading([...kept(0), ['cut', { bytes: 12 }], ...kept(1)]);

    expect(read.keptTurns).toEqual([0, 1]);
    expect(read.display).toHaveLength(4);
  });

  it('names the file', () => {
    expect(reading([]).file).toBe('file-1');
  });
});

// The strongest check of a rebuild: the provider is sent the same request.

const servers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of servers.splice(0)) {
    await close();
  }
});

/** The events of one streamed reply: a signed block of thinking, then text. */
function streamed(answer: string, signature: string): Record<string, unknown>[] {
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
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    },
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
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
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
  return { url: `http://127.0.0.1:${String(port)}`, bodies };
}

/** Sends the messages and gives the parts of the reply, or the failure. */
async function ask(
  model: Model,
  messages: readonly ChatMessage[],
  memory: Map<string, string>,
): Promise<readonly MessagePart[] | ModelError> {
  try {
    for await (const event of model.stream({
      messages,
      memory,
      signal: new AbortController().signal,
    })) {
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
  it('is the request the live conversation would send, signed thinking included', async () => {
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
        lines.push(
          end({ turn, outcome: 'failed', kind: outcome.kind, message: 'Failed.', text: '' }),
        );
      } else {
        expect(running.end(outcome)).toBe(true);
        lines.push(
          end({
            turn,
            outcome: 'reply',
            stopReason: 'end',
            text: 'shown',
            kept: true,
            parts: outcome,
          }),
        );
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
});
