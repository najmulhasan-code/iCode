// Changes and commands that wait for an answer: how the core asks about them,
// and how a client answers.
import type { RequestId } from './messages.js';
import { MAX_CHANGE_PATH, type TurnFile, isPathFromFolder, isTurnFiles } from './turnFiles.js';
import { isCount, isRecord } from './valueChecks.js';

/**
 * Notification from the core: a change or a command waits for an answer. The
 * client answers with `chat/approve`, for the person or with what they said.
 * Sent only to a client that said at `initialize` that it does this.
 */
export const CHAT_APPROVAL_METHOD = 'chat/approval';

/** Request from a client: the answer to a change or a command that waits. */
export const CHAT_APPROVE_METHOD = 'chat/approve';

/** The most characters of the lines of one change together, line ends counted. */
export const MAX_CHANGE_CHARS = 1024 * 1024;

/** The most lines around a change that are shown with it, on each side. */
const MAX_CONTEXT_LINES = 3;

/**
 * One place of a file where lines go or come. `removed` and `added`
 * are every line that goes and every line that comes, whole: nothing of
 * them is ever left out, so what is approved is what was shown. `before`
 * and `after` are a few unchanged lines around them. `line` is the number,
 * from 1, of the first line that goes or comes, as the file was before. Lines
 * hold no line end.
 */
export interface ChangedPlace {
  readonly line: number;
  readonly before: readonly string[];
  readonly removed: readonly string[];
  readonly added: readonly string[];
  readonly after: readonly string[];
}

/**
 * One change to one file, as the person is shown it: its first place, and in
 * `more` every other one, in the order of the file. They are made together or
 * not at all.
 *
 * `root` is the folder of the workspace the file is in, as the client gave
 * it, and `path` leads from there with forward slashes. `undoable` says
 * whether the change can be taken back afterwards. `guarded` says that the
 * file is one through which a change can become something that runs by
 * itself, such as a task of the editor or a hook of a commit: such a
 * change waits for the person, unless they asked for it.
 */
export interface ProposedChange extends ChangedPlace {
  readonly kind: 'edit' | 'create';
  readonly root: string;
  readonly path: string;
  readonly undoable: boolean;
  readonly guarded: boolean;
  readonly more?: readonly ChangedPlace[];
  /** Of how many edits the change is made, when the model asked for several in a row. */
  readonly edits?: number;
  /** How many more of them did not fit the file, and are no part of the change. */
  readonly left?: number;
}

/**
 * A change the core asks the client about. `approval` names it in the answer and
 * is good for one answer. `call` is the number of the tool request, as in
 * `chat/tool`. The wait ends by itself, as a refusal, when the request it
 * belongs to is stopped or ends.
 */
export interface ChatApprovalParams {
  readonly requestId: RequestId;
  readonly call: number;
  readonly approval: string;
  readonly name: string;
  readonly change: ProposedChange;
  /**
   * Whether the engine holds that the person must be asked, whatever they
   * chose: the change cannot be taken back, or it is to a file through
   * which a change runs by itself. A client never accepts such a change
   * for the person, except one that is `wanted`. It may still answer that
   * the file is not saved, or refuse it without asking.
   *
   * For every other change the client decides. Whether the person wants
   * to be asked about each change is theirs to choose, and the client
   * keeps that choice: the engine does not know it. The choice is to
   * count for every change that is not answered yet, and is to be the
   * person's own: never taken from a setting of the workspace, which a
   * project they open could carry. A client that accepts for the person
   * first answers `unsaved` when the file is open with changes that are
   * not saved.
   */
  readonly mustAsk: boolean;
  /** As for a command. */
  readonly wanted?: boolean;
}

export const MAX_COMMAND_CHARS = 8000;

/** The most characters of the sentence the model asks about a command with. */
export const MAX_COMMAND_QUESTION = 300;

/**
 * A command the model wants to run, as the person is shown it. `command`
 * is the whole command line, and `root` the folder it runs in.
 *
 * `toAllow` holds the plain commands the line is made of that the engine
 * does not know as ones that only look, each as its words. It is empty
 * when every part only looks. It is left out when the line cannot be
 * allowed for good: it could not be read with certainty, or a part of it
 * changes where or how the other parts run.
 */
export interface ProposedCommand {
  readonly kind: 'command';
  readonly command: string;
  readonly root: string;
  readonly toAllow?: readonly (readonly string[])[];
  /**
   * The command keeps running after the reply, until it is stopped or its
   * chat is closed. `toAllow` is then left out, and a client accepts it for
   * the person only when it is `wanted`.
   */
  readonly background?: true;
  /**
   * The command is ordinary work, such as a test or a build: it was read
   * with certainty, and no part of it is on the danger list, changes where
   * or how the other parts run, fetches packages, or is given its code as
   * text. A client whose person chose that work goes on unasked may accept
   * it without a question. Never set with `background`.
   */
  readonly ordinary?: true;
  /**
   * What the model says to the person when they are asked: one line, in its
   * own words. They are only its words: a client shows them as plain text,
   * apart from the command, and always shows the command itself as well.
   */
  readonly question?: string;
  /**
   * Set when nothing runs, and these files are put back to what they held
   * before an earlier reply. `command` then says so in words and names them,
   * all of them unless `ordinary` is set and they are many. With `ordinary`
   * no work of the person can be lost by it, and none of them can make code
   * run. It is a change to files all the same: a client whose person wants to
   * be asked before changes asks them. In every case a client answers
   * `unsaved` when one of them is open with changes that are not saved.
   */
  readonly restores?: readonly TurnFile[];
}

/**
 * A command the core asks the client about, under `chat/approval` like a
 * change, and answered the same way. Sent only to a client that said at
 * `initialize` that it shows commands.
 */
export interface ChatCommandApprovalParams {
  readonly requestId: RequestId;
  readonly call: number;
  readonly approval: string;
  readonly name: string;
  readonly command: ProposedCommand;
  /**
   * True when `toAllow` is left out: the client never accepts such a
   * command for the person. Any other command the client accepts without
   * asking only when every part in `toAllow` is, word for word, on the list
   * of commands the person allowed for this folder. That list is the
   * person's own and the client keeps it: never in a setting of the
   * workspace, which a project they open could carry. An answer of "always"
   * adds the parts of `toAllow` to it. A command marked `ordinary` the
   * client may also accept without asking while the person has chosen that
   * work goes on unasked, whatever `mustAsk` says.
   */
  readonly mustAsk: boolean;
  /**
   * What the core found in the person's own messages. Before it asks the
   * person about a command, a client whose person chose that work goes on
   * unasked answers `read`. The core then reads whether those
   * messages already ask for exactly this, and asks the client once more
   * with what it found. True is the only other reason to accept a command,
   * or a change marked `mustAsk`, for the person, and only while their
   * choice stands. False says that they are to be asked: they did not ask
   * for it, or want to be asked first.
   */
  readonly wanted?: boolean;
}

/**
 * The answer to a change. `unsaved` is the client's own answer when the
 * file is open with changes that are not saved: the change is then not
 * made, whatever the person said. `read` accepts nothing: the core reads
 * whether the person asked for it, and asks the client once more. It counts
 * once, and only for a question without `wanted`.
 */
export type ApprovalAnswer = 'accept' | 'refuse' | 'unsaved' | 'read';

export const APPROVAL_ANSWERS: readonly ApprovalAnswer[] = ['accept', 'refuse', 'unsaved', 'read'];

/** The most characters of what the person said with an answer. */
export const MAX_APPROVE_SAID = 4000;

export interface ChatApproveParams {
  readonly approval: string;
  readonly decision: ApprovalAnswer;
  /**
   * What the person wrote as their answer, whatever it is. Only with
   * `refuse`: the client accepts nothing by it. The core first has it read:
   * words that clearly agree to exactly this command or change have it done,
   * once, and any others go to the model.
   */
  readonly said?: string;
  /** Which files are not saved, of those a command would put back. Only with `unsaved`. */
  readonly unsaved?: readonly TurnFile[];
}

/** Whether a value is a list of lines, each a text without a line end. A list with a gap is none. */
function isLines(value: unknown): value is string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  // Walked one by one: a gap in the list is then met as what is no text.
  for (const line of value as unknown[]) {
    if (typeof line !== 'string' || /[\r\n]/.test(line)) {
      return false;
    }
  }
  return true;
}

/** Whether a value is a place where something changes. */
function isChangedPlace(value: unknown): value is ChangedPlace {
  return (
    isRecord(value) &&
    isCount(value.line) &&
    value.line >= 1 &&
    isLines(value.before) &&
    isLines(value.removed) &&
    isLines(value.added) &&
    isLines(value.after) &&
    value.before.length <= MAX_CONTEXT_LINES &&
    value.after.length <= MAX_CONTEXT_LINES &&
    // A change that changes nothing is none.
    value.removed.length + value.added.length > 0
  );
}

/** The number of the first line after a place, as the file was before. */
const endOf = (place: ChangedPlace | undefined): number =>
  place === undefined ? 1 : place.line + place.removed.length;

/** Every place of a change, in the order of the file. */
export function placesOf(change: ProposedChange): readonly ChangedPlace[] {
  return [change, ...(change.more ?? [])];
}

export function isProposedChange(value: unknown): value is ProposedChange {
  if (!isRecord(value)) {
    return false;
  }
  if (
    (value.kind !== 'edit' && value.kind !== 'create') ||
    typeof value.root !== 'string' ||
    value.root === '' ||
    value.root.length > MAX_CHANGE_PATH ||
    /[\r\n\0]/.test(value.root) ||
    !isPathFromFolder(value.path) ||
    typeof value.undoable !== 'boolean' ||
    typeof value.guarded !== 'boolean' ||
    (value.edits !== undefined && !isCount(value.edits)) ||
    (value.left !== undefined && !isCount(value.left)) ||
    (value.more !== undefined && !Array.isArray(value.more))
  ) {
    return false;
  }
  const places: unknown[] = [value, ...((value.more ?? []) as unknown[])];
  if (!isChangedPlace(value) || !places.every(isChangedPlace)) {
    return false;
  }
  // Each place begins after the one before it: none is shown twice, or out of its order.
  if (places.some((place, at) => place.line < endOf(places[at - 1]))) {
    return false;
  }
  // A new file is all there is of it: it starts at its first line, and has nothing around it.
  if (
    value.kind === 'create' &&
    (value.removed.length > 0 ||
      value.more !== undefined ||
      value.line !== 1 ||
      value.before.length > 0 ||
      value.after.length > 0)
  ) {
    return false;
  }
  let chars = 0;
  for (const lines of places.flatMap((one) => [one.before, one.removed, one.added, one.after])) {
    for (const line of lines) {
      chars += line.length + 1;
      if (chars > MAX_CHANGE_CHARS) {
        return false;
      }
    }
  }
  return true;
}

/**
 * A change with nothing in it but what a change holds, in lists of its own:
 * what was checked is then what is sent on, whatever else the value given
 * carried and whatever is done to it afterwards. Nothing for what is no change.
 */
export function wholeChange(value: unknown): ProposedChange | undefined {
  if (!isProposedChange(value)) {
    return undefined;
  }
  const placeOf = ({ line, before, removed, added, after }: ChangedPlace): ChangedPlace => ({
    line,
    before: [...before],
    removed: [...removed],
    added: [...added],
    after: [...after],
  });
  const change: ProposedChange = {
    kind: value.kind,
    root: value.root,
    path: value.path,
    ...placeOf(value),
    undoable: value.undoable,
    guarded: value.guarded,
    ...(value.more === undefined ? {} : { more: value.more.map(placeOf) }),
    ...(value.edits === undefined ? {} : { edits: value.edits }),
    ...(value.left === undefined ? {} : { left: value.left }),
  };
  // Asked again of the copy: a value can answer differently each time it is read.
  return isProposedChange(change) ? change : undefined;
}

/** Whether a text can name a change that waits: 32 hexadecimal digits. */
function isApprovalId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

/** What a question about a change and one about a command have in common. */
function isApprovalBase(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !('requestId' in value)) {
    return false;
  }
  const id = value.requestId;
  if (id !== null && typeof id !== 'string' && typeof id !== 'number') {
    return false;
  }
  return (
    isCount(value.call) &&
    isApprovalId(value.approval) &&
    typeof value.name === 'string' &&
    /^[A-Za-z0-9_]{1,64}$/.test(value.name) &&
    typeof value.mustAsk === 'boolean' &&
    (value.wanted === undefined || typeof value.wanted === 'boolean')
  );
}

export function isChatApprovalParams(value: unknown): value is ChatApprovalParams {
  return isApprovalBase(value) && isProposedChange(value.change);
}

/** The most parts of a command that are named to be allowed. */
export const MAX_COMMAND_PARTS = 64;

function isCommandPart(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((word) => typeof word === 'string' && !/[\r\n\0]/.test(word))
  );
}

export function isProposedCommand(value: unknown): value is ProposedCommand {
  return (
    isRecord(value) &&
    value.kind === 'command' &&
    typeof value.command === 'string' &&
    value.command.trim() !== '' &&
    value.command.length <= MAX_COMMAND_CHARS &&
    !value.command.includes('\0') &&
    typeof value.root === 'string' &&
    value.root !== '' &&
    value.root.length <= MAX_CHANGE_PATH &&
    !/[\r\n\0]/.test(value.root) &&
    (value.toAllow === undefined ||
      (Array.isArray(value.toAllow) &&
        value.toAllow.length <= MAX_COMMAND_PARTS &&
        value.toAllow.every(isCommandPart))) &&
    (value.background === undefined ||
      (value.background === true && value.toAllow === undefined)) &&
    (value.ordinary === undefined || (value.ordinary === true && value.background === undefined)) &&
    (value.question === undefined ||
      (typeof value.question === 'string' &&
        value.question.trim() !== '' &&
        value.question.length <= MAX_COMMAND_QUESTION &&
        !/[\r\n\0\u2028\u2029]/.test(value.question))) &&
    (value.restores === undefined ||
      (isTurnFiles(value.restores) &&
        value.restores.length > 0 &&
        value.toAllow === undefined &&
        value.background === undefined))
  );
}

/**
 * A copy of a command with nothing but what a command holds, or nothing
 * for what is no command: what was checked is then what is sent on.
 */
export function wholeCommand(value: unknown): ProposedCommand | undefined {
  if (!isProposedCommand(value)) {
    return undefined;
  }
  const command: ProposedCommand = {
    kind: 'command',
    command: value.command,
    root: value.root,
    ...(value.toAllow === undefined ? {} : { toAllow: value.toAllow.map((part) => [...part]) }),
    ...(value.background === true ? { background: true } : {}),
    ...(value.ordinary === true ? { ordinary: true } : {}),
    ...(value.question === undefined ? {} : { question: value.question }),
    ...(value.restores === undefined
      ? {}
      : { restores: value.restores.map(({ root, path }) => ({ root, path })) }),
  };
  // Asked again of the copy: a value can answer differently each time it is read.
  return isProposedCommand(command) ? command : undefined;
}

export function isChatCommandApprovalParams(value: unknown): value is ChatCommandApprovalParams {
  return (
    isApprovalBase(value) &&
    isProposedCommand(value.command) &&
    // A command that cannot be allowed for good always waits for the person.
    (value.command.toAllow !== undefined || value.mustAsk === true)
  );
}

export function isChatApproveParams(value: unknown): value is ChatApproveParams {
  return (
    isRecord(value) &&
    isApprovalId(value.approval) &&
    APPROVAL_ANSWERS.includes(value.decision as ApprovalAnswer) &&
    (value.said === undefined ||
      (typeof value.said === 'string' && value.said.length <= MAX_APPROVE_SAID)) &&
    (value.unsaved === undefined || (value.decision === 'unsaved' && isTurnFiles(value.unsaved)))
  );
}
