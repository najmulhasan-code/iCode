import { isProposedCommand } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { ALREADY_BACK } from '../changes/snapshotStore.js';
import {
  CHANGED_SINCE,
  type KeptReply,
  type TakeBack,
  type UndoneFile,
} from '../changes/turnChanges.js';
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
  const tool = undoTool(changes, {
    first: '/work',
    ofCommands,
    guarded: ({ path }) => path.startsWith('.vscode/'),
  });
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

  it('names every reply in the list, however many files one has, and finds the one of a file', async () => {
    const many = Array.from({ length: 250 }, (_, at): [string, string] => [
      '/work',
      `gen/${String(at)}.txt`,
    ]);
    const { prepare } = setup([reply(2, ...many), reply(1, ['/work', 'a.ts'])]);

    const { content } = (await prepare({})) as { content: string };
    expect(content.split('\n').slice(-4)).toEqual([
      '- gen/99.txt',
      'and 150 more',
      'Reply 1 to "Message 1":',
      '- a.ts',
    ]);
    expect(await prepare({ files: ['gen/249.txt'] })).toMatchObject({
      content: 'Reply 2 to "Message 2":\n- gen/249.txt',
    });
  });

  it('says of a reply when copies were missing, and that nothing can be put back of it', async () => {
    const { prepare, asked } = setup([
      { ...reply(2), gap: 'command' },
      { ...reply(1), gap: 'all' },
    ]);

    const { content } = (await prepare({})) as { content: string };
    expect(content).toMatch(
      /^Reply 2 to "Message 2":\nIt ran a command while iCode could not keep/,
    );
    expect(content).toMatch(/\nReply 1 to "Message 1":\nIt changed files, but iCode could not/);
    expect(await prepare({ replies: [2] })).toMatchObject({
      content: expect.stringContaining('could not keep copies') as string,
      failed: true,
    });
    expect(asked).toEqual([]);
  });

  it('is ordinary work only when no file can make code run, and names such files first', async () => {
    const { prepare } = setup([
      reply(1, ['/work', 'a.ts'], ['/work', '.vscode/tasks.json']),
      reply(2, ['/work', 'b.ts']),
    ]);

    expect(await prepare({ replies: [2] })).toMatchObject({
      ask: { command: 'Put back to before reply 2:\nb.ts', ordinary: true },
    });
    const got = await prepare({ replies: [1] });
    expect(got).toMatchObject({
      ask: { command: 'Put back to before reply 1:\n.vscode/tasks.json\na.ts' },
    });
    expect('ask' in got && got.ask).not.toHaveProperty('ordinary');
  });

  it('has the person asked when their work may be lost, whatever they wrote before', async () => {
    const { prepare } = setup([reply(1, ['/work', 'a.ts'])]);

    expect(await prepare({ replies: [1], question: 'Lose it?' })).toMatchObject({
      ask: { askFirst: true },
    });
  });

  it('leaves a file whose name cannot be shown, and puts the others back', async () => {
    const files = ['a.ts', 'od\\d.ts', 'odd\n.ts', 'C:x'].map((path): [string, string] => [
      '/work',
      path,
    ]);
    const { prepare, asked } = setup(
      [reply(1, ...files)],
      [{ folder: '/work', path: 'a.ts', state: 'restored' }],
    );
    const got = await prepare({ replies: [1] });

    if (!('ask' in got)) {
      throw new Error('it is asked about');
    }
    expect(isProposedCommand(got.ask)).toBe(true);
    const told = await got.apply();
    expect(told.content.split('\n')).toEqual([
      'a.ts: restored',
      'od\\d.ts: left as it is, its name cannot be shown to the person',
      '"odd\\n.ts": left as it is, its name cannot be shown to the person',
      'C:x: left as it is, its name cannot be shown to the person',
    ]);
    expect(files.map(([folder, path]) => asked[0]?.wanted?.({ folder, path }))).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  it('says of a file that is back where the oldest reply found it that it is back', async () => {
    const file = { folder: '/work', path: 'a.ts' };
    // Something took the oldest one back before.
    const { prepare } = setup(
      [reply(3, ['/work', 'a.ts']), reply(1, ['/work', 'a.ts'])],
      [
        { ...file, state: 'restored' },
        { ...file, state: 'left', why: ALREADY_BACK },
      ],
    );
    const got = await prepare({ replies: [1, 3] });

    expect('ask' in got ? await got.apply() : undefined).toEqual({
      content: 'a.ts: restored',
      summary: '1 file put back',
      changed: { files: [{ path: 'a.ts', how: 'undone' }] },
    });
  });

  it('notes a file as undone, one that an undo is taken back of as redone, and none that was left', async () => {
    const work = (path: string) => ({ folder: '/work', path });
    const { prepare } = setup(
      [
        { ...reply(3, ['/work', 'a.ts']), tookBack: [1] },
        reply(2, ['/lib', 'b.ts'], ['/work', 'c.ts']),
        reply(1, ['/work', 'a.ts']),
      ],
      [
        { ...work('a.ts'), state: 'restored' },
        { folder: '/lib', path: 'b.ts', state: 'removed' },
        { ...work('c.ts'), state: 'left', why: CHANGED_SINCE },
      ],
    );
    const got = await prepare({ replies: [2, 3] });

    expect('ask' in got ? await got.apply() : undefined).toMatchObject({
      changed: {
        files: [
          { path: 'a.ts', how: 'redone' },
          { path: '/lib/b.ts', how: 'undone' },
        ],
      },
    });
  });

  it('advises to ask the person only when that can help: not after they were asked', async () => {
    const left = (why: string): UndoneFile[] => [
      { folder: '/work', path: 'a.ts', state: 'left', why },
    ];
    const says = async (why: string, question?: string): Promise<string> => {
      const { prepare } = setup([reply(1, ['/work', 'a.ts'])], left(why));
      const got = await prepare({ replies: [1], ...(question === undefined ? {} : { question }) });
      return 'ask' in got ? (await got.apply()).content : '';
    };

    for (const why of [CHANGED_SINCE, 'it is no longer there']) {
      expect(await says(why)).toContain('call this tool again for those files with a question');
      expect(await says(why, 'Lose it?')).toBe(`a.ts: left as it is, ${why}`);
    }
    const never = `${CHANGED_SINCE}, and what it held before is no longer kept`;
    expect(await says(never)).toBe(`a.ts: left as it is, ${never}`);
  });

  it('says of a file that went back only part of the way that it did', async () => {
    const file = { folder: '/work', path: 'a.ts' };
    const { prepare } = setup(
      [reply(2, ['/work', 'a.ts']), reply(1, ['/work', 'a.ts'])],
      [
        { ...file, state: 'restored' },
        { ...file, state: 'left', why: 'it was changed since' },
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
