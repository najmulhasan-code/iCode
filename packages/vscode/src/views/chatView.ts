import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { ChatPanelController } from '../chats/chatPanel';
import type { WorkingCount } from '../chats/panelInterfaces';
import { PageLoads } from './pageLoads';

/** Whether the view is seen, kept from one start of the window to the next. */
export interface ViewSeen {
  read(): boolean;
  keep(seen: boolean): void;
}

/**
 * Shows the chat panel in the iCode view of the side bar and connects its
 * page to the controller.
 *
 * The panel is a webview. It cannot reach the file system or the VS Code API,
 * and it is never told a saved API key: a key passes through it only once,
 * when the person types it there to be saved. Its content security policy
 * allows only the files of the built page inside the extension (its script and
 * the parts it loads later, its stylesheet and the icon font) and images that
 * hold their own content. It allows no network, no forms, and no style written
 * into markup.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'icode.chat';

  readonly #pageUri: vscode.Uri;
  readonly #controller: ChatPanelController;
  readonly #seen: ViewSeen;
  #view: vscode.WebviewView | undefined;
  #working: WorkingCount = { working: 0, waiting: 0 };

  constructor(extensionUri: vscode.Uri, controller: ChatPanelController, seen: ViewSeen) {
    this.#pageUri = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
    this.#controller = controller;
    this.#seen = seen;
  }

  /** Whether the view is seen now: its side bar is open and shows it. */
  get visible(): boolean {
    return this.#view?.visible ?? false;
  }

  /**
   * Shows on the view's icon how many chats write a reply, so it is seen
   * while the view is hidden, with how many of them wait for the person.
   */
  setWorking(count: WorkingCount): void {
    this.#working = count;
    this.#showWorking();
  }

  #showWorking(): void {
    if (this.#view === undefined) {
      return;
    }
    const { working, waiting } = this.#working;
    const chats = (count: number): string => `${String(count)} chat${count === 1 ? '' : 's'}`;
    this.#view.badge =
      working === 0
        ? undefined
        : {
            value: working,
            tooltip:
              waiting === 0
                ? `${chats(working)} working`
                : `${chats(working)} working, ${String(waiting)} with a question for you`,
          };
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.#view = view;
    this.#showWorking();
    // A view that was seen when the window ended comes back with it. Any other was opened just now.
    const opened = !this.#seen.read();
    this.#seen.keep(view.visible);
    view.onDidChangeVisibility(() => {
      this.#seen.keep(view.visible);
    });
    const { webview } = view;
    webview.options = {
      enableScripts: true,
      // Only the built page, never the workspace.
      localResourceRoots: [this.#pageUri],
    };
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
      () => view.visible,
      undefined,
      () => opened && view.visible,
    );
    webview.onDidReceiveMessage((message: unknown) => {
      loads.receive(message);
    });
    view.onDidDispose(() => {
      if (this.#view === view) {
        this.#view = undefined;
      }
      loads.dispose();
    });
    loads.load();
  }
}

export function renderChatHtml(
  cspSource: string,
  styleUri: string,
  scriptUri: string,
  load: number,
): string {
  // The page script is allowed by a value that is new for every page. The
  // parts it loads later are files of the extension, allowed by their source.
  const nonce = randomBytes(16).toString('base64');
  const policy = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' ${cspSource}`,
    `style-src ${cspSource} 'nonce-${nonce}'`,
    "style-src-attr 'none'",
    `font-src ${cspSource}`,
    "connect-src 'none'",
    // Such an image holds its own content: nothing is asked for, and an SVG in one runs no script.
    // It is here for the frame that draws, which has this policy as well as its own.
    'img-src data:',
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="${policy};" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta id="icode-load" name="icode-load" content="${String(load)}" />
    <link rel="stylesheet" href="${styleUri}" />
    <title>iCode</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
}
