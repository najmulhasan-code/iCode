import type { Mistake } from '../messages';

/**
 * Runs the code of a scene, and finds the place of a mistake in it.
 *
 * It runs as a module of its own, so every name in it is free to use, also
 * the names that are given to it. A module without an address can load no
 * other one. Its imports from Three.js become names out of `THREE`, which has
 * the same things.
 */

/** How the browser calls the code in its messages. */
const FILE = 'scene.js';
const LIBRARY = /^three(?:$|\/)/;
const IMPORT = /(?<=^|;)[ \t]*import\s+(?:([\w$*{}\s,]+?)\s+from\s*)?(['"])([^'"\n]+)\2[ \t]*;?/gm;

/** A mistake that is found before the code runs. */
export class CodeMistake extends Error {
  readonly mistake: Mistake;

  constructor(mistake: Mistake) {
    super(mistake.text);
    this.mistake = mistake;
  }
}

function lineAt(code: string, at: number): number {
  return code.slice(0, at).split('\n').length;
}

/** The names of one import, as names out of `THREE`. */
function namesFrom(names: string, line: number, library: object): string {
  const said: string[] = [];
  const all = /\*\s*as\s+([\w$]+)/.exec(names)?.[1];
  if (all !== undefined && all !== 'THREE') {
    said.push(`const ${all} = THREE;`);
  }
  const parts = /\{([^}]*)\}/.exec(names)?.[1] ?? '';
  for (const part of parts.split(',')) {
    const [, name, own] = /^\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part) ?? [];
    if (name === undefined) {
      continue;
    }
    if (!(name in library)) {
      throw new CodeMistake({ kind: 'ImportError', text: `${name} is not available here`, line });
    }
    said.push(`const ${own ?? name} = THREE.${name};`);
  }
  return said.join(' ');
}

/** The code with its imports replaced, every line at its place. */
export function withoutImports(code: string, library: object): string {
  return code.replace(
    IMPORT,
    (whole: string, names: string | undefined, _mark, from: string, at) => {
      const line = lineAt(code, (at as number) + whole.length - whole.trimStart().length);
      if (!LIBRARY.test(from)) {
        const text = `only Three.js can be imported here, not "${from}"`;
        throw new CodeMistake({ kind: 'ImportError', text, line });
      }
      return namesFrom(names ?? '', line, library) + '\n'.repeat(whole.split('\n').length - 1);
    },
  );
}

/** Runs code that `withoutImports` made ready, and calls back when it has run to its end. */
export function runCode(
  code: string,
  allow: (script: string) => string,
  nonce: string,
  done: () => void,
): void {
  const end = `end${crypto.randomUUID().replaceAll('-', '')}`;
  Object.defineProperty(window, end, { value: done });
  const script = document.createElement('script');
  script.type = 'module';
  script.nonce = nonce;
  script.textContent = allow(`${code}\n;window.${end}();\n//# sourceURL=${FILE}`);
  document.head.append(script);
}

/**
 * What went wrong, in a few words, and where in the code.
 *
 * @param ran Whether the code ran at all. If not, it cannot be read as code.
 */
export function mistakeOf(error: unknown, code: string, ran: boolean, event?: ErrorEvent): Mistake {
  const {
    name,
    message,
    stack = '',
  } = error instanceof Error ? error : { name: 'Error', message: String(error) };
  const named = new RegExp(`${FILE.replace('.', '\\.')}:(\\d+)`).exec(stack)?.[1];
  // Code that cannot be read has no name yet.
  const unread = !ran && name === 'SyntaxError';
  const here = event !== undefined && (unread || event.filename.endsWith(FILE));
  const line = here ? event.lineno : Number(named ?? 0);
  const last = code.split('\n').length;
  const mistake = {
    kind: /^\w{1,40}$/.test(name) ? name : 'Error',
    // The browser puts in front what of the page it was doing.
    text: (message.split('\n')[0] ?? '').replace(/^Failed to execute '\w+' on '\w+': /, ''),
  };
  // An end that is missing is noticed after the last line.
  return line > 0 ? { ...mistake, line: Math.min(line, last) } : mistake;
}
