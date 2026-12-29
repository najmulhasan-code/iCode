import { describe, expect, it } from 'vitest';
import { type ReplyPart, withTool } from '../../src/panelProtocol';
import { plainOutput, toolLine } from './toolWords';

const read = { call: 0, name: 'read_file', target: 'src/a.ts' };

describe('the line of a tool request', () => {
  it('says what is being done while it runs', () => {
    expect(toolLine(read, true)).toEqual({
      icon: 'file',
      label: 'Reading src/a.ts',
      running: true,
    });
    expect(toolLine({ call: 0, name: 'search_text', target: 'alpha in src' }, true).label).toBe(
      'Searching for alpha in src',
    );
    expect(toolLine({ call: 0, name: 'list_files' }, true).label).toBe('Listing files');
  });

  it('says of putting files back what the engine says was done', () => {
    const undo = { call: 0, name: 'undo_changes' };
    expect(toolLine({ ...undo, state: 'succeeded', summary: '1 file put back' }, false)).toEqual({
      icon: 'discard',
      label: 'Earlier changes',
      detail: '1 file put back',
      running: false,
    });
    const command = { root: '/work', command: 'Put back', always: false, waiting: true };
    expect(toolLine({ ...undo, command }, true).label).toBe('Wants to put files back');
  });

  it('says when the chat is summarized, when it was, and why it could not be', () => {
    const own = { call: 0, name: 'shorten_chat' };
    expect(toolLine(own, true)).toMatchObject({
      label: 'Summarizing the chat to make room',
      running: true,
    });
    expect(toolLine({ ...own, state: 'succeeded' }, false).label).toBe(
      'Summarized the chat to make room',
    );
    expect(
      toolLine({ ...own, state: 'failed', summary: 'the model wrote no whole note' }, false),
    ).toMatchObject({
      label: 'Could not summarize the chat',
      detail: 'the model wrote no whole note',
    });
  });

  it('says that a request written whole is about to run, and not that it runs', () => {
    expect(
      toolLine(
        { call: 1, name: 'create_file', target: 'small.txt', lines: 1, draft: 'written' },
        true,
      ),
    ).toEqual({ icon: 'new-file', label: 'About to create small.txt', running: false });
    expect(
      toolLine({ call: 1, name: 'run_command', target: 'npm test', draft: 'written' }, true).label,
    ).toBe('About to run npm test');
    expect(toolLine({ call: 1, name: 'other', draft: 'written' }, true).label).toBe(
      'About to run other',
    );
  });

  it('says how far the content of a file is written while the model writes the request', () => {
    const make = { call: 0, name: 'create_file', target: 'scooter.js' };
    expect(toolLine({ ...make, lines: 240 }, true)).toEqual({
      icon: 'new-file',
      label: 'Writing scooter.js',
      detail: '240 lines',
      running: true,
    });
    expect(toolLine({ ...make, lines: 1 }, true).detail).toBe('1 line');
    expect(toolLine({ call: 0, name: 'create_file', lines: 0 }, true).label).toBe('Writing');
    // A change to a file keeps its own word.
    expect(toolLine({ call: 0, name: 'edit_file', target: 'game.js', lines: 12 }, true)).toEqual({
      icon: 'edit',
      label: 'Editing game.js',
      detail: '12 lines',
      running: true,
    });
    // Before anything of its input is known, the request is named by what it does.
    expect(toolLine({ call: 0, name: 'create_file' }, true).label).toBe('Creating');
    // In a reply that has ended, a request that was never written whole was stopped.
    expect(toolLine({ ...make, lines: 240 }, false)).toEqual({
      icon: 'new-file',
      label: 'Creating scooter.js',
      detail: 'stopped',
      running: false,
    });
  });

  it('says what was done and how it went once it has ended', () => {
    expect(toolLine({ ...read, state: 'succeeded', summary: 'lines 1 to 3 of 3' }, true)).toEqual({
      icon: 'file',
      label: 'Read src/a.ts',
      detail: 'lines 1 to 3 of 3',
      running: false,
    });
    expect(toolLine({ ...read, state: 'succeeded' }, false)).toEqual({
      icon: 'file',
      label: 'Read src/a.ts',
      running: false,
    });
  });

  it('says that it could not be done, with the reason the engine gave', () => {
    expect(
      toolLine(
        { ...read, state: 'failed', summary: 'Not read: there is no file src/a.ts.' },
        false,
      ),
    ).toEqual({
      icon: 'error',
      label: 'Could not read src/a.ts',
      detail: 'Not read: there is no file src/a.ts.',
      running: false,
    });
  });

  it.each([
    ['refused', 'not run'],
    ['cancelled', 'not run, the reply was stopped first'],
    ['interrupted', 'stopped while it ran'],
  ] as const)('says of a request that was %s: %s', (state, detail) => {
    expect(toolLine({ ...read, state }, false)).toMatchObject({ icon: 'error', detail });
  });

  it('says of a request without an end in a reply that has ended that it was stopped', () => {
    expect(toolLine(read, false)).toEqual({
      icon: 'file',
      label: 'Reading src/a.ts',
      detail: 'stopped',
      running: false,
    });
  });

  it('names a tool it has no words for as it is', () => {
    expect(toolLine({ call: 0, name: 'deploy', target: 'now' }, true)).toEqual({
      icon: 'tools',
      label: 'Running deploy now',
      running: true,
    });
    expect(toolLine({ call: 0, name: 'unknown', state: 'refused' }, false).label).toBe(
      'Could not run unknown',
    );
  });
});

describe('a tool whose name is also a name every object has', () => {
  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])(
    'is drawn as a tool without words of its own: %s',
    (name) => {
      expect(toolLine({ call: 0, name, state: 'refused' }, false)).toEqual({
        icon: 'error',
        label: `Could not run ${name}`,
        detail: 'not run',
        running: false,
      });
      expect(toolLine({ call: 0, name }, true)).toEqual({
        icon: 'tools',
        label: `Running ${name}`,
        running: true,
      });
    },
  );
});

describe('the line of a command', () => {
  const ran = { call: 0, name: 'run_command', target: 'npm test' };

  it('says that the model wants to run one while the person is asked, and shows nothing as running', () => {
    const waiting = { command: 'npm test', waiting: true, always: true };
    expect(toolLine({ call: 0, name: 'run_command', command: waiting }, true)).toEqual({
      icon: 'terminal',
      label: 'Wants to run a command',
      running: false,
    });
  });

  it('is said to be about to run while it is read whether the person asked for it', () => {
    const start = { call: 0, step: 'start', name: 'run_command', target: 'npm publish' } as const;
    const label = (parts: readonly ReplyPart[]) =>
      parts.map((part) => part.kind === 'tool' && toolLine(part, true).label);

    const read = withTool(withTool([], start), { call: 0, step: 'soon', name: 'run_command' });
    expect(label(read)).toEqual(['About to run npm publish']);
    expect(label(withTool(read, start))).toEqual(['Running npm publish']);
  });

  it("does not say that it runs while the person's answer is read", () => {
    const command = {
      command: 'npm test',
      waiting: false,
      always: true,
      said: 'go',
      reading: true,
    } as const;
    expect(toolLine({ ...ran, command }, true)).toEqual({
      icon: 'terminal',
      label: 'Reading your answer',
      running: true,
    });
  });

  it('names the command while it runs and once it ran, with how it exited', () => {
    expect(toolLine(ran, true)).toEqual({
      icon: 'terminal',
      label: 'Running npm test',
      running: true,
    });
    expect(toolLine({ ...ran, state: 'succeeded', summary: 'exit code 0' }, false)).toEqual({
      icon: 'terminal',
      label: 'Ran npm test',
      detail: 'exit code 0',
      running: false,
    });
  });

  it('says of a command that failed that it ran, and of one that was refused that it did not', () => {
    expect(toolLine({ ...ran, state: 'failed', summary: 'exit code 1' }, false)).toEqual({
      icon: 'error',
      label: 'Ran npm test',
      detail: 'exit code 1',
      running: false,
    });
    for (const summary of ['ended at its time limit', 'stopped', 'ended by the system']) {
      expect(toolLine({ ...ran, state: 'failed', summary }, false).label).toBe('Ran npm test');
    }
    expect(toolLine({ ...ran, state: 'interrupted' }, false).label).toBe('Ran npm test');
    // A failure before anything ran.
    for (const summary of ['not started', undefined]) {
      const failed = { ...ran, state: 'failed' as const, ...(summary ? { summary } : {}) };
      expect(toolLine(failed, false).label).toBe('Did not run npm test');
    }
    expect(toolLine({ call: 0, name: 'run_command', state: 'refused' }, false)).toMatchObject({
      icon: 'error',
      label: 'Did not run',
      detail: 'not run',
    });
  });
});

describe('what a command wrote, as it is shown', () => {
  it('is its text without the marks for a terminal', () => {
    const escape = String.fromCharCode(27);
    const coloured = `${escape}[32mPASS${escape}[0m a.test.ts${escape}[2K\r\n${escape}[1;31mFAIL${escape}[m b.test.ts\n`;

    expect(plainOutput(coloured)).toBe('PASS a.test.ts\nFAIL b.test.ts\n');
    expect(plainOutput('plain [32m text')).toBe('plain [32m text');
  });
});
