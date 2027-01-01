// Turns a script that runs inside a closed-off frame into text the chat page
// can hand to that frame: `import text from './inside/pictures?frame-script'`.
// The frame can load no file of its own, so its libraries are joined into it.
import { basename, extname } from 'node:path';
import { build } from 'vite';

const ASKED = '?frame-script';
const MADE = '\0frame-script:';
const NO_ELK = '\0no-elk';

/**
 * Leaves ELK out of Mermaid, since it is under another kind of licence than
 * this package. A picture that asks for one of its layouts is drawn with
 * another one.
 */
const withoutElk = {
  name: 'without-elk',
  enforce: 'pre',
  resolveId: (source) => (/^elkjs(\/|$)/.test(source) ? NO_ELK : undefined),
  load: (id) =>
    id === NO_ELK
      ? 'export default class { constructor() { throw new Error("ELK is not included."); } }'
      : undefined,
};

export function frameScript() {
  let config;
  return {
    name: 'frame-script',
    enforce: 'pre',
    configResolved(resolved) {
      config = resolved;
    },
    async resolveId(source, importer) {
      if (!source.endsWith(ASKED)) {
        return undefined;
      }
      const file = await this.resolve(source.slice(0, -ASKED.length), importer);
      return file === null ? undefined : `${MADE}${file.id}`;
    },
    async load(id) {
      if (!id.startsWith(MADE)) {
        return undefined;
      }
      const entry = id.slice(MADE.length);
      const licences = `licenses-${basename(entry, extname(entry))}.md`;
      const [{ output }] = await build({
        configFile: false,
        root: config.root,
        logLevel: 'error',
        resolve: { alias: config.resolve.alias },
        plugins: [withoutElk],
        build: {
          write: false,
          target: 'es2023',
          minify: true,
          license: { fileName: licences },
          lib: { entry, formats: ['iife'], name: 'frame' },
          rolldownOptions: { output: { codeSplitting: false } },
        },
      });
      if (config.command === 'build') {
        const list = output.find((file) => file.fileName === licences);
        this.emitFile({ type: 'asset', fileName: licences, source: list.source });
      }
      const script = output.find((file) => file.type === 'chunk');
      return { code: `export default ${JSON.stringify(script.code)};`, map: null };
    },
  };
}
