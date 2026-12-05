import type { ProposedChange } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import {
  type ChangeMode,
  type ChangeQuestion,
  type PersonAnswer,
  TurnChangeDecisions,
} from './changeDecisions';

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
  ask: false,
  ...more,
});

/** Lets everything that is ready to run, run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(mode: ChangeMode = 'ask') {
  const state = { mode, unsaved: new Set<string>() };
  /** The questions the person has before them, each with the way to answer it. */
  const shown: { question: ChangeQuestion; answer: (answer: PersonAnswer) => void }[] = [];
  const stopped: string[] = [];
  const decisions = new TurnChangeDecisions({
    mode: () => state.mode,
    unsaved: (_root, path) => state.unsaved.has(path),
    askPerson: (asked, onStop) =>
      new Promise((resolve) => {
        shown.push({ question: asked, answer: resolve });
        onStop(() => stopped.push(asked.change.path));
      }),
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

    const accepted = decisions.decide(question());
    await settle();
    shown[0]?.answer('accept');
    const refused = decisions.decide(question());
    await settle();
    shown[1]?.answer('refuse');

    expect(await accepted).toBe('accept');
    expect(await refused).toBe('refuse');
  });

  it('is what the person says for a change the engine marked, whatever the mode', async () => {
    const { decisions, shown } = setup('auto');

    const waiting = decisions.decide(question({ ask: true }));
    await settle();
    expect(shown).toHaveLength(1);
    shown[0]?.answer('refuse');

    expect(await waiting).toBe('refuse');
  });

  it('is that the file is not saved, and the person is never asked', async () => {
    for (const mode of ['auto', 'ask'] as const) {
      const { decisions, shown, state } = setup(mode);
      state.unsaved.add('src/a.ts');

      expect(await decisions.decide(question())).toBe('unsaved');
      expect(await decisions.decide(question({ ask: true }))).toBe('unsaved');
      expect(shown).toEqual([]);
    }
  });

  it('is that the file is not saved when the person typed into it before they accepted', async () => {
    const { decisions, shown, state } = setup('ask');

    const waiting = decisions.decide(question());
    await settle();
    state.unsaved.add('src/a.ts');
    shown[0]?.answer('accept');

    expect(await waiting).toBe('unsaved');
  });
});

describe('accepting the rest of a turn', () => {
  it('lets the ordinary changes that follow through, and no change the engine marked', async () => {
    const { decisions, shown } = setup('ask');
    const first = decisions.decide(question());
    await settle();
    shown[0]?.answer('rest');
    expect(await first).toBe('accept');

    expect(await decisions.decide(question({}, 'src/unseen.ts'))).toBe('accept');
    const marked = decisions.decide(question({ ask: true }));
    await settle();

    expect(shown).toHaveLength(2);
    shown[1]?.answer('accept');
    expect(await marked).toBe('accept');
  });

  it('does not let through a file that is not saved', async () => {
    const { decisions, shown, state } = setup('ask');
    const first = decisions.decide(question());
    await settle();
    shown[0]?.answer('rest');
    await first;
    state.unsaved.add('src/b.ts');

    expect(await decisions.decide(question({}, 'src/b.ts'))).toBe('unsaved');
  });

  it('is not given with the answer to a change the engine marked', async () => {
    const { decisions, shown } = setup('ask');
    const marked = decisions.decide(question({ ask: true }));
    await settle();
    shown[0]?.answer('rest');
    expect(await marked).toBe('accept');

    void decisions.decide(question());
    await settle();

    expect(shown).toHaveLength(2);
  });

  it('ends when the person switches the mode, also to the same one', async () => {
    const { decisions, shown } = setup('ask');
    const first = decisions.decide(question());
    await settle();
    shown[0]?.answer('rest');
    await first;

    decisions.modeChanged();
    void decisions.decide(question());
    await settle();

    expect(shown).toHaveLength(2);
  });

  it('is of its turn alone', async () => {
    const { decisions, shown } = setup('ask');
    const first = decisions.decide(question());
    await settle();
    shown[0]?.answer('rest');
    await first;
    const next = setup('ask');

    void next.decisions.decide(question());
    await settle();

    expect(next.shown).toHaveLength(1);
  });
});

describe('a switch of the mode while a change waits', () => {
  it('lets an ordinary change through when it is to the mode that does not ask', async () => {
    const { decisions, shown, stopped, state } = setup('ask');
    const ordinary = decisions.decide(question());
    const marked = decisions.decide(question({ ask: true }, 'src/b.ts'));
    await settle();

    state.mode = 'auto';
    decisions.modeChanged();

    expect(await ordinary).toBe('accept');
    // The question is taken from the person: it is answered.
    expect(stopped).toEqual(['src/a.ts']);
    // A change the engine marked goes on waiting for them.
    shown[1]?.answer('refuse');
    expect(await marked).toBe('refuse');
  });

  it('still leaves a file alone that is not saved by then', async () => {
    const { decisions, state } = setup('ask');
    const ordinary = decisions.decide(question());
    await settle();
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
    await settle();

    expect(shown).toHaveLength(1);
  });
});

describe('the end of a turn', () => {
  it('refuses every change that still waits, and takes the questions from the person', async () => {
    const { decisions, shown, stopped } = setup('ask');
    const ordinary = decisions.decide(question());
    const marked = decisions.decide(question({ ask: true }, 'src/b.ts'));
    await settle();

    decisions.end();

    expect(await ordinary).toBe('refuse');
    expect(await marked).toBe('refuse');
    expect(stopped).toEqual(['src/a.ts', 'src/b.ts']);
    // An answer that comes after the end changes nothing.
    shown[0]?.answer('accept');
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
    await settle();

    shown[0]?.answer('accept');
    decisions.end();

    expect(await waiting).toBe('refuse');
  });
});
