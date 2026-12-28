import { describe, expect, it } from 'vitest';
import type { ReplyPart } from '../../src/panelProtocol';
import { type ThinkingBlock, backgroundFacts, blocksOf } from './replyBlocks';

const tool = (call: number, name: string, more: object = {}): ReplyPart => ({
  kind: 'tool',
  call,
  name,
  ...more,
});
const text = (words: string): ReplyPart => ({ kind: 'text', text: words });

/** The blocks in short: words, the time thought, or the requests of a box. */
const inShort = (parts: readonly ReplyPart[], thinking: readonly ThinkingBlock[] = []) =>
  blocksOf(parts, thinking).map((block) =>
    block.kind === 'text'
      ? block.text
      : block.kind === 'thought'
        ? block.thoughts.map((one) => one.elapsedMs)
        : `box ${block.steps.map((step) => step.call).join(' ')}`,
  );

describe('the blocks of a reply', () => {
  it('give each action a box, and looks one straight after another one box together', () => {
    expect(
      inShort([
        text('I will look.'),
        tool(0, 'list_files'),
        tool(1, 'read_file'),
        tool(2, 'search_text'),
        tool(3, 'edit_file'),
        tool(4, 'edit_file'),
        tool(5, 'read_file'),
        tool(6, 'run_command'),
        text('Done.'),
        tool(7, 'read_file'),
      ]),
    ).toEqual(['I will look.', 'box 0 1 2', 'box 3', 'box 4', 'box 5', 'box 6', 'Done.', 'box 7']);
  });

  it('keep every box and its name while the reply grows', () => {
    const parts = [
      tool(0, 'read_file'),
      tool(1, 'read_file'),
      text(' \n'),
      tool(2, 'run_command'),
      text('Now I '),
      text('know.'),
    ];
    const keys = parts.map((_, count) =>
      blocksOf(parts.slice(0, count + 1)).map((block) => block.key),
    );
    for (let at = 1; at < keys.length; at += 1) {
      expect(keys[at]?.slice(0, keys[at - 1]?.length)).toEqual(keys[at - 1]);
    }
    expect(keys.at(-1)).toEqual(['call 0', 'call 2', 'text after call 2']);
  });

  it('put thinking where it first was, with the time of all of it until the next text', () => {
    const parts = [tool(0, 'read_file'), tool(1, 'read_file'), text('So.'), tool(2, 'edit_file')];
    expect(
      inShort(parts, [
        { summary: 'a', elapsedMs: 1, afterCall: 0 },
        { summary: 'b', elapsedMs: 2, afterCall: 1 },
        { summary: 'c', elapsedMs: 3, afterCall: 2 },
        { summary: 'd', elapsedMs: 4, afterCall: 3 },
        // Still going: told under the last block.
        { summary: 'e', afterCall: 3 },
      ]),
    ).toEqual([[1, 2, 3], 'box 0 1', 'So.', 'box 2', [4]]);
    // Without a place, thinking is at the start.
    expect(inShort([text('Hi.')], [{ summary: 'a', elapsedMs: 1 }])).toEqual([[1], 'Hi.']);
  });
});

describe('what a chat knows of its commands in the background', () => {
  const start = (call: number, command: string, name: string): ReplyPart =>
    tool(call, 'run_command', {
      target: command,
      state: 'succeeded',
      summary: `runs in the background as ${name}`,
    });

  it('is told at the command, also when a later reply found it out', () => {
    const facts = backgroundFacts([
      undefined,
      [start(0, 'npm run dev', 'command 1')],
      [
        tool(0, 'command_output', {
          target: 'command 1',
          state: 'succeeded',
          summary: 'still runs',
        }),
        tool(1, 'stop_command', {
          target: 'command 1',
          state: 'succeeded',
          summary: 'was stopped',
        }),
      ],
      // The engine started again and counts from one: another command.
      [start(0, 'npm start', 'command 1')],
      [tool(0, 'command_output', { target: 'command 1' })],
    ]).map((one): unknown => JSON.parse(one));
    expect(facts).toEqual([
      {},
      { 0: { ended: 'stopped' } },
      { 0: { command: 'npm run dev' }, 1: { command: 'npm run dev' } },
      {},
      { 0: { command: 'npm start' } },
    ]);
  });
});
