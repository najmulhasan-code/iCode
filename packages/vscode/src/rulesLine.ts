import { basename } from 'node:path';
import type { RulesInUse } from '@icode/protocol';
import type { RulesLine } from './panelProtocol';

/**
 * The line under the message box that names the project rules the model
 * follows in a chat, and what the person should know of them. `changed`
 * says that they changed at some time in the chat. Nothing when the chat
 * has no rules.
 */
export function rulesLine(rules: RulesInUse | undefined, changed: boolean): RulesLine | undefined {
  if (rules === undefined) {
    return undefined;
  }
  const notes: string[] = [];
  if (rules.files.length === 0 && rules.unread === undefined) {
    // The rules were there earlier in the chat and are gone now.
    notes.push('The project rules were removed, and the model was told.');
  } else if (changed) {
    notes.push('They changed during this chat, and the model has the new ones.');
  }
  if (rules.cut === true) {
    notes.push('They are longer than iCode gives the model, so the end is left out.');
  }
  for (const file of rules.unread ?? []) {
    notes.push(`The AGENTS.md of ${basename(file.root)} could not be read.`);
  }
  return {
    folders: rules.files.map((file) => basename(file.root)),
    ...(notes.length === 0 ? {} : { note: notes.join(' ') }),
  };
}
