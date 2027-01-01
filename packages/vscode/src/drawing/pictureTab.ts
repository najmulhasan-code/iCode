import { type DrawingKind, isDrawingKind } from '@icode/protocol';
import * as vscode from 'vscode';
import { renderChatHtml } from '../views/chatView';
import type { SaveEnd } from './pictureFile';
import { pictureName } from './pictureName';
import { ownType } from '../views/tabType';

/** A picture of a chat, to be shown large. */
export interface LargePicture {
  readonly kind: DrawingKind;
  readonly text: string;
  /** The width it was laid out for in the chat, so that it is the same picture. */
  readonly width: number;
}

/** The longest text of a picture that is opened, in characters. No longer one is drawn. */
const LONGEST_TEXT = 100_000;

/** Reads what a page asks to be opened large. The page is not trusted. */
export function readLargePicture(message: Record<string, unknown>): LargePicture | undefined {
  const { kind, text, width } = message;
  return isDrawingKind(kind) &&
    typeof text === 'string' &&
    text.length <= LONGEST_TEXT &&
    typeof width === 'number' &&
    width >= 100 &&
    width <= 8_000
    ? { kind, text, width }
    : undefined;
}

interface PictureTab {
  readonly panel: vscode.WebviewPanel;
}

/**
 * Shows pictures of a chat in tabs of the editor, where there is room for
 * them. A tab has the page and the limits of a chat, but knows no chat: it is
 * told one picture, and can only ask for that to be saved.
 */
export class PictureTabs {
  /** How the type of every picture tab ends. */
  static readonly viewType = 'icode.picture';

  readonly #pageUri: vscode.Uri;
  readonly #save: (message: Record<string, unknown>) => Promise<SaveEnd>;
  /** The open tabs, by what they show. */
  readonly #tabs = new Map<string, PictureTab>();

  constructor(
    extensionUri: vscode.Uri,
    save: (message: Record<string, unknown>) => Promise<SaveEnd>,
  ) {
    this.#pageUri = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
    this.#save = save;
  }

  /** Opens a picture in a tab, or brings forward the tab that shows it already. */
  open(picture: LargePicture): void {
    const name = JSON.stringify([picture.kind, picture.text]);
    const before = this.#tabs.get(name);
    if (before !== undefined) {
      before.panel.reveal();
      return;
    }
    const title = pictureName(picture.kind, picture.text);
    const panel = vscode.window.createWebviewPanel(
      ownType(
        PictureTabs.viewType,
        [...this.#tabs.values()].map((tab) => tab.panel.viewType),
      ),
      title.charAt(0).toUpperCase() + title.slice(1),
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [this.#pageUri] },
    );
    panel.iconPath = new vscode.ThemeIcon('file-media');
    this.#tabs.set(name, { panel });
    const { webview } = panel;
    const uri = (file: string): string =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.#pageUri, file)).toString();
    webview.onDidReceiveMessage((message: unknown) => {
      if (typeof message !== 'object' || message === null) {
        return;
      }
      const said = message as Record<string, unknown>;
      if (said.type === 'ready') {
        void webview.postMessage({ type: 'largePicture', ...picture });
      } else if (said.type === 'savePicture' && typeof said.id === 'number') {
        const { id } = said;
        void this.#save(said).then((end) => webview.postMessage({ type: 'pictureSaved', id, end }));
      }
    });
    panel.onDidDispose(() => {
      this.#tabs.delete(name);
    });
    webview.html = renderChatHtml(webview.cspSource, uri('style.css'), uri('large.js'), 0);
  }

  /** Tells every tab what was chosen in the menu of a picture. The one that has the picture does it. */
  tell(message: { readonly type: 'pictureAsked' }): void {
    for (const { panel } of this.#tabs.values()) {
      void panel.webview.postMessage(message);
    }
  }
}
