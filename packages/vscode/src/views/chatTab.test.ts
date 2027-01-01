import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { ChatTabs } from './chatTab';

/** A window with one editor group, which it keeps also when it is empty. A test can add more. */
const window = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const on = (listener: () => void): { dispose: () => void } => {
    listeners.add(listener);
    return { dispose: () => listeners.delete(listener) };
  };
  const group = { viewColumn: 1, tabs: [] as { input: unknown }[] };
  const state = { group, groups: [group], locked: false, on };
  return Object.assign(state, {
    change: (tabs: { input: unknown }[]) => {
      group.tabs = tabs;
      for (const listener of [...listeners]) {
        listener();
      }
    },
  });
});

vi.mock('./pageLoads', () => ({
  PageLoads: class {
    load(): void {
      // No page is drawn here.
    }
    dispose(): void {
      // Nor is one let go of.
    }
  },
}));

vi.mock('vscode', () => ({
  Uri: { joinPath: () => ({}) },
  ViewColumn: { Active: -1, One: 1 },
  Disposable: { from: () => ({ dispose: () => undefined }) },
  commands: {
    executeCommand: (command: string) => {
      if (command === 'workbench.action.lockEditorGroup') {
        window.locked = true;
      } else if (command === 'workbench.action.unlockEditorGroup') {
        window.locked = false;
      }
      return Promise.resolve();
    },
  },
  window: {
    tabGroups: {
      get all() {
        return window.groups;
      },
      close: (left: (typeof window.group)[]) => {
        window.groups = window.groups.filter((one) => !left.includes(one));
        return Promise.resolve(true);
      },
      activeTabGroup: window.group,
      onDidChangeTabs: window.on,
      onDidChangeTabGroups: window.on,
    },
    registerWebviewPanelSerializer: () => ({ dispose: () => undefined }),
    createWebviewPanel: (viewType: string) => {
      const tab = { input: { viewType } };
      let disposed = (): void => undefined;
      window.change([...window.group.tabs, tab]);
      return {
        viewType,
        active: true,
        viewColumn: 1,
        webview: { asWebviewUri: () => '', onDidReceiveMessage: () => undefined },
        onDidChangeViewState: window.on,
        onDidDispose: (listener: () => void) => {
          const before = disposed;
          disposed = () => {
            before();
            listener();
          };
          return { dispose: () => undefined };
        },
        // The window tells of the tab that is gone a moment after the panel has ended.
        dispose: () => {
          disposed();
          setTimeout(() => {
            window.change(window.group.tabs.filter((one) => one !== tab));
          }, 5);
        },
      };
    },
  },
}));

describe('the group of the chats', () => {
  beforeEach(() => {
    window.locked = false;
    window.group.tabs = [];
    window.groups = [window.group];
  });

  it('is locked while it holds a chat, and not once its last chat is closed', async () => {
    const api = await import('vscode');
    const create = vi.spyOn(api.window, 'createWebviewPanel');
    const tabs = new ChatTabs({} as never, {} as never);
    await tabs.show();
    await tabs.show();
    const panels = create.mock.results.map(({ value }) => value as vscode.WebviewPanel);
    expect(panels).toHaveLength(2);
    expect(window.locked).toBe(true);

    panels[0]?.dispose();
    await vi.waitFor(() => {
      expect(window.group.tabs).toHaveLength(1);
    });
    expect(window.locked).toBe(true);

    panels[1]?.dispose();
    await vi.waitFor(() => {
      expect(window.locked).toBe(false);
    });

    // The next chat has its group locked again.
    await tabs.show();
    expect(window.locked).toBe(true);
  });

  const chatTab = { input: { viewType: 'mainThreadWebview-1.icode.chatTab' } };
  const file = { input: {} };
  /** Starts the window again with these groups, when a tab with a new chat was open before. */
  const startAgain = async (...groups: { input: unknown }[][]) => {
    const tabsLost = vi.fn((open: readonly string[]) => !open.includes('1.icode.chatTab'));
    window.groups = groups.map((tabs, index) => ({ viewColumn: index + 1, tabs }));
    window.locked = true;
    new ChatTabs({} as never, { tabsLost } as never).bringBack();
    await vi.waitFor(() => {
      expect(tabsLost).toHaveBeenCalled();
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    return window.groups.map(({ tabs }) => tabs);
  };

  it('is gone after a restart when its tab did not come back, on either side of the files', async () => {
    expect(await startAgain([file], [])).toEqual([[file]]);
    expect(await startAgain([], [file])).toEqual([[file]]);
  });

  it('is unlocked after a restart when it is the only one and its tab did not come back', async () => {
    expect(await startAgain([])).toEqual([[]]);
    expect(window.locked).toBe(false);
    expect(await startAgain([], [])).toEqual([[]]);
    expect(window.locked).toBe(false);
  });

  it('stays as it is after a restart with its tab, and so does an empty group of the person', async () => {
    expect(await startAgain([file], [], [chatTab])).toEqual([[file], [], [chatTab]]);
    expect(window.locked).toBe(true);
  });
});
