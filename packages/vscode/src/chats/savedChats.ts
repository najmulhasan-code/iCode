import type { PastEntry, PastSentState } from '@icode/protocol';
import { failureWords } from './chatErrors';
import { type ReplyPart, type SentPart, textOf, usedTools } from './replyParts';
import { said } from './shownWaiting';
import type { ChatEntry } from '../panelProtocol';

/** Why saving stopped, in words that finish "Nothing after this was saved, because". */
const STOPPED_BECAUSE: ReadonlyMap<string, string> = new Map([
  ['setting', 'saving chats is turned off'],
  ['too-large', 'the chat grew too large to save'],
  ['full', 'the disk is full'],
  ['failed', 'a write to the disk failed'],
  ['damaged', 'its file is damaged'],
  ['newer', 'a newer version of iCode went on with it'],
]);

/**
 * How a message stands in the reply that read it, by what became of it. One
 * that began is a message of its own further down, and is not shown twice.
 */
const SENT_STATES: Readonly<Record<PastSentState | 'read', SentPart['state']>> = {
  read: undefined,
  started: 'next',
  next: 'left',
  dropped: 'dropped',
  taken: 'taken',
};

/** Under a reply the model wrote without the images it was sent. */
export const IMAGES_REFUSED =
  'The provider refused the images, so the model has not seen them. Another model may take them.';

export const STILL_WRITTEN = 'This reply is still being written in another window.';

function noticeWords(entry: Extract<PastEntry, { kind: 'notice' }>): string {
  switch (entry.notice) {
    case 'interrupted':
      return 'This reply broke off before it ended, as when the editor closes.';
    case 'outcome-unknown':
      return 'How this reply ended is not known.';
    case 'open':
      return STILL_WRITTEN;
    case 'not-saved':
      return `Nothing after this was saved, because ${STOPPED_BECAUSE.get(entry.why ?? '') ?? 'saving stopped'}.`;
    case 'last-damaged':
      return 'What was written last in this chat is missing, because it was not saved whole. If you sent a message last, send it again.';
    case 'damaged':
      return 'The file of this chat is damaged here. What came after this cannot be read.';
    case 'newer':
      return 'A newer version of iCode went on with this chat. Update iCode to read what came after this.';
    case 'images-refused':
      return IMAGES_REFUSED;
  }
}

/** A saved chat's past turns as the panel draws them, with the words for each failure and notice. */
export function chatEntriesOf(past: readonly PastEntry[]): ChatEntry[] {
  return past.map((entry): ChatEntry => {
    switch (entry.kind) {
      case 'user':
        return {
          kind: 'user',
          ...said(entry.text, entry.images),
          ...(entry.at === undefined ? {} : { at: entry.at }),
        };
      case 'reply': {
        const parts = entry.parts.map((part, key): ReplyPart => {
          if (part.kind === 'text') {
            return { kind: 'text', text: part.text };
          }
          if (part.kind === 'sent') {
            const state = SENT_STATES[part.state ?? 'read'];
            return {
              kind: 'sent',
              key,
              ...said(part.text, part.images),
              ...(state === undefined ? {} : { state }),
            };
          }
          return {
            kind: 'tool',
            call: part.call,
            name: part.name,
            state: part.state,
            ...(part.target === undefined ? {} : { target: part.target }),
            ...(part.summary === undefined ? {} : { summary: part.summary }),
            ...(part.output === undefined ? {} : { output: part.output }),
          };
        });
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

/**
 * What ended here with the conversation when another window went on with its
 * chat, in words for the person. Nothing when nothing did.
 */
export function endedHereWords(commands: boolean, changes: boolean): string | undefined {
  const ended = [
    ...(commands ? ['commands still running from here were stopped'] : []),
    ...(changes ? ['changes made from here can no longer be undone'] : []),
  ].join(', and ');
  return ended === '' ? undefined : `${ended.charAt(0).toUpperCase()}${ended.slice(1)}.`;
}

/** Why a chat is not saved, in words for the line under the message box. */
export function notSavedWords(reason: string): string {
  switch (reason) {
    case 'not-configured':
      return 'This chat is not saved, because the files of this window are not on this computer.';
    case 'unavailable':
      return 'This chat is not saved, because the saved chats could not be opened.';
    case 'taken':
      return 'Another window went on with this chat. When you send a message, it is shown here as it is now.';
    default:
      return `This chat is no longer saved, because ${STOPPED_BECAUSE.get(reason) ?? 'saving stopped'}.`;
  }
}
