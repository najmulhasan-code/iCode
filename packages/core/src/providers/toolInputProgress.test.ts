import { describe, expect, it } from 'vitest';
import {
  INPUT_PROGRESS_MS,
  InputWatch,
  TAIL,
  inputProgress as progressOf,
} from './toolInputProgress.js';

/** What is told but the last lines, which have tests of their own. */
function inputProgress(name: string, raw: string): object {
  const told: { tail?: string } = { ...progressOf(name, raw) };
  delete told.tail;
  return told;
}

describe('what the unfinished input of a request tells', () => {
  it('tells the target once its text is written whole, and not before', () => {
    expect(inputProgress('create_file', '{"path": "src/scoo')).toStrictEqual({});
    expect(inputProgress('create_file', '{"path": "src/scooter.js"')).toStrictEqual({
      target: 'src/scooter.js',
    });
    expect(inputProgress('run_command', '{"command":"npm test","background":fal')).toStrictEqual({
      target: 'npm test',
    });
    expect(inputProgress('read_file', ' {\n  "path" : "a.ts"\n}')).toStrictEqual({
      target: 'a.ts',
    });
  });

  it('counts the lines of the content written so far, a last line without an end too', () => {
    const start = '{"path":"a.js","content":"';
    expect(inputProgress('create_file', start)).toStrictEqual({ target: 'a.js', lines: 0 });
    expect(inputProgress('create_file', `${start}one`)).toStrictEqual({ target: 'a.js', lines: 1 });
    expect(inputProgress('create_file', `${start}one\\n`)).toMatchObject({ lines: 1 });
    expect(inputProgress('create_file', `${start}one\\ntwo`)).toMatchObject({ lines: 2 });
    expect(inputProgress('create_file', `${start}one\\r\\ntwo\\r\\n"}`)).toMatchObject({
      lines: 2,
    });
    // The new text of an edit is counted, and the text it replaces is not.
    expect(
      inputProgress('edit_file', '{"path":"a.js","old_text":"1\\n2\\n3","new_text":"x\\ny'),
    ).toStrictEqual({ target: 'a.js', lines: 2 });
  });

  it('counts content that is written before the path, and then has no target yet', () => {
    expect(inputProgress('create_file', '{"content":"one\\ntwo\\n","pa')).toStrictEqual({
      lines: 2,
    });
    expect(inputProgress('create_file', '{"content":"one\\ntwo\\n","path":"a.js"}')).toStrictEqual({
      target: 'a.js',
      lines: 2,
    });
  });

  it('reads escapes as what they stand for', () => {
    // A quote and a backslash in a text do not end it, and are no line ends.
    expect(
      inputProgress('run_command', '{"command":"echo \\"a\\\\n\\" > \\u0041\\u00e9.txt"}'),
    ).toStrictEqual({ target: 'echo "a\\n" > Aé.txt' });
    expect(inputProgress('create_file', '{"content":"say \\"hi\\"\\\\n still one')).toStrictEqual({
      lines: 1,
    });
    // A line end written by its number counts, and a character of two halves is kept whole.
    expect(inputProgress('create_file', '{"content":"one\\u000atwo\\u000A')).toStrictEqual({
      lines: 2,
    });
    expect(inputProgress('read_file', '{"path":"\\ud83d\\ude00.md"}')).toStrictEqual({
      target: '\u{1f600}.md',
    });
  });

  it('stops before an escape that is cut off, and counts it once it is whole', () => {
    const start = '{"content":"one';
    for (const cut of ['\\', '\\u', '\\u00', '\\u000']) {
      expect(inputProgress('create_file', start + cut)).toStrictEqual({ lines: 1 });
    }
    expect(inputProgress('create_file', `${start}\\ntwo`)).toStrictEqual({ lines: 2 });
    expect(inputProgress('read_file', '{"path":"a.ts\\')).toStrictEqual({});
  });

  it('looks only at the fields of the input itself, and at the first of a name', () => {
    expect(
      inputProgress(
        'read_file',
        '{"more":{"path":"inner.ts","list":[1,"]}",{"a":null}]},"n":-1.5e3,"path":"outer.ts","path":"late.ts"}',
      ),
    ).toStrictEqual({ target: 'outer.ts' });
    // A value that is no text names nothing.
    expect(inputProgress('read_file', '{"path":7,"x":true}')).toStrictEqual({});
    expect(inputProgress('read_file', '{"more":{"path":"inner.ts"')).toStrictEqual({});
  });

  it('shows no lines of a file that is named twice, or by a way back up', () => {
    const lines = '"content":"KEY=1\\n"';
    expect(inputProgress('create_file', `{"path":"a.ts",${lines},"path":".env"}`)).toStrictEqual({
      target: 'a.ts',
      lines: 1,
    });
    // From the moment the second name begins.
    expect(inputProgress('create_file', `{"path":"a.ts",${lines},"path":".`)).toStrictEqual({
      target: 'a.ts',
      lines: 1,
    });
    expect(inputProgress('create_file', `{"path":"keys/../a.ts",${lines}}`)).toStrictEqual({
      target: 'keys/../a.ts',
      lines: 1,
    });
  });

  it('tells nothing of a tool that is not watched, and does not keep a long target whole', () => {
    expect(inputProgress('search_text', '{"path":"src","pattern":"x"}')).toStrictEqual({});
    expect(inputProgress('constructor', '{"path":"src"}')).toStrictEqual({});
    const long = inputProgress('run_command', `{"command":"${'x'.repeat(5000)}"}`);
    expect(long).toStrictEqual({ target: 'x'.repeat(1000) });
  });

  it('never throws, whatever the text is and wherever it ends', () => {
    const whole =
      '{"path":"dir/a\\u00e9\\"b.js","n":[1,{"k":"v\\n"}],"content":"one\\ntwo\\\\\\n\\u000athree","z":null}';
    let lines = 0;
    for (let end = 0; end <= whole.length; end += 1) {
      const told = progressOf('create_file', whole.slice(0, end));
      // The count only grows as more is written.
      expect(told.lines ?? 0).toBeGreaterThanOrEqual(lines);
      lines = told.lines ?? 0;
    }
    expect(inputProgress('create_file', whole)).toStrictEqual({
      target: 'dir/aé"b.js',
      lines: 4,
    });
    for (const odd of [
      '',
      '   ',
      'null',
      '[1,2]',
      '"text"',
      '{',
      '{,',
      '{"',
      '{"a"',
      '{"a":',
      '}{',
    ]) {
      expect(inputProgress('create_file', odd)).toStrictEqual({});
    }
    expect(inputProgress('create_file', '{"content":"\\uZZZZa\\qb')).toStrictEqual({ lines: 1 });
  });
});

describe('the last lines of a file being written', () => {
  const tail = (name: string, raw: string) => progressOf(name, raw).tail;

  it('are told as they stand in the file, of a new file and of an edit', () => {
    const start = '{"path":"a.js","content":"';
    expect(tail('create_file', start)).toBeUndefined();
    expect(tail('create_file', `${start}let a = \\"1\\";\\r\\n\\tlet \\u0062`)).toBe(
      'let a = "1";\n\tlet b',
    );
    // After a line end no line has begun yet, and an empty line is a line.
    expect(tail('create_file', `${start}one\\n\\n`)).toBe('one\n');
    expect(
      tail('edit_file', '{"path":"a.js","old_text":"old","new_text":"new\\nmore","x":1}'),
    ).toBe('new\nmore');
  });

  it('are a few, each cut, however long the file and its lines are', () => {
    const many = Array.from({ length: 900 }, (_, at) => `line ${String(at + 1)}`);
    const told = tail('create_file', JSON.stringify({ path: 'a.js', content: many.join('\n') }));
    expect(told).toBe(many.slice(-TAIL.lines).join('\n'));

    const long = '\u{1f600}'.repeat(TAIL.chars);
    const cut = tail('create_file', JSON.stringify({ path: 'a.js', content: `x${long}\nend` }));
    // Cut between two characters, never inside one.
    expect(cut).toBe(`x${'\u{1f600}'.repeat(TAIL.chars / 2 - 1)}\nend`);
  });

  it.each([
    '.env',
    'app/.ENV.local',
    'C:\\\\work\\\\.env. ',
    '.env::$DATA',
    'keys/server.pem',
    '.ssh/config',
    '.git/config',
    'x'.repeat(1200),
  ])(
    'are never told of a file that usually holds secrets, or whose name is not known: %s',
    (path) => {
      expect(tail('create_file', `{"path":"${path}","content":"KEY=1`)).toBeUndefined();
      // The rest is told as of any file.
      expect(progressOf('create_file', `{"path":"${path}","content":"KEY=1`).lines).toBe(1);
    },
  );

  it('are not told before the file is named', () => {
    expect(tail('create_file', '{"content":"KEY=1\\n","path":".en')).toBeUndefined();
    expect(tail('create_file', '{"content":"KEY=1\\n","path":".env"}')).toBeUndefined();
    expect(tail('create_file', '{"content":"a = 1\\n","path":"a.py"}')).toBe('a = 1');
  });
});

describe('the watch on a growing input', () => {
  /** A watch with a clock that the test moves. */
  const watched = (name: string) => {
    const clock = { ms: 0 };
    return { clock, watch: new InputWatch(name, () => clock.ms) };
  };

  it('tells at most once in the time between two tellings, counted from the start', () => {
    const { clock, watch } = watched('create_file');
    const start = '{"path":"a.js","content":"';
    clock.ms = INPUT_PROGRESS_MS - 1;
    expect(watch.grown(`${start}one`)).toBeUndefined();
    clock.ms = INPUT_PROGRESS_MS;
    expect(watch.grown(`${start}one\\ntwo`)).toStrictEqual({
      target: 'a.js',
      lines: 2,
      tail: 'one\ntwo',
    });
    clock.ms = 2 * INPUT_PROGRESS_MS - 1;
    expect(watch.grown(`${start}one\\ntwo\\nthree`)).toBeUndefined();
    clock.ms = 2 * INPUT_PROGRESS_MS;
    expect(watch.grown(`${start}one\\ntwo\\nthree\\nfour`)).toStrictEqual({
      target: 'a.js',
      lines: 4,
      tail: 'one\ntwo\nthree\nfour',
    });
    // A line that only grows longer is told as well.
    clock.ms = 3 * INPUT_PROGRESS_MS;
    expect(watch.grown(`${start}one\\ntwo\\nthree\\nfour more`)?.tail).toMatch(/four more$/);
  });

  it('tells nothing that it told last, and nothing while there is nothing to tell', () => {
    const { clock, watch } = watched('create_file');
    clock.ms = 1000;
    expect(watch.grown('{"pa')).toBeUndefined();
    clock.ms = 2000;
    expect(watch.grown('{"path":"a.js"')).toStrictEqual({ target: 'a.js' });
    clock.ms = 3000;
    expect(watch.grown('{"path":"a.js","con')).toBeUndefined();
  });

  it('tells the last of a whole input whatever the time, once', () => {
    const { watch } = watched('create_file');
    const whole = '{"path":"a.js","content":"one\\ntwo\\n"}';
    expect(watch.grown(whole)).toBeUndefined();
    expect(watch.whole(whole)).toStrictEqual({ target: 'a.js', lines: 2, tail: 'one\ntwo' });
    expect(watch.whole(whole)).toBeUndefined();
  });

  it('tells nothing of a tool that is not watched', () => {
    const { clock, watch } = watched('list_files');
    clock.ms = 1000;
    expect(watch.grown('{"path":"src"}')).toBeUndefined();
    expect(watch.whole('{"path":"src"}')).toBeUndefined();
  });
});
