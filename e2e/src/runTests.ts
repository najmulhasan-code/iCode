import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { runTests, runVSCodeCommand } from '@vscode/test-electron';

/** The packed file that `npm run package` makes for the version of the extension. */
async function packedFile(): Promise<string> {
  const folder = path.resolve(__dirname, '../../packages/vscode');
  const manifest = JSON.parse(await readFile(path.join(folder, 'package.json'), 'utf8')) as {
    version: string;
  };
  const file = path.join(folder, `icode-${manifest.version}.vsix`);
  if (!existsSync(file)) {
    throw new Error('there is no packed file to test: run npm run package first');
  }
  return file;
}

/**
 * Installs the packed file as a person would, into a folder outside the
 * project, and gives the folder of the installed extension. Nothing there
 * leads to the packages of the project, so a part missing from the file
 * fails the tests.
 */
async function install(file: string, extensions: string): Promise<string> {
  // On Windows the command goes through a shell, which splits at spaces.
  const word = (text: string): string => (process.platform === 'win32' ? `"${text}"` : text);
  await runVSCodeCommand([
    '--install-extension',
    word(file),
    `--extensions-dir=${word(extensions)}`,
    `--user-data-dir=${word(path.join(extensions, 'user-data'))}`,
  ]);
  const installed = (await readdir(extensions)).find((name) => name.includes('.icode-'));
  if (installed === undefined) {
    throw new Error('the packed file was not installed');
  }
  return path.join(extensions, installed);
}

/**
 * Downloads VS Code if needed, starts it with the installed extension and no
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

  const file = await packedFile();
  const extensions = await mkdtemp(path.join(tmpdir(), 'icode-installed-'));
  // The tests save and delete chats, and never those of the person.
  process.env.ICODE_HOME = path.join(extensions, 'icode-home');
  try {
    await runTests({
      // Loaded from where it was installed, in the mode that gives the tests their access.
      extensionDevelopmentPath: await install(file, extensions),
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
    await rm(extensions, { recursive: true, force: true, maxRetries: 10 }).catch(
      (error: unknown) => {
        console.warn('the installed copy was not removed', error);
      },
    );
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
