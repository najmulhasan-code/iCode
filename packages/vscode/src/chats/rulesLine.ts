import { basename, posix } from 'node:path';
import type { RulesInUse } from '@icode/protocol';
import type { RulesLine } from '../panelProtocol';

/** The name of a folder as the person knows it: the whole path for the root of a drive. */
function nameOf(root: string): string {
  return basename(root) || root;
}

/**
 * The line under the message box that names the project rules the model
 * follows in a chat, as the engine told them with its last answer, and what
 * the person should know of them. Nothing when the chat has no rules.
 */
export function rulesLine(rules: RulesInUse | undefined): RulesLine | undefined {
  if (rules === undefined) {
    return undefined;
  }
  const notes: string[] = [];
  const nested = rules.nested ?? [];
  // With no file at the roots, the rules there were removed when the answer
  // says they changed, or when no folder below has rules either.
  if (
    rules.files.length === 0 &&
    rules.unread === undefined &&
    (nested.length === 0 || rules.changed === true)
  ) {
    // The rules were there earlier in the chat and are gone now.
    notes.push('The project rules were removed, and the model was told.');
  } else if (rules.changed === true) {
    notes.push('They changed, and the model now has the new ones.');
  }
  if (rules.cut === true) {
    notes.push('They are longer than iCode gives the model, so the end is left out.');
  }
  for (const file of rules.unread ?? []) {
    notes.push(`The AGENTS.md of ${nameOf(file.root)} could not be read.`);
  }
  return {
    folders: [
      ...rules.files.map((file) => nameOf(file.root)),
      // A folder below a root by its path from the root's name.
      // The name of the root of a drive ends in a separator already.
      ...nested.map(
        (file) => `${nameOf(file.root).replace(/[\\/]+$/, '')}/${posix.dirname(file.path)}`,
      ),
    ],
    ...(notes.length === 0 ? {} : { note: notes.join(' ') }),
  };
}
