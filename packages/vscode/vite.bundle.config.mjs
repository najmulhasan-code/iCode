// Joins the extension and its engine into the few files that VS Code runs,
// under dist/bundle. They need no node_modules folder, so an installed copy
// works on its own. The engine is a program of its own, and so is the worker
// that saves chats: each keeps its file.
import { URL, fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

/** The extension: VS Code loads it with require, and gives it the vscode module. */
const extension = {
  outDir: here('./dist/bundle'),
  input: { extension: here('./src/extension.ts') },
  format: 'cjs',
};

/** The engine: ES modules, which the package.json beside them says. */
const core = {
  outDir: here('./dist/bundle/core'),
  input: {
    main: here('../core/src/main.ts'),
    chatWorker: here('../core/src/chatWorker.ts'),
  },
  format: 'es',
};

const moduleType = {
  name: 'module-type',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'package.json', source: '{ "type": "module" }\n' });
  },
};

export default defineConfig(({ mode }) => {
  const { outDir, input, format } = mode === 'core' ? core : extension;
  return {
    root: here('.'),
    publicDir: false,
    plugins: mode === 'core' ? [moduleType] : [],
    // From its source, so that a breakpoint set there is found.
    resolve: { alias: { '@icode/protocol': here('../protocol/src/index.ts') } },
    // Everything but the modules of Node.js and VS Code goes into the files.
    ssr: { noExternal: true, target: 'node' },
    build: {
      ssr: true,
      target: 'node22',
      outDir,
      emptyOutDir: true,
      minify: false,
      sourcemap: true,
      // The licences of the packages whose code is in these files.
      license: { fileName: 'licenses.md' },
      rolldownOptions: {
        input,
        external: ['vscode'],
        output: {
          format,
          entryFileNames: '[name].js',
          chunkFileNames: '[name]-[hash].js',
        },
      },
    },
  };
});
