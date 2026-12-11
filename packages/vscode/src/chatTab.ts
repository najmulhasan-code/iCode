import * as vscode from 'vscode';
import type { ChatPanelController, PanelPort } from './chatPanel';
import { renderChatHtml } from './chatView';
import { PageLoads } from './pageLoads';

/** The longest title of a tab, in characters, before it is cut. */
const TITLE_LENGTH = 30;

interface ChatTab {
  readonly panel: vscode.WebviewPanel;
  readonly loads: PageLoads;
}

/**
 * Opens chats in editor tabs. A tab is a whole chat view, with the page of
 * the side view and the same limits on what it may load. A hidden tab keeps
 * its page. Tabs are not brought back after the window reloads: no tab is
 * restored without the chat it showed.
 */
export class ChatTabs {
  static readonly viewType = 'icode.chatTab';

  readonly #pageUri: vscode.Uri;
  readonly #iconUri: { light: vscode.Uri; dark: vscode.Uri };
  readonly #controller: ChatPanelController;
  readonly #tabs = new Set<ChatTab>();

  constructor(extensionUri: vscode.Uri, controller: ChatPanelController) {
    this.#pageUri = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
    const mark = (file: string): vscode.Uri =>
      vscode.Uri.joinPath(extensionUri, 'media', 'brand', 'mark', file);
    this.#iconUri = {
      light: mark('icode-mark-one-colour-black.svg'),
      dark: mark('icode-mark-one-colour-white.svg'),
    };
    this.#controller = controller;
  }

  /**
   * Opens a new chat in a tab of its own: in the group of the iCode tab
   * opened last, or else beside the editor in front, so a file and the
   * chats are seen side by side. Each press is one more chat.
   */
  show(): void {
    // A tab's group is known only once the window has told it: until then
    // the column is the one it was asked for, which names no group.
    const column = [...this.#tabs].at(-1)?.panel.viewColumn;
    this.open(
      undefined,
      column !== undefined && column >= vscode.ViewColumn.One ? column : vscode.ViewColumn.Beside,
    );
  }

  /** Opens a new tab for a chat, or for a new chat, in the editor group in front unless another is named. */
  open(chat?: number, column: vscode.ViewColumn = vscode.ViewColumn.Active): void {
    const panel = vscode.window.createWebviewPanel(
      ChatTabs.viewType,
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
      chat === undefined ? {} : { chat },
    );
    const tab: ChatTab = { panel, loads };
    this.#tabs.add(tab);
    webview.onDidReceiveMessage((message: unknown) => {
      loads.receive(message);
      // A message sent, or another chat shown, can rename the tab.
      this.#retitle(tab);
    });
    panel.onDidDispose(() => {
      this.#tabs.delete(tab);
      loads.dispose();
    });
    loads.load();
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
