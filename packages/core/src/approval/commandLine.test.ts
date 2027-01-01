import { describe, expect, it } from 'vitest';
import { type CommandShell, commandLine } from './commandLine.js';

const BOTH: readonly CommandShell[] = ['posix', 'cmd'];

describe('the parts of a command line', () => {
  it('are its plain commands, each as the words the shell passes on', () => {
    for (const shell of BOTH) {
      expect(commandLine('npm test', shell)?.parts).toEqual([['npm', 'test']]);
      expect(commandLine('  npm\ttest  ', shell)?.parts).toEqual([['npm', 'test']]);
      expect(commandLine('npm test && git status', shell)?.parts).toEqual([
        ['npm', 'test'],
        ['git', 'status'],
      ]);
      expect(commandLine('a||b|c', shell)?.parts).toEqual([['a'], ['b'], ['c']]);
      expect(commandLine('node --max-old-space-size=4096 ./a/b.js', shell)?.parts).toEqual([
        ['node', '--max-old-space-size=4096', './a/b.js'],
      ]);
    }
  });

  it('are joined by a semicolon in a POSIX shell only, and by one ampersand in the Windows shell only', () => {
    expect(commandLine('a; b', 'posix')?.parts).toEqual([['a'], ['b']]);
    expect(commandLine('a; b', 'cmd')?.parts).toBeUndefined();
    expect(commandLine('a & b', 'cmd')?.parts).toEqual([['a'], ['b']]);
    // In a POSIX shell this would leave a running in the background.
    expect(commandLine('a & b', 'posix')?.parts).toBeUndefined();
  });

  it('take a quoted stretch as part of one word, with the quotes gone', () => {
    for (const shell of BOTH) {
      expect(commandLine('git commit -m "fix: a b (c) & d"', shell)?.parts).toEqual([
        ['git', 'commit', '-m', 'fix: a b (c) & d'],
      ]);
      expect(commandLine('echo a"b c"d ""', shell)?.parts).toEqual([['echo', 'ab cd', '']]);
    }
    expect(commandLine("echo 'a | b' \"it's\"", 'posix')?.parts).toEqual([
      ['echo', 'a | b', "it's"],
    ]);
    // The Windows shell has no single quotes: this would be three words and a pipe.
    expect(commandLine("echo 'a | b'", 'cmd')?.parts).toBeUndefined();
    expect(commandLine('echo "it\'s"', 'cmd')?.parts).toBeUndefined();
  });

  it('take a backslash as part of a path in the Windows shell only', () => {
    expect(commandLine('type src\\a.ts', 'cmd')?.parts).toEqual([['type', 'src\\a.ts']]);
    expect(commandLine('cat src\\a.ts', 'posix')?.parts).toBeUndefined();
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
      expect(commandLine(command, shell)?.parts).toBeUndefined();
    }
  });
});
