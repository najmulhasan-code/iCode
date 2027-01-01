import type { PageMessage } from './store';

interface VsCodeApi {
  postMessage(message: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

/**
 * The page's one channel to the extension. Every message carries the number
 * of this copy of the page, written into its HTML by the extension, so the
 * extension can ignore a copy that was replaced.
 */
export function createBridge(): { post: (message: PageMessage) => void } {
  const vscode = acquireVsCodeApi();
  const load = Number(document.getElementById('icode-load')?.getAttribute('content'));
  const post = (message: PageMessage): void => {
    vscode.postMessage({ ...message, load });
  };
  return { post };
}

/**
 * Whether a message to the page is one of the extension. VS Code passes those
 * on from a window of the same origin, which is not always the parent of the
 * page. A frame inside the page, such as one with a picture, can send messages
 * here as well, and must not be believed. It has an origin of its own, and
 * cannot hide it.
 */
export function fromVsCode({ origin }: Pick<MessageEvent, 'origin'>): boolean {
  return origin === window.origin;
}
