import { homedir } from 'node:os';
import * as vscode from 'vscode';
import { type PictureFormat, type SaveEnd, savePicture } from './pictureFile';

const KINDS: Record<PictureFormat, Record<string, string[]>> = {
  png: { 'PNG image': ['png'] },
  svg: { 'SVG image': ['svg'] },
};

/**
 * Asks before a file is replaced. The window that asks where does so itself,
 * but on Linux the editor does not tell it to, and it depends on the desktop
 * whether it does. To be asked twice there is better than to lose a file.
 */
async function mayReplace(place: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(place);
  } catch {
    // There is none.
    return true;
  }
  const replace = 'Replace';
  const name = place.path.slice(place.path.lastIndexOf('/') + 1);
  const chosen = await vscode.window.showWarningMessage(
    `${name} is there already. Do you want to replace it?`,
    { modal: true },
    replace,
  );
  return chosen === replace;
}

/**
 * Saves pictures through the window of the editor that asks where. It opens
 * in the folder used last, at first in that of the project.
 */
export function pictureSaver(): (message: Record<string, unknown>) => Promise<SaveEnd> {
  let last: vscode.Uri | undefined;
  return (message) =>
    savePicture<vscode.Uri>(message, {
      ask: async ({ format, fileName }) => {
        const folder =
          last ?? vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(homedir());
        return vscode.window.showSaveDialog({
          title: 'Save picture',
          defaultUri: vscode.Uri.joinPath(folder, fileName),
          filters: KINDS[format],
        });
      },
      // Away from this computer the editor shows a window of its own, which asks.
      ...(process.platform === 'linux' && vscode.env.remoteName === undefined
        ? { mayReplace }
        : {}),
      write: async (place, bytes) => {
        await vscode.workspace.fs.writeFile(place, bytes);
        last = vscode.Uri.joinPath(place, '..');
      },
      say: (words) => void vscode.window.showErrorMessage(words),
    });
}
