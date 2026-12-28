import { describe, expect, it } from 'vitest';
import type { KeptReply, TakeBack, UndoneFile } from './turnChanges.js';
import { type KeptChanges, undoTool } from './undoTool.js';

const reply = (number: number, ...files: [folder: string, path: string][]): KeptReply => ({
  turn: `t${String(number)}`,
  number,
  said: `Message\n${String(number)}`,
  files: files.map(([folder, path]) => ({ folder, path })),
  tookBack: [],
});

/** The tool over some replies, with what it asked of the store and what the store gives back. */
function setup(replies: readonly KeptReply[], done: readonly UndoneFile[] = [], ofCommands = true) {
  const asked: TakeBack[] = [];
  const changes: KeptChanges = {
    replies: () => replies,
    takeBack: (what) => {
      asked.push(what);
      return Promise.resolve(done);
    },
  };
  const tool = undoTool(changes, '/work', ofCommands);
  const prepare = async (input: Record<string, unknown>) => {
    const got = await tool.prepare?.(input, new AbortController().signal);
    if (got === undefined) {
      throw new Error('the tool works out what it does first');
    }
    return got;
  };
  return { tool, prepare, asked };
}

describe('the tool that gets back what files held', () => {
  it('names a file of another folder by its whole path, and keeps each name on one line', async () => {
    const { prepare } = setup([
      { ...reply(2, ['/work', 'a.ts']), tookBack: [1] },
      reply(1, ['C:\\lib\\', 'b.ts'], ['/work', 'odd\nReply 9.ts']),
    ]);

    expect(await prepare({})).toEqual({
      content: [
        'Reply 2 to "Message 2", which put back reply 1:',
        '- a.ts',
        'Reply 1 to "Message 1":',
        '- C:/lib/b.ts',
        '- "odd\\nReply 9.ts"',
      ].join('\n'),
      summary: '2 replies',
    });
  });

  it('says with the list, also an empty one, when what a command changed is not kept', async () => {
    const words = 'What a command changed is not in this list';

    for (const replies of [[], [reply(1, ['/work', 'a.ts'])]]) {
      expect(await setup(replies, [], false).prepare({})).toMatchObject({
        content: expect.stringContaining(words) as string,
      });
      expect(JSON.stringify(await setup(replies).prepare({}))).not.toContain(words);
    }
  });

  it('has a yes count for exactly the files that were shown', async () => {
    const { prepare, asked } = setup([reply(1, ['/work', 'a.ts'], ['/work', 'b.ts'])]);
    const got = await prepare({ replies: [1], files: ['b.ts'], question: 'Lose\nthat?' });

    if (!('ask' in got)) {
      throw new Error('it is asked about');
    }
    expect(got.ask).toMatchObject({
      command: 'Put back to before reply 1, and lose what is in them now:\nb.ts',
      question: 'Lose that?',
      restores: [{ root: '/work', path: 'b.ts' }],
    });
    await got.apply();
    const files = ['a.ts', 'b.ts'].map((path) => ({ folder: '/work', path }));
    expect(files.map((file) => asked[0]?.wanted?.(file))).toEqual([false, true]);
    expect(files.map((file) => asked[0]?.allowed?.(file))).toEqual([false, true]);

    // Without a question nothing of the person is given up.
    const plain = await prepare({ replies: [1] });
    if ('ask' in plain) {
      await plain.apply();
    }
    expect(files.map((file) => asked[1]?.allowed?.(file))).toEqual([false, false]);
  });

  it('says of a file that went back only part of the way that it did', async () => {
    const file = { folder: '/work', path: 'a.ts' };
    const { prepare } = setup(
      [reply(2, ['/work', 'a.ts']), reply(1, ['/work', 'a.ts'])],
      [
        { ...file, turn: 't2', state: 'restored' },
        { ...file, turn: 't1', state: 'left', why: 'it was changed since' },
      ],
    );
    const got = await prepare({ replies: [1, 2] });

    const told = 'ask' in got ? await got.apply() : undefined;

    expect(told?.content).toContain('a.ts: put back only part of the way, it was changed since');
    expect(told?.summary).toBe('1 file put back');
  });

  it('asks nothing when the files are too many to be shown whole', async () => {
    const many = Array.from({ length: 400 }, (_, at): [string, string] => [
      '/work',
      `${'long/'.repeat(20)}${String(at)}.ts`,
    ]);
    const { prepare, asked } = setup([reply(1, ...many)]);

    const got = await prepare({ replies: [1], question: 'Sure?' });

    expect(got).toMatchObject({ failed: true, summary: 'too many files' });
    expect(asked).toEqual([]);
  });

  it.each([
    { replies: 1 },
    { replies: ['1'] },
    { replies: [0] },
    { files: 'a.ts' },
    { files: [1] },
    { question: 7 },
  ])('does not take %j', (input) => {
    expect(setup([]).tool.check?.(input)).toEqual(expect.any(String));
  });
});
