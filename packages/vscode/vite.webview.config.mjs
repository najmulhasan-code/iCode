// Builds the chat panel's page: React, Streamdown and the styles, into local
// files under dist/webview. The page loads nothing from the network; lazy
// parts, such as the grammars of programming languages, are local chunks.
import { URL, fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { frameScript } from './vite.frameScript.mjs';
import { grammars } from './webview/grammars.mjs';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  root: here('./webview'),
  base: './',
  plugins: [grammars(), react(), tailwindcss(), frameScript()],
  build: {
    outDir: here('./dist/webview'),
    emptyOutDir: true,
    modulePreload: false,
    cssCodeSplit: false,
    sourcemap: false,
    // The licences of the packages whose code is in these files.
    license: { fileName: 'licenses.md' },
    rolldownOptions: {
      // The chat, and the page of a picture that is opened large.
      input: { main: here('./webview/src/main.tsx'), large: here('./webview/src/large.tsx') },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: '[name][extname]',
      },
    },
  },
});
