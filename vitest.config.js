import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { playwright } from '@vitest/browser-playwright';
import { configDefaults, defineConfig } from 'vitest/config';
import { frameScript } from './packages/vscode/vite.frameScript.mjs';

/** Tests that need a real browser: real keys, real focus, real layout. */
const BROWSER_TESTS = 'packages/vscode/webview/src/**/*.browser.test.tsx';

export default defineConfig({
  // React files of the chat page are compiled the same way as in its build.
  plugins: [react()],
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          include: [
            'packages/*/src/**/*.test.ts',
            'packages/vscode/webview/src/**/*.test.{ts,tsx}',
          ],
          exclude: [...configDefaults.exclude, BROWSER_TESTS],
        },
      },
      {
        extends: true,
        // The page's styles are built as in its real build, so layout is real too.
        plugins: [tailwindcss(), frameScript()],
        test: {
          name: 'browser',
          include: [BROWSER_TESTS],
          // All files share one browser. Some hold it up on purpose, and others count its frames.
          fileParallelism: false,
          // A slow computer may need seconds for what is there at once on others.
          testTimeout: 30_000,
          expect: { poll: { timeout: 5_000 } },
          browser: {
            enabled: true,
            // Frames that are closed off run apart from the page, as they do in VS Code.
            provider: playwright({ launchOptions: { args: ['--site-per-process'] } }),
            headless: true,
            instances: [{ browser: 'chromium' }],
            screenshotFailures: false,
          },
        },
      },
    ],
  },
});
