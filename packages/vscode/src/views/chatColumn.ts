/** A tab of the window, as far as the column of the chats reads it. */
export interface ColumnTab {
  readonly input: unknown;
}

/** An editor group of the window, as far as the column of the chats reads it. */
export interface ColumnGroup {
  readonly viewColumn: number;
  readonly tabs: readonly ColumnTab[];
}

/** Whether a tab shows a chat: the window puts a prefix of its own before the type. */
function isChatTab(tab: ColumnTab, viewType: string): boolean {
  const { input } = tab;
  return (
    typeof input === 'object' &&
    input !== null &&
    'viewType' in input &&
    typeof input.viewType === 'string' &&
    input.viewType.endsWith(viewType)
  );
}

/**
 * The last group when it is empty: the chats open in it, so an empty
 * editor area, or a column left empty by its chats, is used as it
 * is and no empty group stays beside the chats. A last group that holds a
 * tab is never taken: the chats then need a group made for them.
 */
export function emptyLastGroup<Group extends ColumnGroup>(
  groups: readonly Group[],
): Group | undefined {
  const last = groups.at(-1);
  return last?.tabs.length === 0 ? last : undefined;
}

/** Whether a tab of a chat is still in any group of the window. */
export function holdsChat(groups: readonly ColumnGroup[], viewType: string): boolean {
  return groups.some((group) => group.tabs.some((tab) => isChatTab(tab, viewType)));
}

/**
 * Whether the group in front may be locked for a chat tab: only when it is
 * the group of that tab and holds nothing but chats. The lock acts on the
 * group in front, so a group with a file in it is never locked.
 */
export function mayLock(
  front: ColumnGroup,
  chat: { readonly active: boolean; readonly viewColumn: number | undefined },
  viewType: string,
): boolean {
  return (
    chat.active &&
    front.viewColumn === chat.viewColumn &&
    front.tabs.length > 0 &&
    front.tabs.every((tab) => isChatTab(tab, viewType))
  );
}
