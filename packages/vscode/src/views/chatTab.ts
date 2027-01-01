import * as vscode from 'vscode';
import { emptyLastGroup, mayLock } from './chatColumn';
import type { ChatPanelController } from '../chats/chatPanel';
import type { PanelPort } from './openPages';
import { renderChatHtml } from './chatView';
import { PageLoads } from './pageLoads';
import { ownType } from './tabType';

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
 * its page. Tabs are not brought back after the window reloads: no tab is
 * restored without the chat it showed.
 *
 * The tabs open in a column of their own, at the right of the files: an
 * editor group made for them and locked, so a file opened later goes to a
 * group of files and never among the chats. The group is locked once, when
 * it is made. A tab the person moves elsewhere stays where they put it, and
 * nothing is locked or unlocked for it.
 */
export class ChatTabs {
  /** How the type of every chat tab ends. */
  static readonly viewType = 'icode.chatTab';

  readonly #pageUri: vscode.Uri;
  readonly #iconUri: { light: vscode.Uri; dark: vscode.Uri };
  readonly #controller: ChatPanelController;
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

  /** Waits, for a bounded time, until the group in front is that of a tab and holds only chats. */
  #inFront(panel: vscode.WebviewPanel): Promise<boolean> {
    return new Promise((resolve) => {
      const end = (front: boolean): void => {
        clearTimeout(timer);
        for (const listener of listeners) {
          listener.dispose();
        }
        resolve(front);
      };
      const check = (): void => {
        if (mayLock(vscode.window.tabGroups.activeTabGroup, panel, ChatTabs.viewType)) {
          end(true);
        }
      };
      const listeners = [
        panel.onDidChangeViewState(check),
        vscode.window.tabGroups.onDidChangeTabs(check),
        vscode.window.tabGroups.onDidChangeTabGroups(check),
        panel.onDidDispose(() => {
          end(false);
        }),
      ];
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
        [...this.#tabs].map((tab) => tab.panel.viewType),
      ),
      chat === undefined ? 'New chat' : this.#titleOf(chat),
      column,
      {
        enableScripts: true,
        // Only the built page, never the workspace.
        localResourceRoots: [this.#pageUri],
        // A hidden tab keeps its page, and the reply it shows.
        retainContextWhenHidden: true,
      },
    );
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
      chat === undefined ? {} : { chat },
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
    });
    panel.onDidDispose(() => {
      this.#tabs.delete(tab);
      loads.dispose();
    });
    loads.load();
    return tab;
  }

  /** Brings forward the tab of a page. Gives whether there was one. */
  reveal(port: PanelPort): boolean {
    const tab = [...this.#tabs].find((one) => one.loads.owns(port));
    tab?.panel.reveal();
    return tab !== undefined;
  }

  /** Writes the title of a tab again, as its chat is named now. */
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
