import * as vscode from 'vscode';
import { emptyLastGroup, holdsChat, mayLock, typesOf } from './chatColumn';
import type { ChatPanelController } from '../chats/chatPanel';
import type { PanelPort } from './openPages';
import { renderChatHtml } from './chatView';
import { PageLoads } from './pageLoads';
import { ownType } from './tabType';

/** How many tabs come back after a restart. The package names each type, so that the editor asks for them. */
const TYPES_BROUGHT_BACK = 12;

/** The longest title of a tab, in characters, before it is cut. */
const TITLE_LENGTH = 30;

/** The longest wait for a new tab to come in front of its group, in milliseconds. */
const FRONT_WAIT = 2000;

interface ChatTab {
  readonly panel: vscode.WebviewPanel;
  readonly loads: PageLoads;
}

/**
 * Opens chats in editor tabs. A tab is a whole chat view, with the page of
 * the side view and the same limits on what it may load. A hidden tab keeps
 * its page. After the window is loaded again, the editor brings its tabs
 * back, and each shows the chat it showed before.
 *
 * The tabs open in a column of their own, at the right of the files: an
 * editor group made for them and locked, so a file opened later goes to a
 * group of files and never among the chats. The group is locked when it is
 * made, and unlocked when its last chat has left it empty: the window keeps
 * its only group, and a file would else open beside an empty column. A tab
 * the person moves elsewhere stays where they put it, and nothing is locked
 * for it.
 */
export class ChatTabs {
  /** How the type of every chat tab ends. */
  static readonly viewType = 'icode.chatTab';

  readonly #pageUri: vscode.Uri;
  readonly #iconUri: { light: vscode.Uri; dark: vscode.Uri };
  readonly #controller: ChatPanelController;
  readonly #options: vscode.WebviewOptions;
  /** The open tabs, the one used last at the end. */
  readonly #tabs = new Set<ChatTab>();
  /** The opening of a tab that is under way: the next one waits for it. */
  #placing: Promise<void> = Promise.resolve();

  constructor(extensionUri: vscode.Uri, controller: ChatPanelController) {
    this.#pageUri = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
    const mark = (file: string): vscode.Uri =>
      vscode.Uri.joinPath(extensionUri, 'media', 'brand', 'mark', file);
    this.#iconUri = {
      light: mark('icode-mark-for-light.svg'),
      dark: mark('icode-mark-for-dark.svg'),
    };
    this.#controller = controller;
    this.#options = {
      enableScripts: true,
      // Only the built page, never the workspace.
      localResourceRoots: [this.#pageUri],
    };
  }

  /**
   * Brings the chat tab used last to the front, in the group it is in.
   * Without a chat tab, opens a new chat in a column of its own.
   */
  front(): Promise<void> {
    return this.#inTurn(async () => {
      const last = [...this.#tabs].at(-1);
      if (last === undefined) {
        await this.#openColumn();
        return;
      }
      // Its own column is named, so the tab stays in its group whichever
      // group is in front.
      last.panel.reveal(last.panel.viewColumn);
    });
  }

  /**
   * Opens a new chat in a tab of its own: in the group of the iCode tab
   * used last, or else in a column of its own. Each call is one more chat.
   */
  show(): Promise<void> {
    return this.#inTurn(async () => {
      // A tab's group is known only once the window has told it: until then
      // the column is the one it was asked for, which names no group.
      const column = [...this.#tabs].at(-1)?.panel.viewColumn;
      if (column !== undefined && column >= vscode.ViewColumn.One) {
        this.#create(undefined, column);
        return;
      }
      await this.#openColumn();
    });
  }

  /** Opens a new tab for a chat, or for a new chat, in the editor group in front unless another is named. */
  open(chat?: number, column: vscode.ViewColumn = vscode.ViewColumn.Active): void {
    this.#create(chat, column);
  }

  /** Does one opening after the one before it, so two never share a group by chance. */
  #inTurn(work: () => Promise<void>): Promise<void> {
    const turn = this.#placing.then(work);
    this.#placing = turn.catch(() => undefined);
    return turn;
  }

  /**
   * Opens a new chat in a new editor group at the far right, and locks the
   * group. A last group that is empty is the column as it is: the empty
   * editor area, or a column its chats have left.
   */
  async #openColumn(): Promise<void> {
    const empty = emptyLastGroup(vscode.window.tabGroups.all);
    if (empty === undefined) {
      // A new group is made at the right of the group in front: the last
      // group comes in front first.
      await vscode.commands.executeCommand('workbench.action.focusLastEditorGroup');
      await vscode.commands.executeCommand('workbench.action.newGroupRight');
    }
    // The empty group is named, since it may still be locked from its last
    // chats, and a tab opened in "the group in front" avoids a locked group.
    const { panel } = this.#create(undefined, empty?.viewColumn ?? vscode.ViewColumn.Active);
    // The lock acts on the group in front, and the new tab's group is in
    // front only a moment later. A tab that never comes in front, or that
    // shares its group with a file, leaves its group unlocked.
    if (await this.#inFront(panel)) {
      await vscode.commands.executeCommand('workbench.action.lockEditorGroup');
    }
  }

  /**
   * Unlocks the group the last chat has left, when it is there and empty. The
   * command acts on the group in front, which an only group always is. With
   * several groups the window closes an empty one by itself.
   */
  async #unlockEmpty(): Promise<void> {
    if (this.#tabs.size > 0) {
      return;
    }
    const gone = (): boolean => !holdsChat(vscode.window.tabGroups.all, ChatTabs.viewType);
    if ((await this.#until(gone, [])) && vscode.window.tabGroups.activeTabGroup.tabs.length === 0) {
      await vscode.commands.executeCommand('workbench.action.unlockEditorGroup');
    }
  }

  /**
   * Removes the column of a tab that did not come back with the window, which
   * brings back an empty group with its lock. Other empty groups are of the
   * person, and stay. The only group cannot be removed, so it is unlocked.
   */
  async #clearColumn(): Promise<void> {
    const { tabGroups } = vscode.window;
    if (!(await this.#until(() => tabGroups.all.length > 0, []))) {
      return;
    }
    const columns = this.#controller.tabsLost(typesOf(tabGroups.all, ChatTabs.viewType));
    const left = tabGroups.all.filter(
      ({ tabs, viewColumn }) => tabs.length === 0 && columns.includes(viewColumn),
    );
    const stays = left.length > 0 && left.length === tabGroups.all.length;
    const gone = stays ? left.slice(1) : left;
    if (gone.length > 0) {
      await tabGroups.close(gone, true);
    }
    if (stays) {
      await vscode.commands.executeCommand('workbench.action.unlockEditorGroup');
    }
  }

  /** Waits, for a bounded time, until the group in front is that of a tab and holds only chats. */
  #inFront(panel: vscode.WebviewPanel): Promise<boolean> {
    return this.#until(
      () => mayLock(vscode.window.tabGroups.activeTabGroup, panel, ChatTabs.viewType),
      [panel.onDidChangeViewState],
      panel.onDidDispose,
    );
  }

  /**
   * Waits, for a bounded time, until something holds of the groups of the
   * window, which tells the extension of them a moment late. Gives whether it
   * came to hold.
   */
  #until(
    holds: () => boolean,
    changes: readonly vscode.Event<unknown>[],
    never?: vscode.Event<void>,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const end = (held: boolean): void => {
        clearTimeout(timer);
        for (const listener of listeners) {
          listener.dispose();
        }
        resolve(held);
      };
      const check = (): void => {
        if (holds()) {
          end(true);
        }
      };
      const { onDidChangeTabs, onDidChangeTabGroups } = vscode.window.tabGroups;
      const listeners = [onDidChangeTabs, onDidChangeTabGroups, ...changes].map((event) =>
        event(check),
      );
      if (never !== undefined) {
        listeners.push(
          never(() => {
            end(false);
          }),
        );
      }
      const timer = setTimeout(() => {
        end(false);
      }, FRONT_WAIT);
      check();
    });
  }

  #create(chat: number | undefined, column: vscode.ViewColumn): ChatTab {
    const panel = vscode.window.createWebviewPanel(
      ownType(
        ChatTabs.viewType,
        // The window has tabs too that it has not brought back yet.
        [
          ...[...this.#tabs].map((tab) => tab.panel.viewType),
          ...typesOf(vscode.window.tabGroups.all, ChatTabs.viewType),
        ],
      ),
      chat === undefined ? 'New chat' : this.#titleOf(chat),
      column,
      {
        ...this.#options,
        // A hidden tab keeps its page, and the reply it shows.
        retainContextWhenHidden: true,
      },
    );
    return this.#fill(panel, chat, () => panel.active);
  }

  /** Gives a tab its page, with a chat of this window or a new one. `cursor`: see `PageLoads`. */
  #fill(panel: vscode.WebviewPanel, chat: number | undefined, cursor?: () => boolean): ChatTab {
    panel.iconPath = this.#iconUri;
    const { webview } = panel;
    const uri = (file: string): string =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.#pageUri, file)).toString();
    const loads = new PageLoads(
      this.#controller,
      (message) => {
        void webview.postMessage(message);
      },
      (load) => {
        webview.html = renderChatHtml(webview.cspSource, uri('style.css'), uri('main.js'), load);
      },
      () => panel.visible,
      {
        type: panel.viewType,
        column: () => panel.viewColumn,
        ...(chat === undefined ? {} : { chat }),
      },
      cursor,
    );
    const tab: ChatTab = { panel, loads };
    this.#tabs.add(tab);
    webview.onDidReceiveMessage((message: unknown) => {
      loads.receive(message);
      // A message sent, or another chat shown, can rename the tab.
      this.#retitle(tab);
    });
    panel.onDidChangeViewState(() => {
      if (panel.active && this.#tabs.delete(tab)) {
        // The tab used last is the last of the set.
        this.#tabs.add(tab);
      }
      this.#controller.tabMoved();
    });
    panel.onDidDispose(() => {
      this.#tabs.delete(tab);
      loads.dispose();
      void this.#inTurn(() => this.#unlockEmpty());
    });
    loads.load();
    return tab;
  }

  /** Has the editor bring back the tabs that were open when the window ended. */
  bringBack(): vscode.Disposable {
    const serializer: vscode.WebviewPanelSerializer = {
      deserializeWebviewPanel: (panel) => {
        panel.webview.options = this.#options;
        this.#fill(panel, this.#controller.keptTab(panel.viewType));
        return Promise.resolve();
      },
    };
    void this.#inTurn(() => this.#clearColumn());
    return vscode.Disposable.from(
      ...Array.from({ length: TYPES_BROUGHT_BACK }, (_, index) =>
        vscode.window.registerWebviewPanelSerializer(
          `${String(index + 1)}.${ChatTabs.viewType}`,
          serializer,
        ),
      ),
    );
  }

  /** Brings forward the tab of a page. Gives whether there was one. */
  reveal(port: PanelPort): boolean {
    const tab = [...this.#tabs].find((one) => one.loads.owns(port));
    tab?.panel.reveal();
    return tab !== undefined;
  }

  #retitle({ panel, loads }: ChatTab): void {
    const { chat } = loads;
    const title = chat === undefined ? 'New chat' : this.#titleOf(chat);
    if (panel.title !== title) {
      panel.title = title;
    }
  }

  /** A chat is named by its first message, cut to fit a tab. */
  #titleOf(chat: number): string {
    const text = this.#controller
      .chats()
      .find((one) => one.key === chat)
      ?.text.replace(/\s+/g, ' ')
      .trim();
    if (text === undefined || text === '') {
      return 'New chat';
    }
    return text.length > TITLE_LENGTH ? `${text.slice(0, TITLE_LENGTH - 3)}...` : text;
  }
}
