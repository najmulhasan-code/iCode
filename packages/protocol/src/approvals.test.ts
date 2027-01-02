import { describe, expect, it } from 'vitest';
import {
  MAX_CHANGE_CHARS,
  isChatApprovalParams,
  isChatCommandApprovalParams,
  wholeCommand,
  MAX_APPROVE_SAID,
  isChatApproveParams,
  isProposedChange,
  wholeChange,
} from './approvals.js';
import { MAX_CHANGE_PATH } from './turnFiles.js';

describe('isProposedChange', () => {
  const edit = {
    kind: 'edit',
    root: '/work',
    path: 'src/a.ts',
    line: 2,
    before: ['one'],
    removed: ['two'],
    added: ['2'],
    after: ['three'],
    undoable: true,
    guarded: false,
  };
  const create = { ...edit, kind: 'create', line: 1, before: [], removed: [], after: [] };
  const later = { line: 9, before: [], removed: ['nine'], added: [], after: [] };

  it.each([
    ['an edit', edit],
    ['an edit that only takes lines away', { ...edit, added: [] }],
    ['an edit that only adds lines', { ...edit, removed: [] }],
    ['an edit without lines around it', { ...edit, before: [], after: [] }],
    ['a new file', create],
    ['a change that cannot be undone', { ...edit, undoable: false }],
    ['lines that are empty', { ...edit, added: ['', ''] }],
    ['several edits in several places', { ...edit, more: [later], edits: 3, left: 1 }],
  ])('accepts %s', (_name, value) => {
    expect(isProposedChange(value)).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['a list', []],
    ['a kind that is not known', { ...edit, kind: 'delete' }],
    ['no folder', { ...edit, root: '' }],
    ['no path', { ...edit, path: '' }],
    ['a path of several lines', { ...edit, path: 'a\nb' }],
    ['a line number below one', { ...edit, line: 0 }],
    ['a line number that is no whole number', { ...edit, line: 1.5 }],
    ['no word on undo', { ...edit, undoable: undefined }],
    ['no word on whether it is guarded', { ...edit, guarded: undefined }],
    ['a word on that which is no yes or no', { ...edit, guarded: 'yes' }],
    ['lines that are no list', { ...edit, removed: 'two' }],
    ['a line that is no text', { ...edit, added: [2] }],
    ['a line with a line end in it', { ...edit, added: ['a\nb'] }],
    ['a line with a carriage return in it', { ...edit, removed: ['a\r'] }],
    ['a change that changes nothing', { ...edit, removed: [], added: [] }],
    ['a new file that takes lines away', { ...create, removed: ['x'] }],
    ['more lines around it than may be', { ...edit, before: ['a', 'b', 'c', 'd'] }],
    ['other places that are no list', { ...edit, more: later }],
    ['another place that changes nothing', { ...edit, more: [{ ...later, removed: [] }] }],
    ['another place that is not whole', { ...edit, more: [{ ...later, added: [9] }] }],
    ['places that lie over each other', { ...edit, more: [{ ...later, line: 2 }] }],
    ['places out of their order', { ...edit, line: 20, more: [later] }],
    ['a count that is none', { ...edit, left: '1' }],
    ['a new file with a second place', { ...create, more: [later] }],
  ])('rejects %s', (_name, value) => {
    expect(isProposedChange(value)).toBe(false);
  });

  it('accepts a question about a change, and rejects one that is not whole', () => {
    const question = {
      requestId: 3,
      call: 0,
      approval: 'a'.repeat(32),
      name: 'edit_file',
      change: edit,
      mustAsk: true,
    };

    expect(isChatApprovalParams(question)).toBe(true);
    expect(isChatApprovalParams({ ...question, mustAsk: false })).toBe(true);
    expect(isChatApprovalParams({ ...question, mustAsk: undefined })).toBe(false);
    expect(isChatApprovalParams({ ...question, mustAsk: 'no' })).toBe(false);
    expect(isChatApprovalParams({ ...question, approval: 'A'.repeat(32) })).toBe(false);
    expect(isChatApprovalParams({ ...question, approval: 'a'.repeat(31) })).toBe(false);
    expect(isChatApprovalParams({ ...question, name: 'edit file' })).toBe(false);
    expect(isChatApprovalParams({ ...question, call: -1 })).toBe(false);
    expect(isChatApprovalParams({ ...question, change: { ...edit, added: [7] } })).toBe(false);
    expect(isChatApprovalParams({ ...question, requestId: {} })).toBe(false);
  });

  it.each(['accept', 'refuse', 'unsaved'])('accepts the answer %s', (decision) => {
    expect(isChatApproveParams({ approval: 'a'.repeat(32), decision })).toBe(true);
  });

  it.each([
    ['a decision that is not known', { approval: 'a'.repeat(32), decision: 'yes' }],
    [
      'a decision that is a name every object has',
      { approval: 'a'.repeat(32), decision: 'toString' },
    ],
    ['no decision', { approval: 'a'.repeat(32) }],
    ['a name that is no name of a change', { approval: 'constructor', decision: 'accept' }],
    ['nothing', undefined],
  ])('rejects %s', (_name, value) => {
    expect(isChatApproveParams(value)).toBe(false);
  });

  it('takes what the person said with it, up to its most characters, and only as text', () => {
    const answer = { approval: 'a'.repeat(32), decision: 'refuse' };
    expect(isChatApproveParams({ ...answer, said: 'not now' })).toBe(true);
    expect(isChatApproveParams({ ...answer, said: 'x'.repeat(MAX_APPROVE_SAID) })).toBe(true);
    expect(isChatApproveParams({ ...answer, said: 'x'.repeat(MAX_APPROVE_SAID + 1) })).toBe(false);
    expect(isChatApproveParams({ ...answer, said: 7 })).toBe(false);
  });

  it('takes the files that are not saved, only with the answer that says so', () => {
    const unsaved = [{ root: '/work', path: 'src/a.ts' }];
    const answer = { approval: 'a'.repeat(32), decision: 'unsaved' };
    expect(isChatApproveParams({ ...answer, unsaved })).toBe(true);
    expect(isChatApproveParams({ ...answer, unsaved: [{ root: '/work', path: '../a' }] })).toBe(
      false,
    );
    expect(isChatApproveParams({ ...answer, decision: 'accept', unsaved })).toBe(false);
  });
});

describe('a change as it is sent on', () => {
  const edit = {
    kind: 'edit',
    root: '/work',
    path: 'src/a.ts',
    line: 2,
    before: ['one'],
    removed: ['two'],
    added: ['2'],
    after: ['three'],
    undoable: true,
    guarded: false,
  };
  const create = { ...edit, kind: 'create', line: 1, before: [], removed: [], after: [] };

  it.each([
    ['a path that leads up', { ...edit, path: '../a.ts' }],
    ['a path that leads up in the middle', { ...edit, path: 'src/../../a.ts' }],
    ['a path from the top', { ...edit, path: '/etc/passwd' }],
    ['a path with a drive', { ...edit, path: 'C:/a.ts' }],
    ['a path with a backward slash', { ...edit, path: 'src\\a.ts' }],
    ['a path with nothing between two slashes', { ...edit, path: 'src//a.ts' }],
    ['a path with a NUL', { ...edit, path: 'a\0.ts' }],
    ['a path longer than a path may be', { ...edit, path: 'x'.repeat(MAX_CHANGE_PATH + 1) }],
    ['a folder longer than a path may be', { ...edit, root: 'x'.repeat(MAX_CHANGE_PATH + 1) }],
    ['a folder of several lines', { ...edit, root: '/a\nb' }],
    ['a line number beyond what is counted safely', { ...edit, line: 2 ** 53 }],
    ['a new file that does not start at its first line', { ...create, line: 7 }],
    ['a new file with lines around it', { ...create, before: ['x'] }],
    [
      'a list of lines with a gap',
      { ...edit, added: Object.assign(new Array<string>(2), { 1: 'x' }) },
    ],
  ])('is none when it has %s', (_name, value) => {
    expect(isProposedChange(value)).toBe(false);
    expect(wholeChange(value)).toBeUndefined();
  });

  it('may be as large as a change may be, and no larger', () => {
    const most = {
      ...edit,
      before: [],
      after: [],
      removed: [],
      added: ['x'.repeat(MAX_CHANGE_CHARS - 1)],
    };

    expect(isProposedChange(most)).toBe(true);
    expect(isProposedChange({ ...most, added: ['x'.repeat(MAX_CHANGE_CHARS)] })).toBe(false);
  });

  it('counts the lines of every place to what a change may hold', () => {
    const half = ['x'.repeat(MAX_CHANGE_CHARS / 2)];
    const place = { line: 9, before: [], removed: [], added: half, after: [] };
    const one = { ...create, kind: 'edit', added: half };
    expect(isProposedChange(one)).toBe(true);
    expect(isProposedChange({ ...one, more: [place] })).toBe(false);
  });

  it('holds nothing but what a change holds, in lists of its own', () => {
    const given = { ...edit, secret: 'not for the client', added: ['2'] };

    const sent = wholeChange(given);
    given.added.push('added afterwards');

    expect(sent).toStrictEqual(edit);
    expect(sent?.added).toEqual(['2']);
  });

  it('is what was checked, also for a value that would word itself otherwise', () => {
    const given = {
      ...edit,
      toJSON: () => ({ ...edit, path: 'other.ts', added: ['something else'] }),
    };

    expect(JSON.parse(JSON.stringify(wholeChange(given)))).toStrictEqual(edit);
  });
});

describe('a question about a command', () => {
  const command = {
    kind: 'command',
    command: 'npm test',
    root: '/work',
    toAllow: [['npm', 'test']],
  };
  const question = {
    requestId: 3,
    call: 0,
    approval: '0123456789abcdef0123456789abcdef',
    name: 'run_command',
    command,
    mustAsk: false,
  };

  it('is whole with a command, a folder and the parts to allow', () => {
    expect(isChatCommandApprovalParams(question)).toBe(true);
    expect(isChatCommandApprovalParams({ ...question, command: { ...command, toAllow: [] } })).toBe(
      true,
    );
    // It is no question about a change, and a change is none about a command.
    expect(isChatApprovalParams(question)).toBe(false);
  });

  it('must wait for the person when nothing of it can be allowed for good', () => {
    const never = { kind: command.kind, command: command.command, root: command.root };
    expect(isChatCommandApprovalParams({ ...question, command: never, mustAsk: true })).toBe(true);
    expect(isChatCommandApprovalParams({ ...question, command: never, mustAsk: false })).toBe(
      false,
    );
  });

  it.each([
    ['an empty command', { ...command, command: ' ' }],
    ['a command that is too long', { ...command, command: 'a'.repeat(8001) }],
    ['a command with a zero byte', { ...command, command: 'ls\0' }],
    ['no folder', { ...command, root: '' }],
    ['a folder over two lines', { ...command, root: '/a\n/b' }],
    ['another kind', { ...command, kind: 'edit' }],
    ['a part without words', { ...command, toAllow: [[]] }],
    ['a part with a word that is no text', { ...command, toAllow: [['npm', 7]] }],
    ['a part with a word over two lines', { ...command, toAllow: [['npm', 'a\nb']] }],
    ['parts that are no list', { ...command, toAllow: 'npm test' }],
    ['a background mark that is not true', { ...command, toAllow: undefined, background: false }],
    ['parts to allow for one that keeps running', { ...command, background: true }],
    ['a mark of ordinary work that is not true', { ...command, ordinary: false }],
    [
      'a mark of ordinary work for one that keeps running',
      { ...command, toAllow: undefined, background: true, ordinary: true },
    ],
  ])('is not taken with %s', (_, broken) => {
    expect(isChatCommandApprovalParams({ ...question, command: broken })).toBe(false);
    expect(wholeCommand(broken)).toBeUndefined();
  });

  it('may hold what the model asks with: one line of a bounded length, and only text', () => {
    const asked = { ...command, question: 'OK if I run the tests?' };
    expect(isChatCommandApprovalParams({ ...question, command: asked })).toBe(true);
    expect(wholeCommand({ ...asked, more: 'x' })).toStrictEqual(asked);
    for (const broken of ['', ' ', 'one\ntwo', 'one\u2028two', 'a'.repeat(301), 7, null]) {
      expect(wholeCommand({ ...command, question: broken })).toBeUndefined();
    }
  });

  it('is copied with nothing but what a command holds', () => {
    expect(wholeCommand({ ...command, more: 'x' })).toStrictEqual(command);
  });

  it('may be marked as ordinary work, with or without parts to allow', () => {
    const ordinary = { ...command, ordinary: true };
    // One of too many parts to be allowed for good is still ordinary work.
    const whole = {
      kind: command.kind,
      command: command.command,
      root: command.root,
      ordinary: true,
    };

    expect(isChatCommandApprovalParams({ ...question, command: ordinary })).toBe(true);
    expect(wholeCommand(ordinary)).toStrictEqual(ordinary);
    expect(isChatCommandApprovalParams({ ...question, command: whole, mustAsk: true })).toBe(true);
    expect(wholeCommand(whole)).toStrictEqual(whole);
  });

  it('may keep running, and is then never allowed for good', () => {
    const running = {
      kind: command.kind,
      command: command.command,
      root: command.root,
      background: true,
    };

    expect(isChatCommandApprovalParams({ ...question, command: running, mustAsk: true })).toBe(
      true,
    );
    expect(wholeCommand({ ...running, more: 'x' })).toStrictEqual(running);
  });

  it('may name the files that are put back instead of a command that runs', () => {
    const files = [{ root: '/work', path: 'src/a.ts' }];
    const back = {
      kind: command.kind,
      command: 'Put back to before reply 1',
      root: command.root,
      restores: files,
    };

    expect(wholeCommand({ ...back, restores: [{ ...files[0], more: 'x' }] })).toStrictEqual(back);
    for (const broken of [
      { ...back, restores: [] },
      { ...back, restores: [{ root: '/work', path: '../a.ts' }] },
      { ...back, restores: 'src/a.ts' },
      { ...back, toAllow: [['npm', 'test']] },
      { ...back, background: true },
    ]) {
      expect(wholeCommand(broken)).toBeUndefined();
    }
  });
});
