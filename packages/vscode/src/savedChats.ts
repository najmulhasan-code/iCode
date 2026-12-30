import type { PastEntry } from '@icode/protocol';
import { failureWords } from './chatSession';
import { type ChatEntry, type ReplyPart, textOf, usedTools } from './panelProtocol';

/** Why saving stopped, in words that finish "Nothing after this was saved, because". */
const STOPPED_BECAUSE: ReadonlyMap<string, string> = new Map([
  ['setting', 'saving chats is turned off'],
  ['too-large', 'the chat grew too large to save'],
  ['full', 'the saved chats reached their largest size'],
  ['failed', 'a write to the saved chats failed'],
]);

/** The words for a notice of a saved chat. */
function noticeWords(entry: Extract<PastEntry, { kind: 'notice' }>): string {
  switch (entry.notice) {
    case 'interrupted':
      return 'This reply broke off before it ended, as when the editor closes.';
    case 'outcome-unknown':
      return 'How this reply ended is not known.';
    case 'open':
      return 'This reply had not ended when the chat was last saved. It may still be running in another window.';
    case 'not-saved':
      return `Nothing after this was saved, because ${STOPPED_BECAUSE.get(entry.why ?? '') ?? 'saving stopped'}.`;
  }
}

/** A saved chat's past turns as the panel draws them, with the words for each failure and notice. */
export function chatEntriesOf(past: readonly PastEntry[]): ChatEntry[] {
  return past.map((entry): ChatEntry => {
    switch (entry.kind) {
      case 'user':
        return {
          kind: 'user',
          text: entry.text,
          ...(entry.at === undefined ? {} : { at: entry.at }),
        };
      case 'reply': {
        const parts = entry.parts.flatMap((part): ReplyPart[] =>
          part.kind === 'sent'
            ? []
            : part.kind === 'text'
              ? [{ kind: 'text', text: part.text }]
              : [
                  {
                    kind: 'tool',
                    call: part.call,
                    name: part.name,
                    state: part.state,
                    ...(part.target === undefined ? {} : { target: part.target }),
                    ...(part.summary === undefined ? {} : { summary: part.summary }),
                    ...(part.output === undefined ? {} : { output: part.output }),
                  },
                ],
        );
        return {
          kind: 'reply',
          text: textOf(parts),
          ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
          ...(entry.elapsedMs === undefined ? {} : { elapsedMs: entry.elapsedMs }),
          ...(entry.thinking === undefined ? {} : { thinking: entry.thinking }),
          // As for a live reply: the parts are kept only when tools were asked for.
          ...(usedTools(parts) ? { parts } : {}),
        };
      }
      case 'error':
        return {
          kind: 'error',
          text: failureWords(entry.failure),
          ...(entry.elapsedMs === undefined ? {} : { elapsedMs: entry.elapsedMs }),
        };
      case 'notice':
        return { kind: 'notice', text: noticeWords(entry) };
    }
  });
}

/** Why a chat is not saved, in words for the line under the message box. */
export function notSavedWords(reason: string): string {
  switch (reason) {
    case 'not-configured':
      return 'This chat is not saved. Chats are saved when a folder is open.';
    case 'unavailable':
      return 'This chat is not saved, because the saved chats could not be opened.';
    case 'taken':
      return 'This chat is now saved by another window. What you send here is not saved.';
    default:
      return `This chat is no longer saved, because ${STOPPED_BECAUSE.get(reason) ?? 'saving stopped'}.`;
  }
}
