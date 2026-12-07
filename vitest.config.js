import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { playwright } from '@vitest/browser-playwright';
import { configDefaults, defineConfig } from 'vitest/config';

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
          // Many of these tests run real programs and write real files. With
          // every test file running at once, one of them can wait seconds for
          // the machine, so the limit is well above the 5 s default; a test
          // that hangs still fails.
          testTimeout: 20_000,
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
        plugins: [tailwindcss()],
        test: {
          name: 'browser',
          include: [BROWSER_TESTS],
          browser: {
            enabled: true,
            provider: playwright(),
            headless: true,
            instances: [{ browser: 'chromium' }],
            screenshotFailures: false,
          },
        },
      },
    ],
  },
});
