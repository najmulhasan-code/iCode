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
export function isChatTab(tab: ColumnTab, viewType: string): boolean {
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
 * Whether the chats need a group made for them: yes once any group holds a
 * tab, so no group of files is ever taken. An empty editor area is used as
 * it is, which leaves no empty group beside the chats.
 */
export function needsOwnGroup(groups: readonly ColumnGroup[]): boolean {
  return groups.some((group) => group.tabs.length > 0);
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
