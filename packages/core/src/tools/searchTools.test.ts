import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SEARCH_LIMITS, listFilesTool, rulesFilesFinder, searchTextTool } from './searchTools.js';
import { SECRET_GLOBS, Workspace, holdsSecrets } from './workspace.js';

/**
 * The search program these tools run. The editor ships one; for the tests
 * its path is given in `ICODE_RG`. Without it the tests that search are
 * skipped, and where `ICODE_REQUIRE_RG` is set that is a failure.
 */
const program = process.env.ICODE_RG;

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
async function project(files: Readonly<Record<string, string>>) {
  const root = await mkdtemp(join(tmpdir(), 'icode-search-'));
  folders.push(root);
  for (const [name, content] of Object.entries(files)) {
    const parts = name.split('/');
    await mkdir(join(root, ...parts.slice(0, -1)), { recursive: true });
    await writeFile(join(root, ...parts), content);
  }
  const workspace = await Workspace.open([root]);
  const signal = new AbortController().signal;
  const search = searchTextTool(workspace, program ?? 'rg');
  const list = listFilesTool(workspace, program ?? 'rg');
  return {
    root,
    search,
    list,
    find: (input: Record<string, unknown>) => search.run(input, signal),
    files: (input: Record<string, unknown> = {}) => list.run(input, signal),
  };
}
const FILES = {
  'src/a.ts': 'export const alpha = 1;\nconst Beta = 2;\n',
  'src/deep/b.ts': 'import { alpha } from "../a";\nconsole.log(alpha);\n',
  'docs/notes.md': 'alpha is the first letter\n',
  '.github/workflow.yml': 'name: alpha\n',
  '.gitignore': 'ignored/\n',
  'ignored/c.ts': 'const alpha = 3;\n',
  '.env': 'ALPHA_KEY=alpha\n',
  'config/.env.local': 'alpha=1\n',
  'keys/server.pem': 'alpha\n',
  '.git/config': 'url = https://example.invalid/alpha\n',
  '.aws/credentials': 'alpha\n',
};
/** What no answer may hold, whatever is asked: names and content of files left out. */
const NEVER = ['.env', 'server.pem', 'ALPHA_KEY', '.git/', '.aws', 'example.invalid'];
/** Patterns of files a model could give to bring such files back. */
const REACHING = ['*', '**', '.env', '**/.env*', '*.pem', '.git/**', '**/config', '.aws/**', '.*'];
const sorted = (content: string) => content.split('\n').sort();

describe('the search program', () => {
  it('is there wherever it is required, so that no test is skipped unseen', () => {
    if (process.env.ICODE_REQUIRE_RG === '1') {
      expect(program).toEqual(expect.any(String));
    }
  });

  it('leaves out by pattern every name that is taken as holding secrets', () => {
    // Each pattern names what `holdsSecrets` or a secret folder names.
    for (const name of [
      '.env',
      '.env.local',
      '.netrc',
      'credentials.json',
      'secrets.yaml',
      'id_rsa',
      'id_ed25519.pub',
      'a.pem',
      'b.key',
    ]) {
      expect(holdsSecrets(name), name).toBe(true);
    }
    expect(SECRET_GLOBS.every((glob) => glob.startsWith('**/'))).toBe(true);
  });
});

// These tests start a program each time, which is slow on a machine that is busy.
describe.skipIf(program === undefined)('search_text', { timeout: 30_000 }, () => {
  it('finds the lines that match, each with its file and line number', async () => {
    const { find } = await project(FILES);

    const { content, failed } = await find({ pattern: 'alpha' });

    expect(failed).toBeUndefined();
    expect(sorted(content)).toEqual([
      './.github/workflow.yml:1:name: alpha',
      './docs/notes.md:1:alpha is the first letter',
      './src/a.ts:1:export const alpha = 1;',
      './src/deep/b.ts:1:import { alpha } from "../a";',
      './src/deep/b.ts:2:console.log(alpha);',
    ]);
  });

  it('does not search what the repository ignores, nor a file that usually holds secrets', async () => {
    const { find } = await project(FILES);

    const { content } = await find({ pattern: 'alpha', ignore_case: true });

    for (const hidden of ['ignored/', '.env', 'server.pem', 'ALPHA_KEY']) {
      expect(content).not.toContain(hidden);
    }
  });

  it.each(REACHING)(
    'does not search a file that usually holds secrets when the pattern of files is %s',
    async (glob) => {
      const { find } = await project(FILES);

      const { content } = await find({ pattern: 'alpha', ignore_case: true, glob });

      for (const hidden of NEVER) {
        expect(content, hidden).not.toContain(hidden);
      }
    },
  );

  it('gives an answer in its own words when it is stopped before it starts', async () => {
    const { search } = await project(FILES);
    const stopped = new AbortController();
    stopped.abort();

    expect(await search.run({ pattern: 'alpha' }, stopped.signal)).toMatchObject({
      content: 'Not searched: it was stopped before it ended.',
      failed: true,
    });
  });

  it('refuses to search a file that usually holds secrets when it is named', async () => {
    const { find } = await project(FILES);

    expect(await find({ pattern: 'alpha', path: '.env' })).toMatchObject({ failed: true });
    expect(await find({ pattern: 'alpha', path: '../elsewhere' })).toMatchObject({
      content: 'Not searched: the path is outside the workspace.',
      failed: true,
    });
  });

  it('narrows by a folder, by a pattern of files, by case, and by plain text', async () => {
    const { find } = await project(FILES);

    expect(sorted((await find({ pattern: 'alpha', path: 'src/deep' })).content)).toHaveLength(2);
    expect((await find({ pattern: 'alpha', glob: '*.md' })).content).toBe(
      './docs/notes.md:1:alpha is the first letter',
    );
    expect((await find({ pattern: 'beta' })).content).toBe('No line matches.');
    expect((await find({ pattern: 'beta', ignore_case: true })).content).toBe(
      './src/a.ts:2:const Beta = 2;',
    );
    expect((await find({ pattern: 'log(alpha)', literal: true })).content).toBe(
      './src/deep/b.ts:2:console.log(alpha);',
    );
  });

  it('returns the lines around a match when they are asked for', async () => {
    const { find } = await project({ 'a.txt': 'one\ntwo\nthree\nfour\nfive\n' });

    expect((await find({ pattern: 'three', context_lines: 1 })).content).toBe(
      './a.txt-2-two\n./a.txt:3:three\n./a.txt-4-four',
    );
  });

  it('tells the person in how many files the lines are, and which they are', async () => {
    const { find } = await project({ 'a.txt': 'needle\nneedle\n', 'b.txt': 'needle\n' });

    const { summary, output } = await find({ pattern: 'needle' });

    expect(summary).toBe('3 lines in 2 files');
    expect(sorted(output ?? '')).toEqual(['a.txt:1:needle', 'a.txt:2:needle', 'b.txt:1:needle']);
  });

  it('counts only what matches when the lines around are given as well', async () => {
    const { find } = await project({ 'a-3-b.txt': 'http://h:80:x\nneedle\nhttp://h:80:y\n' });

    const found = await find({ pattern: 'needle', context_lines: 1 });

    expect(found).toStrictEqual({
      content: './a-3-b.txt-1-http://h:80:x\n./a-3-b.txt:2:needle\n./a-3-b.txt-3-http://h:80:y',
      summary: '1 line',
      output: 'a-3-b.txt:2:needle',
    });
  });

  it('says that nothing matches, which is an answer and no failure', async () => {
    const { find } = await project(FILES);

    expect(await find({ pattern: 'no such text anywhere' })).toStrictEqual({
      content: 'No line matches.',
      summary: 'no line matches',
    });
  });

  it('stops at the most matches it gives, and says that there are more', async () => {
    const many = Array.from({ length: 150 }, (_, index) => `needle ${String(index)}`).join('\n');
    const { find } = await project({ 'a.txt': many });

    const { content } = await find({ pattern: 'needle' });

    const lines = content.split('\n');
    expect(lines).toHaveLength(SEARCH_LIMITS.maxMatches + 1);
    expect(lines.at(-1)).toContain('there are more matches');
    // The person is told that there are more than were taken.
    expect((await find({ pattern: 'needle' })).summary).toBe(
      `${String(SEARCH_LIMITS.maxMatches)}+ lines`,
    );
  });

  it('cuts a long line, and stays within the bytes it gives', async () => {
    const { find } = await project({ 'a.txt': `needle ${'x'.repeat(5000)}\n` });

    const { content } = await find({ pattern: 'needle' });

    expect(content.length).toBeLessThan(SEARCH_LIMITS.maxLineChars + 100);
    expect(Buffer.byteLength(content)).toBeLessThan(SEARCH_LIMITS.maxBytes);
  });

  it('takes a pattern that looks like an option as a pattern', async () => {
    const { find } = await project({ 'a.txt': 'use --files here\nnothing\n' });

    expect((await find({ pattern: '--files', literal: true })).content).toBe(
      './a.txt:1:use --files here',
    );
  });

  it('fails in words for a pattern that is no regular expression', async () => {
    const { find } = await project(FILES);

    const outcome = await find({ pattern: 'alpha(' });

    // In words of the tool: nothing the program wrote is passed on.
    expect(outcome).toMatchObject({
      content:
        'Not searched: the pattern is no regular expression that can be used. With literal set, a pattern is taken as plain text.',
      failed: true,
    });
  });

  it('does not follow a link out of the workspace', async (context) => {
    const { root, find } = await project(FILES);
    const outside = await mkdtemp(join(tmpdir(), 'icode-search-out-'));
    folders.push(outside);
    await writeFile(join(outside, 'private.txt'), 'alpha outside\n');
    try {
      await symlink(outside, join(root, 'escape'), 'junction');
    } catch (error) {
      if ((error as { code?: string }).code === 'EPERM') {
        context.skip();
      }
      throw error;
    }

    expect((await find({ pattern: 'alpha' })).content).not.toContain('outside');
  });

  it('words what it works on for the person', async () => {
    const { search, list } = await project({});

    expect(search.target?.({ pattern: 'alpha' })).toBe('alpha');
    expect(search.target?.({ pattern: 'alpha', path: 'src' })).toBe('alpha in src');
    for (const pattern of ['.', '.*', '.+', '^', '$', '^.*$']) {
      expect(search.target?.({ pattern, path: '.' })).toBe('any text in .');
    }
    // A dot as plain text, and patterns that only some lines match.
    expect(search.target?.({ pattern: '.', literal: true })).toBe('.');
    expect(search.target?.({ pattern: '^$' })).toBe('^$');
    expect(search.target?.({ pattern: '...' })).toBe('...');
    expect(list.target?.({})).toBeUndefined();
    expect(list.target?.({ pattern: '*.ts', path: 'src' })).toBe('*.ts in src');
  });

  it('checks its input before it runs', async () => {
    const { search } = await project({});

    expect(search.check?.({ pattern: 'a' })).toBeUndefined();
    expect(
      search.check?.({
        pattern: 'a',
        path: 'src',
        glob: '*.ts',
        literal: true,
        ignore_case: false,
        context_lines: 5,
      }),
    ).toBeUndefined();
    expect(search.check?.({})).toBe('pattern must be a text');
    expect(search.check?.({ pattern: 'a', glob: '!*.ts' })).toBe(
      'glob must be a pattern of files to search',
    );
    expect(search.check?.({ pattern: 'a', literal: 'yes' })).toBe('literal must be true or false');
    expect(search.check?.({ pattern: 'a', context_lines: 6 })).toBe(
      'context_lines must be a whole number from 0 to 5',
    );
    expect(search.check?.({ pattern: 'a', flags: '-uuu' })).toBe('there is no input named flags');
    expect(search.changes).toBe(false);
  });
});

// These tests start a program each time, which is slow on a machine that is busy.
describe.skipIf(program === undefined)('the rules files below a root', { timeout: 30_000 }, () => {
  it('are found at any depth, without those ignored or in hidden folders', async () => {
    const { root } = await project({
      'AGENTS.md': 'root',
      'packages/web/AGENTS.md': 'web',
      'packages/web/src/agents.md': 'src',
      'build/AGENTS.md': 'ignored',
      '.hidden/AGENTS.md': 'hidden',
      '.gitignore': 'build/\n',
    });

    const found = await rulesFilesFinder(program ?? 'rg')(root);

    expect([...(found ?? [])].sort()).toEqual([
      'AGENTS.md',
      'packages/web/AGENTS.md',
      'packages/web/src/agents.md',
    ]);
  });

  it('are nothing when the program cannot run', async () => {
    const { root } = await project({ 'a/AGENTS.md': 'a' });
    expect(await rulesFilesFinder(join(root, 'missing'))(root)).toBeUndefined();
  });
});

describe.skipIf(program === undefined)('list_files', { timeout: 30_000 }, () => {
  it('lists the files, the most recently changed first, without what is ignored or secret', async () => {
    const { root, files } = await project(FILES);
    const old = new Date('2020-01-01T00:00:00Z');
    await utimes(join(root, 'docs', 'notes.md'), old, old);
    const newest = new Date(Date.now() + 60_000);
    await utimes(join(root, 'src', 'deep', 'b.ts'), newest, newest);

    const { content } = await files();

    const names = content.split('\n');
    expect(names[0]).toBe('src/deep/b.ts');
    expect(names.at(-1)).toBe('docs/notes.md');
    expect([...names].sort()).toEqual([
      '.github/workflow.yml',
      '.gitignore',
      'docs/notes.md',
      'src/a.ts',
      'src/deep/b.ts',
    ]);
  });

  it.each(REACHING)(
    'does not list a file that usually holds secrets when the pattern is %s',
    async (pattern) => {
      const { files } = await project(FILES);

      const { content } = await files({ pattern });

      for (const hidden of NEVER) {
        expect(content, hidden).not.toContain(hidden);
      }
    },
  );

  it('lists the files of the folder of the workspace that the path is in', async () => {
    const { root } = await project(FILES);
    const second = await project({ 'lib/z.ts': 'const alpha = 9;\n' });
    const workspace = await Workspace.open([root, second.root]);
    const signal = new AbortController().signal;

    expect(
      await listFilesTool(workspace, program ?? 'rg').run(
        { path: join(second.root, 'lib') },
        signal,
      ),
    ).toStrictEqual({ content: 'lib/z.ts', summary: '1 file', output: 'lib/z.ts' });
    expect(
      await searchTextTool(workspace, program ?? 'rg').run(
        { pattern: 'alpha', path: second.root },
        signal,
      ),
    ).toStrictEqual({
      content: './lib/z.ts:1:const alpha = 9;',
      summary: '1 line',
      output: 'lib/z.ts:1:const alpha = 9;',
    });
  });

  it('leaves out the files of iCode itself, whatever is asked and wherever it starts', async () => {
    const { root } = await project({
      'work/a.ts': 'const alpha = 1;\n',
      'work/[own] {x}/chats/talk.jsonl': 'alpha\n',
      'work/[own] {x}/chats.db': 'alpha\n',
      'work/[own] {x} notes/b.ts': 'const alpha = 2;\n',
    });
    const workspace = await Workspace.open([root], undefined, join(root, 'work', '[own] {x}'));
    const signal = new AbortController().signal;
    const list = listFilesTool(workspace, program ?? 'rg');
    const search = searchTextTool(workspace, program ?? 'rg');

    for (const path of [undefined, 'work']) {
      for (const pattern of [undefined, '**', '*.jsonl', '**/chats/**', '*.ts']) {
        const at = path === undefined ? {} : { path };
        const names = await list.run(
          { ...at, ...(pattern === undefined ? {} : { pattern }) },
          signal,
        );
        const lines = await search.run(
          { ...at, pattern: 'alpha', ...(pattern === undefined ? {} : { glob: pattern }) },
          signal,
        );
        for (const { content } of [names, lines]) {
          expect(content, pattern).not.toMatch(/talk|chats/);
          if (pattern !== '*.jsonl' && pattern !== '**/chats/**') {
            expect(content, pattern).toContain('work/a.ts');
            expect(content, pattern).toContain('work/[own] {x} notes/b.ts');
          }
        }
      }
    }
    expect(await list.run({ path: 'work/[own] {x}' }, signal)).toMatchObject({ failed: true });
  });

  it('narrows by a pattern and by a folder', async () => {
    const { files } = await project(FILES);

    expect(sorted((await files({ pattern: '*.ts' })).content)).toEqual([
      'src/a.ts',
      'src/deep/b.ts',
    ]);
    expect((await files({ path: 'docs' })).content).toBe('docs/notes.md');
    expect(await files({ pattern: '*.rs' })).toStrictEqual({
      content: 'No file matches.',
      summary: 'no file matches',
    });
    expect(await files({ path: '../elsewhere' })).toMatchObject({ failed: true });
  });

  it('stops at the most names it gives, and says that there are more', async () => {
    const many = Object.fromEntries(
      Array.from({ length: SEARCH_LIMITS.maxFiles + 20 }, (_, index) => [
        `f/${String(index)}.txt`,
        'x',
      ]),
    );
    const { files } = await project(many);

    const lines = (await files()).content.split('\n');

    expect(lines).toHaveLength(SEARCH_LIMITS.maxFiles + 1);
    expect(lines.at(-1)).toContain('there are more files');
  });

  it('checks its input before it runs', async () => {
    const { list } = await project({});

    expect(list.check?.({})).toBeUndefined();
    expect(list.check?.({ pattern: '*.ts', path: 'src' })).toBeUndefined();
    expect(list.check?.({ pattern: '!*.ts' })).toBe('pattern must be a pattern of files to list');
    expect(list.check?.({ path: 7 })).toBe('path must be a text');
    expect(list.check?.({ depth: 2 })).toBe('there is no input named depth');
  });
});
