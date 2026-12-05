import type { WorkspaceConfig } from '@icode/protocol';
import { join } from 'node:path';

// What the extension tells the core about the workspace: its folders, and
// where the search program is that the editor ships.

/** The file name of the search program on a platform. */
const programName = (platform: string): string => (platform === 'win32' ? 'rg.exe' : 'rg');

/**
 * The places the editor has kept its search program (ripgrep) in, from its
 * own folder, the newest first.
 */
function candidates(appRoot: string, platform: string, arch: string): readonly string[] {
  const name = programName(platform);
  return [
    ['node_modules.asar.unpacked', '@vscode', 'ripgrep-universal', 'bin', `${platform}-${arch}`],
    ['node_modules', '@vscode', 'ripgrep-universal', 'bin', `${platform}-${arch}`],
    ['node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin'],
    ['node_modules', '@vscode', 'ripgrep', 'bin'],
  ].map((folders) => join(appRoot, ...folders, name));
}

/**
 * The search program the editor ships, or nothing when it is in none of the
 * places known. The tools that search are then not offered.
 */
export function findSearchProgram(
  appRoot: string,
  isFile: (path: string) => boolean,
  platform: string = process.platform,
  arch: string = process.arch,
): string | undefined {
  return candidates(appRoot, platform, arch).find(isFile);
}

/**
 * The workspace to give the core: the folders that are on this machine's
 * disk, in the order the editor lists them, with the search program when it
 * was found. Nothing when no such folder is open.
 */
export function workspaceConfig(
  folders: readonly { readonly scheme: string; readonly fsPath: string }[],
  searchProgram: string | undefined,
): WorkspaceConfig | undefined {
  // A folder on another machine or in memory is not one the core can read.
  const onDisk = folders.filter((folder) => folder.scheme === 'file').map((f) => f.fsPath);
  if (onDisk.length === 0) {
    return undefined;
  }
  return { folders: onDisk, ...(searchProgram === undefined ? {} : { searchProgram }) };
}
