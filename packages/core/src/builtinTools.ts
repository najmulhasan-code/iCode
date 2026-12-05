import type { WorkspaceConfig } from '@icode/protocol';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Tool } from './agentLoop.js';
import { ReadLedger, readFileTool } from './fileTools.js';
import { listFilesTool, searchTextTool } from './searchTools.js';
import type { ToolSet } from './server.js';
import { Workspace } from './workspace.js';

// The tools the core itself brings, made for the workspace a client gives.
// All of them only read. A tool that changes something is added together
// with the approval of the person.

/**
 * Opens the workspace and makes its tools. The tools that search need the
 * search program of the client; without one that is a file at a whole
 * path, they are left out and the rest is offered.
 *
 * @throws Error when the workspace cannot be opened. The message names no path.
 */
export async function openBuiltinTools(
  config: WorkspaceConfig,
  log: (text: string) => void = () => undefined,
): Promise<ToolSet> {
  const workspace = await Workspace.open(config.folders);
  let program: string | undefined;
  if (config.searchProgram !== undefined) {
    try {
      if (isAbsolute(config.searchProgram) && (await stat(config.searchProgram)).isFile()) {
        program = config.searchProgram;
      }
    } catch {
      // Told below, like a program that is no file.
    }
    if (program === undefined) {
      log('the search program is no file at a whole path: the tools that search are not offered');
    }
  }
  const forConversation = (): readonly Tool[] => [
    // What a conversation was shown of a file is its own.
    readFileTool(workspace, new ReadLedger()),
    ...(program === undefined
      ? []
      : [searchTextTool(workspace, program), listFilesTool(workspace, program)]),
  ];
  return {
    names: forConversation().map((tool) => tool.definition.name),
    forConversation,
  };
}
