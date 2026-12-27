import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';
import { PackageManager, listFiles } from '@vscode/vsce';

/**
 * Copies the files that ship to a folder outside the project. Nothing there
 * leads to the packages of the project, so a part missing from the build, or
 * from the list of what ships, fails the tests, as it would fail in an
 * installed copy.
 */
async function copyExtension(): Promise<string> {
  const from = path.resolve(__dirname, '../../packages/vscode');
  const files = await listFiles({ cwd: from, packageManager: PackageManager.None });
  const to = await mkdtemp(path.join(tmpdir(), 'icode-extension-'));
  for (const file of files) {
    await cp(path.join(from, file), path.join(to, file));
  }
  return to;
}

/**
 * Downloads VS Code if needed, starts it with the extension loaded and no
 * other extensions, and runs the tests inside it.
 */
async function main(): Promise<void> {
  // A run started from a VS Code terminal inherits that editor's environment,
  // which makes the test instance misbehave. Start from a clean one.
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('VSCODE_') || name === 'ELECTRON_RUN_AS_NODE') {
      Reflect.deleteProperty(process.env, name);
    }
  }

  const extension = await copyExtension();
  try {
    await runTests({
      extensionDevelopmentPath: extension,
      extensionTestsPath: path.resolve(__dirname, 'index.js'),
      // A small folder is open, so that the tools of the engine have a
      // workspace. It is trusted without a question, which would wait for a person.
      launchArgs: [
        path.resolve(__dirname, '../fixtures/workspace'),
        '--disable-extensions',
        '--disable-workspace-trust',
      ],
    });
  } finally {
    // On Windows a file can stay in use for a moment after VS Code ends. A
    // copy left behind does not change what the tests found.
    await rm(extension, { recursive: true, force: true, maxRetries: 10 }).catch(
      (error: unknown) => {
        console.warn('the copy of the extension was not removed', error);
      },
    );
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
