import type { StopReason } from '@icode/protocol';

// The messages between the extension and the chat page, and what they carry.
// This file has no dependency on Node or on VS Code, so that the page, which
// runs in a browser, shares these types with the extension.

/** One row of the chat list in the panel. */
export interface ChatListItem {
  readonly key: number;
  readonly title: string;
  readonly description: string;
}

/**
 * One thing a chat shows, in order. A reply without a stop reason is the part
 * of a reply that was written before the request failed. `elapsedMs` is how
 * long the request took, from the moment the extension accepted the message
 * to its end, on a clock that cannot jump.
 */
export type ChatEntry =
  | { readonly kind: 'user'; readonly text: string }
  | {
      readonly kind: 'reply';
      readonly text: string;
      readonly stopReason?: StopReason;
      readonly elapsedMs?: number;
    }
  | { readonly kind: 'error'; readonly text: string; readonly elapsedMs?: number };

/**
 * What is known about how full a chat's context is, once a reply has ended:
 * the engine's estimate, or that the last reply left it without one. An old
 * estimate is never passed on as the current one.
 */
export type ContextState =
  | { readonly kind: 'known'; readonly usedTokens: number; readonly limitTokens?: number }
  | { readonly kind: 'unavailable' };

/**
 * A message from the extension to the page. Every reply message names the
 * request it belongs to.
 */
export type PanelMessage =
  | { readonly type: 'text'; readonly id: number; readonly text: string }
  | {
      readonly type: 'end';
      readonly id: number;
      readonly stopReason: StopReason;
      /** How long the request took. */
      readonly elapsedMs?: number;
      /** Where the chat's context stands after this reply. */
      readonly context?: ContextState;
    }
  /**
   * With `withdraw`, the message was not sent: it was refused, or the chat
   * can no longer be continued. Its text goes back into the composer.
   */
  | {
      readonly type: 'error';
      readonly id: number;
      readonly message: string;
      readonly withdraw?: true;
      /** How long the request took. Left out for a message that was never sent. */
      readonly elapsedMs?: number;
      /** Where the chat's context stands now, when the failure changed that. */
      readonly context?: ContextState;
    }
  | { readonly type: 'submit'; readonly text: string; readonly token: number }
  /**
   * Show this chat. The page answers with `switched`, naming `seq` and the
   * unsent text of the chat it showed until now. With `carry`, the page keeps
   * the text in its composer for this chat, instead of `draft`.
   */
  | {
      readonly type: 'show';
      readonly seq: number;
      readonly key: number;
      readonly entries: readonly ChatEntry[];
      readonly draft: string;
      readonly carry: boolean;
      /** Left out for a chat without a reply. */
      readonly context?: ContextState;
    }
  /** Show the chat list in the panel, in place of the chat. */
  | { readonly type: 'history'; readonly items: readonly ChatListItem[] }
  /** Move the cursor to the composer. */
  | { readonly type: 'focus' }
  /** Whether the text of copy request `id` reached the clipboard. */
  | { readonly type: 'copied'; readonly id: number; readonly ok: boolean };
