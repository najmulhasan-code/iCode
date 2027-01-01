import {
  type ChatTurnFileResult,
  type ChatTurnParams,
  type ChatTurnReviewResult,
  CoreErrorCode,
  ErrorCode,
  type RequestMessage,
  type ReviewFile,
  isChatTurnFileParams,
  isChatTurnParams,
  isPathFromFolder,
} from '@icode/protocol';
import { setImmediate as otherWork } from 'node:timers/promises';
import { type FileName, turnKey } from './turnChanges.js';
import {
  type KeptSides,
  NOT_OF_TURN,
  NOT_THERE_BEFORE,
  type TurnSides,
  beforeOf,
  changeOf,
  changedLinesOf,
  countOf,
  nowAt,
} from './turnReview.js';
import type { Connection } from '../connection.js';
import type { OpenConversations } from '../conversations.js';

/** Answers the requests of a client that look at what a turn changed in the files. */
export function changeRequests(
  { reply, fail }: Connection,
  { conversations, toolsOf }: OpenConversations,
  log: (text: string) => void,
) {
  /**
   * What the files of a turn, or the one asked for, held before it and when
   * it had ended. Undefined when the request was refused. What is kept of a
   * turn that ended stays as it is, so another turn may run meanwhile.
   */
  const sidesFor = async (
    request: RequestMessage,
    { conversationId, requestId }: ChatTurnParams,
    only?: FileName,
  ): Promise<TurnSides | undefined> => {
    const conversation = conversations.get(conversationId);
    if (conversation === undefined) {
      await fail(request.id, CoreErrorCode.UnknownConversation, 'there is no such conversation');
      return undefined;
    }
    const kept = await toolsOf.get(conversation)?.changes?.sides?.(turnKey(requestId), only);
    if (kept === undefined || (only === undefined && kept.files.length === 0)) {
      await fail(request.id, CoreErrorCode.NothingKept, 'no changes of this turn are kept');
      return undefined;
    }
    return kept;
  };

  /** Answers which files a turn changed, and by how many lines. */
  const turnReview = async (request: RequestMessage): Promise<void> => {
    if (!isChatTurnParams(request.params)) {
      await fail(
        request.id,
        ErrorCode.InvalidParams,
        'chat/turnReview needs a conversation and a turn',
      );
      return;
    }
    const kept = await sidesFor(request, request.params);
    if (kept === undefined) {
      return;
    }
    const files: ReviewFile[] = [];
    let { more } = kept;
    for (const sides of kept.files) {
      const { folder, path } = sides;
      // One a client cannot read, such as a name with a line break, is counted only.
      if (!isPathFromFolder(path)) {
        more += 1;
        continue;
      }
      const lines = countOf(sides);
      files.push({
        root: folder,
        path,
        change: changeOf(sides),
        ...(lines === undefined ? {} : { lines }),
        before: beforeOf(sides),
        now: await nowAt(folder, path),
      });
      // Other requests are answered between two files.
      await otherWork();
    }
    const result: ChatTurnReviewResult = { files, more };
    await reply(request.id, result);
  };

  /** The one file of a turn a request asks for. Undefined when the request was refused. */
  const fileFor = async (request: RequestMessage): Promise<KeptSides | undefined> => {
    if (!isChatTurnFileParams(request.params)) {
      await fail(
        request.id,
        ErrorCode.InvalidParams,
        `${request.method} needs a conversation, a turn and a file`,
      );
      return undefined;
    }
    const { root: folder, path } = request.params;
    const kept = await sidesFor(request, request.params, { folder, path });
    if (kept === undefined) {
      return undefined;
    }
    const [file] = kept.files;
    if (file === undefined) {
      await fail(request.id, CoreErrorCode.FileNotKept, NOT_OF_TURN);
    }
    return file;
  };

  /** Answers what one file of a turn held before it. */
  const turnFile = async (request: RequestMessage): Promise<void> => {
    const before = (await fileFor(request))?.before;
    if (before === undefined) {
      return;
    }
    if (before.state !== 'file') {
      const why = before.state === 'absent' ? NOT_THERE_BEFORE : before.why;
      await fail(request.id, CoreErrorCode.FileNotKept, why);
      return;
    }
    const result: ChatTurnFileResult = { content: Buffer.from(before.bytes).toString('base64') };
    await reply(request.id, result);
  };

  /** Answers which lines a turn changed in one of its files. */
  const turnLines = async (request: RequestMessage): Promise<void> => {
    const file = await fileFor(request);
    if (file === undefined) {
      return;
    }
    const lines = changedLinesOf(file);
    if ('why' in lines) {
      await fail(request.id, CoreErrorCode.FileNotKept, lines.why);
      return;
    }
    await reply(request.id, lines);
  };

  /** Runs a request that only looks at the changes of a turn. */
  const showing = async (
    request: RequestMessage,
    show: (request: RequestMessage) => Promise<void>,
  ): Promise<void> => {
    try {
      await show(request);
    } catch {
      // Nothing of the failure is told: it could hold a path.
      log('the changes of a turn could not be looked at');
      await fail(
        request.id,
        ErrorCode.InternalError,
        'the changes of the turn could not be looked at',
      );
    }
  };

  return { turnReview, turnFile, turnLines, showing };
}
