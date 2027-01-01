import { describe, expect, it, vi } from 'vitest';
import { MAX_MESSAGE_CHARS, MAX_WAITING } from '../../src/chats/shownWaiting';
import { OWN_NUMBERS } from '../../src/panelProtocol';
import { problemsOf } from './drawing/check';
import { ChatStore, type PageMessage, askedAbout, linesKey } from './store';

// Nothing is drawn without a browser.
vi.mock('./drawing/check', () => ({ problemsOf: vi.fn() }));

function open() {
  const posted: PageMessage[] = [];
  const store = new ChatStore((message) => posted.push(message));
  let seq = 0;
  return {
    store,
    posted,
    state: () => store.getState(),
    /** Shows a chat, as the extension does, and returns the page's confirmation. */
    show: (key: number, entries: unknown[] = [], draft = '', carry = false) => {
      seq += 1;
      store.receive({ type: 'show', seq, key, entries, draft, carry });
      return posted.find((message) => message.type === 'switched' && message.seq === seq);
    },
    /** Types a message into the composer and sends it. Returns the request. */
    send: (text: string) => {
      store.setDraft(text);
      store.send();
      return posted.filter((message) => message.type === 'send').at(-1) as unknown as {
        id: number;
        chat: number;
      };
    },
    /** Sends a message and lets its reply end. */
    exchange: (text: string, reply: string) => {
      store.setDraft(text);
      store.send();
      const { id } = posted.filter((message) => message.type === 'send').at(-1) as unknown as {
        id: number;
      };
      store.receive({ type: 'text', id, text: reply });
      store.receive({ type: 'end', id, stopReason: 'end' });
    },
  };
}

describe('the drawings of a reply', () => {
  const problems = [{ drawing: 0, problem: 'unexpected "("', line: 2 }];
  const parts = [{ kind: 'text', text: 'corrected' }] as const;

  it('are answered for by whether they could be drawn', async () => {
    vi.mocked(problemsOf).mockResolvedValueOnce(problems);
    const page = open();
    page.store.receive({ type: 'drawings', ask: 4, drawings: [{ kind: 'mermaid', text: 'x' }] });

    await expect.poll(() => page.posted.at(-1)).toEqual({ type: 'drawn', ask: 4, problems });
  });

  it('take the place of the failed ones in the reply that is written', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'text', id, text: 'wrong' });
    page.store.receive({ type: 'redrawn', id: id + 1, parts });
    expect(page.state().pending?.reply).toBe('wrong');
    page.store.receive({ type: 'redrawn', id, parts });
    expect(page.state().pending).toMatchObject({ reply: 'corrected', parts });

    page.store.receive({ type: 'end', id, stopReason: 'end' });
    expect(page.state().entries.at(-1)).toMatchObject({ kind: 'reply', text: 'corrected' });
  });
});

describe('a message without a model', () => {
  it('stays in the box while the list of models opens, and is sent once one is chosen', () => {
    const page = open();
    page.show(1);
    const access = { provider: 'OpenAI', hasKey: true } as const;
    page.store.receive({ type: 'access', access: { ...access, modelNeeded: true } });
    page.store.setDraft('hello');
    expect(page.store.send()).toBe(false);
    expect(page.state().draft).toBe('hello');
    expect(page.state().models).toEqual({ state: 'loading' });
    expect(page.posted.some((message) => message.type === 'send')).toBe(false);

    page.store.pickModel('model-a');
    page.store.receive({ type: 'access', access: { ...access, model: 'model-a' } });
    expect(page.store.send()).toBe(true);
    expect(page.posted.at(-1)).toMatchObject({ type: 'send', text: 'hello' });
  });
});

describe('a message that could not be answered', () => {
  it('comes back to the box after the request failed, with why and how long it took in the chat', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.setDraft('more');
    const { focusComposer, replyEnded } = page.state();
    page.store.receive({
      type: 'error',
      id,
      message: 'No network.',
      withdraw: true,
      elapsedMs: 12_000,
      notSaved: 'Not saved.',
    });

    expect(page.state()).toMatchObject({
      pending: null,
      draft: 'hello\nmore',
      entries: [{ kind: 'error', text: 'No network.', elapsedMs: 12_000 }],
      notSaved: 'Not saved.',
      // The person may have gone elsewhere while it was tried: the cursor is only offered.
      focusComposer,
      replyEnded: replyEnded + 1,
    });
  });
});

describe('the cursor after a request', () => {
  it('is offered to the composer when a reply ends or fails, without being forced there', () => {
    const page = open();
    page.show(1);
    const forced = page.state().focusComposer;
    const first = page.send('hello');
    page.store.receive({ type: 'end', id: first.id, stopReason: 'end' });
    expect(page.state().replyEnded).toBe(1);

    const second = page.send('again');
    page.store.receive({ type: 'error', id: second.id, message: 'Failed.' });
    expect(page.state().replyEnded).toBe(2);
    expect(page.state().focusComposer).toBe(forced);
  });

  it('is put into the composer when a message comes back to it unsent', () => {
    const page = open();
    page.show(1);
    const forced = page.state().focusComposer;
    const { id } = page.send('hello');
    page.store.receive({ type: 'error', id, message: 'Not now.', withdraw: true });

    expect(page.state().focusComposer).toBe(forced + 1);
    expect(page.state().replyEnded).toBe(0);
  });
});

describe('the thinking of the model', () => {
  it('is gathered while the reply is written: started, summarised, ended with its time', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'thinking', id, block: 0, step: 'start' });
    expect(page.state().pending?.thinking).toEqual([{ block: 0, summary: '' }]);

    page.store.receive({ type: 'thinking', id, block: 0, step: 'text', text: 'Reading ' });
    page.store.receive({ type: 'thinking', id, block: 0, step: 'text', text: 'the parser.' });
    page.store.receive({ type: 'thinking', id, block: 0, step: 'end', elapsedMs: 9_000 });
    expect(page.state().pending?.thinking).toEqual([
      { block: 0, summary: 'Reading the parser.', elapsedMs: 9_000 },
    ]);
  });

  it('ignores steps of another request, a second start, and anything after a block has ended', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'thinking', id: id + 1, block: 0, step: 'start' });
    page.store.receive({ type: 'thinking', id, block: 3, step: 'text', text: 'no start' });
    page.store.receive({ type: 'thinking', id, block: 0, step: 'start' });
    page.store.receive({ type: 'thinking', id, block: 0, step: 'start' });
    page.store.receive({ type: 'thinking', id, block: 0, step: 'end', elapsedMs: 1_000 });
    page.store.receive({ type: 'thinking', id, block: 0, step: 'text', text: 'late' });
    page.store.receive({ type: 'thinking', id, block: 0, step: 'end', elapsedMs: 5_000 });

    expect(page.state().pending?.thinking).toEqual([{ block: 0, summary: '', elapsedMs: 1_000 }]);
  });

  it.each<[string, object]>([
    ['a negative block', { block: -1, step: 'start' }],
    ['a block that is not a number', { block: '0', step: 'start' }],
    ['an unknown step', { block: 1, step: 'pause' }],
    ['text that is not text', { block: 0, step: 'text', text: { a: 1 } }],
    ['an end without a time', { block: 0, step: 'end' }],
    ['an end with a negative time', { block: 0, step: 'end', elapsedMs: -5 }],
    ['an end with a time that is not a number', { block: 0, step: 'end', elapsedMs: 'soon' }],
  ])('ignores a step with %s', (_name, step) => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'thinking', id, block: 0, step: 'start' });
    page.store.receive({ type: 'thinking', id, ...step });

    expect(page.state().pending?.thinking).toEqual([{ block: 0, summary: '' }]);
  });

  it('is kept with the reply as the extension recorded it, never as part of its text', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'thinking', id, block: 0, step: 'start' });
    page.store.receive({ type: 'text', id, text: 'Done.' });
    const thinking = [{ summary: 'Reading the parser.', elapsedMs: 9_000 }];
    page.store.receive({ type: 'end', id, stopReason: 'end', thinking });

    expect(page.state().entries.at(-1)).toEqual({
      kind: 'reply',
      text: 'Done.',
      stopReason: 'end',
      thinking,
    });
  });

  it('stays with a failed request that wrote no text', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    const thinking = [{ summary: 'Reading.', elapsedMs: 2_000 }];
    page.store.receive({ type: 'error', id, message: 'Failed.', thinking });

    expect(page.state().entries.slice(-2)).toEqual([
      { kind: 'reply', text: '', thinking },
      { kind: 'error', text: 'Failed.' },
    ]);
  });
});

describe('how long a request took', () => {
  it('is kept with the reply and with a failure, as the extension said', () => {
    const page = open();
    page.show(1);
    const first = page.send('hello');
    page.store.receive({ type: 'end', id: first.id, stopReason: 'end', elapsedMs: 14_400 });
    expect(page.state().entries.at(-1)).toMatchObject({ kind: 'reply', elapsedMs: 14_400 });

    const second = page.send('again');
    page.store.receive({ type: 'error', id: second.id, message: 'Failed.', elapsedMs: 2_500 });
    expect(page.state().entries.at(-1)).toMatchObject({ kind: 'error', elapsedMs: 2_500 });
  });

  it('notes when a message was sent, for the running timer', () => {
    const posted: PageMessage[] = [];
    const store = new ChatStore(
      (message) => posted.push(message),
      () => 42_000,
    );
    store.receive({ type: 'show', seq: 1, key: 1, entries: [], draft: '', carry: false });
    store.setDraft('hello');
    store.send();

    expect(store.getState().pending).toMatchObject({ startedAt: 42_000 });
  });
});

describe('how full the context is', () => {
  const known = { kind: 'known', usedTokens: 500, limitTokens: 1000 } as const;

  it('is nothing until a reply has ended, then what the extension said with the end', () => {
    const page = open();
    page.show(1);
    expect(page.state().context).toBeNull();

    const { id } = page.send('hello');
    page.store.receive({ type: 'end', id, stopReason: 'end', context: known });
    expect(page.state().context).toEqual(known);
  });

  it('is replaced by each end, also by one that says it is unavailable', () => {
    const page = open();
    page.show(1);
    const first = page.send('hello');
    page.store.receive({ type: 'end', id: first.id, stopReason: 'end', context: known });
    const second = page.send('again');
    page.store.receive({
      type: 'end',
      id: second.id,
      stopReason: 'cancelled',
      context: { kind: 'unavailable' },
    });

    expect(page.state().context).toEqual({ kind: 'unavailable' });
  });

  it('is replaced by a failure that says so, and kept by one that does not', () => {
    const page = open();
    page.show(1);
    const first = page.send('hello');
    page.store.receive({ type: 'end', id: first.id, stopReason: 'end', context: known });

    const refused = page.send('second');
    page.store.receive({ type: 'error', id: refused.id, message: 'Not now.', withdraw: true });
    expect(page.state().context).toEqual(known);

    const failed = page.send('third');
    page.store.receive({
      type: 'error',
      id: failed.id,
      message: 'The request failed.',
      context: { kind: 'unavailable' },
    });
    expect(page.state().context).toEqual({ kind: 'unavailable' });
  });

  it('follows the chat that is shown', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'end', id, stopReason: 'end', context: known });

    page.show(2);
    expect(page.state().context).toBeNull();
    page.store.receive({ type: 'show', seq: 99, key: 1, entries: [], draft: '', context: known });
    expect(page.state().context).toEqual(known);
  });
});

describe('the chat page', () => {
  it('sends nothing until it has been shown a chat', () => {
    const page = open();
    page.store.setDraft('too early');

    expect(page.store.send()).toBe(false);
    expect(page.posted).toEqual([]);
  });

  it('names the chat it shows in every message it sends, and says the composer is empty after it', () => {
    const page = open();
    page.show(1);
    page.exchange('hello', 'Hi.');
    page.show(2);

    expect(page.send('again')).toEqual({
      type: 'send',
      id: 2,
      chat: 2,
      text: 'again',
      draft: '',
      token: undefined,
    });
    expect(page.state().draft).toBe('');
  });

  it('streams a reply, then keeps the exchange and reports what it showed', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'text', id, text: '**Hi' });
    expect(page.state().pending).toMatchObject({ text: 'hello', reply: '**Hi' });
    page.store.receive({ type: 'text', id, text: '** there' });
    page.store.receive({ type: 'end', id, stopReason: 'max_tokens' });

    expect(page.state().pending).toBeNull();
    expect(page.state().entries).toEqual([
      { kind: 'user', text: 'hello', at: expect.any(Number) as number },
      { kind: 'reply', text: '**Hi** there', stopReason: 'max_tokens' },
    ]);
    // What was displayed is reported by the view, once it has drawn the reply.
    expect(page.posted.some((message) => message.type === 'shown')).toBe(false);
    expect(page.state().toReport).toEqual([{ id, index: 1 }]);
    page.store.reportShown(id, 'Hi there');
    expect(page.posted.at(-1)).toEqual({ type: 'shown', id, text: 'Hi there' });
    expect(page.state().toReport).toEqual([]);
    // Each outcome is settled once.
    page.store.reportShown(id, 'again');
    page.store.reportNotShown(id);
    expect(
      page.posted.filter((message) => message.type === 'shown' || message.type === 'notShown'),
    ).toHaveLength(1);
  });

  it('keeps the outcome of each request when two end before the view reports', () => {
    const page = open();
    page.show(1);
    page.exchange('one', 'First.');
    page.exchange('two', 'Second.');

    expect(page.state().toReport).toEqual([
      { id: 1, index: 1 },
      { id: 2, index: 3 },
    ]);
    page.store.reportShown(2, 'Second.');
    page.store.reportShown(1, 'First.');
    expect(page.posted.filter((message) => message.type === 'shown')).toEqual([
      { type: 'shown', id: 2, text: 'Second.' },
      { type: 'shown', id: 1, text: 'First.' },
    ]);
  });

  it('never reports text it did not draw: a switch first settles the outcome as not displayed', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'text', id, text: '**never drawn**' });
    page.store.receive({ type: 'end', id, stopReason: 'end' });
    page.show(2);

    expect(page.posted).toContainEqual({ type: 'notShown', id });
    expect(page.posted.some((message) => message.type === 'shown')).toBe(false);
    expect(page.state().toReport).toEqual([]);
  });

  it('settles outcomes as not displayed when the chat list takes the place of the chat', () => {
    const page = open();
    page.show(1);
    page.exchange('one', 'First.');
    page.store.receive({ type: 'history', items: [] });
    expect(page.posted).toContainEqual({ type: 'notShown', id: 1 });

    // A reply that ends while the list is open cannot be drawn either.
    page.store.closeHistory();
    const { id } = page.send('two');
    page.store.receive({ type: 'history', items: [] });
    page.store.receive({ type: 'end', id, stopReason: 'end' });
    expect(page.posted).toContainEqual({ type: 'notShown', id });
    expect(page.state().toReport).toEqual([]);
  });

  it('ignores answers to any other message', () => {
    const page = open();
    page.show(1);
    page.send('hello');
    page.store.receive({ type: 'text', id: 99, text: 'not mine' });

    expect(page.state().pending?.reply).toBe('');
  });

  it('keeps the part of a reply written before a failure, and the reason', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'text', id, text: 'Half' });
    page.store.receive({ type: 'error', id, message: 'The provider could not be reached.' });

    expect(page.state().entries).toEqual([
      { kind: 'user', text: 'hello', at: expect.any(Number) as number },
      { kind: 'reply', text: 'Half' },
      { kind: 'error', text: 'The provider could not be reached.' },
    ]);
  });

  it('reports unsent text as it changes, and confirms each switch with the text it leaves', () => {
    const page = open();
    expect(page.show(1)).toEqual({ type: 'switched', seq: 1, left: null });
    page.store.setDraft('draft A');
    expect(page.posted.at(-1)).toEqual({ type: 'draft', chat: 1, text: 'draft A', returned: [] });

    expect(page.show(2, [], 'draft B')).toEqual({
      type: 'switched',
      seq: 2,
      left: { key: 1, draft: 'draft A', returned: [] },
    });
    expect(page.state().draft).toBe('draft B');
    expect(page.state().entries).toEqual([]);
  });

  it('keeps the composer text for the new chat when told to carry it', () => {
    const page = open();
    page.show(1, [{ kind: 'user', text: 'topic' }]);
    page.store.setDraft('carry me');

    expect(page.show(2, [], '', true)).toMatchObject({ left: { key: 1, draft: 'carry me' } });
    expect(page.state().draft).toBe('carry me');
  });

  it('takes back a message sent just before a switch, into the text it confirms for its chat', () => {
    const page = open();
    page.show(1);
    page.exchange('first', 'One.');
    const late = page.send('late');
    page.store.setDraft('more');

    expect(page.show(2)).toMatchObject({
      left: { key: 1, draft: 'late\nmore', returned: [late.id] },
    });
    expect(page.state().pending).toBeNull();
  });

  it('puts a refused message back into the composer, shows why, and says which it put back', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({
      type: 'error',
      id,
      message: 'The chat is being switched.',
      withdraw: true,
    });

    expect(page.state().draft).toBe('hello');
    expect(page.state().entries).toEqual([{ kind: 'error', text: 'The chat is being switched.' }]);
    expect(page.posted).toContainEqual({ type: 'draft', chat: 1, text: 'hello', returned: [id] });
    expect(page.state().toReport).toEqual([{ id, index: 0 }]);
  });

  it('tells the extension when it takes back or refuses a message a test submitted', () => {
    const page = open();
    page.store.receive({ type: 'submit', text: 'before any chat', token: 4 });
    expect(page.posted).toContainEqual({ type: 'rejected', token: 4 });

    page.show(1);
    page.exchange('first', 'One.');
    page.store.receive({ type: 'submit', text: 'from a test', token: 5 });
    page.show(2);
    expect(page.posted).toContainEqual({ type: 'rejected', token: 5 });
  });

  it('keeps the rules line each end tells, and asks to open a rules file by its place', () => {
    const page = open();
    page.show(1);
    const first = page.send('hello');
    const rules = { folders: ['app'], note: 'They changed during this chat.' };
    page.store.receive({ type: 'end', id: first.id, stopReason: 'end', rules });
    expect(page.state().rules).toEqual(rules);
    page.store.openRules(0);
    expect(page.posted.at(-1)).toEqual({ type: 'openRules', index: 0 });

    const second = page.send('again');
    page.store.receive({ type: 'end', id: second.id, stopReason: 'end' });
    expect(page.state().rules).toBeNull();
  });

  it('asks the extension to stop, and to open a link or a file', () => {
    const page = open();
    page.show(3);
    page.posted.length = 0;
    page.store.stop();
    page.store.openLink('https://example.com/');
    page.store.openFile('src/a.ts');

    expect(page.posted).toEqual([
      { type: 'cancel', chat: 3 },
      { type: 'openLink', url: 'https://example.com/' },
      { type: 'openFile', path: 'src/a.ts' },
    ]);
  });

  it('copies through the extension and learns whether each copy succeeded', async () => {
    const page = open();
    const first = page.store.copy('one');
    const second = page.store.copy('two');
    expect(page.posted).toEqual([
      { type: 'copy', id: 1, text: 'one' },
      { type: 'copy', id: 2, text: 'two' },
    ]);
    page.store.receive({ type: 'copied', id: 2, ok: false });
    page.store.receive({ type: 'copied', id: 1, ok: true });
    page.store.receive({ type: 'copied', id: 9, ok: true });

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
  });

  it('keeps what was typed before its first chat came, after the text that chat had', () => {
    const page = open();
    page.store.setDraft('typed early');
    expect(page.store.send()).toBe(false);
    page.show(1, [], 'kept before');

    expect(page.state().draft).toBe('kept before\ntyped early');
    expect(page.posted.at(-1)).toMatchObject({ type: 'draft', chat: 1, text: page.state().draft });
    // Of another chat, it is no part.
    page.show(2, [], 'other');
    expect(page.state().draft).toBe('other');
  });

  it('ignores messages that are not objects', () => {
    const page = open();
    page.store.receive(null);
    page.store.receive('show');

    expect(page.state().chatKey).toBeNull();
  });
});

describe('the chat list in the panel', () => {
  const ITEMS = [
    { key: 3, title: 'fix the failing test', description: 'current' },
    { key: 2, title: 'explain the parser', description: '5 minutes ago' },
    { key: 1, title: 'fix the build', description: '1 hour ago' },
  ];

  function withList() {
    const page = open();
    page.show(3);
    page.store.receive({ type: 'history', items: ITEMS });
    return page;
  }

  it('takes the place of the chat, with the first row highlighted', () => {
    const { state } = withList();

    expect(state().history).toMatchObject({ matching: ITEMS, highlighted: 0 });
  });

  it('keeps only the chats whose name holds the search text', () => {
    const page = withList();
    page.store.setQuery('FIX');
    expect(page.state().history?.matching.map((item) => item.title)).toEqual([
      'fix the failing test',
      'fix the build',
    ]);

    page.store.setQuery('nothing like this');
    expect(page.state().history).toMatchObject({ matching: [], highlighted: -1 });
  });

  it('moves the highlight around the list and opens the highlighted chat', () => {
    const page = withList();
    page.store.moveHighlight(1);
    page.store.moveHighlight(1);
    page.store.moveHighlight(1);
    page.store.moveHighlight(-1);
    expect(page.state().history?.highlighted).toBe(2);

    page.store.pickHighlighted();
    expect(page.posted.at(-1)).toEqual({ type: 'open', key: 1 });
    expect(page.state().history).toBeNull();
  });

  it('opens a chat that is picked', () => {
    const page = withList();
    page.store.pick(2);

    expect(page.posted.at(-1)).toEqual({ type: 'open', key: 2 });
    expect(page.state().history).toBeNull();
  });

  it('shows the buttons of a tab once told it is one, and asks for a new chat or the list', () => {
    const page = withList();
    expect(page.state().inTab).toBe(false);
    page.store.receive({ type: 'inTab' });
    expect(page.state().inTab).toBe(true);
    page.store.newChat();
    page.store.askHistory();
    expect(page.posted.slice(-2)).toEqual([{ type: 'newChat' }, { type: 'historyWanted' }]);
  });

  it('closes without opening anything, and gives the cursor back to the composer', () => {
    const page = withList();
    const before = page.state().focusComposer;
    page.store.closeHistory();

    expect(page.state().history).toBeNull();
    expect(page.state().focusComposer).toBe(before + 1);
    expect(page.posted.some((message) => message.type === 'open')).toBe(false);
  });

  it('makes way for the composer when the extension asks for it', () => {
    const page = withList();
    page.store.receive({ type: 'focus' });

    expect(page.state().history).toBeNull();
  });

  it('closes when the extension switches the chat', () => {
    const page = withList();
    page.show(2);

    expect(page.state().history).toBeNull();
  });
});

describe('the tools of a reply', () => {
  const start = { call: 0, step: 'start', name: 'read_file', target: 'src/a.ts' };
  const end = { call: 0, step: 'end', name: 'read_file', state: 'succeeded', summary: '3 lines' };

  it('take their place after what was written, and text after them begins a new piece', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('What is in a.ts?');
    page.store.receive({ type: 'text', id, text: 'I will look.' });
    page.store.receive({ type: 'tool', id, ...start });

    expect(page.state().pending?.parts).toEqual([
      { kind: 'text', text: 'I will look.' },
      { kind: 'tool', call: 0, name: 'read_file', target: 'src/a.ts' },
    ]);

    page.store.receive({ type: 'tool', id, ...end });
    page.store.receive({ type: 'text', id, text: 'It exports a.' });

    expect(page.state().pending?.parts).toEqual([
      { kind: 'text', text: 'I will look.' },
      {
        kind: 'tool',
        call: 0,
        name: 'read_file',
        target: 'src/a.ts',
        state: 'succeeded',
        summary: '3 lines',
      },
      { kind: 'text', text: 'It exports a.' },
    ]);
    expect(page.state().pending?.reply).toBe('I will look.\n\nIt exports a.');
  });

  it('keep no request that was only ever written once the reply has ended', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('Make a.ts');
    page.store.receive({ type: 'text', id, text: 'Making ' });
    page.store.receive({ type: 'tool', id, call: 0, step: 'writing', name: 'create_file' });
    page.store.receive({ type: 'text', id, text: 'it.' });
    page.store.receive({ type: 'end', id, stopReason: 'max_tokens' });

    const kept = page.state().entries.at(-1);
    expect(kept).toMatchObject({ kind: 'reply', text: 'Making it.' });
    expect(kept).not.toHaveProperty('parts');
  });

  it('take a request while the model writes it, and ignore a count of lines that is none', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('Make a.ts');
    const writing = { type: 'tool', id, call: 0, step: 'writing', name: 'create_file' };
    page.store.receive(writing);
    page.store.receive({ ...writing, target: 'src/a.ts', lines: 12 });
    page.store.receive({ ...writing, target: 'src/a.ts', lines: -1 });
    page.store.receive({ ...writing, target: 'src/a.ts', lines: 13, tail: 7 });
    page.store.receive({ ...writing, target: 7 });
    page.store.receive({ ...writing, written: 'yes' });

    expect(page.state().pending?.parts).toEqual([
      {
        kind: 'tool',
        call: 0,
        name: 'create_file',
        target: 'src/a.ts',
        lines: 12,
        draft: 'writing',
      },
    ]);
    // Written whole: it waits for its turn.
    page.store.receive({ ...writing, written: true });
    expect(page.state().pending?.parts).toMatchObject([{ draft: 'written' }]);
  });

  it('ignore steps of another request and steps of a wrong shape', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'tool', id: id + 1, ...start });
    page.store.receive({ type: 'tool', id, ...start, call: -1 });
    page.store.receive({ type: 'tool', id, ...start, name: 7 });
    page.store.receive({ type: 'tool', id, ...end, state: 'done' });
    page.store.receive({ type: 'tool', id, ...start, step: 'middle' });

    expect(page.state().pending?.parts).toEqual([]);
  });

  it('are kept with the reply as the extension recorded them', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'tool', id, ...start });
    const parts = [{ kind: 'tool', call: 0, name: 'read_file', state: 'interrupted' }];
    page.store.receive({ type: 'end', id, stopReason: 'cancelled', parts });

    expect(page.state().entries.at(-1)).toEqual({
      kind: 'reply',
      text: '',
      stopReason: 'cancelled',
      parts,
    });
  });

  it('stay with a failed request that wrote no text', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    const parts = [{ kind: 'tool', call: 0, name: 'read_file', target: 'src/a.ts' }];
    page.store.receive({ type: 'error', id, message: 'Failed.', parts });

    expect(page.state().entries.slice(-2)).toEqual([
      { kind: 'reply', text: '', parts },
      { kind: 'error', text: 'Failed.' },
    ]);
  });
});

describe('the text of a reply whose steps the page did not all receive', () => {
  const parts = [
    { kind: 'text', text: 'Before.' },
    { kind: 'tool', call: 0, name: 'read_file', state: 'succeeded' },
    { kind: 'text', text: 'After.' },
  ];

  it('is that of the parts the extension recorded, when the reply ends', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    // The step of the tool between the two pieces never arrived.
    page.store.receive({ type: 'text', id, text: 'Before.' });
    page.store.receive({ type: 'text', id, text: 'After.' });
    page.store.receive({ type: 'end', id, stopReason: 'end', parts });

    expect(page.state().entries.at(-1)).toMatchObject({ text: 'Before.\n\nAfter.', parts });
  });

  it('is that of the parts the extension recorded, when the request fails', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    // A piece of the text never arrived either.
    page.store.receive({ type: 'text', id, text: 'Before.' });
    page.store.receive({ type: 'error', id, message: 'Failed.', parts });

    expect(page.state().entries.at(-2)).toMatchObject({ text: 'Before.\n\nAfter.', parts });
  });
});

describe('a change to a file', () => {
  const change = {
    kind: 'edit',
    root: '/work',
    path: 'a.ts',
    line: 1,
    before: [],
    removed: ['one'],
    added: ['two'],
    after: [],
    undoable: true,
    guarded: false,
  };

  it('takes its place with its tool request, and the person answers it for the running reply', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    const step = { type: 'tool', id, call: 0, step: 'change', name: 'edit_file', change };

    page.store.receive({ ...step, waiting: true });
    expect(page.state().pending?.parts).toEqual([
      { kind: 'tool', call: 0, name: 'edit_file', change: { change, waiting: true } },
    ]);
    page.store.setDraft('yes, do it');
    expect(page.store.send()).toBe(true);
    expect(page.posted).toContainEqual({
      type: 'answer',
      id,
      chat: 1,
      call: 0,
      text: 'yes, do it',
    });

    page.store.receive({ ...step, waiting: false });
    expect(page.state().pending?.parts).toMatchObject([{ change: { waiting: false } }]);
  });

  it.each<[string, object]>([
    ['without saying whether it waits', { change }],
    ['with an answer that is no text', { waiting: false, said: 7, change }],
    ['without a change', { waiting: true }],
    ['with lines that are not text', { waiting: true, change: { ...change, added: [1] } }],
  ])('is ignored when it comes %s', (_, more) => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');

    page.store.receive({ type: 'tool', id, call: 0, step: 'change', name: 'edit_file', ...more });

    expect(page.state().pending?.parts).toEqual([]);
  });
});

describe('a command the reply asks about', () => {
  it('is not answered by what was written before it was asked', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    // Written for the next message, while the reply worked.
    page.store.setDraft('ok');
    page.store.receive({
      type: 'tool',
      id,
      call: 2,
      step: 'command',
      name: 'run_command',
      command: 'npm test',
      always: true,
      waiting: true,
    });

    expect(page.store.send()).toBe(false);
    expect(page.state().draft).toBe('ok');
    expect(page.posted.filter((message) => message.type === 'answer')).toHaveLength(0);

    // Written again now that the question is read, it is the answer.
    page.store.setDraft('ok');
    expect(page.store.send()).toBe(true);
    expect(page.posted.filter((message) => message.type === 'answer')).toHaveLength(1);
  });

  it('is answered by the next message, which is no new request, and a message that came too late is put back', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    const step = {
      type: 'tool',
      id,
      call: 2,
      step: 'command',
      name: 'run_command',
      command: 'npm test',
      always: true,
    };
    const parts = () => page.state().pending?.parts ?? [];
    expect(askedAbout(parts())).toBeUndefined();

    page.store.receive({ ...step, waiting: true });
    expect(askedAbout(parts())).toBe(2);
    // An empty message answers nothing.
    page.store.setDraft('  ');
    expect(page.store.send()).toBe(false);
    page.store.setDraft(' yes ');
    expect(page.store.send()).toBe(true);
    expect(page.posted.slice(-2)).toEqual([
      { type: 'answer', id, chat: 1, call: 2, text: 'yes' },
      { type: 'draft', chat: 1, text: '', returned: [] },
    ]);
    expect(page.posted.filter((message) => message.type === 'send')).toHaveLength(1);

    // The extension says what they wrote, and it stays whatever is told of the command later.
    page.store.receive({ ...step, waiting: false, said: 'yes' });
    page.store.receive({ ...step, waiting: false });
    expect(parts()).toMatchObject([{ command: { waiting: false, said: 'yes' } }]);
    expect(askedAbout(parts())).toBeUndefined();

    page.store.setDraft('typed since');
    page.store.receive({ type: 'unanswered', id, text: 'one more thing' });
    expect(page.state().draft).toBe('one more thing\ntyped since');
  });
});

describe('how changes are made', () => {
  it('is what the extension says, and a choice of the person is sent to it', () => {
    const page = open();
    expect(page.state().mode).toBeNull();

    page.store.receive({ type: 'mode', mode: 'ask' });
    expect(page.state().mode).toBe('ask');
    page.store.receive({ type: 'mode', mode: 'always' });
    expect(page.state().mode).toBe('ask');

    page.store.setMode('auto');
    expect(page.posted.at(-1)).toEqual({ type: 'mode', mode: 'auto' });
    // It holds once the extension says so.
    expect(page.state().mode).toBe('ask');
  });
});

describe('the saved keys', () => {
  const KEYS = {
    items: [
      { id: 'id-a', label: 'Anthropic', place: 'api.anthropic.com', inUse: true as const },
      { id: 'id-b', label: 'OpenAI, work', place: 'api.openai.com' },
    ],
    old: [{ provider: 'anthropic' as const, own: 'api.anthropic.com' }],
  };

  it('are kept as the extension says them, and their list opens when it is asked for', () => {
    const page = open();

    page.store.receive({ type: 'keys', keys: KEYS });
    expect(page.state().keys).toEqual(KEYS);
    expect(page.state().keysOpen).toBe(false);

    page.store.openKeys();
    expect(page.state().keysOpen).toBe(true);
    page.store.closeKeys();
    expect(page.state().keysOpen).toBe(false);

    page.store.receive({ type: 'keys', keys: KEYS, open: true });
    expect(page.state().keysOpen).toBe(true);
  });

  it('are not taken from a note that is not a list of keys, and the list then says so', () => {
    const page = open();

    page.store.receive({ type: 'keys', keys: { items: [{ id: 'x' }], old: [] }, open: true });
    page.store.receive({ type: 'keys', keys: { items: [] }, open: true });
    page.store.receive({
      type: 'keys',
      keys: { items: [], old: [{ provider: 'other', own: 'x' }] },
      open: true,
    });

    expect(page.state()).toMatchObject({ keys: null, keysOpen: true, keysFailed: true });
  });

  it('close the list of models, and each wish of the person closes the list and is passed on by id alone', () => {
    const page = open();
    page.store.receive({ type: 'keys', keys: KEYS });
    page.store.openModels();
    page.store.openKeys();
    expect(page.state().models).toBeNull();
    const told = page.posted.length;

    page.store.removeKey('id-a');
    expect(page.state().keysOpen).toBe(false);
    page.store.openKeys();
    page.store.addKey();
    expect(page.state()).toMatchObject({ keysOpen: true, keyForm: true });
    page.store.leaveKeyForm();
    expect(page.state()).toMatchObject({ keysOpen: true, keyForm: false });
    page.store.addKey();
    page.store.saveKey('k-1', 'openai-server', 'https://models.example/v1');
    expect(page.state()).toMatchObject({ keysOpen: false, keyForm: false });
    page.store.saveKey('k-2');
    page.store.keepOldKey('anthropic', 'own');
    page.store.removeOldKey('anthropic');

    expect(page.posted.slice(told)).toEqual([
      { type: 'removeKey', id: 'id-a' },
      // Opening the list asks for what is on this computer again.
      { type: 'keysOpened' },
      { type: 'saveKey', key: 'k-1', place: 'openai-server', address: 'https://models.example/v1' },
      { type: 'saveKey', key: 'k-2' },
      { type: 'keepOldKey', provider: 'anthropic', place: 'own' },
      { type: 'removeOldKey', provider: 'anthropic' },
    ]);
    expect(page.state().keysOpen).toBe(false);
  });
});

describe('whether a model can be reached', () => {
  it('is kept as the extension says it', () => {
    const page = open();
    expect(page.state().access).toBeNull();

    page.store.receive({ type: 'access', access: { provider: 'Anthropic', hasKey: false } });
    expect(page.state().access).toEqual({ provider: 'Anthropic', hasKey: false });

    page.store.receive({ type: 'access', access: { provider: 'Anthropic', hasKey: true } });
    expect(page.state().access).toEqual({ provider: 'Anthropic', hasKey: true });
  });

  it('holds the model that is shown, and the model is chosen outside the page', () => {
    const page = open();

    page.store.receive({
      type: 'access',
      access: { provider: 'Anthropic', hasKey: true, model: 'model-a' },
    });
    expect(page.state().access).toEqual({ provider: 'Anthropic', hasKey: true, model: 'model-a' });

    page.store.receive({
      type: 'access',
      access: { provider: 'Anthropic', hasKey: true, model: 5 } as never,
    });
    expect(page.state().access).toEqual({ provider: 'Anthropic', hasKey: true });
  });

  it('opens the list of models at once, shows what the extension says of it, and tells a pick or a leave once', () => {
    const page = open();
    expect(page.state().models).toBeNull();

    page.store.openModels();
    expect(page.state().models).toEqual({ state: 'loading' });
    expect(page.posted.at(-1)).toEqual({ type: 'models' });

    const ready = { state: 'ready', items: [{ id: 'model-a', name: 'Model A', inUse: true }] };
    page.store.receive({ type: 'models', models: ready });
    expect(page.state().models).toEqual(ready);

    page.store.receive({
      type: 'models',
      models: { state: 'ready', items: [{ id: '' }] },
    });
    page.store.receive({ type: 'models', models: { state: 'failed' } });
    expect(page.state().models).toEqual(ready);

    page.store.pickModel('model-a');
    expect(page.state().models).toBeNull();
    expect(page.posted.at(-1)).toEqual({ type: 'pickModel', id: 'model-a' });

    const told = page.posted.length;
    page.store.pickModel('model-b');
    page.store.closeModels();
    expect(page.posted.length).toBe(told);

    // What was on its way when the list was left does not open it again.
    page.store.receive({ type: 'models', models: { state: 'failed', words: 'No.' } });
    page.store.receive({ type: 'models', models: { state: 'ready', items: [] } });
    expect(page.state().models).toBeNull();

    // The note that a list is asked for opens it, as when a command asked.
    page.store.receive({ type: 'models', models: { state: 'loading' } });
    page.store.receive({ type: 'models', models: { state: 'failed', words: 'No.' } });
    expect(page.state().models).toEqual({ state: 'failed', words: 'No.' });
    page.store.closeModels();
    expect(page.state().models).toBeNull();
    expect(page.posted.at(-1)).toEqual({ type: 'modelsClosed' });
  });
});

describe('what a reply changed in the files', () => {
  it('is kept with the reply, unless it is not well formed', () => {
    const page = open();
    page.show(1);
    const changes = { files: 2, named: ['a.ts', 'b.ts'] };
    const first = page.send('hello');
    page.store.receive({ type: 'end', id: first.id, stopReason: 'end', changes });
    expect(page.state().entries.at(-1)).toMatchObject({ kind: 'reply', changes });

    const second = page.send('again');
    page.store.receive({
      type: 'end',
      id: second.id,
      stopReason: 'end',
      changes: { files: 2, named: 'a.ts' },
    });
    expect(page.state().entries.at(-1)).toMatchObject({ kind: 'reply' });
    expect(page.state().entries.at(-1)).not.toHaveProperty('changes');
  });
});

describe('the files a reply changed', () => {
  const note = { files: 1, named: ['a.ts'], key: 4 };
  const listed = {
    ...note,
    list: [{ path: 'a.ts', change: 'edited', lines: { added: 1, removed: 0 } }],
  } as const;
  const lines = { added: 1, removed: 0, parts: [[{ kind: 'added', number: 1, text: 'one' }]] };
  function changed() {
    const page = open();
    page.show(1);
    const { id } = page.send('hello');
    page.store.receive({ type: 'end', id, stopReason: 'end', changes: note });
    return page;
  }

  it('take the place of the note of that reply once they are known', () => {
    const page = changed();
    page.store.receive({ type: 'changes', chat: 2, changes: listed });
    page.store.receive({ type: 'changes', chat: 1, changes: { ...listed, key: 5 } });
    page.store.receive({ type: 'changes', chat: 1, changes: { ...listed, list: [{}] } });
    expect(page.state().entries.at(-1)).toMatchObject({ changes: note });
    expect(page.state().entries.at(-1)).not.toHaveProperty('changes.list');
    page.store.receive({ type: 'changes', chat: 1, changes: listed });
    expect(page.state().entries.at(-1)).toMatchObject({ kind: 'reply', changes: listed });
  });

  it('give their lines on request, asked for once, and again after a failure', () => {
    const page = changed();
    const at = linesKey(4, 0);
    const answer = { type: 'changeLines', chat: 1, key: 4, file: 0 };
    // Nothing was asked for.
    page.store.receive({ ...answer, lines });
    expect(page.state().changedLines).toEqual({});

    page.store.askLines(4, 0);
    page.store.askLines(4, 0);
    const asks = () => page.posted.filter(({ type }) => type === 'changeLines');
    expect(asks()).toEqual([answer]);
    expect(page.state().changedLines[at]).toBeNull();
    page.store.receive({ ...answer, lines: { why: 'it is not text' } });
    page.store.askLines(4, 0);
    page.store.receive({ ...answer, lines });
    page.store.askLines(4, 0);
    expect(asks()).toHaveLength(2);
    expect(page.state().changedLines[at]).toEqual(lines);
    page.show(2);
    expect(page.state().changedLines).toEqual({});
  });

  it('are opened in the editor by their place in the list, or all at once', () => {
    const page = changed();
    page.store.openChange(4, 0);
    page.store.openChange(4);
    expect(page.posted.slice(-2)).toEqual([
      { type: 'openChange', chat: 1, key: 4, file: 0 },
      { type: 'openChange', chat: 1, key: 4 },
    ]);
  });
});

describe('a chat that writes a reply while the page shows another', () => {
  it('goes on being written: the page lets go of the message, and shows the reply again with its chat', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('topic A');
    page.store.receive({ type: 'text', id, text: 'part ' });

    page.store.receive({
      type: 'show',
      seq: 10,
      key: 2,
      entries: [],
      draft: '',
      carry: false,
      leftRunning: id,
    });
    // Not taken back into the composer: it was sent.
    expect(page.state().pending).toBeNull();
    expect(page.state().draft).toBe('');
    expect(page.posted.at(-1)).toMatchObject({ type: 'switched', left: { key: 1, returned: [] } });

    page.store.receive({
      type: 'show',
      seq: 11,
      key: 1,
      entries: [{ kind: 'user', text: 'topic A' }],
      draft: '',
      carry: false,
      running: {
        id,
        text: 'topic A',
        parts: [{ kind: 'text', text: 'part ' }],
        thinking: [],
        elapsedMs: 0,
      },
    });
    page.store.receive({ type: 'text', id, text: 'two' });
    page.store.receive({ type: 'end', id, stopReason: 'end' });
    expect(page.state().pending).toBeNull();
    expect(page.state().entries.at(-1)).toMatchObject({ kind: 'reply', text: 'part two' });
    // The next message takes a number of its own.
    expect(page.send('more').id).toBeGreaterThan(id);
  });

  it('shows its state in its row while the list is open, and is stopped from there', () => {
    const page = open();
    page.show(1);
    page.store.receive({
      type: 'history',
      items: [{ key: 4, title: 'topic A', description: 'just now' }],
    });
    page.store.receive({ type: 'chatState', key: 4, state: 'waiting' });
    expect(page.state().history?.items[0]?.state).toBe('waiting');
    expect(page.state().history?.matching[0]?.state).toBe('waiting');
    page.store.receive({ type: 'chatState', key: 4 });
    expect(page.state().history?.items[0]?.state).toBeUndefined();

    page.store.stopChat(4);
    page.store.stop();
    expect(page.posted.slice(-2)).toEqual([
      { type: 'stopChat', key: 4 },
      { type: 'cancel', chat: 1 },
    ]);
  });
});

describe('a message sent while a reply is written', () => {
  const waiting = (items: object[] = [], taken = 0) => ({ items, taken });
  const texts = (page: ReturnType<typeof open>) =>
    page.state().waiting.map(({ text, state }) => `${text}: ${state}`);

  it('is shown at once, and stays shown until the extension has told of it', () => {
    const page = open();
    page.show(1);
    page.send('add a discount');
    expect(page.send('not for students')).toMatchObject({ id: 2, chat: 1, adds: true });
    page.send('round it down');
    expect(page.state().draft).toBe('');
    expect(texts(page)).toEqual(['not for students: unread', 'round it down: unread']);

    // The extension has taken the first, and the model has read it, before it heard of the second.
    page.store.receive({ type: 'waiting', chat: 1, waiting: waiting([], 2) });
    expect(texts(page)).toEqual(['round it down: unread']);
    page.store.receive({ type: 'waiting', chat: 9, waiting: waiting([], 3) });
    expect(texts(page)).toEqual(['round it down: unread']);
  });

  it('takes its place in the reply once it is read', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('add a discount');
    page.send('not for students');
    page.store.receive({ type: 'text', id, text: 'On it.' });
    const part = { kind: 'sent', key: 2, text: 'not for students' };
    const read = (parts: object[], request = id) => {
      page.store.receive({
        type: 'waiting',
        chat: 1,
        waiting: waiting([], 2),
        read: { id: request, parts },
      });
    };
    read([part]);
    read([{ ...part, state: 'dropped' }]);
    read([{ ...part, key: 'x' }]);
    read([{ ...part, key: 3 }], 99);
    expect(page.state().pending?.parts).toEqual([
      { kind: 'text', text: 'On it.' },
      { ...part, state: 'dropped' },
    ]);
  });

  it('begins the next reply when the extension says so, also as the person sends another', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('add a discount');
    page.store.receive({ type: 'end', id, stopReason: 'end' });
    // Sent as the first of a reply, since the page had not heard of the one that began.
    page.send('and the docs');
    page.store.receive({
      type: 'began',
      chat: 1,
      id: OWN_NUMBERS,
      text: 'not for students',
      at: 5,
      waiting: waiting([], 1),
    });
    expect(page.state().pending).toMatchObject({
      id: OWN_NUMBERS,
      text: 'not for students',
      at: 5,
    });
    expect(texts(page)).toEqual(['and the docs: unread']);
    page.store.receive({ type: 'end', id: OWN_NUMBERS, stopReason: 'end' });
    // The numbers of the page stay its own.
    expect(page.send('more').id).toBe(3);
  });

  it('comes back before what is typed, and the extension is told that the text is here', () => {
    const page = open();
    page.show(1);
    page.send('add a discount');
    page.send('not for students');
    page.store.setDraft('typed');
    const forced = page.state().focusComposer;
    const items = [{ key: 2, text: 'not for students' }];
    const back = { type: 'back', chat: 1, id: OWN_NUMBERS, items };
    page.store.receive({ ...back, waiting: waiting([], 2) });
    expect(page.state().draft).toBe('not for students\ntyped');
    expect(page.state().waiting).toEqual([]);
    expect(page.state().focusComposer).toBe(forced);
    expect(page.posted.at(-1)).toMatchObject({
      type: 'draft',
      text: 'not for students\ntyped',
      returned: [OWN_NUMBERS],
    });

    page.store.receive({ ...back, id: 1, waiting: waiting([], 2), why: 'Not now.' });
    // Below the reply, while one is written.
    expect(page.state().notSent).toBe('Not now.');
    expect(page.state().focusComposer).toBe(forced + 1);
    // Of another chat, it is not for this message box.
    const { draft } = page.state();
    page.store.receive({ ...back, chat: 9, waiting: waiting([], 2) });
    expect(page.state().draft).toBe(draft);
  });

  it('is no answer to a question that was asked before it came back', () => {
    const page = open();
    page.show(1);
    const { id } = page.send('add a discount');
    page.send('yes, go ahead');
    page.store.receive({
      type: 'tool',
      id,
      call: 0,
      step: 'command',
      name: 'run_command',
      command: 'git push',
      always: true,
      waiting: true,
    });
    page.store.setDraft('no');
    page.store.receive({
      type: 'back',
      chat: 1,
      id: OWN_NUMBERS,
      items: [{ key: 2, text: 'yes, go ahead' }],
      asked: true,
      waiting: waiting([], 2),
    });
    expect(page.store.send()).toBe(false);
    expect(page.state().draft).toBe('yes, go ahead\nno');
    expect(page.state().notSent).toContain('written before the question');
    // Once the person changes it, they have read what is asked.
    page.store.setDraft('no');
    expect(page.state().notSent).toBeNull();
    expect(page.store.send()).toBe(true);
    expect(page.posted.filter(({ type }) => type === 'answer')).toMatchObject([{ text: 'no' }]);
  });

  it('comes back in the order it was written, whatever is asked back first', () => {
    const page = open();
    page.show(1);
    page.send('add a discount');
    const back = (...keys: number[]) => {
      page.store.receive({
        type: 'back',
        chat: 1,
        id: OWN_NUMBERS + (keys[0] ?? 0),
        items: keys.map((key) => ({ key, text: `message ${String(key)}` })),
        waiting: waiting([], 9),
      });
      return page.state().draft;
    };
    page.store.setDraft('typed');
    expect(back(4)).toBe('message 4\ntyped');
    expect(back(2)).toBe('message 2\n\nmessage 4\ntyped');
    // As with Stop, which gives back all the others at once.
    expect(back(3, 5)).toBe('message 2\n\nmessage 3\n\nmessage 4\n\nmessage 5\ntyped');

    // One the person has changed since stays before what was written after it.
    page.store.setDraft('');
    back(2);
    page.store.setDraft('message two');
    expect(back(3)).toBe('message two\n\nmessage 3');
    // What was sent since is not looked at.
    page.store.setDraft('');
    page.store.setDraft('typed');
    expect(back(4)).toBe('message 4\ntyped');
  });

  it('is seen as the reply that begins, when another began and failed just before', () => {
    const page = open();
    page.show(1);
    const began = (id: number, text: string, taken: number) => {
      page.store.receive({ type: 'began', chat: 1, id, text, at: 5, waiting: waiting([], taken) });
    };
    const { id } = page.send('and the docs');
    began(OWN_NUMBERS, 'not for students', 0);
    page.store.receive({ type: 'error', id: OWN_NUMBERS, message: 'No network.' });
    began(id, 'and the docs', id);
    expect(page.state().pending).toMatchObject({ id, text: 'and the docs' });
    expect(texts(page)).toEqual([]);
    // One it shows already stays as it is.
    page.store.receive({ type: 'text', id, text: 'On it.' });
    began(id, 'and the docs', id);
    expect(page.state().pending).toMatchObject({ id, reply: 'On it.' });
    page.store.receive({ type: 'end', id, stopReason: 'end' });
    expect(page.state().pending).toBeNull();

    // When it is refused instead, it comes back.
    const next = page.send('and the tests').id;
    began(OWN_NUMBERS + 1, 'go on', id);
    page.store.receive({ type: 'error', id: OWN_NUMBERS + 1, message: 'No network.' });
    page.store.receive({ type: 'error', id: next, message: 'Not now.', withdraw: true });
    expect(page.state()).toMatchObject({ draft: 'and the tests', waiting: [], pending: null });
    expect(page.state().entries.at(-1)).toEqual({ kind: 'error', text: 'Not now.' });
  });

  it('stays in the message box with the reason when too much waits, until something changes', () => {
    const page = open();
    page.show(1);
    page.send('add a discount');
    page.store.setDraft('x'.repeat(MAX_MESSAGE_CHARS + 1));
    expect(page.store.send()).toBe(false);
    expect(page.state().notSent).toContain('too long');
    page.store.setDraft('');
    for (let at = 0; at < MAX_WAITING; at += 1) {
      page.send(`note ${String(at)}`);
    }
    const count = page.posted.length;
    const { sends } = page.state();
    page.store.setDraft('one more');
    expect(page.store.send()).toBe(false);
    expect(page.posted.slice(count).map(({ type }) => type)).toEqual(['draft']);
    expect(page.state()).toMatchObject({ draft: 'one more', sends: sends + 1 });
    expect(page.state().notSent).toContain('already waiting');
    page.store.receive({ type: 'waiting', chat: 1, waiting: waiting([], 2) });
    expect(page.state().notSent).toBeNull();
    expect(page.store.send()).toBe(true);
  });

  it('is asked back by its number, the last one from an empty message box only', () => {
    const page = open();
    page.show(1);
    page.send('add a discount');
    expect(page.store.takeLast()).toBe(false);
    page.send('not for students');
    page.send('round it down');
    page.store.setDraft('typed');
    expect(page.store.takeLast()).toBe(false);
    page.store.setDraft('');
    expect(page.store.takeLast()).toBe(true);
    expect(page.posted.at(-1)).toEqual({ type: 'takeBack', chat: 1, key: 3, edit: true });
    page.store.takeBack(2, false);
    expect(page.posted.at(-1)).toEqual({ type: 'takeBack', chat: 1, key: 2, edit: false });
  });

  it('goes with its chat when another is shown, and the next number is a new one', () => {
    const page = open();
    page.show(1);
    page.send('add a discount');
    page.send('not for students');
    page.show(2);
    expect(page.state().waiting).toEqual([]);
    const item = { key: 7, text: 'then the README', state: 'next' };
    page.store.receive({
      type: 'show',
      seq: 9,
      key: 1,
      entries: [],
      draft: '',
      carry: false,
      running: { id: OWN_NUMBERS + 3, text: 'go on', parts: [], thinking: [], elapsedMs: 5 },
      waiting: waiting([item], 7),
    });
    expect(page.state().waiting).toEqual([item]);
    expect(page.send('and the docs').id).toBe(8);
  });
});
