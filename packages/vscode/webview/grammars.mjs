// Decides which grammars and colour themes come into the chat page. The code
// highlighter brings those of every language it knows, and each is the work
// of its own authors under a license of its own. A grammar is included only
// when THIRD_PARTY_GRAMMARS.md names it with its notice. The two themes are
// those of the editor.
import { readFileSync } from 'node:fs';
import { URL, fileURLToPath } from 'node:url';
import { bundledLanguagesInfo } from 'shiki/langs';

const NOTICES = fileURLToPath(new URL('../THIRD_PARTY_GRAMMARS.md', import.meta.url));

/** The licenses that let a grammar be part of this package with no more than its notice. */
const PERMISSIVE = new Set([
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'MIT',
  // The terms of the bundles of the TextMate editor: any use, with no condition.
  'TextMate',
]);

/**
 * The licenses that hold for the files they are given to, and leave the rest
 * of the package its own. They ask that whoever gets the package is told
 * where the source of those files can be had, so the notice of such a
 * grammar has the address of its source.
 */
const WITH_SOURCE = new Set(['MPL-2.0']);

/** The address of one file as it was at one time: a branch would move on from what is included. */
const SOURCE_FILE = /^https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[0-9a-f]{40}\/.+$/;

/**
 * The grammars that are not included. Code in these languages is shown
 * without colours. Some have a license that asks to share the work they are in.
 * Some have none at their source. Of the others the license was read only in
 * another repository than the one they come from: once it is read at their
 * source, they can come back with their notice. The last ones have a notice
 * with the mail address of a person in it, which this repository keeps out.
 */
export const LEFT_OUT = {
  ada: 'GPL-3.0',
  gnuplot: 'GPL-3.0',
  nginx: 'GPL-3.0',
  org: 'GPL-3.0',
  racket: 'GPL-3.0',
  ahk2: 'LGPL-3.0',
  dax: 'none',
  'dream-maker': 'none',
  glsl: 'none',
  tcl: 'none',
  clarity: 'not confirmed',
  dotenv: 'not confirmed',
  graphql: 'not confirmed',
  mdc: 'not confirmed',
  scheme: 'not confirmed',
  surrealql: 'not confirmed',
  talonscript: 'not confirmed',
  'actionscript-3': 'notice with an address',
  haml: 'notice with an address',
  mdx: 'notice with an address',
  viml: 'notice with an address',
};

const THEMES = ['light-plus', 'dark-plus'];

/** The grammars a file of notices names, each with its license and the address of its source. */
export function grammarsNamed(text = readFileSync(NOTICES, 'utf8')) {
  return new Map(
    [...text.matchAll(/^- `([^`]+)`: ([^,\n]+)(?:, <([^>\n]*)>)?$/gm)].map(
      ([, id, license, source = '']) => [id, { license, source }],
    ),
  );
}

/** What is wrong with the grammars and themes a build joined, or nothing. */
export function grammarProblems(modules, named = grammarsNamed()) {
  const parts = modules.flatMap((id) => {
    const found = /@shikijs[\\/](langs|themes)[\\/]dist[\\/]([^\\/?]+)\.mjs/.exec(id);
    return found === null ? [] : [{ kind: found[1], name: found[2] }];
  });
  const joined = new Set(parts.filter(({ kind }) => kind === 'langs').map(({ name }) => name));
  return [
    ...[...named]
      .filter(([, { license }]) => !PERMISSIVE.has(license) && !WITH_SOURCE.has(license))
      .map(([name, { license }]) => `the grammar ${name} is under ${license}`),
    ...[...named]
      .filter(([, { license, source }]) => WITH_SOURCE.has(license) && !SOURCE_FILE.test(source))
      .map(([name]) => `the grammar ${name} has no address of its source`),
    ...[...joined]
      .filter((name) => !named.has(name))
      .map((name) => `the grammar ${name} is included and has no notice`),
    ...[...named.keys()]
      .filter((name) => !joined.has(name))
      .map((name) => `the grammar ${name} has a notice and is not included`),
    ...parts
      .filter(({ kind, name }) => kind === 'themes' && !THEMES.includes(name))
      .map(({ name }) => `the theme ${name} is included`),
  ];
}

const HIGHLIGHTER = '\0icode:highlighter';
const NO_GRAMMAR = '\0icode:no-grammar:';

/** The highlighter with the languages that are included, in the place of the one with all of them. */
function highlighter() {
  const languages = bundledLanguagesInfo
    .filter(({ id }) => !Object.hasOwn(LEFT_OUT, id))
    .map(
      ({ id, name, aliases = [] }) =>
        `{ ...${JSON.stringify({ id, name, aliases })}, import: () => import(${JSON.stringify(`@shikijs/langs/${id}`)}) }`,
    );
  const themes = THEMES.map((id) => `'${id}': () => import('@shikijs/themes/${id}')`);
  return `
    import { createBundledHighlighter } from '@shikijs/core';
    import { createJavaScriptRegexEngine } from '@shikijs/engine-javascript';
    export const bundledLanguagesInfo = [${languages.join(',\n')}];
    export const bundledLanguages = Object.fromEntries(
      bundledLanguagesInfo.flatMap((one) => [one.id, ...one.aliases].map((name) => [name, one.import])),
    );
    export const createHighlighter = createBundledHighlighter({
      langs: bundledLanguages,
      themes: { ${themes.join(', ')} },
      engine: () => createJavaScriptRegexEngine(),
    });
  `;
}

/** The part of the page's build that keeps to the grammars named with a notice. */
export function grammars() {
  /** A file of the highlighter itself, from which its packages are found. */
  let inside;
  return {
    name: 'icode-grammars',
    enforce: 'pre',
    async resolveId(id, importer) {
      if (id === 'shiki') {
        inside = (await this.resolve('shiki/langs', importer, { skipSelf: true }))?.id;
        return HIGHLIGHTER;
      }
      if (importer === HIGHLIGHTER) {
        return this.resolve(id, inside, { skipSelf: true });
      }
      // A language that can hold code of another one asks for its grammar,
      // and does not load without one of that name. An empty one serves.
      const inner = /^\.\/([^/]+)\.mjs$/.exec(id)?.[1];
      return inner !== undefined &&
        Object.hasOwn(LEFT_OUT, inner) &&
        /@shikijs[\\/]langs[\\/]/.test(importer ?? '')
        ? NO_GRAMMAR + inner
        : undefined;
    },
    load(id) {
      if (id === HIGHLIGHTER) {
        return highlighter();
      }
      if (id.startsWith(NO_GRAMMAR)) {
        const name = id.slice(NO_GRAMMAR.length);
        return `export default [${JSON.stringify({ name, scopeName: `source.${name}`, patterns: [], repository: {} })}];`;
      }
      return undefined;
    },
    generateBundle(_options, bundle) {
      const problems = grammarProblems(
        Object.values(bundle).flatMap((part) => (part.type === 'chunk' ? part.moduleIds : [])),
      );
      if (problems.length > 0) {
        this.error(`THIRD_PARTY_GRAMMARS.md and the page differ:\n${problems.join('\n')}`);
      }
    },
  };
}
