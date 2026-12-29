import { describe, expect, it, vi } from 'vitest';
import {
  type CommandQuestion,
  TurnCommandDecisions,
  allowedCommandsOf,
  onTheList,
  partsToAllow,
  partWords,
  withAllowedCommands,
} from './commandDecisions';

const question = (toAllow: string[][] | undefined, mustAsk = toAllow === undefined) =>
  ({
    call: 0,
    name: 'run_command',
    command: { kind: 'command', command: 'x', root: '/work', ...(toAllow ? { toAllow } : {}) },
    mustAsk,
  }) satisfies CommandQuestion;

describe('a command that keeps running', () => {
  it('is never allowed for good, even when the engine named parts to allow', () => {
    const running = {
      ...question([['npm', 'run', 'dev']], false),
      command: {
        kind: 'command',
        command: 'npm run dev',
        root: '/work',
        toAllow: [['npm', 'run', 'dev']],
        background: true,
      },
    } satisfies CommandQuestion;

    expect(partsToAllow(running)).toBeUndefined();
    expect(onTheList(running, [['npm', 'run', 'dev']])).toBe(false);
  });
});

describe('whether a command is on the list of the person', () => {
  const list = [
    ['npm', 'test'],
    ['npm', 'run', 'lint'],
  ];

  it('is so when every part to allow is there word for word, and when there is no such part', () => {
    expect(onTheList(question([['npm', 'test']]), list)).toBe(true);
    expect(
      onTheList(
        question([
          ['npm', 'run', 'lint'],
          ['npm', 'test'],
        ]),
        list,
      ),
    ).toBe(true);
    expect(onTheList(question([]), [])).toBe(true);
  });

  it.each([
    [
      'one part is missing',
      [
        ['npm', 'test'],
        ['git', 'push'],
      ],
    ],
    ['a part has more words', [['npm', 'test', '-u']]],
    ['a part has fewer words', [['npm']]],
    ['a word is in other case', [['npm', 'Test']]],
  ])('is not so when %s', (_, toAllow) => {
    expect(onTheList(question(toAllow), list)).toBe(false);
  });

  it('is never so for a command that cannot be allowed for good, or that the engine marks', () => {
    expect(onTheList(question(undefined), list)).toBe(false);
    expect(onTheList(question([['npm', 'test']], true), list)).toBe(false);
    expect(partsToAllow(question([['npm', 'test']], true))).toBeUndefined();
  });
});

describe('an allowed command as the person reads it', () => {
  it('is its words, with quotes around one that is empty or holds more than plain characters', () => {
    expect(partWords(['npm', 'run', 'lint'])).toBe('npm run lint');
    expect(partWords(['npm', 'run', 'test all'])).toBe('npm run "test all"');
    expect(partWords(['echo', 'x, rm -rf .'])).toBe('echo "x, rm -rf ."');
    expect(partWords(['echo', ''])).toBe('echo ""');
  });
});

describe('the list as the settings hold it', () => {
  it('is read for one folder, leaving out what is no command', () => {
    const all = {
      '/work': [['npm', 'test'], [], 'npm test', ['npm', 7], ['ls']],
      '/other': [['rm', '-rf', '.']],
    };

    expect(allowedCommandsOf(all, '/work')).toEqual([['npm', 'test'], ['ls']]);
    expect(allowedCommandsOf(all, '/none')).toEqual([]);
  });

  it.each([undefined, null, 'x', 7, [], { '/work': 'npm test' }])(
    'is empty for a value that is no list of folders: %j',
    (all) => {
      expect(allowedCommandsOf(all, '/work')).toEqual([]);
    },
  );

  it('is not read from a name every value has', () => {
    expect(allowedCommandsOf({}, 'constructor')).toEqual([]);
    expect(allowedCommandsOf({}, '__proto__')).toEqual([]);
  });

  it('gets commands added for a folder, each once, and keeps the other folders', () => {
    const all = { '/work': [['npm', 'test']], '/other': [['ls']] };

    expect(
      withAllowedCommands(all, '/work', [
        ['npm', 'test'],
        ['git', 'push'],
        ['git', 'push'],
      ]),
    ).toEqual({
      '/work': [
        ['npm', 'test'],
        ['git', 'push'],
      ],
      '/other': [['ls']],
    });
    expect(withAllowedCommands('broken', '/work', [['ls']])).toEqual({ '/work': [['ls']] });
  });
});

describe('the decisions about the commands of a turn', () => {
  /** Lets every step that is ready happen. */
  const next = () => new Promise((resolve) => setTimeout(resolve, 0));
  function decisions(list: string[][] = [], unasked = false, unsaved: string[] = []) {
    const shown: { call: number; answer: (answer: unknown) => void; taken: number }[] = [];
    const made = new TurnCommandDecisions({
      allowed: () => list,
      unasked: () => unasked,
      unsaved: (_root, path) => unsaved.includes(path),
      allow: (_root, parts) => {
        list.push(...parts.map((part) => [...part]));
      },
      showPerson: (asked, answer) => {
        const one = { call: asked.call, answer, taken: 0 };
        shown.push(one);
        return () => {
          one.taken += 1;
        };
      },
    });
    return { made, shown, list };
  }

  it('run ordinary work without a question while the person lets work go on unasked', async () => {
    const ordinary = (toAllow: string[][] | undefined) => {
      const asked = question(toAllow);
      return { ...asked, command: { ...asked.command, ordinary: true as const } };
    };
    const { made, shown } = decisions([], true);

    expect(await made.decide(ordinary([['npm', 'test']]))).toBe('accept');
    // Also one of too many parts to be allowed for good.
    expect(await made.decide(ordinary(undefined))).toBe('accept');
    expect(shown).toHaveLength(0);

    // Not one the engine did not mark, and not one that keeps running.
    const plain = made.decide({ ...question([['npm', 'install']]), wanted: false });
    const running = ordinary(undefined);
    const kept = made.decide({
      ...running,
      wanted: false,
      command: { ...running.command, background: true as const },
    });
    shown[0]?.answer('refuse');
    expect(await plain).toBe('refuse');
    await next();
    expect(shown).toHaveLength(2);
    shown[1]?.answer('refuse');
    expect(await kept).toBe('refuse');
  });

  it('ask before files are put back as before any change, and never put one back over unsaved work', async () => {
    const back = (path: string, ordinary: boolean): CommandQuestion => {
      const asked = question(undefined);
      const restores = [
        { root: '/work', path: 'a.ts' },
        { root: '/work', path },
      ];
      return {
        ...asked,
        command: { ...asked.command, restores, ...(ordinary ? { ordinary: true } : {}) },
      };
    };
    const goesOn = decisions([], true, ['open.ts']);
    expect(await goesOn.made.decide(back('b.ts', true))).toBe('accept');
    // One that can make code run is not ordinary: what they wrote is read first.
    expect(await goesOn.made.decide(back('b.ts', false))).toBe('read');
    expect(goesOn.shown).toHaveLength(0);

    const { made, shown } = decisions([], false, ['open.ts']);
    const unsaved = [{ root: '/work', path: 'open.ts' }];
    expect(await made.decide(back('open.ts', true))).toEqual({ unsaved });
    expect(await made.decide(back('open.ts', false))).toEqual({ unsaved });
    expect(shown).toHaveLength(0);

    const asked = made.decide(back('b.ts', true));
    expect(shown).toHaveLength(1);
    shown[0]?.answer({ typed: 'yes' });
    expect(await asked).toEqual({ said: 'yes' });
  });

  it('look at unsaved work again once the person has answered', async () => {
    const open: string[] = [];
    const { made, shown } = decisions([], false, open);
    const asked = question(undefined);
    const restores = [{ root: '/work', path: 'a.ts' }];
    const waiting = made.decide({ ...asked, command: { ...asked.command, restores } });

    open.push('a.ts');
    shown[0]?.answer({ typed: 'yes' });

    expect(await waiting).toEqual({ unsaved: restores });
  });

  it('have it read whether the person asked for it before they are asked, while work goes on unasked', async () => {
    const { made, shown } = decisions([], true);
    const asked = question(undefined);

    expect(await made.decide(asked)).toBe('read');
    expect(await made.decide({ ...asked, wanted: true })).toBe('accept');
    expect(shown).toEqual([]);

    const waiting = made.decide({ ...asked, wanted: false });
    expect(shown).toHaveLength(1);
    shown[0]?.answer({ typed: 'no' });
    expect(await waiting).toEqual({ said: 'no' });
  });

  it('ask the person all the same when they want to be asked, whatever was read', async () => {
    const { made, shown } = decisions([], false);

    const first = made.decide(question(undefined));
    const second = made.decide({ ...question(undefined), wanted: true });
    expect(shown).toHaveLength(1);
    made.end();
    expect(await first).toBe('refuse');
    expect(await second).toBe('refuse');
  });

  it('pass on every message the person wrote, also a plain yes', async () => {
    const { made, shown } = decisions();
    const yes = made.decide(question([['npm', 'test']]));
    shown[0]?.answer({ typed: 'Yes.' });
    expect(await yes).toEqual({ said: 'Yes.' });

    await next();
    const other = made.decide(question([['npm', 'test']]));
    shown[1]?.answer({ typed: 'yes, but use pnpm' });
    expect(await other).toEqual({ said: 'yes, but use pnpm' });
  });

  it('ask about one command at a time, the oldest first, and refuse those that still wait when the turn ends', async () => {
    const { made, shown } = decisions();
    const first = made.decide(question(undefined));
    const second = made.decide({ ...question(undefined), call: 1 });
    const third = made.decide({ ...question(undefined), call: 2 });
    await next();
    // An answer can only be to the one question that is shown.
    expect(shown.map((one) => one.call)).toEqual([0]);

    shown[0]?.answer({ typed: 'no' });
    expect(await first).toEqual({ said: 'no' });
    await next();
    expect(shown.map((one) => one.call)).toEqual([0, 1]);

    made.end();
    expect(await second).toBe('refuse');
    expect(await third).toBe('refuse');
    // The third was never shown.
    expect(shown).toHaveLength(2);
  });

  it('ask about ordinary work while the person wants to be asked', async () => {
    const { made, shown } = decisions([], false);
    const asked = question([['npm', 'test']]);
    const decided = made.decide({ ...asked, command: { ...asked.command, ordinary: true } });

    expect(shown).toHaveLength(1);
    shown[0]?.answer('accept');
    expect(await decided).toBe('accept');
  });

  it('let the commands behind a question that could not be shown go on, and end them with the turn', async () => {
    const list: string[][] = [];
    let shows = 0;
    const answers: ((answer: unknown) => void)[] = [];
    const made = new TurnCommandDecisions({
      allowed: () => list,
      allow: () => undefined,
      unasked: () => false,
      unsaved: () => false,
      showPerson: (_question, answer) => {
        shows += 1;
        if (shows === 1) {
          throw new Error('could not be shown');
        }
        answers.push(answer);
        return () => undefined;
      },
    });

    const first = made.decide(question([['a']]));
    const second = made.decide(question([['b']]));
    const third = made.decide(question([['c']]));
    await expect(first).rejects.toThrow('could not be shown');
    // The second is asked now, and the third still waits behind it.
    await vi.waitFor(() => {
      expect(answers).toHaveLength(1);
    });
    made.end();
    expect(await second).toBe('refuse');
    expect(await third).toBe('refuse');
  });

  it('take the first answer only', async () => {
    const { made, shown } = decisions();
    const decided = made.decide(question([['npm', 'test']]));

    shown[0]?.answer('refuse');
    shown[0]?.answer('accept');

    expect(await decided).toBe('refuse');
  });

  it('take anything that is no yes as a refusal', async () => {
    const { made, shown } = decisions();
    const decided = made.decide(question([['npm', 'test']]));

    shown[0]?.answer({ accept: true });

    expect(await decided).toBe('refuse');
  });

  it('refuse what waits when the turn ends, take the question away once, and accept nothing after', async () => {
    const { made, shown, list } = decisions();
    const decided = made.decide(question([['npm', 'test']]));

    made.end();
    made.end();
    shown[0]?.answer('always');

    expect(await decided).toBe('refuse');
    expect(shown[0]?.taken).toBe(1);
    expect(list).toEqual([]);
    expect(await made.decide(question([]))).toBe('refuse');
  });

  it('do not run a command the person accepted in the moment the turn ended', async () => {
    const { made, shown } = decisions();
    const decided = made.decide(question([['npm', 'test']]));

    shown[0]?.answer('accept');
    made.end();

    expect(await decided).toBe('refuse');
  });
});
