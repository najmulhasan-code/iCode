import type { ProposedChange } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { type ChangeMode, type ChangeQuestion, TurnChangeDecisions } from './changeDecisions';

const CHANGE: ProposedChange = {
  kind: 'edit',
  root: '/work',
  path: 'src/a.ts',
  line: 1,
  before: [],
  removed: ['one'],
  added: ['two'],
  after: [],
  undoable: true,
  guarded: false,
};

const question = (more: Partial<ChangeQuestion> = {}, path = 'src/a.ts'): ChangeQuestion => ({
  call: 0,
  name: 'edit_file',
  change: { ...CHANGE, path },
  mustAsk: false,
  ...more,
});

/** Lets everything that is ready to run, run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(mode: ChangeMode = 'ask') {
  const state = {
    mode,
    unsaved: new Set<string>(),
    /** What taking a question away does besides being noted. */
    onStop: (() => undefined) as (path: string) => void,
  };
  /** The questions the person has before them, each with the way to answer it. */
  const shown: { question: ChangeQuestion; answer: (answer: unknown) => void }[] = [];
  const stopped: string[] = [];
  const decisions = new TurnChangeDecisions({
    mode: () => state.mode,
    unsaved: (_root, path) => state.unsaved.has(path),
    showPerson: (asked, answer) => {
      shown.push({ question: asked, answer });
      return () => {
        stopped.push(asked.change.path);
        state.onStop(asked.change.path);
      };
    },
  });
  return { state, shown, stopped, decisions };
}

describe('what the engine is answered about a change', () => {
  it('is to make it at once, in the mode that does not ask', async () => {
    const { decisions, shown } = setup('auto');

    expect(await decisions.decide(question())).toBe('accept');
    expect(shown).toEqual([]);
  });

  it('is what the person says, in the mode that asks', async () => {
    const { decisions, shown } = setup('ask');

    // Whether it is a yes is for the engine to read, also a plain one.
    const first = decisions.decide(question());
    shown[0]?.answer({ typed: 'yes' });
    const second = decisions.decide(question());
    shown[1]?.answer({ typed: 'name it b.ts' });

    expect(await first).toEqual({ said: 'yes' });
    expect(await second).toEqual({ said: 'name it b.ts' });
  });

  it.each([
    ['the engine marked', question({ mustAsk: true })],
    ['cannot be taken back', question({ change: { ...CHANGE, undoable: false } })],
    [
      'is to a file through which a change runs',
      question({ change: { ...CHANGE, guarded: true } }),
    ],
  ])('is what the person says for a change that %s, unless they asked for it', async (_, asked) => {
    const { decisions, shown, state } = setup('auto');

    expect(await decisions.decide(asked)).toBe('read');
    expect(await decisions.decide({ ...asked, wanted: true })).toBe('accept');
    expect(shown).toEqual([]);

    // Where they chose to be asked, they are, whatever was read.
    state.mode = 'ask';
    const waiting = decisions.decide({ ...asked, wanted: true });
    expect(shown).toHaveLength(1);
    shown[0]?.answer('refuse');

    expect(await waiting).toBe('refuse');
  });

  it('is that the file is not saved, and the person is never asked', async () => {
    for (const mode of ['auto', 'ask'] as const) {
      const { decisions, shown, state } = setup(mode);
      state.unsaved.add('src/a.ts');

      expect(await decisions.decide(question())).toBe('unsaved');
      expect(await decisions.decide(question({ mustAsk: true }))).toBe('unsaved');
      expect(shown).toEqual([]);
    }
  });

  it('is that the file is not saved when the person typed into it before they accepted', async () => {
    const { decisions, shown, state } = setup('ask');

    const waiting = decisions.decide(question());
    state.unsaved.add('src/a.ts');
    shown[0]?.answer({ typed: 'yes' });

    expect(await waiting).toBe('unsaved');
  });

  it('is the first answer to a question, and no later one', async () => {
    const { decisions, shown } = setup('ask');

    const waiting = decisions.decide(question());
    shown[0]?.answer('refuse');
    shown[0]?.answer({ typed: 'yes' });

    expect(await waiting).toBe('refuse');
  });

  it('is not given when the change cannot be shown', async () => {
    const decisions = new TurnChangeDecisions({
      mode: () => 'ask',
      unsaved: () => false,
      showPerson: () => {
        throw new Error('the panel is gone');
      },
    });

    await expect(decisions.decide(question())).rejects.toThrow('the panel is gone');
  });

  it.each([undefined, 'accept', 'unsaved', { typed: 7 }, { then: () => undefined }])(
    'is a refusal when what was said is %s, which is none of the answers',
    async (said) => {
      for (const asked of [question(), question({ mustAsk: true })]) {
        const { decisions, shown } = setup('ask');

        const waiting = decisions.decide(asked);
        shown[0]?.answer(said);

        expect(await waiting).toBe('refuse');
      }
    },
  );

  it('is what the person says when they say it while the change is being shown', async () => {
    const decisions = new TurnChangeDecisions({
      mode: () => 'ask',
      unsaved: () => false,
      showPerson: (_asked, answer) => {
        answer({ typed: 'yes' });
        return () => undefined;
      },
    });

    expect(await decisions.decide(question())).toEqual({ said: 'yes' });
  });

  it('takes a question away once, when the turn ends while it is being shown', async () => {
    let stops = 0;
    const decisions: TurnChangeDecisions = new TurnChangeDecisions({
      mode: () => 'ask',
      unsaved: () => false,
      showPerson: () => {
        decisions.end();
        return () => {
          stops += 1;
        };
      },
    });

    expect(await decisions.decide(question())).toBe('refuse');
    expect(stops).toBe(1);
  });
});

describe('a switch of the mode while a change waits', () => {
  it('lets an ordinary change through when it is to the mode that does not ask', async () => {
    const { decisions, shown, stopped, state } = setup('ask');
    const ordinary = decisions.decide(question());
    const marked = decisions.decide(question({ mustAsk: true }, 'src/b.ts'));

    state.mode = 'auto';
    decisions.modeChanged();

    expect(await ordinary).toBe('accept');
    // The question is taken from the person: it is answered.
    expect(stopped).toEqual(['src/a.ts']);
    // A change the engine marked goes on waiting for them.
    shown[1]?.answer('refuse');
    expect(await marked).toBe('refuse');
  });

  it('lets nothing through when it is to the mode that asks', async () => {
    const { decisions, shown, stopped } = setup('ask');
    const ordinary = decisions.decide(question());

    decisions.modeChanged();
    await settle();

    expect(stopped).toEqual([]);
    shown[0]?.answer('refuse');
    expect(await ordinary).toBe('refuse');
  });

  it('counts before what taking the question away does, even a refusal', async () => {
    const { decisions, shown, state } = setup('ask');
    const ordinary = decisions.decide(question());
    // A panel that answers a question it closes as refused.
    state.onStop = () => shown[0]?.answer('refuse');

    state.mode = 'auto';
    decisions.modeChanged();

    expect(await ordinary).toBe('accept');
  });

  it('does not undo what the person said just before it', async () => {
    const { decisions, shown, state } = setup('ask');
    const ordinary = decisions.decide(question());

    shown[0]?.answer('refuse');
    state.mode = 'auto';
    decisions.modeChanged();

    expect(await ordinary).toBe('refuse');
  });

  it('still leaves a file alone that is not saved by then', async () => {
    const { decisions, state } = setup('ask');
    const ordinary = decisions.decide(question());
    state.unsaved.add('src/a.ts');

    state.mode = 'auto';
    decisions.modeChanged();

    expect(await ordinary).toBe('unsaved');
  });

  it('asks about the changes that come after a switch to the mode that asks', async () => {
    const { decisions, shown, state } = setup('auto');
    expect(await decisions.decide(question())).toBe('accept');

    state.mode = 'ask';
    decisions.modeChanged();
    void decisions.decide(question());

    expect(shown).toHaveLength(1);
  });
});

describe('the end of a turn', () => {
  it('refuses every change that still waits, and takes the questions from the person', async () => {
    const { decisions, stopped } = setup('ask');
    const ordinary = decisions.decide(question());
    const marked = decisions.decide(question({ mustAsk: true }, 'src/b.ts'));

    decisions.end();

    expect(await ordinary).toBe('refuse');
    expect(await marked).toBe('refuse');
    expect(stopped).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('takes each question away once, also when taking one away ends the turn', async () => {
    const { decisions, state, stopped } = setup('ask');
    const first = decisions.decide(question());
    const second = decisions.decide(question({}, 'src/b.ts'));
    state.onStop = () => {
      decisions.end();
    };

    state.mode = 'auto';
    decisions.modeChanged();

    expect(await first).toBe('refuse');
    expect(await second).toBe('refuse');
    expect(stopped).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('refuses them all when a question cannot be taken away', async () => {
    const { decisions, state, stopped } = setup('ask');
    const first = decisions.decide(question());
    const second = decisions.decide(question({}, 'src/b.ts'));
    state.onStop = () => {
      throw new Error('the panel is gone');
    };

    decisions.end();

    expect(await first).toBe('refuse');
    expect(await second).toBe('refuse');
    expect(stopped).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('refuses every change that comes after it, in either mode', async () => {
    for (const mode of ['auto', 'ask'] as const) {
      const { decisions, shown } = setup(mode);
      decisions.end();

      expect(await decisions.decide(question())).toBe('refuse');
      expect(shown).toEqual([]);
    }
  });

  it('refuses a change the person accepted in the moment the turn ended', async () => {
    const { decisions, shown } = setup('ask');
    const waiting = decisions.decide(question());

    shown[0]?.answer({ typed: 'yes' });
    decisions.end();

    expect(await waiting).toBe('refuse');
  });
});
