import {
  CHAT_APPROVAL_METHOD,
  CHAT_TOOL_METHOD,
  type ChatApprovalParams,
  type ChatCommandApprovalParams,
  type ChatToolParams,
  CoreErrorCode,
  ErrorCode,
  MAX_CHANGE_PATH,
  type RequestMessage,
  isChatApproveParams,
  placesOf,
  wholeChange,
  wholeCommand,
} from '@icode/protocol';
import { randomBytes } from 'node:crypto';
import {
  type AboutToDo,
  type PersonsMessage,
  isPlainYes,
  readAnswer,
  readRequest,
} from './answerReader.js';
import type { Connection } from '../connection.js';
import { type Turn, type Written, personsWords } from '../context/conversation.js';
import type { ApprovalDecision, ApprovalRequest } from '../loop/agentLoop.js';
import type { SentMessages } from '../loop/sentMessages.js';
import type { TurnProgress } from '../loop/turnProgress.js';
import { type ChatMessage, type Model, messageText } from '../providers/model.js';
import { oneLine } from '../tools/oneLine.js';
import { isToolName, toolRequestsOf } from '../tools/tools.js';

/**
 * The changes that wait for the person, each by the name it was asked
 * under. A name is taken out the moment its wait ends, whatever ended it,
 * so an answer that comes after finds nothing.
 */
export type WaitingApprovals = Map<string, (decision: ApprovalDecision | 'read') => void>;

/** What was asked about cannot be shown, so it is not approved. */
const NOT_SHOWN: ApprovalDecision = {
  accept: false,
  why: 'the change could not be shown to the person',
};

/**
 * A copy with nothing but what a change or a command holds: what is checked
 * here is what the person is shown, whatever the tool does with its own value.
 */
function shownOf({ name, ask }: ApprovalRequest) {
  try {
    const change = wholeChange(ask);
    const command = change === undefined ? wholeCommand(ask) : undefined;
    if (!isToolName(name)) {
      return undefined;
    }
    return change !== undefined
      ? // The person must be asked when the change cannot be taken
        // back, or the file is one through which a change runs. For any
        // other change the client knows what the person chose.
        { change, mustAsk: !change.undoable || change.guarded }
      : command !== undefined
        ? // A command that cannot be allowed for good always waits for the person.
          { command, mustAsk: command.toAllow === undefined }
        : undefined;
  } catch {
    // A value that breaks while it is read is no change.
    return undefined;
  }
}

type Shown = NonNullable<ReturnType<typeof shownOf>>;

/** What the person wrote in place of an answer, for the engine to read. */
const theirWords = (decision: ApprovalDecision): string | undefined =>
  !decision.accept && (decision.said ?? '').trim() !== '' ? decision.said : undefined;

/** What is asked about, for a reading. */
function aboutOf({ change, command, mustAsk }: Shown): AboutToDo {
  if (command !== undefined) {
    return {
      command: command.command,
      folder: command.root,
      background: command.background === true,
    };
  }
  const places = placesOf(change);
  return {
    file: change.path,
    change: change.kind === 'create' ? 'new' : 'edited',
    removed: places.flatMap(({ removed }) => removed),
    added: places.flatMap(({ added }) => added),
    guarded: mustAsk,
  };
}

export interface AskingTurn {
  readonly request: Pick<RequestMessage, 'id'>;
  readonly model: Model;
  /** Aborted when the turn is stopped. */
  readonly stopped: AbortSignal;
  /** The conversation up to the message that began the turn, and that message. */
  readonly turn: Pick<Turn, 'whole'>;
  /** The replies and results added to it so far. */
  readonly steps: readonly ChatMessage[];
  readonly sent: SentMessages;
  readonly progress: Pick<TurnProgress, 'callOf' | 'facts' | 'targets'>;
}

/** What asks the person about the changes and commands of one turn. */
export function approvalsOf(
  { request, model, stopped, turn, steps, sent, progress }: AskingTurn,
  waiting: WaitingApprovals,
  { send }: Pick<Connection, 'send'>,
  log: (text: string) => void,
) {
  const { callOf, facts, targets } = progress;
  /** The commands of this turn for which the person's messages were read, by the key of their request. */
  const readBefore = new Map<
    string,
    { readonly line: string; readonly words: ReadonlySet<string> }
  >();
  /**
   * What the person answered with neither a yes nor a no: what was asked, how
   * far the turn was, and the last message they had sent by then.
   */
  let open:
    { readonly whatIsAsked: string; readonly at: number; readonly last: number } | undefined;
  /**
   * Whether the same is asked again in the very next step, with nothing said
   * or done for the person in between. What they said would stay without an
   * answer: what the model only thinks they never see. It is told that once.
   */
  const isUnanswered = (whatIsAsked: string, key: string): boolean => {
    const before = open;
    open = undefined;
    if (before?.whatIsAsked !== whatIsAsked || before.last !== sent.last) {
      return false;
    }
    const [reply, ...more] = steps.slice(before.at).filter((step) => step.role === 'assistant');
    return (
      reply !== undefined &&
      more.length === 0 &&
      messageText(reply).trim() === '' &&
      toolRequestsOf(reply.parts)[0]?.key === key
    );
  };
  /** Tells a request as started once more: until now words of the person were read, and nothing was done. */
  const startsNow = (asked: ApprovalRequest): void => {
    if (stopped.aborted) {
      return;
    }
    const target = targets.get(asked.key);
    const params: ChatToolParams = {
      requestId: request.id,
      call: callOf(asked.key),
      step: 'start',
      name: asked.name,
      ...(target === undefined ? {} : { target }),
    };
    void send({ jsonrpc: '2.0', method: CHAT_TOOL_METHOD, params });
  };
  /** Asks the client once about a change or a command, and waits for its answer. */
  const askClient = (
    asked: ApprovalRequest,
    shown: Shown,
    signal: AbortSignal,
    wanted?: boolean,
  ): Promise<ApprovalDecision | 'read'> =>
    new Promise((resolve) => {
      let approval = randomBytes(16).toString('hex');
      while (waiting.has(approval)) {
        approval = randomBytes(16).toString('hex');
      }
      const stop = (): void => {
        if (ends()) {
          resolve({ accept: false });
        }
      };
      /** Once, and the name is gone in the same step. */
      const ends = (): boolean => {
        if (waiting.get(approval) !== done) {
          return false;
        }
        waiting.delete(approval);
        signal.removeEventListener('abort', stop);
        return true;
      };
      const done = (decision: ApprovalDecision | 'read'): void => {
        if (!ends()) {
          return;
        }
        // Which messages came before the answer is only known now. Of
        // an answer without words the person may know nothing.
        const theirs =
          decision !== 'read' &&
          (decision.said !== undefined || (!decision.accept && decision.why === undefined));
        resolve(theirs ? { ...decision, after: sent.last } : decision);
      };
      waiting.set(approval, done);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) {
        stop();
        return;
      }
      const params: ChatApprovalParams | ChatCommandApprovalParams = {
        requestId: request.id,
        call: callOf(asked.key),
        approval,
        name: asked.name,
        ...shown,
        ...(wanted === undefined ? {} : { wanted }),
      };
      // A write that fails ends the connection, and with it this wait.
      void send({ jsonrpc: '2.0', method: CHAT_APPROVAL_METHOD, params });
    });
  /**
   * The person answered with a message: the model of this turn reads whether
   * they agree to exactly what they saw.
   */
  const readTheirs = async (
    { said = '', after }: { readonly said?: string; readonly after?: number },
    asked: ApprovalRequest,
    shown: readonly Shown[],
    whatIsAsked: string,
    signal: AbortSignal,
  ): Promise<ApprovalDecision> => {
    const when = after === undefined ? {} : { after };
    // Kept at once, for a stop while it is read. Not a bare yes: the stop
    // took that back, and later it could pass for a yes to something else.
    if (!isPlainYes(said)) {
      asked.heard?.(said, after);
    }
    const command = shown[0]?.command;
    const question = command?.question;
    const about = shown.map(aboutOf);
    const meant = await readAnswer(
      model,
      {
        ...(question === undefined ? {} : { question }),
        ...(about.length === 1 && about[0] !== undefined
          ? about[0]
          : { files: about.filter((one) => 'file' in one) }),
        said,
      },
      signal,
      { log },
    );
    // Where nothing could read it, a plain yes counts by itself: to a
    // question, to a change, which is shown whole and asks nothing else, or
    // to files put back, which the words above them say.
    const byItself =
      meant === 'unread' &&
      (command === undefined || question !== undefined || command.restores !== undefined) &&
      isPlainYes(said);
    if (meant !== 'yes' && !byItself) {
      if (meant !== 'no') {
        open = { whatIsAsked, at: steps.length, last: after ?? sent.last };
      }
      return { accept: false, said, meant, ...when };
    }
    return { accept: true, said, ...when };
  };
  /**
   * Asks about the changes of several files in one question. A file the
   * client turns away, such as one that is not saved, is left out of it. What
   * the person wrote counts for the files that waited then, and is read once.
   */
  const approveTogether = async (
    all: readonly [ApprovalRequest, ...ApprovalRequest[]],
    signal: AbortSignal,
  ): Promise<readonly ApprovalDecision[]> => {
    const asks = all.flatMap((asked) => {
      const shown = shownOf(asked);
      return shown?.change === undefined || shown.mustAsk ? [] : [{ asked, shown }];
    });
    if (asks.length < all.length) {
      log('changes could not be shown together, and were not made');
      return all.map(() => NOT_SHOWN);
    }
    const whatIsAsked = JSON.stringify(asks.map(({ shown }) => shown));
    if (isUnanswered(whatIsAsked, all[0].key)) {
      return all.map(() => ({ accept: false, unanswered: true }));
    }
    const answers = await Promise.all(
      asks.map(async ({ asked, shown }) => {
        const answer = await askClient(asked, shown, signal);
        const decision: ApprovalDecision = answer === 'read' ? { accept: false } : answer;
        return { asked, shown, decision };
      }),
    );
    const read = new Map<string, ApprovalDecision>();
    for (const { asked, decision } of answers) {
      const said = theirWords(decision);
      if (said === undefined || read.has(asked.key)) {
        continue;
      }
      const same = answers.filter((one) => theirWords(one.decision) === said);
      const meant = await readTheirs(
        decision,
        asked,
        same.map(({ shown }) => shown),
        whatIsAsked,
        signal,
      );
      for (const one of same) {
        // Their words stand with the first of the files they are about.
        read.set(one.asked.key, one.asked === asked ? meant : { accept: meant.accept });
        if (meant.accept) {
          startsNow(one.asked);
        }
      }
    }
    return answers.map(({ asked, decision }) => read.get(asked.key) ?? decision);
  };
  /**
   * Asks the person about a change, through the client, and waits for
   * the answer. A client that would not ask them about work they asked for
   * has their messages read first, and is asked again. The wait ends as a
   * refusal when the request is stopped, which a connection that fails does
   * to every request. An answer in the person's own words is read before it
   * counts.
   */
  const approve = async (
    asked: ApprovalRequest,
    signal: AbortSignal,
    more: readonly ApprovalRequest[],
  ): Promise<ApprovalDecision | readonly ApprovalDecision[]> => {
    if (more.length > 0) {
      return approveTogether([asked, ...more], signal);
    }
    const shown = shownOf(asked);
    if (shown === undefined) {
      log('a change could not be shown, and was not made');
      return NOT_SHOWN;
    }
    const { command } = shown;
    /** Whether the model says that the person wants to be asked first. */
    const asksFirst = (asked.ask as { askFirst?: unknown }).askFirst === true;
    const whatIsAsked = JSON.stringify(shown);
    if (isUnanswered(whatIsAsked, asked.key)) {
      return { accept: false, unanswered: true };
    }
    // A command the model has them asked about is one they did not ask for as it stands.
    const first = await askClient(asked, shown, signal, asksFirst ? false : undefined);
    let decision: ApprovalDecision = first === 'read' ? { accept: false } : first;
    if (first === 'read' && !asksFirst) {
      const line = command?.command.trim();
      const whole = [...turn.whole, ...steps];
      const words = personsWords(whole, sent.kept);
      // They asked for it once, and it is done: a second time, such as
      // to publish again, is for them to say anew, unless they said that
      // they need not be asked. One that failed is tried again.
      const done = [...readBefore].findLast(
        ([key, before]) => before.line === line && facts.get(key)?.state === 'succeeded',
      );
      const marked = (written: readonly Written[]): readonly PersonsMessage[] =>
        written.map(({ at, message }) =>
          done?.[1].words.has(at) === true ? { ...message, done: true } : message,
        );
      const reads = (messages: readonly PersonsMessage[]) =>
        readRequest(model, messages, aboutOf(shown), signal, { log });
      const told = marked(words);
      const fresh = told.filter((message) => message.done !== true);
      // A guarded file is never covered by what they allowed along with
      // something that is done. And what can never be allowed for good, such
      // as to publish, needs new words of theirs the second time.
      const isGuarded = command === undefined && shown.mustAsk;
      const counting = isGuarded ? fresh : told;
      const needsNew = isGuarded || (done !== undefined && command?.toAllow === undefined);
      if (line !== undefined) {
        readBefore.set(asked.key, { line, words: new Set(words.map(({ at }) => at)) });
      }
      let meant = needsNew && fresh.length === 0 ? 'other' : await reads(counting);
      // What was left out, such as a message kept for later, asks for nothing,
      // but it can forbid: with it back in its place, it must still be a yes.
      const all = marked(personsWords(whole, sent.kept, { taken: sent.taken }));
      if (meant === 'yes' && all.length > counting.length) {
        meant = await reads(all);
      }
      // They wrote something meanwhile: the model hears that before anything is asked.
      if (command !== undefined && sent.waiting) {
        return { accept: false, held: true };
      }
      const second = await askClient(asked, shown, signal, meant === 'yes');
      decision = second === 'read' ? { accept: false } : second;
      if (decision.accept) {
        startsNow(asked);
      }
    }
    if (theirWords(decision) === undefined) {
      return decision;
    }
    const answer = await readTheirs(decision, asked, [shown], whatIsAsked, signal);
    if (answer.accept) {
      startsNow(asked);
    }
    return answer;
  };
  return approve;
}

export function answerApproval(
  waiting: WaitingApprovals,
  { reply, fail }: Pick<Connection, 'reply' | 'fail'>,
  request: RequestMessage,
): void {
  if (!isChatApproveParams(request.params)) {
    void fail(request.id, ErrorCode.InvalidParams, 'chat/approve needs an approval and a decision');
    return;
  }
  const done = waiting.get(request.params.approval);
  if (done === undefined) {
    void fail(request.id, CoreErrorCode.UnknownApproval, 'no change waits under this approval');
    return;
  }
  const { decision, said, unsaved = [] } = request.params;
  done(
    decision === 'read'
      ? 'read'
      : decision === 'accept'
        ? { accept: true }
        : decision === 'unsaved'
          ? {
              accept: false,
              why: `${
                oneLine(unsaved.map(({ path }) => path).join(', '), MAX_CHANGE_PATH) ?? 'a file'
              } ${unsaved.length > 1 ? 'are' : 'is'} open in the editor with changes that are not saved, and the person must save or discard them first`,
            }
          : // What the person wrote goes on with it. About a command, it is read first.
            { accept: false, ...(said === undefined ? {} : { said }) },
  );
  void reply(request.id, {});
}
