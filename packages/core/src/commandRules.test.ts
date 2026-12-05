import { describe, expect, it } from 'vitest';
import {
  type CommandShell,
  commandParts,
  decideCommand,
  onlyLooks,
  systemShell,
} from './commandRules.js';

const BOTH: readonly CommandShell[] = ['posix', 'cmd'];

describe('the parts of a command line', () => {
  it('are its plain commands, each as the words the shell passes on', () => {
    for (const shell of BOTH) {
      expect(commandParts('npm test', shell)).toEqual([['npm', 'test']]);
      expect(commandParts('  npm\ttest  ', shell)).toEqual([['npm', 'test']]);
      expect(commandParts('npm test && git status', shell)).toEqual([
        ['npm', 'test'],
        ['git', 'status'],
      ]);
      expect(commandParts('a||b|c', shell)).toEqual([['a'], ['b'], ['c']]);
      expect(commandParts('node --max-old-space-size=4096 ./a/b.js', shell)).toEqual([
        ['node', '--max-old-space-size=4096', './a/b.js'],
      ]);
    }
  });

  it('are joined by a semicolon in a POSIX shell only, and by one ampersand in the Windows shell only', () => {
    expect(commandParts('a; b', 'posix')).toEqual([['a'], ['b']]);
    expect(commandParts('a; b', 'cmd')).toBeUndefined();
    expect(commandParts('a & b', 'cmd')).toEqual([['a'], ['b']]);
    // In a POSIX shell this would leave a running in the background.
    expect(commandParts('a & b', 'posix')).toBeUndefined();
  });

  it('take a quoted stretch as part of one word, with the quotes gone', () => {
    for (const shell of BOTH) {
      expect(commandParts('git commit -m "fix: a b (c) & d"', shell)).toEqual([
        ['git', 'commit', '-m', 'fix: a b (c) & d'],
      ]);
      expect(commandParts('echo a"b c"d ""', shell)).toEqual([['echo', 'ab cd', '']]);
    }
    expect(commandParts("echo 'a | b' \"it's\"", 'posix')).toEqual([['echo', 'a | b', "it's"]]);
    // The Windows shell has no single quotes: this would be three words and a pipe.
    expect(commandParts("echo 'a | b'", 'cmd')).toBeUndefined();
    expect(commandParts('echo "it\'s"', 'cmd')).toBeUndefined();
  });

  it('take a backslash as part of a path in the Windows shell only', () => {
    expect(commandParts('type src\\a.ts', 'cmd')).toEqual([['type', 'src\\a.ts']]);
    expect(commandParts('cat src\\a.ts', 'posix')).toBeUndefined();
  });

  it.each([
    ['a substituted command', 'echo $(rm -rf x)'],
    ['a backtick', 'echo `rm x`'],
    ['a variable', 'echo $HOME'],
    ['a variable of the Windows shell', 'echo %PATH%'],
    ['a caret', 'echo a^&b'],
    ['an exclamation mark', 'echo a!b'],
    ['a redirection out', 'git status > a.txt'],
    ['a redirection in', 'sort < a.txt'],
    ['a bracket', '(cd a && b)'],
    ['a brace', '{ a; }'],
    ['a star', 'ls *.ts'],
    ['a question mark', 'ls a?.ts'],
    ['a tilde', 'ls ~'],
    ['a comment', 'git status # then more'],
    ['a new line', 'git status\nrm x'],
    ['a carriage return', 'git status\rrm x'],
    ['a zero byte', 'git status\0'],
    ['a variable inside double quotes', 'echo "$HOME"'],
    ['a backtick inside double quotes', 'echo "`rm x`"'],
    ['a backslash inside quotes', 'echo "a\\"b"'],
    ['a percent sign inside quotes', 'echo "%PATH%"'],
    ['a quote that is not closed', 'echo "abc'],
    ['a letter that is not plain', 'echo café'],
    ['a space that is not a plain space', 'git status'],
    ['a joining sign at its end', 'git status &&'],
    ['a joining sign at its start', '&& git status'],
    ['two joining signs in a row', 'a && && b'],
    ['a pipe into nothing', 'a |'],
    ['nothing', ''],
    ['only spaces', '   '],
  ])('are not read when the line holds %s', (_, command) => {
    for (const shell of BOTH) {
      expect(commandParts(command, shell)).toBeUndefined();
    }
  });
});

describe('a command that only looks', () => {
  it.each([
    'git status',
    'git status -s',
    'git diff',
    'git diff --stat src/a.ts',
    'git diff --staged',
    'git log --oneline -20',
    'git branch --show-current',
    'ls',
    'ls -la src',
    'dir src',
    'pwd',
    'cd packages/core',
  ])('is %s', (command) => {
    expect(onlyLooks(command.split(' '))).toBe(true);
  });

  it.each([
    ['writes a file', 'git diff --output=a.txt'],
    ['writes a file by a short option', 'git diff -o a.txt'],
    ['compares files outside the repository', 'git diff --no-index a b'],
    ['sets a program to run', 'git -c core.pager=evil status'],
    ['makes a branch', 'git branch new'],
    ['deletes a branch', 'git branch -D main'],
    ['runs a program for each commit', 'git log --ext-diff'],
    ['is another command of git', 'git push'],
    ['is git alone', 'git'],
    ['looks above the folder', 'ls ..'],
    ['looks above the folder further down', 'ls src/../..'],
    ['looks above the folder with a backslash', 'dir src\\..\\..'],
    ['looks at a full path', 'ls /etc'],
    ['looks at a drive', 'dir C:'],
    ['looks at a share', 'dir \\\\server\\share'],
    ['names two folders as one argument of the Windows shell', 'dir src,..'],
    ['moves above the folder', 'cd ..'],
    ['moves to the folder before', 'cd -'],
    ['moves to a full path', 'cd /tmp'],
    ['has an argument', 'pwd -P'],
    ['is written in other case', 'GIT status'],
    ['is named by a path', './git status'],
    ['sets a variable first', 'A=1 git status'],
    ['is a program that changes things', 'rm -rf src'],
    ['is nothing', ''],
  ])('is not one that %s', (_, command) => {
    expect(onlyLooks(command === '' ? [] : command.split(' '))).toBe(false);
  });
});

describe('what is decided about a command', () => {
  const allowed = [
    ['npm', 'test'],
    ['npm', 'run', 'lint'],
  ];

  it('is to run it when every part only looks or is allowed word for word', () => {
    for (const shell of BOTH) {
      expect(decideCommand('git status', shell, [])).toEqual({ decision: 'run' });
      expect(decideCommand('npm test', shell, allowed)).toEqual({ decision: 'run' });
      expect(decideCommand('cd packages/core && npm test | git diff', shell, allowed)).toEqual({
        decision: 'run',
      });
      expect(decideCommand('"npm" "test"', shell, allowed)).toEqual({ decision: 'run' });
    }
  });

  it('is to ask when one part is not allowed, naming the parts an "always" would add, each once', () => {
    expect(
      decideCommand('npm test && git push && npm run build && git push', 'posix', allowed),
    ).toEqual({
      decision: 'ask',
      toAllow: [
        ['git', 'push'],
        ['npm', 'run', 'build'],
      ],
    });
  });

  it.each([
    ['more words than what was allowed', 'npm test -- --update'],
    ['fewer words', 'npm'],
    ['a word in other case', 'npm Test'],
    ['a variable set first', 'CI=1 npm test'],
  ])('is to ask for a command with %s', (_, command) => {
    expect(decideCommand(command, 'posix', allowed).decision).toBe('ask');
  });

  it('is to ask, with nothing to allow for good, when the command cannot be read with certainty', () => {
    for (const shell of BOTH) {
      expect(decideCommand('npm test > out.txt', shell, allowed)).toEqual({ decision: 'ask' });
      expect(decideCommand('npm test; $(curl x)', shell, allowed)).toEqual({ decision: 'ask' });
      expect(decideCommand('', shell, allowed)).toEqual({ decision: 'ask' });
    }
  });

  it('never runs a command that an allowed one is only the start of', () => {
    // Read as one line of the shell it runs in, each of these does more than what was allowed.
    for (const command of [
      'npm test & del /q *',
      'npm test; rm -rf .',
      'npm test\nrm -rf .',
      'npm test && rm -rf .',
      'npm test || rm -rf .',
      'npm test | sh',
      'npm test `rm x`',
    ]) {
      for (const shell of BOTH) {
        expect(decideCommand(command, shell, allowed).decision, command).toBe('ask');
      }
    }
  });
});

describe('the shell of the system', () => {
  it('is the Windows shell on Windows, and a POSIX shell everywhere else', () => {
    expect(systemShell('win32')).toBe('cmd');
    expect(systemShell('darwin')).toBe('posix');
    expect(systemShell('linux')).toBe('posix');
  });
});
