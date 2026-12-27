import { describe, expect, it } from 'vitest';
import { type ColumnGroup, mayLock, needsOwnGroup } from './chatColumn';

const TYPE = 'icode.chatTab';
const chat = { input: { viewType: `window-prefix-${TYPE}` } };
const file = { input: { uri: 'file:///notes.md' } };
const group = (viewColumn: number, ...tabs: { input: unknown }[]): ColumnGroup => ({
  viewColumn,
  tabs,
});

describe('the column of the chats', () => {
  it('makes a group of its own once any group holds a tab, and uses an empty editor area as it is', () => {
    expect(needsOwnGroup([group(1, file)])).toBe(true);
    expect(needsOwnGroup([group(1), group(2, file)])).toBe(true);
    expect(needsOwnGroup([group(1)])).toBe(false);
    expect(needsOwnGroup([])).toBe(false);
  });

  it('locks only the group in front of the chat tab that holds nothing but chats', () => {
    const shown = { active: true, viewColumn: 2 };
    expect(mayLock(group(2, chat), shown, TYPE)).toBe(true);
    expect(mayLock(group(2, chat, chat), shown, TYPE)).toBe(true);
    // A file in the group, another group in front, or a tab not yet in
    // front: nothing is locked.
    expect(mayLock(group(2, chat, file), shown, TYPE)).toBe(false);
    expect(mayLock(group(1, file), shown, TYPE)).toBe(false);
    expect(mayLock(group(1, chat), shown, TYPE)).toBe(false);
    expect(mayLock(group(2, chat), { active: false, viewColumn: 2 }, TYPE)).toBe(false);
    expect(mayLock(group(2, chat), { active: true, viewColumn: undefined }, TYPE)).toBe(false);
    expect(mayLock(group(2), shown, TYPE)).toBe(false);
  });
});
