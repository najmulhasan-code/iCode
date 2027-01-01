import type { CodeHighlighterPlugin } from '@streamdown/code';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let page: typeof import('../webview/grammars.mjs');
beforeAll(async () => {
  page = await import('../webview/grammars.mjs');
});

const MODULES = join(__dirname, '..', '..', '..', 'node_modules');
const notices = readFileSync(join(__dirname, '..', 'THIRD_PARTY_GRAMMARS.md'), 'utf8').replaceAll(
  '\r\n',
  '\n',
);

const grammar = (name: string): string => `/n/node_modules/@shikijs/langs/dist/${name}.mjs`;
const theme = (name: string): string => `/n/node_modules/@shikijs/themes/dist/${name}.mjs`;

describe('the grammars of the chat page', () => {
  it('are each named with a license that lets them be here, and none that is left out is', () => {
    const named = page.grammarsNamed();
    expect(named.size).toBeGreaterThan(200);
    expect(page.grammarProblems([...named.keys()].map(grammar))).toEqual([]);
    expect(Object.keys(page.LEFT_OUT).filter((name) => named.has(name))).toEqual([]);
  });

  it('are each credited to where they were made, also those the editor only holds', () => {
    const held = [...page.grammarsNamed()]
      .filter(([, { source }]) => source.startsWith('https://github.com/microsoft/vscode/'))
      .map(([name]) => name);
    expect(held.length).toBeGreaterThan(50);
    const made = new Map(
      [...notices.matchAll(/^- `([^`]+)` from <(https:[^>]+)>$/gm)].map(([, name, from]) => [
        name,
        from,
      ]),
    );
    for (const name of held) {
      expect(made.get(name), name).toMatch(/^https:\/\/github\.com\/(?!microsoft\/vscode\/)/);
    }
  });

  it('are each named once, with the words of the license under the name', () => {
    const parts = notices.split(/^(?=## [^\n]*\n\n- `)/m).slice(1);
    const names = parts.flatMap((part) =>
      [...part.matchAll(/^- `([^`]+)`: /gm)].map(([, name]) => name),
    );
    expect(names).toHaveLength(page.grammarsNamed().size);
    expect(new Set(names).size).toBe(names.length);
    const bare = parts.filter((part) => !/^(```text\n *\S|.*Mozilla Public License)/m.test(part));
    expect(bare.map((part) => part.slice(0, part.indexOf('\n')))).toEqual([]);
  });

  it('have no notice with the mail address of a person', () => {
    // As an address is written, and as it is spelled out: name at place dot com.
    const written = /[^\s<(`]+@[\w-]+(\.[\w-]+)+/;
    const spelled = /\w\W+at\W+[\w-]+(\W+dot\W+\w+)+/i;
    expect('someone@example.com').toMatch(written);
    expect('<someone at example dot com>').toMatch(spelled);
    expect('someone [at] example [dot] com').toMatch(spelled);
    const found = notices
      .split(/^(?=## )/m)
      .filter((part) => written.test(part) || spelled.test(part))
      .map((part) => part.slice(0, part.indexOf('\n')));
    expect(found).toEqual([]);
  });

  it('are those whose licenses were read: a new version means to read them again', () => {
    const { version } = JSON.parse(
      readFileSync(join(MODULES, '@shikijs', 'langs', 'package.json'), 'utf8'),
    ) as { version: string };
    const read = [...notices.matchAll(/version\s+(\d+\.\d+\.\d+)\s+of\s+`@shikijs\/langs`/g)];
    // The parts on the grammars that name where their changed form can be had.
    const changed = [...notices.matchAll(/`@shikijs\/langs`,\s+version\s+(\d+\.\d+\.\d+)/g)];
    expect(read.map(([, one]) => one)).toEqual([version]);
    expect(changed.map(([, one]) => one)).toEqual([version, version]);
  });

  it('are kept to by the build of the page', async () => {
    const { loadConfigFromFile } = await import('vite');
    const loaded = await loadConfigFromFile(
      { command: 'build', mode: 'production' },
      join(__dirname, '..', 'vite.webview.config.mjs'),
      undefined,
      undefined,
      undefined,
      'native',
    );
    const names = (loaded?.config.plugins ?? [])
      .flat()
      .map((plugin) => (plugin && 'name' in plugin ? plugin.name : undefined));
    expect(names).toContain(page.grammars().name);
  });

  it('stop the build when one comes back, has no notice or is under another license', () => {
    const named = page.grammarsNamed('- `css`: MIT, <https://example.com/css>');
    const all = [grammar('css'), theme('light-plus'), theme('dark-plus')];
    expect(page.grammarProblems(all, named)).toEqual([]);
    expect(page.grammarProblems([...all, grammar('nginx')], named)).toEqual([
      'the grammar nginx is included and has no notice',
    ]);
    // As the paths of Windows are written too.
    const onWindows = grammar('nginx').replaceAll('/', '\\');
    expect(page.grammarProblems([...all, onWindows], named)).toHaveLength(1);
    expect(page.grammarProblems([...all, theme('aurora-x')], named)).toEqual([
      'the theme aurora-x is included',
    ]);
    expect(
      page.grammarProblems(
        [...all, grammar('v')],
        new Map([...named, ['v', { license: 'GPL-2.0', source: '' }]]),
      ),
    ).toEqual(['the grammar v is under GPL-2.0']);
    expect(page.grammarProblems([], named)).toEqual([
      'the grammar css has a notice and is not included',
    ]);
  });

  it('stop the build when one has to name its source and does not name the very file', () => {
    const themes = [theme('light-plus'), theme('dark-plus')];
    const problems = (line: string): string[] =>
      page.grammarProblems([...themes, grammar('hcl')], page.grammarsNamed(line));
    const file = `https://github.com/one/two/blob/${'0a'.repeat(20)}/hcl.json`;
    expect(problems(`- \`hcl\`: MPL-2.0, <${file}>`)).toEqual([]);
    for (const line of [
      '- `hcl`: MPL-2.0',
      '- `hcl`: MPL-2.0, <>',
      '- `hcl`: MPL-2.0, <https://github.com/one/two>',
      '- `hcl`: MPL-2.0, <https://github.com/one/two/blob/main/hcl.json>',
    ]) {
      expect(problems(line), line).toEqual(['the grammar hcl has no address of its source']);
    }
  });
});

describe('the colours of code', () => {
  const folder = mkdtempSync(join(tmpdir(), 'icode-colours-'));
  let code: CodeHighlighterPlugin;

  // The highlighter is joined as in the build of the page, and then used.
  beforeAll(async () => {
    const { build } = await import('vite');
    await build({
      configFile: false,
      root: join(__dirname, '..', 'webview'),
      logLevel: 'error',
      plugins: [page.grammars()],
      ssr: { noExternal: true },
      build: {
        ssr: true,
        outDir: folder,
        minify: false,
        rolldownOptions: {
          input: '@streamdown/code',
          output: { entryFileNames: 'highlighter.mjs', chunkFileNames: '[name]-[hash].mjs' },
        },
      },
    });
    ({ code } = (await import(
      /* @vite-ignore */ pathToFileURL(join(folder, 'highlighter.mjs')).href
    )) as { code: CodeHighlighterPlugin });
  }, 60_000);
  afterAll(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The text of a piece of code once it is coloured, and how many colours it has. */
  async function coloured(language: string, text: string) {
    // A failure is only written there, and the answer would never come.
    const failure = new Promise<never>((_, fail) => {
      vi.spyOn(console, 'error').mockImplementation((...words: unknown[]) => {
        fail(new Error(words.map(String).join(' ')));
      });
    });
    const answer = new Promise<ReturnType<CodeHighlighterPlugin['highlight']>>((done) => {
      const now = code.highlight(
        // The page passes on whatever name the reply gives a language.
        { code: text, language: language as 'css', themes: ['light-plus', 'dark-plus'] },
        done,
      );
      if (now !== null) {
        done(now);
      }
    });
    const lines = (await Promise.race([answer, failure]))?.tokens ?? [];
    return {
      text: lines.map((line) => line.map(({ content }) => content).join('')).join('\n'),
      colours: new Set(lines.flat().map(({ htmlStyle }) => JSON.stringify(htmlStyle))).size,
    };
  }

  it.each([
    ['ts', 'const one: number = 1; // one'],
    ['bird2', 'router id 10.0.0.1; # done'],
    ['bird', 'router id 10.0.0.1; # done'],
    ['hcl', 'one = "one" # done'],
    ['terraform', 'variable "one" {} # done'],
    ['tf', 'variable "one" {} # done'],
    ['dotenv', 'ONE="one" # done'],
    // These can hold code of a language that is left out.
    ['cpp', 'int main() { return 0; } // done'],
    ['elm', 'main = text "one" -- done'],
    ['http', 'GET /one HTTP/1.1\nHost: here'],
    ['nim', 'let one = "one" # done'],
    ['ruby', 'one = "one" # done'],
  ])('are there for %s', async (language, text) => {
    const shown = await coloured(language, text);
    expect(shown.text).toBe(text);
    expect(shown.colours).toBeGreaterThan(1);
  });

  it('are left out for each language without its grammar, and the code is whole', async () => {
    const text = 'let one = "one"; # { 1 }\n-- done';
    // By another name of such a language too.
    for (const language of [...Object.keys(page.LEFT_OUT), 'gql']) {
      expect(await coloured(language, text), language).toEqual({ text, colours: 1 });
    }
  });
});
