import {
  type ApprovalAnswer,
  type ChangedByTurn,
  type ChatTurnReviewResult,
  type ChatUndoFilesResult,
  CoreErrorCode,
  type ChatUndoResult,
  type ContextSize,
  type PastEntry,
  type ProposedChange,
  type RequestTiming,
  type RulesInUse,
  type StopReason,
} from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import {
  type ChatBackend,
  ChatPanelController,
  type PanelMessage,
  type PanelPort,
  questionOf,
  type ShownReview,
  type WorkingCount,
} from './chatPanel';
import {
  ChatError,
  type ChatLine,
  ConversationLostError,
  SavedChatInUseError,
  type ConversationRef,
  type ReplyEnd,
  type ThinkingStep,
  type TurnRef,
} from './chatSession';
import type { ChangeQuestion } from './changeDecisions';
import type { CommandDecision, CommandQuestion } from './commandDecisions';
import {
  ASKED_PATHS,
  ASKED_UNSURE_PATHS,
  type ChangeMode,
  type Effort,
  type EffortChoices,
  type ToolStep,
  withText,
} from './panelProtocol';

type ShowMessage = Extract<PanelMessage, { type: 'show' }>;

/** What a chat's `send` takes after the text. */
type SendRest = Parameters<ChatLine['send']> extends [string, ...infer Rest] ? Rest : never;

/**
 * A chat backend the test drives: each send waits until the test ends it.
 * Like the real session, a send begins a conversation when there is none, and
 * refuses one that the engine has lost.
 */
function fakeChat() {
  const sends: {
    text: string;
    conversation: string;
    piece: (text: string) => void;
    think: (step: ThinkingStep) => void;
    tool: (step: ToolStep) => void;
    /** Asks about a change, as the engine does. Resolves with what it is answered. */
    change: (question: ChangeQuestion) => Promise<ApprovalAnswer>;
    /** Asks about a command, as the engine does. */
    command: (question: CommandQuestion) => Promise<ApprovalAnswer | CommandDecision>;
    /** Tells the saved chat of the turn, as the engine does when the turn begins. */
    saved: (chatId: string) => void;
    end: (
      stopReason: StopReason,
      context?: ContextSize,
      timing?: Partial<RequestTiming>,
      changes?: ChangedByTurn,
    ) => void;
    fail: (message: string, timing?: Partial<RequestTiming>) => void;
  }[] = [];
  let cancels = 0;
  let created = 0;
  /** The turns asked to be discarded, and what the engine answers each time. */
  const discards: {
    turn: TurnRef;
    kept: ChatUndoFilesResult;
    unsaved: (root: string, path: string) => boolean;
    uncertain: boolean;
  }[] = [];
  /** `kept`: what the engine keeps of a turn. */
  const undo: { kept: () => Promise<ChatUndoFilesResult>; answer: () => Promise<ChatUndoResult> } =
    {
      kept: () =>
        Promise.resolve({ checkpoint: 'k', files: [{ root: '/work', path: 'src/a.ts' }] }),
      answer: () => Promise.resolve({ files: [], again: false }),
    };
  const state: {
    /** Conversations the engine has lost. */
    lost: Set<string>;
    /** While set, a message waits for it before it leaves. */
    late?: Promise<void> | undefined;
    /** Set when the engine refuses to let go of a conversation. */
    closeRefused?: boolean;
  } = { lost: new Set() };
  /** What the engine has saved: the list, each chat's past turns, and each conversation's chat. */
  const saved = {
    list: undefined as
      { chatId: string; title: string; turns: number; lastAt: number; open?: true }[] | undefined,
    entries: new Map<string, PastEntry[]>(),
    chatOf: new Map<string, string>(),
    /** Why a chat is not opened, by its id. */
    refused: new Map<string, Error>(),
    /** The chats asked to be deleted. */
    deleted: [] as string[],
    /** Why each conversation is not saved, when it is not. */
    notSaved: new Map<string, 'not-configured' | 'full' | 'taken'>(),
    /** The project rules the engine tells with the end of each reply, by conversation. */
    rules: new Map<string, RulesInUse>(),
  };
  /** Sends a message in a chat, as the session does: a chat begins its conversation with its first message. */
  const sendIn = (
    line: { conversation: ConversationRef | undefined; sending: boolean },
    text: string,
    [onText, onThinking, onTool, onChange, onCommand, onSaved]: SendRest,
  ): Promise<ReplyEnd> => {
    if (line.conversation !== undefined && state.lost.has(line.conversation.id)) {
      return Promise.reject(new ConversationLostError());
    }
    if (line.conversation === undefined) {
      created += 1;
      line.conversation = { generation: 1, id: `c${String(created)}` };
    }
    line.sending = true;
    const conversation = line.conversation.id;
    const number = sends.length + 1;
    const savedAs = saved.chatOf.get(conversation);
    if (savedAs !== undefined) {
      onSaved?.(savedAs);
    }
    return new Promise<ReplyEnd>((resolve, reject) => {
      sends.push({
        text,
        conversation,
        piece: onText,
        think: (step) => onThinking?.(step),
        tool: (step) => onTool?.(step),
        change: (question) => onChange?.(question) ?? Promise.resolve('refuse'),
        command: (question) => onCommand?.(question) ?? Promise.resolve('refuse'),
        saved: (chatId) => onSaved?.(chatId),
        end: (stopReason, context, timing, changes) => {
          const chatId = saved.chatOf.get(conversation);
          const notSaved = saved.notSaved.get(conversation);
          const rules = saved.rules.get(conversation);
          resolve({
            ...(rules === undefined ? {} : { rules }),
            stopReason,
            ...(chatId === undefined ? {} : { chatId }),
            ...(notSaved === undefined ? {} : { notSaved }),
            ...timing,
            ...(changes === undefined ? {} : { changes }),
            ...(context === undefined ? {} : { context }),
            turn: { generation: 1, conversationId: conversation, requestId: number },
          });
        },
        fail: (message, timing) => {
          // As the session fails: always with its own kind of error, which
          // carries what the core measured, or nothing.
          reject(new ChatError(message, timing));
        },
      });
    }).finally(() => {
      line.sending = false;
    });
  };
  /** The conversations the engine was told to let go of. */
  const closed: string[] = [];
  const backend: ChatBackend = {
    chat: (conversation) => {
      const line = { conversation, sending: false };
      return {
        get conversation() {
          return line.conversation;
        },
        get sending() {
          return line.sending;
        },
        send: (text, ...rest) =>
          state.late === undefined
            ? sendIn(line, text, rest)
            : state.late.then(() => sendIn(line, text, rest)),
        cancel: () => {
          cancels += 1;
        },
      };
    },
    discardFiles: () => undo.kept(),
    discard: (turn, kept, unsaved, uncertain) => {
      discards.push({ turn, kept, unsaved, uncertain });
      return undo.answer();
    },
    listSaved: () => Promise.resolve(saved.list === undefined ? undefined : { chats: saved.list }),
    close: (conversation) => {
      closed.push(conversation.id);
      return state.closeRefused === true
        ? Promise.reject(new ChatError('still working'))
        : Promise.resolve();
    },
    deleteSaved: (chatId) => {
      saved.deleted.push(chatId);
      return Promise.resolve();
    },
    openSaved: (chatId) => {
      const refused = saved.refused.get(chatId);
      if (refused !== undefined) {
        return Promise.reject(refused);
      }
      created += 1;
      const conversationId = `c${String(created)}`;
      saved.chatOf.set(conversationId, chatId);
      return Promise.resolve({
        conversation: { generation: 1, id: conversationId },
        opened: {
          conversationId,
          entries: saved.entries.get(chatId) ?? [],
          saving: { state: 'on' as const },
        },
      });
    },
  };
  return { backend, sends, state, saved, cancels: () => cancels, discards, undo, closed };
}

/** Lets everything that is ready to run, run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A page as the controller sees it. Like the real page, it confirms each
 * `show` with the unsent text of the chat it leaves, keeps the text in its
 * composer, and puts a message that was not sent back into the composer,
 * saying which one it put back. A held page receives `show` messages but
 * acts on them only when the test delivers them, as a page that is behind
 * would. A deaf page ignores answers to its messages, as a page that closes
 * before it reads them does.
 */
function page(controller: ChatPanelController, options: { held?: boolean; deaf?: boolean } = {}) {
  /** Every message except `show`. */
  const posted: PanelMessage[] = [];
  /** The `show` messages the page has acted on. */
  const shows: ShowMessage[] = [];
  const queue: ShowMessage[] = [];
  const state = {
    key: undefined as number | undefined,
    draft: '',
    /** The message waiting for its answer. */
    waiting: undefined as { id: number; text: string } | undefined,
    returned: [] as number[],
  };
  const takeBack = (): void => {
    if (state.waiting !== undefined) {
      const { id, text } = state.waiting;
      state.waiting = undefined;
      state.draft = state.draft === '' ? text : `${text}\n${state.draft}`;
      state.returned.push(id);
    }
  };
  /** The modes the page was told, in order. */
  const modes: ChangeMode[] = [];
  /** What the page was told each chat is doing, in order. */
  const states: Extract<PanelMessage, { type: 'chatState' }>[] = [];
  /** The efforts and choices the page was told, in order. */
  const efforts: Omit<Extract<PanelMessage, { type: 'effort' }>, 'type'>[] = [];
  const port = {
    posted,
    shows,
    modes,
    efforts,
    states,
    get key() {
      return state.key;
    },
    get draft() {
      return state.draft;
    },
    post: (message: PanelMessage) => {
      if (message.type === 'show') {
        if (options.held === true) {
          queue.push(message);
        } else {
          confirm(message);
        }
        return;
      }
      if (message.type === 'mode') {
        modes.push(message.mode);
        return;
      }
      if (message.type === 'effort') {
        efforts.push({ effort: message.effort, choices: message.choices });
        return;
      }
      if (message.type === 'chatState') {
        states.push(message);
        return;
      }
      posted.push(message);
      if (options.deaf === true || !('id' in message) || message.id !== state.waiting?.id) {
        return;
      }
      if (message.type === 'error' && message.withdraw === true) {
        takeBack();
        port.type(state.draft);
      } else if (message.type === 'end' || message.type === 'error') {
        state.waiting = undefined;
      }
    },
    /** Acts on the `show` messages that were held back, in order. */
    deliver: () => {
      for (const message of queue.splice(0)) {
        confirm(message);
      }
    },
    /** Types into the composer, which reports the text. */
    type: (text: string) => {
      state.draft = text;
      const returned = state.returned.splice(0);
      controller.handle(port, { type: 'draft', chat: state.key, text, returned });
    },
    /** Sends a message from the composer, in the chat the page shows. */
    send: (id: number, text: string) => {
      state.waiting = { id, text: text.trim() };
      state.draft = '';
      controller.handle(port, { type: 'send', chat: state.key, id, text, draft: '' });
    },
  };
  function confirm(message: ShowMessage): void {
    if (state.waiting !== undefined && state.waiting.id === message.leftRunning) {
      // The reply goes on in the chat the page leaves.
      state.waiting = undefined;
    }
    takeBack();
    const left =
      state.key === undefined
        ? null
        : { key: state.key, draft: state.draft, returned: state.returned.splice(0) };
    controller.handle(port, { type: 'switched', seq: message.seq, left });
    state.key = message.key;
    if (!message.carry) {
      state.draft = message.draft;
    }
    shows.push(message);
  }
  return port;
}

async function setup(mode: ChangeMode = 'ask') {
  const chat = fakeChat();
  /** What the panel told the person beside the chat. */
  const said: string[] = [];
  /** What the editor was told of the chats that work, in order. */
  const working: WorkingCount[] = [];
  /** The files the panel opened in the editor, as root and path. */
  const opened: string[] = [];
  /** The places brought forward: the page of a tab, or undefined for the side view. */
  const revealed: (PanelPort | undefined)[] = [];
  /** The chats new tabs were opened for. */
  const clock = { now: 1_000_000, elapsed: 5_000 };
  /** What the person's settings and editor hold. */
  const editor = {
    kept: [] as ChangeMode[],
    unsaved: new Set<string>(),
    allowed: [] as (readonly string[])[],
  };
  /** The reviews shown in the editor, and the conversations whose reviews ended. */
  const reviews = { shown: [] as ShownReview[], ended: [] as string[] };
  const controller = new ChatPanelController(chat.backend, {
    now: () => clock.now,
    elapsed: () => clock.elapsed,
    actions: {
      showChanges: (review) => {
        reviews.shown.push(review);
        return Promise.resolve();
      },
      endReviews: (owner) => {
        reviews.ended.push(owner);
      },
      copy: () => Promise.resolve(),
      openLink: () => undefined,
      openFile: (root, path) => {
        opened.push(`${root}|${path}`);
      },
      say: (message) => {
        said.push(message);
      },
      working: (count) => {
        working.push(count);
      },
      reveal: (shown) => {
        revealed.push(shown);
      },
    },
    changes: {
      mode: () => mode,
      keepMode: (chosen) => {
        editor.kept.push(chosen);
      },
      unsaved: (_root, path) => editor.unsaved.has(path),
      commands: {
        allowed: (folder) => (folder === '/work' ? editor.allowed : []),
        allow: (_folder, parts) => {
          editor.allowed.push(...parts);
        },
      },
    },
  });
  const port = page(controller);
  controller.attach(port);
  await settle();
  return { ...chat, clock, controller, port, editor, said, opened, working, revealed, reviews };
}

type Context = Awaited<ReturnType<typeof setup>>;

/** Sends one message from the page and lets its reply end. */
async function exchange(context: Context, id: number, text: string, reply = 'ok') {
  context.port.send(id, text);
  context.sends.at(-1)?.piece(reply);
  context.sends.at(-1)?.end('end');
  await settle();
}

describe('the thinking of the model', () => {
  it('goes to the page step by step, with the time the core measured', async () => {
    const { port, sends, clock } = await setup();
    port.send(1, 'hello');
    sends[0]?.think({ block: 0, step: 'start' });
    sends[0]?.think({ block: 0, step: 'text', text: 'Reading ' });
    sends[0]?.think({ block: 0, step: 'text', text: 'the parser.' });
    // The clock of the extension says something else, and is not used.
    clock.elapsed += 60_000;
    sends[0]?.think({ block: 0, step: 'end', elapsedMs: 9_400 });

    expect(port.posted).toEqual([
      { type: 'thinking', id: 1, block: 0, step: 'start', afterCall: 0 },
      { type: 'thinking', id: 1, block: 0, step: 'text', text: 'Reading ' },
      { type: 'thinking', id: 1, block: 0, step: 'text', text: 'the parser.' },
      { type: 'thinking', id: 1, block: 0, step: 'end', elapsedMs: 9_400 },
    ]);
  });

  it('is kept with the reply, apart from its text, and shown again when the chat is reopened', async () => {
    const { controller, port, sends, clock } = await setup();
    const chat = port.key;
    port.send(1, 'hello');
    sends[0]?.think({ block: 0, step: 'start' });
    sends[0]?.think({ block: 0, step: 'text', text: 'Reading the parser.' });
    clock.elapsed += 60_000;
    sends[0]?.think({ block: 0, step: 'end', elapsedMs: 9_000 });
    sends[0]?.piece('Done.');
    sends[0]?.end('end');
    await settle();

    const thinking = [{ summary: 'Reading the parser.', elapsedMs: 9_000 }];
    expect(port.posted.at(-1)).toMatchObject({ type: 'end', thinking });
    await controller.newChat();
    await controller.open(chat ?? -1);
    expect(port.shows.at(-1)?.entries.at(-1)).toMatchObject({
      kind: 'reply',
      text: 'Done.',
      thinking,
    });
  });

  it('keeps no request that was only ever written once the reply has ended', async () => {
    const { controller, port, sends } = await setup();
    const chat = port.key;
    port.send(1, 'hello');
    sends[0]?.piece('Making it.');
    sends[0]?.tool({ call: 0, step: 'writing', name: 'create_file', target: 'x.txt', lines: 3 });
    sends[0]?.end('max_tokens');
    await settle();

    // As a chat that is opened again shows it: the text, and no step.
    const end = port.posted.at(-1);
    expect(end).toMatchObject({ type: 'end', stopReason: 'max_tokens' });
    expect(end).not.toHaveProperty('parts');
    await controller.newChat();
    await controller.open(chat ?? -1);
    const kept = port.shows.at(-1)?.entries.at(-1);
    expect(kept).toMatchObject({ kind: 'reply', text: 'Making it.' });
    expect(kept).not.toHaveProperty('parts');
  });

  it('keeps each block after the tools asked for before it, also when the core says no place', async () => {
    const { port, sends } = await setup();
    port.send(1, 'hello');
    sends[0]?.think({ block: 0, step: 'start' });
    sends[0]?.think({ block: 0, step: 'end', elapsedMs: 1_000 });
    sends[0]?.tool({ call: 0, step: 'start', name: 'read_file', target: 'a.ts' });
    sends[0]?.tool({ call: 0, step: 'end', name: 'read_file', state: 'succeeded' });
    sends[0]?.think({ block: 1, step: 'start' });
    sends[0]?.think({ block: 1, step: 'end', elapsedMs: 2_000 });
    sends[0]?.end('end', undefined, {
      elapsedMs: 5_000,
      thinking: [
        { summary: 'First', elapsedMs: 1_000 },
        { summary: 'Then', elapsedMs: 2_000 },
      ],
    });
    await settle();

    expect(port.posted.filter((message) => message.type === 'thinking')).toMatchObject([
      { block: 0, afterCall: 0 },
      { block: 0, step: 'end' },
      { block: 1, afterCall: 1 },
      { block: 1, step: 'end' },
    ]);
    expect(port.posted.at(-1)).toMatchObject({
      type: 'end',
      thinking: [
        { summary: 'First', elapsedMs: 1_000, afterCall: 0 },
        { summary: 'Then', elapsedMs: 2_000, afterCall: 1 },
      ],
    });
  });

  it('ends a block that was still open when the reply was stopped, once, with its time', async () => {
    const { port, sends, clock } = await setup();
    port.send(1, 'hello');
    sends[0]?.think({ block: 0, step: 'start' });
    sends[0]?.think({ block: 0, step: 'text', text: 'Still ' });
    clock.elapsed += 6_000;
    sends[0]?.end('cancelled');
    await settle();

    expect(port.posted.at(-1)).toMatchObject({
      type: 'end',
      stopReason: 'cancelled',
      thinking: [{ summary: 'Still ', elapsedMs: 6_000 }],
    });
    expect(port.posted.filter((message) => message.type === 'thinking')).toHaveLength(2);
  });

  it('stays readable after a failure, also when no text was written', async () => {
    const { controller, port, sends, clock } = await setup();
    const chat = port.key;
    port.send(1, 'hello');
    sends[0]?.think({ block: 0, step: 'start' });
    sends[0]?.think({ block: 0, step: 'text', text: 'Reading.' });
    clock.elapsed += 2_000;
    sends[0]?.fail('The provider could not be reached.');
    await settle();

    const thinking = [{ summary: 'Reading.', elapsedMs: 2_000 }];
    expect(port.posted.at(-1)).toMatchObject({ type: 'error', thinking });
    await controller.newChat();
    await controller.open(chat ?? -1);
    expect(port.shows.at(-1)?.entries.slice(-2)).toMatchObject([
      { kind: 'reply', text: '', thinking },
      { kind: 'error' },
    ]);
  });

  it('keeps several blocks in the order they started', async () => {
    const { port, sends } = await setup();
    port.send(1, 'hello');
    for (const block of [0, 2]) {
      sends[0]?.think({ block, step: 'start' });
      sends[0]?.think({ block, step: 'text', text: `Block ${String(block)}.` });
      sends[0]?.think({ block, step: 'end', elapsedMs: 100 });
    }
    sends[0]?.end('end');
    await settle();

    expect(port.posted.at(-1)).toMatchObject({
      thinking: [{ summary: 'Block 0.' }, { summary: 'Block 2.' }],
    });
  });

  it('ignores a second start, and text or an end for a block that is unknown or has ended', async () => {
    const { port, sends } = await setup();
    port.send(1, 'hello');
    sends[0]?.think({ block: 5, step: 'text', text: 'no start' });
    sends[0]?.think({ block: 5, step: 'end', elapsedMs: 1 });
    sends[0]?.think({ block: 0, step: 'start' });
    sends[0]?.think({ block: 0, step: 'start' });
    sends[0]?.think({ block: 0, step: 'end', elapsedMs: 1 });
    sends[0]?.think({ block: 0, step: 'text', text: 'late' });
    sends[0]?.think({ block: 0, step: 'end', elapsedMs: 1 });

    expect(port.posted.map((message) => (message.type === 'thinking' ? message.step : ''))).toEqual(
      ['start', 'end'],
    );
  });

  it('adds nothing to a reply without thinking', async () => {
    const { port, sends } = await setup();
    port.send(1, 'hello');
    sends[0]?.end('end');
    await settle();

    expect(port.posted.at(-1)).not.toHaveProperty('thinking');
  });
});

describe('what the core measured about a request', () => {
  const told = { elapsedMs: 14_000, thinking: [{ summary: 'Reading.', elapsedMs: 9_000 }] };

  it('is what the chat keeps and shows, whatever the clock of the extension says', async () => {
    const { controller, port, sends, clock } = await setup();
    const chat = port.key;
    port.send(1, 'hello');
    sends[0]?.think({ block: 0, step: 'start' });
    sends[0]?.think({ block: 0, step: 'text', text: 'Something else.' });
    clock.elapsed += 99_000;
    sends[0]?.piece('Done.');
    sends[0]?.end('end', undefined, told);
    await settle();

    expect(port.posted.at(-1)).toMatchObject({ type: 'end', ...told });
    await controller.newChat();
    await controller.open(chat ?? -1);
    expect(port.shows.at(-1)?.entries.at(-1)).toMatchObject({ kind: 'reply', ...told });
  });

  it('is used for a failure too', async () => {
    const { controller, port, sends, clock } = await setup();
    port.send(1, 'hello');
    clock.elapsed += 99_000;
    sends[0]?.think({ block: 0, step: 'start' });
    sends[0]?.think({ block: 0, step: 'text', text: 'Something else.' });
    sends[0]?.fail('The provider is having trouble right now.', told);
    await settle();

    expect(port.posted.at(-1)).toMatchObject({ type: 'error', ...told });
    // The kept chat holds the same, apart from the answer text.
    const chat = port.key;
    await controller.newChat();
    await controller.open(chat ?? -1);
    expect(port.shows.at(-1)?.entries.slice(-2)).toMatchObject([
      { kind: 'reply', text: '', thinking: told.thinking },
      { kind: 'error', elapsedMs: told.elapsedMs },
    ]);
  });

  it('means no thinking when the core measured the request and told none', async () => {
    const { port, sends } = await setup();
    port.send(1, 'hello');
    sends[0]?.think({ block: 0, step: 'start' });
    sends[0]?.end('end', undefined, { elapsedMs: 3_000 });
    await settle();

    expect(port.posted.at(-1)).toMatchObject({ type: 'end', elapsedMs: 3_000 });
    expect(port.posted.at(-1)).not.toHaveProperty('thinking');
  });

  it('is replaced by what the extension measured when the core told nothing, as when it stops mid-reply', async () => {
    const { port, sends, clock } = await setup();
    port.send(1, 'hello');
    sends[0]?.think({ block: 0, step: 'start' });
    sends[0]?.think({ block: 0, step: 'text', text: 'Reading.' });
    clock.elapsed += 4_000;
    sends[0]?.fail('The engine stopped.');
    await settle();

    expect(port.posted.at(-1)).toMatchObject({
      type: 'error',
      elapsedMs: 4_000,
      thinking: [{ summary: 'Reading.', elapsedMs: 4_000 }],
    });
  });
});

describe('how long a request took', () => {
  it('is measured from accepting the message to the end of the reply, and kept with the chat', async () => {
    const { controller, port, sends, clock } = await setup();
    const chat = port.key;
    port.send(1, 'hello');
    clock.elapsed += 14_400;
    sends[0]?.end('end');
    await settle();

    expect(port.posted.at(-1)).toMatchObject({ type: 'end', elapsedMs: 14_400 });
    await controller.newChat();
    await controller.open(chat ?? -1);
    expect(port.shows.at(-1)?.entries.at(-1)).toMatchObject({ kind: 'reply', elapsedMs: 14_400 });
  });

  it('is told for a stopped reply and for a failed request too', async () => {
    const { port, sends, clock } = await setup();
    port.send(1, 'hello');
    clock.elapsed += 6_000;
    sends[0]?.end('cancelled');
    await settle();
    expect(port.posted.at(-1)).toMatchObject({ stopReason: 'cancelled', elapsedMs: 6_000 });

    port.send(2, 'again');
    clock.elapsed += 2_500;
    sends[1]?.fail('The provider could not be reached.');
    await settle();
    expect(port.posted.at(-1)).toMatchObject({ type: 'error', elapsedMs: 2_500 });
  });

  it('is not told for a message that was never sent', async () => {
    const { port } = await setup();
    port.send(1, '   ');

    expect(port.posted.at(-1)).toMatchObject({ type: 'error', withdraw: true });
    expect(port.posted.at(-1)).not.toHaveProperty('elapsedMs');
  });

  it('is rounded down, so a time is never shown longer than it was', async () => {
    const { port, sends, clock } = await setup();
    port.send(1, 'hello');
    clock.elapsed += 999.6;
    sends[0]?.end('end');
    await settle();

    expect(port.posted.at(-1)).toMatchObject({ elapsedMs: 999 });
  });

  it('never goes below zero, whatever the clock does', async () => {
    const { port, sends, clock } = await setup();
    port.send(1, 'hello');
    clock.elapsed -= 1_000;
    sends[0]?.end('end');
    await settle();

    expect(port.posted.at(-1)).toMatchObject({ elapsedMs: 0 });
  });
});

describe('how full the context is', () => {
  const size = { usedTokens: 860_000, limitTokens: 1_000_000 };

  it('goes to the page with the end of a reply, as the engine told it', async () => {
    const { port, sends } = await setup();
    port.send(1, 'hello');
    sends[0]?.end('end', size);
    await settle();

    expect(port.posted.at(-1)).toEqual({
      type: 'end',
      id: 1,
      stopReason: 'end',
      elapsedMs: 0,
      context: { kind: 'known', ...size },
    });
  });

  it('is unavailable after a reply the engine gave no size for, and never the old size', async () => {
    const { port, sends } = await setup();
    port.send(1, 'hello');
    sends[0]?.end('end', size);
    await settle();
    port.send(2, 'and then?');
    sends[1]?.end('cancelled');
    await settle();

    expect(port.posted.at(-1)).toMatchObject({ context: { kind: 'unavailable' } });
  });

  it('is unavailable after a declined request: the model may have changed since the size was counted', async () => {
    const { controller, port, sends } = await setup();
    const chat = port.key;
    port.send(1, 'hello');
    sends[0]?.end('end', size);
    await settle();
    port.send(2, 'something declined');
    sends[1]?.end('refusal');
    await settle();

    expect(port.posted.at(-1)).toMatchObject({
      stopReason: 'refusal',
      context: { kind: 'unavailable' },
    });
    await controller.newChat();
    await controller.open(chat ?? -1);
    expect(port.shows.at(-1)).toMatchObject({ context: { kind: 'unavailable' } });
  });

  it('is unavailable after a failed request, for the page and for the stored chat', async () => {
    const { controller, port, sends } = await setup();
    const chat = port.key;
    port.send(1, 'hello');
    sends[0]?.end('end', size);
    await settle();
    port.send(2, 'too much');
    sends[1]?.fail('This is more than the model accepts.');
    await settle();

    expect(port.posted.at(-1)).toMatchObject({
      type: 'error',
      context: { kind: 'unavailable' },
    });
    await controller.newChat();
    await controller.open(chat ?? -1);
    expect(port.shows.at(-1)).toMatchObject({ context: { kind: 'unavailable' } });
  });

  it('stays nothing when the first request of a chat fails', async () => {
    const { port, sends } = await setup();
    port.send(1, 'hello');
    sends[0]?.fail('The provider could not be reached.');
    await settle();

    expect(port.posted.at(-1)).toMatchObject({ type: 'error' });
    expect(port.posted.at(-1)).not.toHaveProperty('context');
  });

  it('belongs to its chat: a new chat has none, and the old chat shows its own again', async () => {
    const { controller, port, sends } = await setup();
    const first = port.key;
    port.send(1, 'hello');
    sends[0]?.end('end', size);
    await settle();

    await controller.newChat();
    expect(port.shows.at(-1)).not.toHaveProperty('context');
    await controller.open(first ?? -1);
    expect(port.shows.at(-1)).toMatchObject({ context: { kind: 'known', ...size } });
  });
});

describe('a message from the page', () => {
  it('is sent, and its pieces and its end go back with the same number', async () => {
    const { port, sends } = await setup();
    port.send(7, '  hello  ');

    expect(sends[0]?.text).toBe('hello');
    sends[0]?.piece('Hi');
    sends[0]?.piece(' there');
    sends[0]?.end('end');
    await settle();
    expect(port.posted).toEqual([
      { type: 'text', id: 7, text: 'Hi' },
      { type: 'text', id: 7, text: ' there' },
      { type: 'end', id: 7, stopReason: 'end', elapsedMs: 0, context: { kind: 'unavailable' } },
    ]);
  });

  it('gets the failure in words when the request fails', async () => {
    const { port, sends } = await setup();
    port.send(1, 'hello');
    sends[0]?.fail('The provider rejected the API key.');
    await settle();

    expect(port.posted).toEqual([
      { type: 'error', id: 1, message: 'The provider rejected the API key.', elapsedMs: 0 },
    ]);
  });

  it('is refused at once when it is empty, nothing is sent, and the page takes it back', async () => {
    const { port, sends } = await setup();
    port.send(1, '   ');

    expect(sends).toHaveLength(0);
    expect(port.posted).toEqual([
      { type: 'error', id: 1, message: 'The message is empty.', withdraw: true },
    ]);
  });

  it('is refused at once when a reply is still being written', async () => {
    const { port, sends } = await setup();
    port.send(1, 'first');
    port.send(2, 'second');

    expect(sends).toHaveLength(1);
    expect(port.posted).toEqual([
      {
        type: 'error',
        id: 2,
        message: 'A reply is still being written. Wait for it or stop it first.',
        withdraw: true,
      },
    ]);
    sends[0]?.end('end');
    await settle();
    expect(port.posted.at(-1)).toMatchObject({ type: 'end', id: 1, stopReason: 'end' });
  });

  it.each([
    ['nothing', undefined],
    ['text', 'send'],
    ['an array', [{ type: 'send', id: 1, text: 'x' }]],
    ['an unknown type', { type: 'run', command: 'x' }],
    ['a send without a number', { type: 'send', chat: 1, text: 'x' }],
    ['a send whose text is not text', { type: 'send', chat: 1, id: 1, text: 5 }],
  ])('is ignored when it is %s', async (_name, message) => {
    const { controller, port, sends } = await setup();
    controller.handle(port, message);

    expect(sends).toHaveLength(0);
    expect(port.posted).toEqual([]);
  });

  it('is refused when it names no chat, or a chat the page does not show', async () => {
    const { controller, port, sends } = await setup();
    controller.handle(port, { type: 'send', id: 1, text: 'a' });
    controller.handle(port, { type: 'send', chat: 99, id: 2, text: 'b' });

    expect(sends).toHaveLength(0);
    expect(port.posted.map((message) => message.type)).toEqual(['error', 'error']);
  });

  it('can stop the reply, and only while one is being written', async () => {
    const { controller, port, sends, cancels } = await setup();
    controller.handle(port, { type: 'cancel', chat: port.key });
    expect(cancels()).toBe(0);

    port.send(1, 'hello');
    controller.handle(port, { type: 'cancel', chat: port.key });
    expect(cancels()).toBe(1);
    sends[0]?.end('cancelled');
    await settle();
    expect(port.posted).toMatchObject([{ type: 'end', id: 1, stopReason: 'cancelled' }]);
  });
});

describe('a page that opens', () => {
  it('is shown the current chat, empty at first', async () => {
    const { port } = await setup();

    expect(port.shows).toEqual([
      { type: 'show', seq: 1, key: port.key, entries: [], draft: '', carry: false },
    ]);
  });

  it('after another page closed, is shown the same chat with its messages and unsent text', async () => {
    const context = await setup();
    const { controller, port: first } = context;
    await exchange(context, 1, 'hello', 'Hi.');
    first.type('half a thought');
    controller.detach(first);

    const second = page(controller);
    controller.attach(second);
    await settle();
    expect(second.shows[0]).toMatchObject({
      key: first.key,
      entries: [
        { kind: 'user', text: 'hello' },
        { kind: 'reply', text: 'Hi.', stopReason: 'end' },
      ],
      draft: 'half a thought',
    });
    // The conversation goes on where it was.
    second.send(1, 'and then?');
    expect(context.sends.at(-1)?.conversation).toBe('c1');
  });

  it('while a reply is being written, is shown the reply as far as it has come, and the rest', async () => {
    const { controller, port: first, sends, cancels, clock } = await setup();
    first.send(1, 'old question');
    sends[0]?.piece('old ');
    controller.detach(first);
    clock.elapsed += 1500;

    const second = page(controller);
    controller.attach(second);
    await settle();
    expect(cancels()).toBe(0);
    // The message is drawn with its reply, once.
    expect(second.shows[0]?.entries).toEqual([]);
    expect(second.shows[0]?.running).toEqual({
      id: 1,
      text: 'old question',
      parts: withText([], 'old '),
      thinking: [],
      elapsedMs: 1500,
    });
    sends[0]?.piece('reply');
    sends[0]?.end('end');
    await settle();
    expect(first.posted).toEqual([{ type: 'text', id: 1, text: 'old ' }]);
    expect(second.posted).toEqual([
      { type: 'text', id: 1, text: 'reply' },
      expect.objectContaining({ type: 'end', id: 1, stopReason: 'end' }),
    ]);
  });

  it('refuses a message sent before it was shown its chat', async () => {
    const context = await setup();
    const { controller, port: first, sends } = context;
    await exchange(context, 1, 'old question');
    const second = page(controller, { held: true });
    controller.attach(second);
    await settle();
    controller.handle(second, { type: 'send', chat: first.key, id: 1, text: 'too early' });

    expect(sends).toHaveLength(1);
    expect(second.posted).toEqual([
      {
        type: 'error',
        id: 1,
        message: 'The chat is being switched. Send the message again in a moment.',
        withdraw: true,
      },
    ]);
    second.deliver();
    await settle();
    second.send(2, 'now');
    expect(sends[1]?.text).toBe('now');
  });

  it('makes the controller ignore messages from the page that is gone', async () => {
    const { controller, port: first, sends } = await setup();
    controller.attach(page(controller));
    await settle();
    first.send(1, 'from the old page');

    expect(sends).toHaveLength(0);
  });
});

describe('submit', () => {
  /** Plays the page's script for one submission and returns what the test learns. */
  async function submitThrough(
    context: Context,
    text: string,
    reply: (send: Context['sends'][number]) => void,
    id: number,
  ) {
    const { controller, port, sends } = context;
    const before = sends.length;
    const result = controller.submit(text);
    await settle();
    const request = port.posted.at(-1);
    if (request?.type !== 'submit') {
      throw new Error('no submit message was posted');
    }
    controller.handle(port, {
      type: 'send',
      chat: port.key,
      id,
      text: request.text,
      token: request.token,
    });
    const send = sends[before];
    if (send === undefined) {
      throw new Error('the message was not sent');
    }
    reply(send);
    await settle();
    const shown = port.posted
      .filter((message) => message.type === 'text' && message.id === id)
      .map((message) => (message as { text: string }).text)
      .join('');
    controller.handle(port, { type: 'shown', id, text: shown });
    return result;
  }

  it('resolves with the outcome of its own message and what the page showed', async () => {
    const context = await setup();
    const first = await submitThrough(
      context,
      'one',
      (send) => {
        send.piece('first reply');
        send.end('end');
      },
      1,
    );
    const second = await submitThrough(
      context,
      'two',
      (send) => {
        send.piece('second reply');
        send.end('max_tokens');
      },
      2,
    );

    expect(first).toEqual({ text: 'first reply', stopReason: 'end', shown: 'first reply' });
    expect(second).toEqual({
      text: 'second reply',
      stopReason: 'max_tokens',
      shown: 'second reply',
    });
  });

  it('waits until a page that has just opened was shown its chat', async () => {
    const chat = fakeChat();
    const controller = new ChatPanelController(chat.backend);
    const port = page(controller, { held: true });
    controller.attach(port);
    void controller.submit('hello');
    await settle();
    expect(port.posted).toEqual([]);

    port.deliver();
    await settle();
    expect(port.posted).toMatchObject([{ type: 'submit', text: 'hello' }]);
  });

  it.each([
    ['an empty message', '   '],
    ['a message of line breaks', '\n\n'],
  ])('answers %s at once', async (_name, text) => {
    const { controller, port } = await setup();

    await expect(controller.submit(text)).resolves.toEqual({ error: 'The message is empty.' });
    expect(port.posted).toEqual([]);
  });

  it('answers at once when no page is open', async () => {
    const controller = new ChatPanelController(fakeChat().backend);

    await expect(controller.submit('hello')).resolves.toEqual({
      error: 'The chat panel is not open.',
    });
  });

  it('is answered when the page does not accept the message', async () => {
    const { controller, port } = await setup();
    const result = controller.submit('hello');
    await settle();
    const request = port.posted[0] as { token: number };
    controller.handle(port, { type: 'rejected', token: request.token });

    await expect(result).resolves.toEqual({ error: 'The chat panel did not accept the message.' });
  });

  it('is answered when the page closes first', async () => {
    const { controller, port } = await setup();
    const result = controller.submit('hello');
    await settle();
    controller.detach(port);

    await expect(result).resolves.toEqual({ error: 'The chat panel was closed.' });
  });
});

describe('a new chat', () => {
  it('changes nothing when nothing was sent yet, and puts the cursor in the composer', async () => {
    const { controller, port } = await setup();

    await expect(controller.newChat()).resolves.toBe('empty');
    expect(port.posted).toEqual([{ type: 'focus' }]);
    expect(port.shows).toHaveLength(1);
  });

  it('shows an empty chat, and its first message begins a new conversation', async () => {
    const context = await setup();
    const { controller, port, sends } = context;
    await exchange(context, 1, 'hello');
    const first = port.key;

    await expect(controller.newChat()).resolves.toBe('started');
    expect(port.key).not.toBe(first);
    expect(port.shows.at(-1)).toMatchObject({ entries: [], draft: '', carry: false });
    port.send(2, 'a new topic');
    expect(sends.at(-1)?.conversation).toBe('c2');
  });

  it('leaves a reply that is being written going on in its own chat, which shows it once opened again', async () => {
    const { controller, port, sends, cancels } = await setup();
    port.send(1, 'hello');
    const first = port.key ?? 0;
    await expect(controller.newChat()).resolves.toBe('started');
    expect(cancels()).toBe(0);
    expect(port.shows.at(-1)).toMatchObject({ leftRunning: 1 });
    expect(port.shows.at(-1)?.running).toBeUndefined();

    sends[0]?.piece('later');
    sends[0]?.end('end');
    await settle();
    // The page shows the new chat, so it is told only that the first one is done.
    expect(port.posted).toEqual([]);
    expect(port.states).toEqual([
      { type: 'chatState', key: first, state: 'working' },
      { type: 'chatState', key: first },
    ]);
    await controller.open(first);
    expect(port.shows.at(-1)?.entries).toEqual([
      { kind: 'user', text: 'hello' },
      { kind: 'reply', text: 'later', stopReason: 'end', elapsedMs: 0 },
    ]);
  });

  it('refuses a message sent while the chat is being switched, and accepts one right after', async () => {
    const context = await setup();
    const { controller, port, sends } = context;
    port.send(1, 'hello');
    const started = controller.newChat();
    port.send(2, 'during the switch');
    expect(port.posted.at(-1)).toMatchObject({ type: 'error', id: 2, withdraw: true });

    sends[0]?.end('cancelled');
    await started;
    port.send(3, 'after the switch');
    expect(sends.at(-1)?.text).toBe('after the switch');
  });

  it('starts without an open page, and the next page shows the new chat', async () => {
    const context = await setup();
    const { controller, port } = context;
    await exchange(context, 1, 'topic A');
    controller.detach(port);

    await expect(controller.newChat()).resolves.toBe('started');
    const second = page(controller);
    controller.attach(second);
    await settle();
    expect(second.shows[0]).toMatchObject({ entries: [], draft: '' });
    expect(second.key).not.toBe(port.key);
    second.send(2, 'new topic');
    expect(context.sends.at(-1)?.conversation).toBe('c2');
  });
});

describe('the chat list', () => {
  it('lists the chats that hold anything, the most recently used first', async () => {
    const context = await setup();
    const { controller, clock } = context;
    await exchange(context, 1, 'first topic');
    const first = context.port.key;
    clock.now += 60_000;
    await controller.newChat();
    await exchange(context, 2, 'second topic');
    clock.now += 60_000;
    await controller.newChat();

    // The empty chat on screen is not listed.
    expect(controller.chats()).toEqual([
      {
        key: (first ?? 0) + 1,
        text: 'second topic',
        lastUsed: 1_060_000,
        current: false,
        notSent: false,
        lost: false,
      },
      {
        key: first,
        text: 'first topic',
        lastUsed: 1_000_000,
        current: false,
        notSent: false,
        lost: false,
      },
    ]);
  });

  it('lists a chat that holds only unsent text, so it can be reached again', async () => {
    const context = await setup();
    const { controller, port } = context;
    await exchange(context, 1, 'first topic');
    const first = port.key ?? 0;
    await controller.newChat();
    const second = port.key;
    port.type('not sent yet');
    await controller.open(first);

    expect(controller.chats()).toContainEqual(
      expect.objectContaining({ key: second, text: 'not sent yet', notSent: true }),
    );
    await expect(controller.open(second ?? 0)).resolves.toBe('opened');
    expect(port.draft).toBe('not sent yet');
  });

  it('forgets a chat that was left with nothing in it', async () => {
    const context = await setup();
    const { controller, port } = context;
    await exchange(context, 1, 'first topic');
    const first = port.key ?? 0;
    await controller.newChat();
    const empty = port.key ?? 0;
    await controller.open(first);

    expect(controller.chats().map((chat) => chat.key)).toEqual([first]);
    await expect(controller.open(empty)).resolves.toBe('gone');
  });

  it('opens a chat with its messages and unsent text, and the model continues it', async () => {
    const context = await setup();
    const { controller, port, sends } = context;
    await exchange(context, 1, 'the word is apple', 'Noted.');
    const first = port.key ?? 0;
    port.type('draft of the first');
    await controller.newChat();
    await exchange(context, 2, 'a new topic');

    await expect(controller.open(first)).resolves.toBe('opened');
    expect(port.shows.at(-1)).toMatchObject({
      key: first,
      entries: [
        { kind: 'user', text: 'the word is apple' },
        { kind: 'reply', text: 'Noted.', stopReason: 'end' },
      ],
      draft: 'draft of the first',
    });
    port.send(3, 'what was the word?');
    expect(sends.at(-1)?.conversation).toBe('c1');
  });

  it('marks the chat on screen as current, and opening it changes nothing', async () => {
    const context = await setup();
    const { controller, port } = context;
    await exchange(context, 1, 'hello');

    expect(controller.chats()[0]?.current).toBe(true);
    await expect(controller.open(port.key ?? 0)).resolves.toBe('current');
    expect(port.shows).toHaveLength(1);
    expect(port.posted.at(-1)).toEqual({ type: 'focus' });
  });

  it('says so for a chat it does not know', async () => {
    const { controller } = await setup();

    await expect(controller.open(99)).resolves.toBe('gone');
  });

  it('opens a chat without an open page, and the next page shows it', async () => {
    const context = await setup();
    const { controller, port } = context;
    await exchange(context, 1, 'topic A', 'About A.');
    const a = port.key ?? 0;
    await controller.newChat();
    await exchange(context, 2, 'topic B');
    controller.detach(port);

    await expect(controller.open(a)).resolves.toBe('opened');
    const second = page(controller);
    controller.attach(second);
    await settle();
    expect(second.shows[0]).toMatchObject({
      key: a,
      entries: [{ text: 'topic A' }, { text: 'About A.' }],
    });
    second.send(3, 'more on A');
    expect(context.sends.at(-1)?.conversation).toBe('c1');
  });
});

describe('switches while the page is behind', () => {
  it('keep the latest unsent text through a quick switch away and back', async () => {
    const chat = fakeChat();
    const controller = new ChatPanelController(chat.backend);
    const port = page(controller, { held: true });
    controller.attach(port);
    await settle();
    port.deliver();
    await settle();
    port.send(1, 'topic A');
    chat.sends[0]?.end('end');
    await settle();
    const a = port.key ?? 0;
    port.type('draft A');

    // The switch away and the switch back are both asked for before the page
    // has acted on either, and the user goes on typing in A meanwhile.
    const away = controller.newChat();
    const back = controller.open(a);
    await settle();
    port.type('draft A, longer');
    port.deliver();
    await away;
    port.type('draft B');
    await settle();
    port.deliver();
    await back;

    expect(port.key).toBe(a);
    expect(port.draft).toBe('draft A, longer');
    expect(controller.chats()).toContainEqual(
      expect.objectContaining({ text: 'draft B', notSent: true }),
    );
  });

  it('ignore unsent text that arrives for a chat the page no longer shows', async () => {
    const context = await setup();
    const { controller, port } = context;
    await exchange(context, 1, 'topic A');
    const a = port.key;
    port.type('draft A');
    await controller.newChat();
    controller.handle(port, { type: 'draft', chat: a, text: 'late' });
    await controller.open(a ?? 0);

    expect(port.draft).toBe('draft A');
  });

  it('end when the page closes, and the next page is shown the chat the core has', async () => {
    const chat = fakeChat();
    const controller = new ChatPanelController(chat.backend);
    const first = page(controller, { held: true });
    controller.attach(first);
    await settle();
    first.deliver();
    await settle();
    first.send(1, 'topic A');
    chat.sends[0]?.end('end');
    await settle();

    const started = controller.newChat();
    await settle();
    controller.detach(first);
    await expect(started).resolves.toBe('started');
    const second = page(controller);
    controller.attach(second);
    await settle();
    first.deliver();

    expect(second.shows).toHaveLength(1);
    expect(second.shows[0]?.entries).toEqual([]);
    second.send(1, 'fresh');
    expect(chat.sends.at(-1)?.conversation).toBe('c2');
  });

  it('end when the page closes while a chat is being opened, and the next page shows that chat', async () => {
    const context = await setup();
    const { controller, port, sends } = context;
    await exchange(context, 1, 'topic A');
    const a = port.key ?? 0;
    await controller.newChat();
    await exchange(context, 2, 'topic B');

    const opening = controller.open(a);
    controller.detach(port);
    const second = page(controller);
    controller.attach(second);
    await expect(opening).resolves.toBe('opened');
    await settle();

    expect(second.shows.at(-1)).toMatchObject({
      key: a,
      entries: [{ text: 'topic A' }, { text: 'ok' }],
    });
    second.send(3, 'more on A');
    expect(sends.at(-1)?.conversation).toBe('c1');
  });
});

describe("a chat that iCode's engine has lost", () => {
  async function lostChat() {
    const context = await setup();
    await exchange(context, 1, 'topic A');
    context.state.lost.add('c1');
    context.port.send(2, 'and then?');
    await settle();
    return context;
  }

  it('refuses the message, gives it back to the composer, and stays listed and readable', async () => {
    const { controller, port, sends } = await lostChat();

    expect(port.posted.at(-1)).toMatchObject({
      type: 'error',
      id: 2,
      message: new ConversationLostError().message,
      withdraw: true,
    });
    expect(controller.chats()).toEqual([
      expect.objectContaining({ text: 'topic A', current: true, lost: true }),
    ]);
    // Opened again from a new page, it shows what happened.
    controller.detach(port);
    const second = page(controller);
    controller.attach(second);
    await settle();
    expect(second.shows[0]?.entries).toEqual([
      { kind: 'user', text: 'topic A' },
      { kind: 'reply', text: 'ok', stopReason: 'end', elapsedMs: 0 },
      { kind: 'error', text: new ConversationLostError().message },
    ]);
    // Later messages are refused before anything is sent.
    second.send(3, 'still there?');
    expect(sends).toHaveLength(1);
    expect(second.posted.at(-1)).toMatchObject({ type: 'error', id: 3, withdraw: true });
  });

  it('carries the unsent text into a new chat, which the model can continue', async () => {
    const { controller, port, sends } = await lostChat();
    // The page put the refused message back into the composer.
    expect(port.draft).toBe('and then?');

    await expect(controller.newChat()).resolves.toBe('started');
    expect(port.shows.at(-1)).toMatchObject({ carry: true });
    expect(port.draft).toBe('and then?');
    expect(controller.chats()).toEqual([
      expect.objectContaining({ text: 'and then?', current: true, notSent: true }),
      expect.objectContaining({ text: 'topic A', lost: true }),
    ]);
    port.send(3, 'and then?');
    expect(sends.at(-1)?.conversation).toBe('c2');
  });

  it('keeps the refused message as unsent text when the page had closed', async () => {
    const context = await setup();
    const { controller, port, state } = context;
    await exchange(context, 1, 'topic A');
    let release!: () => void;
    state.late = new Promise<void>((resolve) => {
      release = resolve;
    });
    state.lost.add('c1');
    port.send(2, 'and then?');
    controller.detach(port);
    release();
    await settle();

    const second = page(controller);
    controller.attach(second);
    await settle();
    expect(second.draft).toBe('and then?');
  });
});

describe('text of a message that was not sent', () => {
  it('is kept when the page closes before it could put the text back', async () => {
    const context = await setup();
    const { controller, state } = context;
    const deaf = page(controller, { deaf: true });
    controller.attach(deaf);
    await settle();
    deaf.send(1, 'topic A');
    context.sends[0]?.end('end');
    await settle();
    state.lost.add('c1');
    deaf.send(2, 'and then?');
    await settle();
    controller.detach(deaf);

    const second = page(controller);
    controller.attach(second);
    await settle();
    expect(second.draft).toBe('and then?');
  });

  it('is kept when a refused message is answered after the page closed', async () => {
    const context = await setup();
    const { controller } = context;
    const deaf = page(controller, { deaf: true });
    controller.attach(deaf);
    await settle();
    deaf.send(1, 'first');
    deaf.send(2, 'second, too soon');
    controller.detach(deaf);
    context.sends[0]?.end('cancelled');
    await settle();

    const second = page(controller);
    controller.attach(second);
    await settle();
    expect(second.draft).toBe('second, too soon');
  });

  it('is kept once, not twice, when the page put it back', async () => {
    const context = await setup();
    const { controller, port } = context;
    port.send(1, 'first');
    port.send(2, 'second, too soon');
    expect(port.draft).toBe('second, too soon');
    port.type('second, too soon, and more');
    context.sends[0]?.end('end');
    await settle();
    controller.detach(port);

    const second = page(controller);
    controller.attach(second);
    await settle();
    expect(second.draft).toBe('second, too soon, and more');
  });
});

describe('a page that does not confirm a switch', () => {
  it('is loaded again after a while, and the switch goes on without it', async () => {
    const chat = fakeChat();
    const controller = new ChatPanelController(chat.backend, { confirmTimeout: 20 });
    let reloads = 0;
    const stuck = page(controller, { held: true });
    const port = {
      ...stuck,
      post: stuck.post,
      reload: () => {
        reloads += 1;
      },
    };
    controller.attach(port);
    const started = controller.newChat();
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(reloads).toBe(1);
    expect(controller.isOpen).toBe(false);
    await expect(started).resolves.toBe('empty');
    // A confirmation that comes too late changes nothing.
    stuck.deliver();
    const fresh = page(controller);
    controller.attach(fresh);
    await settle();
    expect(fresh.shows).toHaveLength(1);
    fresh.send(1, 'hello');
    expect(chat.sends[0]?.text).toBe('hello');
  });
});

describe('the chat list in the panel', () => {
  it('shows the saved chats beside the chats of this window, each chat once', async () => {
    const context = await setup();
    const { controller, port, clock, saved } = context;
    saved.chatOf.set('c1', 'a'.repeat(32));
    await exchange(context, 1, 'topic A');
    saved.list = [
      { chatId: 'a'.repeat(32), title: 'topic A', turns: 1, lastAt: clock.now },
      { chatId: 'b'.repeat(32), title: 'an older chat', turns: 3, lastAt: clock.now - 3_600_000 },
    ];

    controller.showHistory();
    await settle();
    expect(port.posted.at(-1)).toEqual({
      type: 'history',
      items: [
        { key: port.key, title: 'topic A', description: 'current' },
        {
          key: expect.any(Number) as number,
          title: 'an older chat',
          description: '1 hour ago',
          deletable: true,
        },
      ],
    });
  });

  it('deletes a saved chat the page asks to, but never the chat that is shown', async () => {
    const context = await setup();
    const { controller, port, saved } = context;
    saved.chatOf.set('c1', 'a'.repeat(32));
    await exchange(context, 1, 'topic A');
    saved.list = [{ chatId: 'b'.repeat(32), title: 'old chat', turns: 1, lastAt: 1 }];
    await controller.refreshSaved();
    const old = controller.chats().find((chat) => chat.text === 'old chat');

    expect(controller.chats().map((chat) => chat.deletable === true)).toEqual([false, true]);
    controller.handle(port, { type: 'deleteChat', key: old?.key ?? -1 });
    controller.handle(port, { type: 'deleteChat', key: port.key ?? -1 });
    await settle();
    expect(saved.deleted).toEqual(['b'.repeat(32)]);
    expect(controller.chats().map((chat) => chat.text)).toEqual(['topic A']);
  });

  it('never deletes the shown chat through a saved row listed before its id was known', async () => {
    const context = await setup();
    const { controller, port, saved, sends, said } = context;
    port.send(1, 'first message');
    // Listed while the first reply ran: the chat shows as a saved row too.
    saved.list = [{ chatId: 'a'.repeat(32), title: 'first message', turns: 0, lastAt: 1 }];
    await controller.refreshSaved();
    const row = controller.chats().find((chat) => chat.deletable === true)?.key ?? -1;
    saved.chatOf.set('c1', 'a'.repeat(32));
    sends[0]?.piece('ok');
    sends[0]?.end('end');
    await settle();

    controller.handle(port, { type: 'deleteChat', key: row });
    await settle();
    expect(saved.deleted).toEqual([]);
    expect(said).toEqual(['The chat that is shown cannot be deleted. Open another chat first.']);
  });

  it('keeps the not-saved line when a reply fails before the engine answers', async () => {
    const context = await setup();
    const { port, saved, sends } = context;
    saved.notSaved.set('c1', 'not-configured');
    await exchange(context, 1, 'topic A');
    port.send(2, 'again');
    sends[1]?.fail('The connection to the engine was lost.');
    await settle();

    expect(port.posted.at(-1)).toMatchObject({
      type: 'error',
      notSaved: 'This chat is not saved. Chats are saved when a folder is open.',
    });
  });

  it('names the project rules with the end of a reply, and opens a file the page picks', async () => {
    const context = await setup();
    const { controller, port, saved, opened } = context;
    const file = (root: string) => ({ root, path: 'AGENTS.md' });
    saved.rules.set('c1', {
      files: [file('/work/app'), file('/work/web')],
      nested: [{ root: '/work/app', path: 'lib/AGENTS.md' }],
      changed: true,
    });
    await exchange(context, 1, 'topic A');

    expect(port.posted.at(-1)).toMatchObject({
      type: 'end',
      rules: {
        folders: ['app', 'web', 'app/lib'],
        note: 'They changed, and the model now has the new ones.',
      },
    });
    // The page names a file only by its place in the line.
    controller.handle(port, { type: 'openRules', index: 1 });
    controller.handle(port, { type: 'openRules', index: 2 });
    controller.handle(port, { type: 'openRules', index: 3 });
    controller.handle(port, { type: 'openRules', index: '0' });
    expect(opened).toEqual(['/work/web|AGENTS.md', '/work/app|lib/AGENTS.md']);
    // That they changed is said with the answer that told it, and no longer after.
    saved.rules.set('c1', { files: [file('/work/app')] });
    await exchange(context, 2, 'topic B');
    expect(port.posted.at(-1)).toMatchObject({ type: 'end', rules: { folders: ['app'] } });
    expect(port.posted.at(-1)).not.toHaveProperty('rules.note');
    // An answer without rules takes the line away.
    saved.rules.delete('c1');
    await exchange(context, 3, 'topic C');
    expect(port.posted.at(-1)).not.toHaveProperty('rules');
  });

  it('tells the page why a chat is not saved, with the end of each reply', async () => {
    const context = await setup();
    const { port, saved } = context;
    saved.notSaved.set('c1', 'not-configured');
    await exchange(context, 1, 'topic A');

    expect(port.posted.at(-1)).toMatchObject({
      type: 'end',
      notSaved: 'This chat is not saved. Chats are saved when a folder is open.',
    });
  });

  it('says why a saved chat picked from the list cannot be opened', async () => {
    const context = await setup();
    const { controller, port, saved, said } = context;
    await exchange(context, 1, 'topic A');
    saved.list = [{ chatId: 'b'.repeat(32), title: 'gone chat', turns: 1, lastAt: 1 }];
    saved.refused.set('b'.repeat(32), new ChatError('This chat is no longer saved.'));
    await controller.refreshSaved();
    const key = controller.chats().find((chat) => chat.text === 'gone chat')?.key ?? -1;

    controller.handle(port, { type: 'open', key });
    await settle();
    expect(said).toEqual(['This chat is no longer saved.']);
  });

  it('shows the chat of this window that a saved row turns out to be, and lists it once', async () => {
    const context = await setup();
    const { controller, port, saved, sends } = context;
    port.send(1, 'first message');
    // The engine saved the chat when the reply began, before the panel heard of it.
    saved.list = [{ chatId: 'a'.repeat(32), title: 'first message', turns: 0, lastAt: 1 }];
    saved.refused.set('a'.repeat(32), new SavedChatInUseError('c1'));
    await controller.refreshSaved();
    const rows = () => controller.chats().filter((chat) => chat.text === 'first message');
    expect(rows()).toHaveLength(2);
    const row = rows().find((chat) => !chat.current)?.key ?? -1;

    expect(await controller.open(row)).toBe('current');
    sends[0]?.end('end');
    await settle();
    await controller.refreshSaved();
    expect(rows()).toHaveLength(1);
  });

  it('opens a chat the engine lost from what it saved, and goes on in it', async () => {
    const context = await setup();
    const { controller, port, saved, sends, state } = context;
    saved.chatOf.set('c1', 'a'.repeat(32));
    saved.entries.set('a'.repeat(32), [
      { kind: 'user', text: 'topic A' },
      { kind: 'reply', parts: [{ kind: 'text', text: 'ok' }], stopReason: 'end' },
    ]);
    await exchange(context, 1, 'topic A');
    // The engine restarted: the conversation is gone, the saved chat is not.
    state.lost.add('c1');
    port.send(2, 'still there?');
    await settle();
    const key = port.key ?? -1;

    expect(await controller.open(key)).toBe('opened');
    expect(port.shows.at(-1)).toMatchObject({
      key,
      entries: [
        { kind: 'user', text: 'topic A' },
        { kind: 'reply', text: 'ok' },
      ],
    });
    port.send(3, 'and now?');
    expect(sends.at(-1)?.conversation).toBe('c2');
  });

  it('opens a saved chat with its past turns, and goes on in its conversation', async () => {
    const context = await setup();
    const { controller, port, saved, sends } = context;
    await exchange(context, 1, 'topic A');
    saved.list = [{ chatId: 'b'.repeat(32), title: 'an older chat', turns: 1, lastAt: 1 }];
    saved.entries.set('b'.repeat(32), [
      { kind: 'user', text: 'an older chat' },
      { kind: 'reply', parts: [{ kind: 'text', text: 'Old answer.' }], stopReason: 'end' },
      { kind: 'error', failure: 'rate_limit' },
    ]);
    await controller.refreshSaved();
    const key = controller.chats().find((chat) => chat.text === 'an older chat')?.key ?? -1;

    expect(await controller.open(key)).toBe('opened');
    expect(port.shows.at(-1)).toMatchObject({
      key,
      entries: [
        { kind: 'user', text: 'an older chat' },
        { kind: 'reply', text: 'Old answer.', stopReason: 'end' },
        {
          kind: 'error',
          text: 'The provider is limiting requests right now. Try again in a moment.',
        },
      ],
    });
    port.send(2, 'and now?');
    expect(sends.at(-1)?.conversation).toBe('c2');
    // Listed again, it is the chat of this window, once.
    await controller.refreshSaved();
    expect(controller.chats().filter((chat) => chat.text === 'an older chat')).toHaveLength(1);
  });

  it('is sent to the page with each chat named and described', async () => {
    const context = await setup();
    const { controller, port, clock } = context;
    await exchange(context, 1, 'topic A');
    clock.now += 120_000;
    await controller.newChat();
    port.type('half a thought');

    controller.showHistory();
    await settle();
    expect(port.posted.at(-1)).toEqual({
      type: 'history',
      items: [
        { key: port.key, title: 'half a thought', description: 'current, not sent' },
        { key: (port.key ?? 0) - 1, title: 'topic A', description: '2 minutes ago' },
      ],
    });
  });

  it('asked for with the panel closed, is shown once the next page shows its chat', async () => {
    const context = await setup();
    const { controller, port } = context;
    await exchange(context, 1, 'topic A');
    controller.detach(port);
    controller.showHistory();

    const second = page(controller);
    controller.attach(second);
    await settle();
    expect(second.shows).toHaveLength(1);
    expect(second.posted).toEqual([
      { type: 'history', items: [{ key: port.key, title: 'topic A', description: 'current' }] },
    ]);
  });

  it('opens the chat the page picks, and ignores a chat it does not know', async () => {
    const context = await setup();
    const { controller, port } = context;
    await exchange(context, 1, 'topic A');
    const a = port.key;
    await controller.newChat();
    await exchange(context, 2, 'topic B');

    controller.handle(port, { type: 'open', key: 99 });
    controller.handle(port, { type: 'open', key: 'not a key' });
    await settle();
    expect(port.shows).toHaveLength(2);

    controller.handle(port, { type: 'open', key: a });
    await settle();
    expect(port.key).toBe(a);
    expect(port.shows).toHaveLength(3);
  });
});

describe('whether a model can be reached', () => {
  it('is told to a page that opens and whenever it changes, and the page can ask for the key to be set', async () => {
    let asked = 0;
    const picked: string[] = [];
    const chat = fakeChat();
    const controller = new ChatPanelController(chat.backend, {
      actions: {
        copy: () => Promise.resolve(),
        openLink: () => undefined,
        models: {
          open: () => {
            asked += 10;
          },
          pick: (name) => {
            picked.push(name);
          },
          close: () => {
            asked += 100;
          },
        },
      },
    });
    controller.setAccess({ provider: 'Anthropic', hasKey: false });
    const port = page(controller);
    controller.attach(port);
    await settle();
    const told = () => port.posted.flatMap((one) => (one.type === 'access' ? [one.access] : []));

    expect(told()).toEqual([{ provider: 'Anthropic', hasKey: false }]);

    controller.handle(port, { type: 'models' });
    expect(asked).toBe(10);
    controller.showModels({ state: 'loading' });
    expect(port.posted.at(-1)).toEqual({ type: 'models', models: { state: 'loading' } });
    controller.handle(port, { type: 'pickModel', id: 'model-a' });
    controller.handle(port, { type: 'pickModel', id: 5 });
    // A key the page was not told of names no model.
    controller.handle(port, { type: 'pickModel', id: 'model-b', key: 'id-of-another' });
    controller.handle(port, { type: 'pickModel', id: 'model-b', key: 5 });
    expect(picked).toEqual(['model-a']);
    // The page had closed its list each time: the list is told to close for a key that is gone.
    expect(asked).toBe(210);
    controller.handle(port, { type: 'modelsClosed' });
    expect(asked).toBe(310);

    controller.setAccess({ provider: 'Anthropic', hasKey: true });
    expect(told().at(-1)).toEqual({ provider: 'Anthropic', hasKey: true });
  });
});

describe('the saved keys', () => {
  const KEYS = {
    items: [
      { id: 'id-a', label: 'Anthropic', place: 'api.anthropic.com', inUse: true as const },
      { id: 'id-b', label: 'OpenAI, work', place: 'api.openai.com' },
    ],
    old: [{ provider: 'openai-compatible' as const, own: 'api.openai.com' }],
  };

  function withKeys() {
    const done: string[] = [];
    const chat = fakeChat();
    const controller = new ChatPanelController(chat.backend, {
      actions: {
        copy: () => Promise.resolve(),
        openLink: () => undefined,
        say: (message) => done.push(`say ${message}`),
        keys: {
          save: (key, place, address, name) =>
            done.push(
              `save ${key} ${String(place)} ${String(address)}${name === undefined ? '' : ` as ${name}`}`,
            ),
          rename: (id, name) => done.push(`rename ${id} ${name}`),
          use: (id) => done.push(`use ${id}`),
          remove: (id) => done.push(`remove ${id}`),
          keepOld: (provider, place, address) =>
            done.push(`keep ${provider} ${place}${address === undefined ? '' : ` ${address}`}`),
          removeOld: (provider) => done.push(`remove old ${provider}`),
          show: (id, shown) => done.push(`show ${id} ${String(shown)}`),
          useFound: (variable, place) => done.push(`use found ${variable} ${place}`),
          useLocal: (port) => done.push(`use local ${String(port)}`),
          opened: () => done.push('opened'),
        },
      },
    });
    return { controller, done, chat };
  }

  it('say so when a chat with messages goes on at another place, however that chat was reached', async () => {
    const { controller, done, chat } = withKeys();
    controller.setDestination('api.anthropic.com');
    const port = page(controller);
    controller.attach(port);
    await settle();
    const first = port.key ?? -1;

    port.send(1, 'hello');
    chat.sends[0]?.end('end');
    await settle();
    // The same place again says nothing.
    port.send(2, 'more');
    chat.sends[1]?.end('end');
    await settle();
    expect(done).toEqual([]);

    // Another key is chosen while a new chat is shown, and the first chat is opened from the list.
    await controller.newChat();
    controller.setDestination('api.openai.com');
    port.send(3, 'a new chat');
    chat.sends[2]?.end('end');
    await settle();
    expect(done).toEqual([]);

    await controller.open(first);
    port.send(4, 'and on');
    chat.sends[3]?.end('end');
    await settle();
    expect(done).toEqual([
      'say This chat now goes to api.openai.com. Its earlier messages are sent there too.',
    ]);

    // Said once: the chat now belongs to that place.
    port.send(5, 'again');
    chat.sends[4]?.end('end');
    await settle();
    expect(done).toHaveLength(1);
  });
  const told = (port: ReturnType<typeof page>) => port.posted.filter((one) => one.type === 'keys');

  it('are told to a page that opens and whenever they change, without any part of a key', async () => {
    const { controller } = withKeys();
    controller.setKeys(KEYS);
    const port = page(controller);
    controller.attach(port);
    await settle();

    expect(told(port)).toEqual([{ type: 'keys', keys: KEYS }]);

    controller.setKeys({ items: [], old: [] });
    expect(told(port).at(-1)).toEqual({ type: 'keys', keys: { items: [], old: [] } });
  });

  it('are shown when asked for, also to a page that opens later or before the keys are known, once', async () => {
    const { controller } = withKeys();
    controller.showKeys();
    const first = page(controller);
    controller.attach(first);
    await settle();
    // Not known yet: nothing to show.
    expect(told(first)).toEqual([]);

    controller.setKeys(KEYS);
    expect(told(first)).toEqual([{ type: 'keys', keys: KEYS, open: true }]);
    controller.setKeys(KEYS);
    expect(told(first).at(-1)).toEqual({ type: 'keys', keys: KEYS });

    controller.showKeys();
    expect(told(first).at(-1)).toEqual({ type: 'keys', keys: KEYS, open: true });

    controller.detach();
    controller.showKeys();
    const second = page(controller);
    controller.attach(second);
    await settle();
    expect(told(second)).toEqual([{ type: 'keys', keys: KEYS, open: true }]);
  });

  it('take from a page only the id of a key it was told of, and never a key or an address', async () => {
    const { controller, done } = withKeys();
    controller.setKeys(KEYS);
    const port = page(controller);
    controller.attach(port);
    await settle();

    controller.handle(port, { type: 'saveKey', key: 'k-1' });
    controller.handle(port, {
      type: 'saveKey',
      key: 'k-2',
      place: 'openai-server',
      address: 'https://models.example/v1',
    });
    // A place that is none is passed on as none, and what is no key or no address is dropped.
    controller.handle(port, { type: 'saveKey', key: 'k-3', place: 'elsewhere' });
    controller.handle(port, { type: 'saveKey', key: 5 });
    controller.handle(port, { type: 'saveKey', key: 'k'.repeat(3000) });
    controller.handle(port, { type: 'saveKey', key: 'k-4', address: { href: 'x' } });
    controller.handle(port, { type: 'saveKey' });
    controller.handle(port, { type: 'useKey', id: 'id-b' });
    controller.handle(port, { type: 'removeKey', id: 'id-a' });
    controller.handle(port, { type: 'renameKey', id: 'id-a', name: 'Work' });
    // A name is text, and only a key the page was told of is named.
    controller.handle(port, { type: 'renameKey', id: 'id-a' });
    controller.handle(port, { type: 'renameKey', id: 'id-a', name: 5 });
    controller.handle(port, { type: 'renameKey', id: 'id-of-another', name: 'Work' });
    controller.handle(port, { type: 'saveKey', key: 'k-5', name: 'Work' });
    controller.handle(port, { type: 'saveKey', key: 'k-6', name: 5 });
    // Not keys the page was told of.
    controller.handle(port, { type: 'useKey', id: 'id-of-another' });
    controller.handle(port, { type: 'removeKey', id: 5 });
    controller.handle(port, { type: 'useKey' });
    // Whether the models of a key are listed is a yes or a no, of a key the page was told of.
    controller.handle(port, { type: 'showKey', id: 'id-a', shown: false });
    controller.handle(port, { type: 'showKey', id: 'id-a', shown: 'no' });
    controller.handle(port, { type: 'showKey', id: 'id-of-another', shown: true });

    expect(done).toEqual([
      'save k-1 undefined undefined',
      'save k-2 openai-server https://models.example/v1',
      'save k-3 undefined undefined',
      'use id-b',
      'remove id-a',
      'rename id-a Work',
      'save k-5 undefined undefined as Work',
      'show id-a false',
    ]);
  });

  it('take where a key of an earlier version belongs only as one of three words', async () => {
    const { controller, done } = withKeys();
    controller.setKeys(KEYS);
    const port = page(controller);
    controller.attach(port);
    await settle();

    controller.handle(port, { type: 'keepOldKey', provider: 'openai-compatible', place: 'own' });
    controller.handle(port, {
      type: 'keepOldKey',
      provider: 'openai-compatible',
      place: 'other',
      address: 'https://models.example/v1',
    });
    // Another address is one that was typed, and only that place takes one.
    controller.handle(port, { type: 'keepOldKey', provider: 'openai-compatible', place: 'other' });
    controller.handle(port, {
      type: 'keepOldKey',
      provider: 'openai-compatible',
      place: 'own',
      address: 'https://elsewhere.example',
    });
    controller.handle(port, { type: 'removeOldKey', provider: 'openai-compatible' });
    // Nothing was suggested for this key, no such key is there, and an address is no place.
    controller.handle(port, {
      type: 'keepOldKey',
      provider: 'openai-compatible',
      place: 'suggested',
    });
    controller.handle(port, { type: 'keepOldKey', provider: 'anthropic', place: 'own' });
    controller.handle(port, { type: 'removeOldKey', provider: 'anthropic' });
    controller.handle(port, {
      type: 'keepOldKey',
      provider: 'openai-compatible',
      place: 'https://elsewhere.example',
    });

    expect(done).toEqual([
      'keep openai-compatible own',
      'keep openai-compatible other https://models.example/v1',
      'keep openai-compatible own',
      'remove old openai-compatible',
    ]);
  });

  it('pass on a key found in the environment only by a variable the page was told can be used', async () => {
    const { controller, done } = withKeys();
    controller.setKeys({
      ...KEYS,
      found: [
        { variable: 'GROQ_API_KEY', label: 'Groq', place: 'api.groq.com' },
        {
          variable: 'OPENAI_API_KEY',
          problem: 'OPENAI_BASE_URL is not an address a key may be sent to.',
        },
      ],
    });
    const port = page(controller);
    controller.attach(port);
    await settle();

    controller.handle(port, { type: 'useFoundKey', variable: 'GROQ_API_KEY' });
    controller.handle(port, { type: 'useFoundKey', variable: 'OPENAI_API_KEY' });
    controller.handle(port, { type: 'useFoundKey', variable: 'PATH' });
    controller.handle(port, { type: 'useFoundKey', variable: 5 });
    controller.handle(port, { type: 'useFoundKey' });

    expect(done).toEqual(['use found GROQ_API_KEY api.groq.com']);
  });

  it('pass on a model server on this computer only by a port the page was told needs no key', async () => {
    const { controller, done } = withKeys();
    controller.setKeys({
      ...KEYS,
      local: [
        { port: 11434, label: 'Ollama', place: '127.0.0.1:11434' },
        { port: 8000, label: 'Local server, port 8000', place: '127.0.0.1:8000', needsKey: true },
      ],
    });
    const port = page(controller);
    controller.attach(port);
    await settle();

    controller.handle(port, { type: 'useLocal', port: 11434 });
    controller.handle(port, { type: 'useLocal', port: 8000 });
    controller.handle(port, { type: 'useLocal', port: 22 });
    controller.handle(port, { type: 'useLocal', port: '11434' });
    controller.handle(port, { type: 'keysOpened' });

    expect(done).toEqual(['use local 11434', 'opened']);
  });
});

describe('the list of models and the pages that come and go', () => {
  function withModels() {
    const done: string[] = [];
    const chat = fakeChat();
    const controller = new ChatPanelController(chat.backend, {
      actions: {
        copy: () => Promise.resolve(),
        openLink: () => undefined,
        models: {
          open: () => done.push('open'),
          pick: (name) => done.push(`pick ${name}`),
          close: () => done.push('close'),
        },
      },
    });
    const models = (port: ReturnType<typeof page>) =>
      port.posted.flatMap((one) => (one.type === 'models' ? [one.models] : []));
    return { controller, done, models };
  }
  const READY = { state: 'ready', items: [{ id: 'model-a' }] } as const;

  it('is shown to a page that opens after the list was asked for, first as asked for and then as it is', async () => {
    const { controller, done, models } = withModels();
    controller.showModels({ state: 'loading' });
    controller.showModels(READY);

    const port = page(controller);
    controller.attach(port);
    await settle();

    expect(models(port)).toEqual([{ state: 'loading' }, READY]);
    expect(done).toEqual([]);
  });

  it('is not shown again once it was picked from or left', async () => {
    const { controller, models } = withModels();
    const first = page(controller);
    controller.attach(first);
    await settle();
    controller.showModels(READY);
    controller.handle(first, { type: 'pickModel', id: 'model-a' });
    controller.showModels(READY);
    controller.handle(first, { type: 'modelsClosed' });

    const second = page(controller);
    controller.attach(second);
    await settle();

    expect(models(second)).toEqual([]);
  });

  it('is closed when the page that asked for it goes away before anything was shown', async () => {
    const { controller, done } = withModels();
    const first = page(controller);
    controller.attach(first);
    await settle();
    controller.handle(first, { type: 'models' });

    controller.detach(first);

    expect(done).toEqual(['open', 'close']);
  });

  it('is closed when the page that showed it goes away', async () => {
    const { controller, done, models } = withModels();
    const first = page(controller);
    controller.attach(first);
    await settle();
    controller.showModels(READY);

    controller.detach(first);
    const second = page(controller);
    controller.attach(second);
    await settle();

    expect(done).toEqual(['close']);
    expect(models(second)).toEqual([]);
  });
});

describe('copying and links asked for by the page', () => {
  async function withActions(copy: (text: string) => Promise<void> = () => Promise.resolve()) {
    const copied: string[] = [];
    const opened: string[] = [];
    const chat = fakeChat();
    const controller = new ChatPanelController(chat.backend, {
      actions: {
        copy: (text) => {
          copied.push(text);
          return copy(text);
        },
        openLink: (url) => opened.push(url),
      },
    });
    const port = page(controller);
    controller.attach(port);
    await settle();
    return { controller, port, copied, opened };
  }

  it('copies text through the editor and says that it did', async () => {
    const { controller, port, copied } = await withActions();
    controller.handle(port, { type: 'copy', id: 1, text: 'const x = 1;' });
    controller.handle(port, { type: 'copy', id: 2, text: 42 });
    controller.handle(port, { type: 'copy', text: 'no number' });
    await settle();

    expect(copied).toEqual(['const x = 1;']);
    expect(port.posted).toEqual([{ type: 'copied', id: 1, ok: true }]);
  });

  it('says so when the clipboard refuses, or the text is too long', async () => {
    const { controller, port, copied } = await withActions(() =>
      Promise.reject(new Error('no clipboard')),
    );
    controller.handle(port, { type: 'copy', id: 1, text: 'x' });
    controller.handle(port, { type: 'copy', id: 2, text: 'y'.repeat(1_000_001) });
    await settle();

    expect(copied).toEqual(['x']);
    expect(port.posted).toEqual([
      { type: 'copied', id: 2, ok: false },
      { type: 'copied', id: 1, ok: false },
    ]);
  });

  it('opens only links that pass the check again, whatever the page sent', async () => {
    const { controller, port, opened } = await withActions();
    for (const url of [
      'https://example.com/docs',
      'javascript:alert(1)',
      'command:workbench.action.terminal.new',
      'file:///C:/secret.txt',
      'http://example.com',
      'mailto:someone@example.com',
    ]) {
      controller.handle(port, { type: 'openLink', url });
    }

    expect(opened).toEqual(['https://example.com/docs', 'mailto:someone@example.com']);
  });

  it('ignores both from a page that is gone', async () => {
    const { controller, port, copied, opened } = await withActions();
    controller.detach(port);
    controller.handle(port, { type: 'copy', id: 1, text: 'x' });
    controller.handle(port, { type: 'openLink', url: 'https://example.com' });

    expect(copied).toEqual([]);
    expect(opened).toEqual([]);
  });
});

describe('a submission waiting for the page to report what it displayed', () => {
  async function submitted(options: { displayTimeout?: number } = {}) {
    const chat = fakeChat();
    const controller = new ChatPanelController(chat.backend, options);
    const port = page(controller);
    controller.attach(port);
    await settle();
    const result = controller.submit('hello');
    await settle();
    const request = port.posted.at(-1) as { token: number };
    controller.handle(port, {
      type: 'send',
      chat: port.key,
      id: 1,
      text: 'hello',
      token: request.token,
    });
    chat.sends[0]?.piece('Hi.');
    chat.sends[0]?.end('end');
    await settle();
    return { controller, port, result };
  }

  it('is settled without display text when the page says it displayed nothing', async () => {
    const { controller, port, result } = await submitted();
    controller.handle(port, { type: 'notShown', id: 1 });

    await expect(result).resolves.toEqual({ text: 'Hi.', stopReason: 'end' });
  });

  it('is settled without display text when the page does not report in time', async () => {
    const { result } = await submitted({ displayTimeout: 20 });

    await expect(result).resolves.toEqual({ text: 'Hi.', stopReason: 'end' });
  });

  it('takes only the first report for a request', async () => {
    const { controller, port, result } = await submitted();
    controller.handle(port, { type: 'shown', id: 1, text: 'Hi.' });
    controller.handle(port, { type: 'notShown', id: 1 });

    await expect(result).resolves.toEqual({ text: 'Hi.', stopReason: 'end', shown: 'Hi.' });
  });
});

describe('the tools of the model', () => {
  const start: ToolStep = { call: 0, step: 'start', name: 'read_file', target: 'src/a.ts' };
  const end: ToolStep = {
    call: 0,
    step: 'end',
    name: 'read_file',
    state: 'succeeded',
    summary: 'lines 1 to 3 of 3',
  };
  const parts = [
    { kind: 'text', text: 'I will look.' },
    {
      kind: 'tool',
      call: 0,
      name: 'read_file',
      target: 'src/a.ts',
      state: 'succeeded',
      summary: 'lines 1 to 3 of 3',
    },
    { kind: 'text', text: 'It exports a.' },
  ];

  it('go to the page step by step, and are kept with the reply in the order things happened', async () => {
    const { controller, port, sends } = await setup();
    const chat = port.key;
    port.send(1, 'What is in a.ts?');
    sends[0]?.piece('I will ');
    sends[0]?.piece('look.');
    sends[0]?.tool(start);
    sends[0]?.tool(end);
    sends[0]?.piece('It exports a.');
    sends[0]?.end('end');
    await settle();

    expect(port.posted).toMatchObject([
      { type: 'text', id: 1, text: 'I will ' },
      { type: 'text', id: 1, text: 'look.' },
      { type: 'tool', id: 1, ...start },
      { type: 'tool', id: 1, ...end },
      { type: 'text', id: 1, text: 'It exports a.' },
      { type: 'end', id: 1, stopReason: 'end', parts },
    ]);
    // The text of the reply sets the two pieces apart.
    await controller.newChat();
    await controller.open(chat ?? -1);
    expect(port.shows.at(-1)?.entries.at(-1)).toMatchObject({
      kind: 'reply',
      text: 'I will look.\n\nIt exports a.',
      parts,
    });
  });

  it('leave a reply without tools as it always was', async () => {
    const context = await setup();
    await exchange(context, 1, 'hello', 'Hello.');

    expect(context.port.posted.at(-1)).not.toHaveProperty('parts');
  });

  it('stay readable after a failure, also when no text was written', async () => {
    const { controller, port, sends } = await setup();
    const chat = port.key;
    port.send(1, 'Read it');
    sends[0]?.tool(start);
    sends[0]?.fail('The provider could not be reached.');
    await settle();

    const done = [{ kind: 'tool', call: 0, name: 'read_file', target: 'src/a.ts' }];
    expect(port.posted.at(-1)).toMatchObject({ type: 'error', parts: done });
    await controller.newChat();
    await controller.open(chat ?? -1);
    expect(port.shows.at(-1)?.entries.slice(-2)).toMatchObject([
      { kind: 'reply', text: '', parts: done },
      { kind: 'error' },
    ]);
  });
});

describe('a change to a file', () => {
  const CHANGE: ProposedChange = {
    kind: 'edit',
    root: '/work',
    path: 'src/a.ts',
    line: 1,
    before: [],
    removed: ['one'],
    added: ['two'],
    after: [],
    undoable: true,
    guarded: false,
  };
  const question = (more: Partial<ChangeQuestion> = {}): ChangeQuestion => ({
    call: 0,
    name: 'edit_file',
    change: CHANGE,
    mustAsk: false,
    ...more,
  });
  /** The steps the page was told about the change of a tool request: whether it waits. */
  const waits = (context: Context): boolean[] =>
    context.port.posted.flatMap((message) =>
      message.type === 'tool' && message.step === 'change' ? [message.waiting] : [],
    );
  const begin = (context: Context) => {
    context.port.send(1, 'hi');
    const send = context.sends.at(-1);
    if (send === undefined) {
      throw new Error('nothing was sent');
    }
    return send;
  };

  it('tells a page that opens how changes are made', async () => {
    expect((await setup('auto')).port.modes).toEqual(['auto']);
    expect((await setup()).port.modes).toEqual(['ask']);
  });

  it('is shown to the person and made once they accept it, in the mode that asks', async () => {
    const context = await setup();
    const send = begin(context);

    const answered = send.change(question());
    await settle();
    expect(context.port.posted.at(-1)).toMatchObject({
      type: 'tool',
      id: 1,
      call: 0,
      step: 'change',
      name: 'edit_file',
      change: CHANGE,
      waiting: true,
      must: false,
    });
    context.controller.handle(context.port, { type: 'decide', id: 1, call: 0, answer: 'accept' });

    expect(await answered).toBe('accept');
    expect(waits(context)).toEqual([true, false]);
  });

  it('is not made when the person refuses it', async () => {
    const context = await setup();
    const answered = begin(context).change(question());
    await settle();

    context.controller.handle(context.port, { type: 'decide', id: 1, call: 0, answer: 'refuse' });

    expect(await answered).toBe('refuse');
  });

  it('is made at once and shown as made, in the mode that does not ask', async () => {
    const context = await setup('auto');

    expect(await begin(context).change(question())).toBe('accept');
    expect(waits(context)).toEqual([false]);
  });

  it('waits for the person in either mode when it is one that is always shown first', async () => {
    const context = await setup('auto');
    const answered = begin(context).change(question({ change: { ...CHANGE, undoable: false } }));
    await settle();

    expect(context.port.posted.at(-1)).toMatchObject({ step: 'change', waiting: true, must: true });
    context.controller.handle(context.port, { type: 'decide', id: 1, call: 0, answer: 'accept' });
    expect(await answered).toBe('accept');
  });

  it('is not made to a file that is open with changes that are not saved', async () => {
    const context = await setup('auto');
    context.editor.unsaved.add('src/a.ts');

    expect(await begin(context).change(question())).toBe('unsaved');
    expect(waits(context)).toEqual([false]);
  });

  it.each([
    ['of another request', { type: 'decide', id: 2, call: 0, answer: 'accept' }],
    ['of another tool request', { type: 'decide', id: 1, call: 1, answer: 'accept' }],
    ['that is none of the answers', { type: 'decide', id: 1, call: 0, answer: 'yes' }],
    ['without a tool request', { type: 'decide', id: 1, answer: 'accept' }],
  ])('goes on waiting after an answer %s', async (_, message) => {
    const context = await setup();
    const answered = begin(context).change(question());
    await settle();

    context.controller.handle(context.port, message);
    await settle();
    expect(waits(context)).toEqual([true]);

    context.controller.handle(context.port, { type: 'decide', id: 1, call: 0, answer: 'refuse' });
    expect(await answered).toBe('refuse');
  });

  it('is refused, and asked about no longer, when the person stops the reply', async () => {
    const context = await setup();
    const answered = begin(context).change(question());
    await settle();

    context.controller.handle(context.port, { type: 'cancel', chat: context.port.key });

    expect(await answered).toBe('refuse');
    expect(waits(context)).toEqual([true, false]);
    expect(context.cancels()).toBe(1);
  });

  it('is refused when the reply ends while it waits, and is kept with the chat as not waiting', async () => {
    const context = await setup();
    const send = begin(context);
    const answered = send.change(question());
    await settle();

    send.end('end');
    await settle();

    expect(await answered).toBe('refuse');
    const reply = context.port.posted.at(-1);
    expect(reply).toMatchObject({
      type: 'end',
      parts: [{ kind: 'tool', call: 0, change: { change: CHANGE, waiting: false, must: false } }],
    });
    // An answer that comes after the end reaches nothing.
    context.controller.handle(context.port, { type: 'decide', id: 1, call: 0, answer: 'accept' });
  });

  it('is refused when it comes after the reply was stopped', async () => {
    const context = await setup('auto');
    const send = begin(context);
    context.controller.handle(context.port, { type: 'cancel', chat: context.port.key });

    expect(await send.change(question())).toBe('refuse');
  });

  it('accepts the rest of the turn with one answer, and asks again in the next turn', async () => {
    const context = await setup();
    const send = begin(context);
    const first = send.change(question());
    await settle();
    context.controller.handle(context.port, { type: 'decide', id: 1, call: 0, answer: 'rest' });
    expect(await first).toBe('accept');

    expect(await send.change(question({ call: 1 }))).toBe('accept');
    send.end('end');
    await settle();

    context.port.send(2, 'more');
    const next = context.sends.at(-1)?.change(question());
    await settle();
    expect(context.port.posted.at(-1)).toMatchObject({ id: 2, step: 'change', waiting: true });
    context.sends.at(-1)?.end('end');
    expect(await next).toBe('refuse');
  });

  describe('and the effort', () => {
    /** A controller whose backend answers each question about the choices when told to. */
    async function withChoices() {
      const chat = fakeChat();
      const asked: ((choices: EffortChoices) => void)[] = [];
      const kept: Effort[] = [];
      const controller = new ChatPanelController(
        {
          ...chat.backend,
          effortChoices: () =>
            new Promise<EffortChoices>((resolve) => {
              asked.push(resolve);
            }),
        },
        {
          effort: {
            read: () => 'medium',
            keep: (effort) => {
              kept.push(effort);
            },
          },
        },
      );
      const port = page(controller);
      controller.attach(port);
      await settle();
      return { ...chat, controller, port, asked, kept };
    }

    it('is told when a page opens, with the choices once they are known, and only the latest answer counts', async () => {
      const context = await withChoices();
      expect(context.port.efforts).toEqual([{ effort: 'medium', choices: 'none' }]);

      // Two changes of the key: the first answer comes last and is dropped.
      context.controller.setAccess({ provider: 'anthropic', hasKey: true });
      context.controller.setAccess({ provider: 'anthropic', hasKey: true, model: 'other' });
      context.asked[1]?.('medium-high');
      context.asked[0]?.('default-high');
      await settle();

      expect(context.port.efforts).toEqual([
        { effort: 'medium', choices: 'none' },
        { effort: 'medium', choices: 'medium-high' },
      ]);
    });

    it('a page opens with the model and choices last shown, and what is known now is kept for next time', async () => {
      const chat = fakeChat();
      const asked: ((choices: EffortChoices) => void)[] = [];
      let stored: unknown = {
        access: { provider: 'anthropic', hasKey: true, model: 'Model B' },
        choices: 'medium-high',
      };
      const controller = new ChatPanelController(
        {
          ...chat.backend,
          effortChoices: () =>
            new Promise<EffortChoices>((resolve) => {
              asked.push(resolve);
            }),
        },
        {
          lastSeen: {
            read: () => stored,
            keep: (seen) => {
              stored = seen;
            },
          },
        },
      );
      const port = page(controller);
      controller.attach(port);

      // All of it is told at once, before the engine answers anything.
      expect(port.efforts).toEqual([{ effort: 'medium', choices: 'medium-high' }]);
      expect(port.posted).toContainEqual({
        type: 'access',
        access: { provider: 'anthropic', hasKey: true, model: 'Model B' },
      });

      // A question about Model B is still out when the model changes.
      controller.refreshEffortChoices();
      controller.setAccess({ provider: 'openai', hasKey: true, model: 'Model C' });
      expect(asked).toHaveLength(2);
      // Another model is kept only with its own choices, and an answer asked before it is dropped.
      expect(stored).toMatchObject({ access: { model: 'Model B' } });
      asked[0]?.('none');
      await settle();
      expect(stored).toMatchObject({ access: { model: 'Model B' } });
      asked.at(-1)?.('default-high');
      await settle();
      expect(stored).toEqual({
        access: { provider: 'openai', hasKey: true, model: 'Model C' },
        choices: 'default-high',
      });
    });

    it('tells every page the shell that commands run in, also one that opens later', () => {
      const controller = new ChatPanelController(fakeChat().backend);
      const first = page(controller);
      controller.attach(first);
      expect(first.posted).not.toContainEqual(expect.objectContaining({ type: 'shell' }));

      controller.setShell('zsh');
      expect(first.posted).toContainEqual({ type: 'shell', name: 'zsh' });
      const later = page(controller);
      controller.attach(later);
      expect(later.posted).toContainEqual({ type: 'shell', name: 'zsh' });
    });

    it('says from the start that a model must be chosen, when that was so before', () => {
      const access = {
        provider: 'OpenAI',
        hasKey: true,
        model: 'Choose a model',
        modelNeeded: true,
      } as const;
      const controller = new ChatPanelController(fakeChat().backend, {
        lastSeen: { read: () => ({ access, choices: 'none' }), keep: () => undefined },
      });
      const port = page(controller);
      controller.attach(port);
      expect(port.posted).toContainEqual({ type: 'access', access });
    });

    it('ignores what storage holds when it is not what was kept', () => {
      for (const stored of [
        undefined,
        'Model B',
        { access: { provider: 'anthropic', hasKey: 'yes' }, choices: 'none' },
        { access: { provider: 'anthropic', hasKey: true }, choices: 'most' },
      ]) {
        const controller = new ChatPanelController(fakeChat().backend, {
          lastSeen: { read: () => stored, keep: () => undefined },
        });
        const port = page(controller);
        controller.attach(port);
        expect(port.efforts).toEqual([{ effort: 'medium', choices: 'none' }]);
        expect(port.posted.some((message) => message.type === 'access')).toBe(false);
      }
    });

    it('from the page is kept and told back, and an effort it does not know changes nothing', async () => {
      const context = await withChoices();

      context.controller.handle(context.port, { type: 'effort', effort: 'high' });
      context.controller.handle(context.port, { type: 'effort', effort: 'highest' });
      context.controller.handle(context.port, { type: 'effort', effort: 'high' });

      expect(context.kept).toEqual(['high']);
      expect(context.port.efforts.map((told) => told.effort)).toEqual(['medium', 'high']);
    });

    it('is not asked while no page is open, since asking starts the engine, and is asked when one opens', async () => {
      const chat = fakeChat();
      let asked = 0;
      const controller = new ChatPanelController({
        ...chat.backend,
        effortChoices: () => {
          asked += 1;
          return Promise.resolve('medium-high');
        },
      });
      controller.setAccess({ provider: 'anthropic', hasKey: true });
      expect(asked).toBe(0);

      const port = page(controller);
      controller.attach(port);
      await settle();

      expect(asked).toBe(1);
      expect(port.efforts.at(-1)).toEqual({ effort: 'medium', choices: 'medium-high' });
    });

    it('has its choices asked again after a reply, when the model may have refused High', async () => {
      const context = await withChoices();
      context.port.send(1, 'hi');
      context.sends[0]?.end('end');
      await settle();

      expect(context.asked).toHaveLength(1);
    });
  });

  describe('and a switch of the mode', () => {
    it('from the page is kept, told back, and lets the change that waits through', async () => {
      const context = await setup();
      const answered = begin(context).change(question());
      await settle();

      context.controller.handle(context.port, { type: 'mode', mode: 'auto' });

      expect(await answered).toBe('accept');
      expect(context.editor.kept).toEqual(['auto']);
      expect(context.port.modes).toEqual(['ask', 'auto']);
      expect(waits(context)).toEqual([true, false]);
    });

    it('from the page to no known mode changes nothing', async () => {
      const context = await setup();

      context.controller.handle(context.port, { type: 'mode', mode: 'always' });
      context.controller.handle(context.port, { type: 'mode' });

      expect(context.editor.kept).toEqual([]);
      expect(context.port.modes).toEqual(['ask']);
    });

    it('from the settings counts at once, and the same mode again changes nothing', async () => {
      const context = await setup();
      const send = begin(context);
      const first = send.change(question());
      await settle();
      context.controller.handle(context.port, { type: 'decide', id: 1, call: 0, answer: 'rest' });
      await first;

      // The settings saying what the panel was told: the rest of the turn stays accepted.
      context.controller.setMode('ask');
      expect(await send.change(question({ call: 1 }))).toBe('accept');
      expect(context.port.modes).toEqual(['ask']);

      context.controller.setMode('auto');
      expect(context.port.modes).toEqual(['ask', 'auto']);
      expect(context.editor.kept).toEqual([]);
      expect(await send.change(question({ call: 2 }))).toBe('accept');
    });

    it('to the mode that asks is asked about the next change', async () => {
      const context = await setup('auto');
      const send = begin(context);

      context.controller.setMode('ask');
      void send.change(question());
      await settle();

      expect(waits(context)).toEqual([true]);
    });
  });
});

describe('what a reply changed in the files', () => {
  const CHANGE: ProposedChange = {
    kind: 'edit',
    root: '/work',
    path: 'src/a.ts',
    line: 1,
    before: [],
    removed: ['one'],
    added: ['two'],
    after: [],
    undoable: true,
    guarded: false,
  };
  /** A reply in which one file was changed, and one tool request was refused. */
  async function changed(
    context: Context,
    id = 1,
    // As an engine says it that keeps the changes of one turn only.
    told: ChangedByTurn = { files: 1, only: true },
  ) {
    context.port.send(id, 'change it');
    const send = context.sends.at(-1);
    if (send === undefined) {
      throw new Error('nothing was sent');
    }
    for (const [call, state] of [
      [0, 'succeeded'],
      [1, 'refused'],
    ] as const) {
      const path = `src/${call === 0 ? 'a' : 'b'}.ts`;
      await send.change({
        call,
        name: 'edit_file',
        change: { ...CHANGE, path },
        mustAsk: false,
      });
      send.tool({ call, step: 'end', name: 'edit_file', state });
    }
    send.end('end', undefined, undefined, told);
    await settle();
  }
  /** The person asks to discard, is shown the files, and says yes. */
  async function discard(context: Context, key: number) {
    context.controller.handle(context.port, { type: 'discard', chat: context.port.key, key });
    await settle();
    context.controller.handle(context.port, {
      type: 'discardConfirm',
      chat: context.port.key,
      key,
      uncertain: false,
    });
    await settle();
  }

  const noted = (context: Context) =>
    context.port.posted.flatMap((message) => (message.type === 'changes' ? [message] : []));

  it('is told with the end of the reply: as many files as the engine says', async () => {
    const context = await setup('auto');
    await changed(context);

    expect(context.port.posted.at(-1)).toMatchObject({
      type: 'end',
      changes: { key: 1, files: 1, state: 'kept' },
    });
  });

  it('is left out for a reply that changed nothing', async () => {
    const context = await setup('auto');
    await exchange(context, 1, 'hello');

    expect(context.port.posted.at(-1)).not.toHaveProperty('changes');
  });

  it('is discarded when the person asks: the engine puts the files back, and the page is told', async () => {
    const context = await setup('auto');
    await changed(context);
    context.editor.unsaved.add('src/a.ts');

    await discard(context, 1);

    expect(context.discards).toHaveLength(1);
    expect(context.discards[0]?.turn).toEqual({
      generation: 1,
      conversationId: 'c1',
      requestId: 1,
    });
    expect(context.discards[0]?.unsaved('/work', 'src/a.ts')).toBe(true);
    expect(noted(context).at(-1)).toEqual({
      type: 'changes',
      chat: context.port.key,
      changes: { key: 1, files: 1, state: 'discarded' },
    });
    // Discarded once, it is not asked for again.
    await discard(context, 1);
    expect(context.discards).toHaveLength(1);
  });

  describe('reviewed side by side', () => {
    const REVIEW: ChatTurnReviewResult = {
      checkpoint: 'k1',
      files: [
        {
          root: '/work',
          path: 'src/a.ts',
          before: { state: 'file', size: 4, text: true },
          now: { state: 'file', size: 4, text: true },
        },
        {
          root: '/work',
          path: 'logo.png',
          before: { state: 'file', size: 9, text: false },
          now: { state: 'file', size: 9, text: false },
        },
      ],
      more: 0,
    };
    const review = async (context: Context) => {
      context.controller.handle(context.port, { type: 'review', chat: context.port.key, key: 1 });
      await settle();
    };

    it('opens each file that can be shown, and names in the note those that cannot', async () => {
      const context = await setup('auto');
      const asked: string[] = [];
      context.backend.review = () => Promise.resolve(REVIEW);
      context.backend.turnFile = (_turn, checkpoint, root, path) => {
        asked.push(`${checkpoint}|${root}|${path}`);
        return Promise.resolve(Buffer.from('one\n'));
      };
      await changed(context);

      await review(context);

      const shown = context.reviews.shown[0];
      expect(
        shown?.files.map(({ path, before, now }) => ({ path, before: before?.size, now })),
      ).toEqual([{ path: 'src/a.ts', before: 4, now: true }]);
      expect(Buffer.from((await shown?.files[0]?.before?.read()) ?? []).toString()).toBe('one\n');
      expect(asked).toEqual(['k1|/work|src/a.ts']);
      expect(noted(context).at(-1)?.changes).toMatchObject({
        state: 'kept',
        note: 'Not shown:\nlogo.png: it is not text',
      });
    });

    it('says for good that nothing is kept once the engine keeps nothing of the reply', async () => {
      const context = await setup('auto');
      const gone = new ChatError('no changes of this turn are kept');
      gone.code = CoreErrorCode.NothingToUndo;
      context.backend.review = () => Promise.reject(gone);
      context.backend.turnFile = () => Promise.reject(gone);
      await changed(context);

      await review(context);

      expect(context.reviews.shown).toHaveLength(0);
      expect(noted(context).at(-1)?.changes).toMatchObject({ final: true });
      // Neither can be asked for again.
      await discard(context, 1);
      expect(context.discards).toHaveLength(0);
    });

    it('lets go of what a review reads once the changes are discarded', async () => {
      const context = await setup('auto');
      await changed(context);

      await discard(context, 1);

      expect(context.reviews.ended).toEqual(['[1,"c1",1]']);
    });
  });

  describe('before any file is put back', () => {
    const KEPT: ChatUndoFilesResult = {
      checkpoint: 'k1',
      files: [
        { root: '/work', path: 'src/a.ts' },
        { root: '/work', path: 'out/b.js', uncertain: true },
      ],
    };
    const asking = {
      sure: ['src/a.ts'],
      sureCount: 1,
      unsure: ['out/b.js'],
      unsureCount: 1,
    };

    async function asked(context: Context) {
      await changed(context);
      context.undo.kept = () => Promise.resolve(KEPT);
      context.controller.handle(context.port, { type: 'discard', chat: context.port.key, key: 1 });
      await settle();
    }

    it('the page is shown the files the engine keeps, those a command changed apart', async () => {
      const context = await setup('auto');
      await asked(context);

      expect(context.discards).toEqual([]);
      expect(noted(context).at(-1)?.changes).toEqual({ key: 1, files: 1, state: 'kept', asking });
    });

    it('they are put back when the person says so, without the uncertain ones unless said', async () => {
      const context = await setup('auto');
      await asked(context);

      context.controller.handle(context.port, {
        type: 'discardConfirm',
        chat: context.port.key,
        key: 1,
        uncertain: false,
      });
      await settle();

      expect(context.discards).toHaveLength(1);
      expect(context.discards[0]).toMatchObject({ kept: KEPT, uncertain: false });
      expect(noted(context).at(-1)?.changes).toEqual({ key: 1, files: 1, state: 'discarded' });
    });

    it('the uncertain ones are put back too when the person ticked them', async () => {
      const context = await setup('auto');
      await asked(context);

      context.controller.handle(context.port, {
        type: 'discardConfirm',
        chat: context.port.key,
        key: 1,
        uncertain: true,
      });
      await settle();

      expect(context.discards[0]).toMatchObject({ kept: KEPT, uncertain: true });
    });

    it('nothing is put back when the person says to leave them, and a late yes counts no longer', async () => {
      const context = await setup('auto');
      await asked(context);

      context.controller.handle(context.port, {
        type: 'discardCancel',
        chat: context.port.key,
        key: 1,
      });
      expect(noted(context).at(-1)?.changes).toEqual({ key: 1, files: 1, state: 'kept' });

      context.controller.handle(context.port, {
        type: 'discardConfirm',
        chat: context.port.key,
        key: 1,
        uncertain: true,
      });
      await settle();
      expect(context.discards).toEqual([]);
    });

    it('a yes without the question having been asked puts nothing back', async () => {
      const context = await setup('auto');
      await changed(context);

      context.controller.handle(context.port, {
        type: 'discardConfirm',
        chat: context.port.key,
        key: 1,
        uncertain: true,
      });
      await settle();

      expect(context.discards).toEqual([]);
    });

    it('the question goes away with what the engine says when it cannot name the files', async () => {
      const context = await setup('auto');
      await changed(context);
      context.undo.kept = () => Promise.reject(new Error('Nothing is kept of this turn.'));

      context.controller.handle(context.port, { type: 'discard', chat: context.port.key, key: 1 });
      await settle();

      expect(context.discards).toEqual([]);
      expect(noted(context).at(-1)?.changes).toEqual({
        key: 1,
        files: 1,
        state: 'kept',
        note: 'Nothing is kept of this turn.',
      });
    });

    it('too many uncertain files to name are not named, and a yes to them does not count', async () => {
      const context = await setup('auto');
      await changed(context);
      const many: ChatUndoFilesResult = {
        checkpoint: 'k2',
        files: Array.from({ length: ASKED_UNSURE_PATHS + 1 }, (_, at) => ({
          root: '/work',
          path: `out/${String(at)}.js`,
          uncertain: true as const,
        })),
      };
      context.undo.kept = () => Promise.resolve(many);
      context.controller.handle(context.port, { type: 'discard', chat: context.port.key, key: 1 });
      await settle();

      expect(noted(context).at(-1)?.changes.asking).toEqual({
        sure: [],
        sureCount: 0,
        unsure: [],
        unsureCount: ASKED_UNSURE_PATHS + 1,
      });
      context.controller.handle(context.port, {
        type: 'discardConfirm',
        chat: context.port.key,
        key: 1,
        uncertain: true,
      });
      await settle();
      expect(context.discards[0]).toMatchObject({ uncertain: false });
    });

    it('every uncertain file is named while they are not too many', () => {
      const files = Array.from({ length: ASKED_UNSURE_PATHS }, (_, at) => ({
        root: '/work',
        path: `out/${String(at)}.js`,
        uncertain: true as const,
      }));

      expect(questionOf({ checkpoint: 'k', files }).unsure).toHaveLength(ASKED_UNSURE_PATHS);
    });

    it('with several folders, each file is named with its folder', () => {
      const question = questionOf({
        checkpoint: 'k',
        files: [
          { root: '/work/app', path: 'a.ts' },
          { root: 'C:\\work\\lib', path: 'a.ts' },
        ],
      });

      expect(question.sure).toEqual(['app: a.ts', 'lib: a.ts']);
    });

    it('an engine that names no file is not asked to put anything back', async () => {
      const context = await setup('auto');
      await changed(context);
      context.undo.kept = () => Promise.resolve({ checkpoint: 'k', files: [] });

      context.controller.handle(context.port, { type: 'discard', chat: context.port.key, key: 1 });
      await settle();

      expect(context.discards).toEqual([]);
      expect(noted(context).at(-1)?.changes).toMatchObject({ state: 'kept', final: true });
    });

    it('the question is taken back when a new message is sent, and a late yes counts no longer', async () => {
      const context = await setup('auto');
      await asked(context);

      context.port.send(2, 'go on');
      expect(noted(context).at(-1)?.changes).toEqual({ key: 1, files: 1, state: 'kept' });
      context.sends.at(-1)?.end('end');
      await settle();
      context.controller.handle(context.port, {
        type: 'discardConfirm',
        chat: context.port.key,
        key: 1,
        uncertain: true,
      });
      await settle();

      expect(context.discards).toEqual([]);
    });

    it('names at most so many paths of a kind, and counts them all', () => {
      const files = Array.from({ length: ASKED_PATHS + 3 }, (_, at) => ({
        root: '/work',
        path: `f${String(at)}.ts`,
      }));

      const question = questionOf({ checkpoint: 'k', files });

      expect(question.sure).toHaveLength(ASKED_PATHS);
      expect(question.sureCount).toBe(ASKED_PATHS + 3);
      expect(question.unsureCount).toBe(0);
    });
  });

  it('says which files were left and why, and can be asked for again', async () => {
    const context = await setup('auto');
    await changed(context);
    context.undo.answer = () =>
      Promise.resolve({
        files: [{ root: '/work', path: 'src/a.ts', state: 'left', why: 'it was changed since' }],
        again: false,
      });

    await discard(context, 1);

    // Asking again can put nothing more back, so it cannot be asked for again.
    expect(noted(context).at(-1)?.changes).toEqual({
      key: 1,
      files: 1,
      state: 'partly',
      note: 'src/a.ts: it was changed since',
      final: true,
    });
    await discard(context, 1);
    expect(context.discards).toHaveLength(1);
  });

  it('goes on saying which file was given up, when a second try puts the others back', async () => {
    const context = await setup('auto');
    await changed(context);
    const a = { root: '/work', path: 'src/a.ts' };
    const b = { root: '/work', path: 'src/b.ts' };
    context.undo.answer = () =>
      Promise.resolve({
        files: [
          { ...a, state: 'left', why: 'it has unsaved changes in the editor' },
          { ...b, state: 'left', why: 'it was changed since' },
        ],
        again: true,
      });
    await discard(context, 1);
    expect(noted(context).at(-1)?.changes).not.toHaveProperty('final');

    // The engine names only what it still keeps: the file it gave up is named no longer.
    context.undo.answer = () =>
      Promise.resolve({ files: [{ ...a, state: 'restored' }], again: false });
    await discard(context, 1);

    expect(noted(context).at(-1)?.changes).toEqual({
      key: 1,
      files: 1,
      state: 'partly',
      note: 'src/b.ts: it was changed since',
      final: true,
    });
  });

  it('is told for a reply in which only a command changed files', async () => {
    const context = await setup('auto');
    context.port.send(1, 'format it');
    context.sends.at(-1)?.end('end', undefined, undefined, { files: 3 });
    await settle();

    expect(context.port.posted.at(-1)).toMatchObject({
      type: 'end',
      changes: { key: 1, files: 3, state: 'kept' },
    });
  });

  it('can be discarded under every reply, with an engine that keeps the changes of every turn', async () => {
    const context = await setup('auto');
    await changed(context, 1, { files: 1 });
    await changed(context, 2, { files: 1 });

    expect(noted(context)).toEqual([]);
    await discard(context, 1);
    await discard(context, 2);

    expect(context.discards.map((one) => one.turn.requestId)).toEqual([1, 2]);
  });

  it('can no longer be discarded once a later reply changed files, with an engine that keeps one turn', async () => {
    const context = await setup('auto');
    await changed(context, 1);
    await changed(context, 2);

    expect(noted(context)).toEqual([
      {
        type: 'changes',
        chat: context.port.key,
        changes: { key: 1, files: 1, state: 'kept', final: true },
      },
    ]);
    await discard(context, 1);
    expect(context.discards).toEqual([]);
    await discard(context, 2);
    expect(context.discards).toHaveLength(1);
  });

  it('stays kept, with the reason, when the engine cannot put the files back', async () => {
    const context = await setup('auto');
    await changed(context);
    context.undo.answer = () => Promise.reject(new Error('The engine restarted.'));

    await discard(context, 1);

    expect(noted(context).at(-1)?.changes).toEqual({
      key: 1,
      files: 1,
      state: 'kept',
      note: 'The engine restarted.',
    });
  });

  it.each([
    ['of another chat', (key: number | undefined) => ({ chat: (key ?? 0) + 5, key: 1 })],
    ['of no known reply', (key: number | undefined) => ({ chat: key, key: 7 })],
    ['without a reply named', (key: number | undefined) => ({ chat: key })],
  ])('is not discarded on a request %s', async (_, more) => {
    const context = await setup('auto');
    await changed(context);

    context.controller.handle(context.port, { type: 'discard', ...more(context.port.key) });
    await settle();

    expect(context.discards).toEqual([]);
  });

  it('is not discarded while a reply is being written, and nothing is sent while it is discarded', async () => {
    const context = await setup('auto');
    await changed(context);

    context.port.send(2, 'more');
    await discard(context, 1);
    expect(context.discards).toEqual([]);
    context.sends.at(-1)?.end('end');
    await settle();

    let finish: (result: ChatUndoResult) => void = () => undefined;
    context.undo.answer = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    await discard(context, 1);
    const before = context.sends.length;
    context.port.send(3, 'too early');
    await settle();
    expect(context.sends).toHaveLength(before);
    expect(context.port.posted.at(-1)).toMatchObject({ type: 'error', id: 3, withdraw: true });

    finish({ files: [], again: false });
    await settle();
    expect(noted(context).at(-1)?.changes.state).toBe('discarded');
  });
});

describe('a command the model wants to run', () => {
  const question = (
    command = 'npm test',
    // With null, the command can never be allowed for good.
    toAllow: string[][] | null = [['npm', 'test']],
  ): CommandQuestion => ({
    call: 0,
    name: 'run_command',
    command: { kind: 'command', command, root: '/work', ...(toAllow === null ? {} : { toAllow }) },
    mustAsk: toAllow === null,
  });
  const begin = (context: Context) => {
    context.port.send(1, 'hi');
    const send = context.sends.at(-1);
    if (send === undefined) {
      throw new Error('nothing was sent');
    }
    return send;
  };
  const steps = (context: Context) =>
    context.port.posted.flatMap((message) =>
      message.type === 'tool' && message.step === 'command' ? [message] : [],
    );

  /** The person writes a message while the command of the reply waits. */
  const say = (context: Context, text: string, call = 0) => {
    context.controller.handle(context.port, {
      type: 'answer',
      id: 1,
      chat: context.port.key,
      call,
      text,
    });
  };

  it.each(['ask', 'auto'] as const)(
    'is asked about in the mode %s, and the yes the person writes goes to the engine',
    async (mode) => {
      const context = await setup(mode);
      const answered = begin(context).command(question());
      await settle();

      expect(steps(context)).toMatchObject([
        { id: 1, call: 0, name: 'run_command', command: 'npm test', waiting: true, always: true },
      ]);
      say(context, ' Yes. ');

      expect(await answered).toEqual({ said: 'Yes.' });
      expect(steps(context).map((step) => step.waiting)).toEqual([true, false]);
      // Their message is shown as theirs, with the command it answered.
      expect(steps(context).at(-1)).toMatchObject({ said: 'Yes.', reading: true });
      // Nothing was added to the person's list.
      expect(context.editor.allowed).toEqual([]);
    },
  );

  it('does not run when the person writes anything else, and their words go to the model', async () => {
    const context = await setup();
    const answered = begin(context).command(question());
    await settle();

    say(context, 'yes, but with pnpm');

    expect(await answered).toEqual({ said: 'yes, but with pnpm' });
    // Their words show at once, and the command is not said to run while they are read.
    expect(steps(context).at(-1)).toMatchObject({
      waiting: false,
      said: 'yes, but with pnpm',
      reading: true,
    });
  });

  it('is asked about with the words of the model, when it gave some', async () => {
    const context = await setup();
    const asked = question();
    const words = 'I want to see if the tests pass. OK to run them?';
    const answered = begin(context).command({
      ...asked,
      command: { ...asked.command, question: words },
    });
    await settle();
    say(context, 'yes');
    await answered;

    expect(steps(context).map((step) => step.question)).toEqual([words, words]);
  });

  it("runs without a question when it is on the person's list", async () => {
    const context = await setup();
    context.editor.allowed.push(['npm', 'test']);

    expect(await begin(context).command(question('npm test && ls', [['npm', 'test']]))).toBe(
      'accept',
    );
    expect(steps(context)).toEqual([]);
  });

  it('runs without a question when every part of it only looks', async () => {
    const context = await setup();

    expect(await begin(context).command(question('ls -la', []))).toBe('accept');
    expect(steps(context)).toEqual([]);
  });

  it('is asked about each time when it can never be allowed for good, whatever the list holds', async () => {
    const context = await setup();
    context.editor.allowed.push(['npm', 'test']);
    const answered = begin(context).command(question('npm test > out.txt', null));
    await settle();

    expect(steps(context)).toMatchObject([{ waiting: true, always: false }]);
    expect(steps(context)[0]).not.toHaveProperty('parts');
    // A yes adds nothing.
    say(context, 'yes');
    expect(await answered).toEqual({ said: 'yes' });
    expect(context.editor.allowed).toEqual([['npm', 'test']]);
  });

  it('is asked about when one of its parts is not on the list, word for word', async () => {
    const context = await setup();
    context.editor.allowed.push(['npm', 'test']);
    const answered = begin(context).command(
      question('npm test -- -u', [['npm', 'test', '--', '-u']]),
    );
    await settle();

    expect(steps(context)).toMatchObject([{ waiting: true }]);
    say(context, 'no');
    expect(await answered).toEqual({ said: 'no' });
  });

  it.each([
    ['a message for another request', { type: 'answer', id: 2, call: 0, text: 'yes' }, true],
    ['a message for another tool request', { type: 'answer', id: 1, call: 1, text: 'yes' }, true],
    [
      'a message from another chat',
      { type: 'answer', id: 1, call: 0, text: 'yes', chat: -1 },
      true,
    ],
    ['an empty message', { type: 'answer', id: 1, call: 0, text: '  ' }, false],
    ['a press of a button', { type: 'decide', id: 1, call: 0, answer: 'accept' }, false],
  ])(
    'goes on waiting after %s, which is given back when it holds text',
    async (_, message, back) => {
      const context = await setup();
      const answered = begin(context).command(question());
      await settle();

      context.controller.handle(context.port, { chat: context.port.key, ...message });
      await settle();
      expect(steps(context).map((step) => step.waiting)).toEqual([true]);
      // What was written is not lost: the page puts it back into the message box.
      expect(context.port.posted.filter((one) => one.type === 'unanswered')).toEqual(
        back ? [{ type: 'unanswered', id: message.id, text: 'yes' }] : [],
      );

      say(context, 'no');
      expect(await answered).toEqual({ said: 'no' });
    },
  );

  it('takes only the message sent while it waits as the answer, and gives a later one back', async () => {
    const context = await setup();
    const send = begin(context);
    // Before the question is asked, and through the way the tests answer.
    expect(context.controller.answerCommand('yes')).toBe(false);
    const answered = send.command(question());
    await settle();

    expect(context.controller.answerCommand('yes')).toBe(true);
    expect(await answered).toEqual({ said: 'yes' });
    say(context, 'and one more thing');
    expect(context.port.posted.at(-1)).toEqual({
      type: 'unanswered',
      id: 1,
      text: 'and one more thing',
    });
    expect(steps(context).filter((step) => step.said !== undefined)).toHaveLength(1);
  });

  it('is refused and no longer asked about when the person stops the reply', async () => {
    const context = await setup();
    const send = begin(context);
    const answered = send.command(question());
    await settle();

    context.controller.handle(context.port, { type: 'cancel', chat: context.port.key });
    send.end('cancelled');

    expect(await answered).toBe('refuse');
    expect(steps(context).at(-1)).toMatchObject({ waiting: false });
  });

  it('is kept with the reply as a command that no longer waits', async () => {
    const context = await setup();
    const send = begin(context);
    const answered = send.command(question());
    await settle();
    say(context, 'yes');
    await answered;
    send.tool({ call: 0, step: 'start', name: 'run_command', target: 'npm test' });
    send.tool({
      call: 0,
      step: 'end',
      name: 'run_command',
      state: 'succeeded',
      summary: 'exit code 0',
    });
    send.end('end');
    await settle();

    expect(context.port.posted.at(-1)).toMatchObject({
      type: 'end',
      parts: [
        {
          kind: 'tool',
          call: 0,
          name: 'run_command',
          target: 'npm test',
          state: 'succeeded',
          summary: 'exit code 0',
          command: { command: 'npm test', waiting: false, always: true, said: 'yes' },
        },
      ],
    });
  });
});

describe('several chats at once', () => {
  const change = (call: number): ChangeQuestion => ({
    call,
    name: 'edit_file',
    change: {
      kind: 'edit',
      root: '/work',
      path: 'src/a.ts',
      line: 1,
      before: [],
      removed: ['one'],
      added: ['two'],
      after: [],
      undoable: true,
      guarded: false,
    },
    mustAsk: false,
  });

  /** Chat A writes a reply while the page shows chat B, which writes one too. */
  async function twoRunning() {
    const context = await setup();
    const { controller, port, sends } = context;
    port.send(1, 'topic A');
    const a = port.key ?? 0;
    await controller.newChat();
    port.send(2, 'topic B');
    const b = port.key ?? 0;
    const [inA, inB] = sends;
    if (inA === undefined || inB === undefined) {
      throw new Error('a chat sent nothing');
    }
    return { ...context, a, b, inA, inB };
  }

  it('write their replies side by side, each in its own conversation, each shown in its own chat', async () => {
    const { controller, port, a, inA, inB } = await twoRunning();
    expect([inA.conversation, inB.conversation]).toEqual(['c1', 'c2']);

    inA.piece('for A');
    inB.piece('for B');
    expect(port.posted).toEqual([{ type: 'text', id: 2, text: 'for B' }]);
    inA.end('end');
    await settle();
    await controller.open(a);
    expect(port.shows.at(-1)?.entries).toEqual([
      { kind: 'user', text: 'topic A' },
      { kind: 'reply', text: 'for A', stopReason: 'end', elapsedMs: 0 },
    ]);
    // Chat B goes on while chat A is shown, and is shown running when opened again.
    expect(port.shows.at(-1)).toMatchObject({ leftRunning: 2 });
  });

  it('show their state in their rows and in the count for the editor, and stop from a row', async () => {
    const { controller, port, a, b, inA, inB, working, cancels } = await twoRunning();
    expect(controller.chats()).toEqual([
      expect.objectContaining({ key: b, state: 'working' }),
      expect.objectContaining({ key: a, state: 'working' }),
    ]);
    expect(working.at(-1)).toEqual({ working: 2, waiting: 0 });

    controller.handle(port, { type: 'stopChat', key: a });
    expect(cancels()).toBe(1);
    inA.end('cancelled');
    await settle();
    expect(controller.chats().find((chat) => chat.key === a)?.state).toBeUndefined();
    expect(working.at(-1)).toEqual({ working: 1, waiting: 0 });
    expect(inB.text).toBe('topic B');
  });

  it('hold a question of a chat that is not shown until the person answers it there', async () => {
    const { controller, port, a, inA, working } = await twoRunning();
    const answered = inA.change(change(4));
    await settle();
    // Asked, and never answered for the person while chat A is not shown.
    expect(controller.chats().find((chat) => chat.key === a)?.state).toBe('waiting');
    expect(working.at(-1)).toEqual({ working: 2, waiting: 1 });
    expect(port.posted.filter((message) => message.type === 'tool')).toEqual([]);

    await controller.open(a);
    const [part] = port.shows.at(-1)?.running?.parts ?? [];
    expect(part?.kind === 'tool' ? [part.call, part.change?.waiting] : []).toEqual([4, true]);
    controller.handle(port, { type: 'decide', id: 1, call: 4, answer: 'accept' });
    await expect(answered).resolves.toBe('accept');
    expect(working.at(-1)).toEqual({ working: 2, waiting: 0 });
  });

  it('share one mode, and a switch to Auto lets through only what waits in the chat it was made in', async () => {
    const { controller, port, inA, inB } = await twoRunning();
    let aAnswer: ApprovalAnswer | undefined;
    void inA.change(change(1)).then((answer) => (aAnswer = answer));
    const bAnswer = inB.change(change(2));
    await settle();

    controller.handle(port, { type: 'mode', mode: 'auto' });
    await expect(bAnswer).resolves.toBe('accept');
    await settle();
    expect(aAnswer).toBeUndefined();
    // From now on the mode counts in chat A too.
    await expect(inA.change(change(3))).resolves.toBe('accept');
  });

  it('list a chat once from the start of its first turn, by the saved chat the engine names', async () => {
    const context = await setup();
    const { controller, port, saved, sends } = context;
    port.send(1, 'topic A');
    sends[0]?.saved('chat-a');
    saved.list = [{ chatId: 'chat-a', title: 'topic A', turns: 1, lastAt: 5 }];
    await controller.refreshSaved();
    expect(controller.chats()).toEqual([
      expect.objectContaining({ text: 'topic A', state: 'working' }),
    ]);
  });

  it('stop a reply before its chat is deleted', async () => {
    const { controller, saved, a, inA, cancels } = await twoRunning();
    inA.saved('chat-a');
    const deleting = controller.deleteChat(a);
    await settle();
    expect(cancels()).toBe(1);
    expect(saved.deleted).toEqual([]);
    inA.end('cancelled');
    await expect(deleting).resolves.toBe(true);
    expect(saved.deleted).toEqual(['chat-a']);
  });

  it('keep a message whose chat was lost while the page was leaving that chat', async () => {
    const chat = fakeChat();
    const controller = new ChatPanelController(chat.backend);
    const port = page(controller, { held: true });
    controller.attach(port);
    await settle();
    port.deliver();
    await settle();
    port.send(1, 'topic A');
    chat.sends[0]?.end('end');
    await settle();
    const a = port.key ?? 0;

    let release!: () => void;
    chat.state.late = new Promise<void>((resolve) => {
      release = resolve;
    });
    chat.state.lost.add('c1');
    port.send(2, 'and then?');
    const started = controller.newChat();
    await settle();
    // The page has not confirmed the switch yet when the chat turns out lost.
    release();
    await settle();
    port.deliver();
    await started;
    const opening = controller.open(a);
    await settle();
    port.deliver();
    await opening;
    expect(chat.sends).toHaveLength(1);
    expect(port.draft).toBe('and then?');
  });
});

describe('chats in tabs', () => {
  /** Chat A writes a reply in the side view, and then a tab opens on it. */
  async function tabOnRunning() {
    const context = await setup();
    const { controller, port, sends } = context;
    port.send(1, 'topic A');
    const a = port.key ?? 0;
    const inA = sends[0];
    if (inA === undefined) {
      throw new Error('chat A sent nothing');
    }
    inA.piece('first');
    const tab = page(controller);
    controller.attach(tab, { chat: a });
    await settle();
    return { ...context, a, inA, tab };
  }

  it('move a chat from the side view, which shows a new chat, and each page gets only its own chat', async () => {
    const { controller, port, tab, a, inA, sends } = await tabOnRunning();
    expect(tab.key).toBe(a);
    expect(tab.shows.at(-1)?.running).toMatchObject({
      id: 1,
      text: 'topic A',
      parts: [{ kind: 'text', text: 'first' }],
    });
    expect(port.key).not.toBe(a);
    expect(port.shows.at(-1)?.entries).toEqual([]);

    const sidePosted = port.posted.length;
    inA.piece(' second');
    expect(tab.posted.at(-1)).toEqual({ type: 'text', id: 1, text: ' second' });
    expect(port.posted.length).toBe(sidePosted);

    port.send(2, 'topic B');
    const inB = sends[1];
    expect(inB?.conversation).not.toBe(inA.conversation);
    inB?.piece('for B');
    expect(port.posted.at(-1)).toEqual({ type: 'text', id: 2, text: 'for B' });
    expect(tab.posted.some((message) => 'id' in message && message.id === 2)).toBe(false);

    // A choice for every chat reaches every page.
    controller.setMode('auto');
    expect([port.modes.at(-1), tab.modes.at(-1)]).toEqual(['auto', 'auto']);
  });

  it('bring forward the place that shows a chat, which stays where it is', async () => {
    const { controller, port, tab, a, revealed } = await tabOnRunning();
    const side = port.key;
    expect(await controller.open(a)).toBe('elsewhere');
    expect(revealed).toEqual([tab]);
    expect([port.key, tab.key]).toEqual([side, a]);
    // The chat a tab shows cannot be deleted from the list.
    expect(controller.chats().find((chat) => chat.key === a)?.deletable).toBeFalsy();
  });

  it('keep writing the reply when the tab closes, which the side view shows once opened', async () => {
    const { controller, port, tab, a, inA, cancels } = await tabOnRunning();
    controller.detach(tab);
    inA.piece(' second');
    inA.end('end');
    await settle();
    expect(cancels()).toBe(0);
    expect(await controller.open(a)).toBe('opened');
    expect(port.shows.at(-1)?.entries).toEqual([
      { kind: 'user', text: 'topic A' },
      { kind: 'reply', text: 'first second', stopReason: 'end', elapsedMs: 0 },
    ]);
    // A message from the closed tab changes nothing.
    controller.handle(tab, { type: 'send', chat: a, id: 9, text: 'late', draft: '' });
    expect(port.posted.some((message) => 'id' in message && message.id === 9)).toBe(false);
  });

  it('show a new chat for a chat that is not known or that another tab shows', async () => {
    const { controller, tab, a } = await tabOnRunning();
    const unknown = page(controller);
    controller.attach(unknown, { chat: 999 });
    const again = page(controller);
    controller.attach(again, { chat: a });
    await settle();
    expect(unknown.shows.at(-1)?.entries).toEqual([]);
    expect(again.shows.at(-1)?.entries).toEqual([]);
    expect(new Set([unknown.key, again.key, tab.key]).size).toBe(3);
  });

  it('leave the side view its chat when the tab closes before it was shown, and forget an empty chat of a closed tab', async () => {
    const { controller, port } = await setup();
    port.send(1, 'topic A');
    const a = port.key ?? 0;
    const tab = page(controller);
    controller.attach(tab, { chat: a });
    controller.detach(tab);
    await settle();
    expect(port.key).toBe(a);

    const empty = page(controller);
    controller.attach(empty, { chat: 999 });
    await settle();
    const key = empty.key;
    controller.detach(empty);
    expect(await controller.open(key ?? -1)).toBe('gone');
  });

  it('open a saved chat in a tab', async () => {
    const { controller, saved } = await setup();
    saved.list = [{ chatId: 'b'.repeat(32), title: 'an older chat', turns: 1, lastAt: 1 }];
    saved.entries.set('b'.repeat(32), [
      { kind: 'user', text: 'an older chat' },
      { kind: 'reply', parts: [{ kind: 'text', text: 'Old answer.' }], stopReason: 'end' },
    ]);
    await controller.refreshSaved();
    const old = controller.chats()[0]?.key ?? -1;

    const tab = page(controller);
    controller.attach(tab, { chat: old });
    await settle();
    expect(tab.key).toBe(old);
    expect(tab.shows.map((show) => show.entries)).toEqual([
      [
        { kind: 'user', text: 'an older chat' },
        { kind: 'reply', text: 'Old answer.', stopReason: 'end' },
      ],
    ]);
    expect(controller.shownBy(tab)).toBe(old);
  });

  it('open a chat the engine lost from what it saved, as the side view does', async () => {
    const context = await setup();
    const { controller, port, saved, sends, state } = context;
    saved.chatOf.set('c1', 'a'.repeat(32));
    saved.entries.set('a'.repeat(32), [
      { kind: 'user', text: 'topic A' },
      { kind: 'reply', parts: [{ kind: 'text', text: 'ok' }], stopReason: 'end' },
    ]);
    await exchange(context, 1, 'topic A');
    state.lost.add('c1');
    port.send(2, 'still there?');
    await settle();
    const key = port.key ?? -1;
    await controller.newChat();

    const tab = page(controller);
    controller.attach(tab, { chat: key });
    await settle();
    expect(tab.shows.map((show) => show.key)).toEqual([key]);
    expect(tab.shows.at(-1)?.entries).toMatchObject([
      { kind: 'user', text: 'topic A' },
      { kind: 'reply', text: 'ok' },
    ]);
    tab.send(3, 'and now?');
    expect(sends.at(-1)?.conversation).toBe('c2');
  });

  it('start a new chat in a tab, or open a tab with one, and show the list in the tab that asks', async () => {
    const { controller, port, tab, a } = await tabOnRunning();
    const side = port.key;
    // Only a tab is told to show its own buttons.
    expect(tab.posted).toContainEqual({ type: 'inTab' });
    expect(port.posted).not.toContainEqual({ type: 'inTab' });
    controller.handle(tab, { type: 'newChat' });
    await settle();
    expect(tab.key).not.toBe(a);
    expect(port.key).toBe(side);
    expect(await controller.newChat(page(controller))).toBe('empty');

    const fresh = page(controller);
    controller.attach(fresh, {});
    await settle();
    expect(fresh.shows.at(-1)?.entries).toEqual([]);
    expect(new Set([fresh.key, tab.key, port.key]).size).toBe(3);

    controller.handle(tab, { type: 'historyWanted' });
    await settle();
    expect(tab.posted.some((message) => message.type === 'history')).toBe(true);
    expect(port.posted.some((message) => message.type === 'history')).toBe(false);
  });

  it('let a finished saved chat go when its tab closes, which opens again from what was saved', async () => {
    const context = await setup();
    const { controller, port, saved, closed } = context;
    saved.chatOf.set('c1', 'a'.repeat(32));
    saved.entries.set('a'.repeat(32), [
      { kind: 'user', text: 'topic A' },
      { kind: 'reply', parts: [{ kind: 'text', text: 'ok' }], stopReason: 'end' },
    ]);
    await exchange(context, 1, 'topic A');
    const a = port.key ?? -1;
    const tab = page(controller);
    controller.attach(tab, { chat: a });
    await settle();

    controller.closeTab(tab);
    await settle();
    expect(closed).toEqual(['c1']);
    expect(controller.chats()).toEqual([
      expect.objectContaining({ key: a, text: 'topic A', deletable: true }),
    ]);
    expect(await controller.open(a)).toBe('opened');
    expect(port.shows.at(-1)).toMatchObject({
      key: a,
      entries: [{ kind: 'user' }, { kind: 'reply' }],
    });
    port.send(2, 'and now?');
    expect(context.sends.at(-1)?.conversation).toBe('c2');
  });

  it('keep a chat when its tab closes while it works, holds unsent text, or is not saved', async () => {
    const { controller, tab, a, inA, closed } = await tabOnRunning();
    controller.closeTab(tab);
    inA.end('end');
    await settle();
    expect(closed).toEqual([]);
    expect(controller.chats().find((chat) => chat.key === a)?.deletable).toBeFalsy();

    // Not saved: the engine has no copy to open again.
    const again = page(controller);
    controller.attach(again, { chat: a });
    await settle();
    controller.closeTab(again);
    await settle();
    expect(closed).toEqual([]);
    expect(await controller.open(a)).toBe('opened');
  });

  it('keep a chat whose conversation the engine refuses to let go of', async () => {
    const context = await setup();
    const { controller, port, saved, closed, state } = context;
    saved.chatOf.set('c1', 'a'.repeat(32));
    await exchange(context, 1, 'topic A');
    const a = port.key ?? -1;
    const tab = page(controller);
    controller.attach(tab, { chat: a });
    await settle();
    state.closeRefused = true;

    controller.closeTab(tab);
    await settle();
    expect(closed).toEqual(['c1']);
    expect(await controller.open(a)).toBe('opened');
    port.send(2, 'and now?');
    expect(context.sends.at(-1)?.conversation).toBe('c1');
  });
});

describe('a chat another window is in', () => {
  it('is said to work there in its row while its open reply was written to lately', async () => {
    const { controller, saved, clock } = await setup();
    saved.list = [
      { chatId: 'b'.repeat(32), title: 'lately', turns: 1, lastAt: clock.now - 60_000, open: true },
      {
        chatId: 'c'.repeat(32),
        title: 'long ago',
        turns: 1,
        lastAt: clock.now - 3_600_000,
        open: true,
      },
      { chatId: 'd'.repeat(32), title: 'ended', turns: 1, lastAt: clock.now - 120_000 },
    ];
    await controller.refreshSaved();

    expect(controller.chats().map((chat) => [chat.text, chat.elsewhere])).toEqual([
      ['lately', 'working'],
      ['ended', undefined],
      ['long ago', undefined],
    ]);
  });

  it('asks once before a message stops a reply another window may still write', async () => {
    const context = await setup();
    const { controller, port, saved, sends, clock } = context;
    saved.list = [
      { chatId: 'b'.repeat(32), title: 'theirs', turns: 0, lastAt: clock.now - 60_000, open: true },
    ];
    saved.entries.set('b'.repeat(32), [
      { kind: 'user', text: 'theirs' },
      { kind: 'notice', notice: 'open' },
    ]);
    await controller.refreshSaved();
    const key = controller.chats()[0]?.key ?? -1;
    expect(await controller.open(key)).toBe('opened');
    expect(controller.chats()[0]?.elsewhere).toBe('working');

    port.send(1, 'go on');
    await settle();
    expect(sends).toHaveLength(0);
    expect(port.posted.at(-1)).toMatchObject({ type: 'error', id: 1, withdraw: true });
    expect(port.draft).toBe('go on');
    port.send(2, 'go on');
    expect(sends).toHaveLength(1);
  });

  it("is not asked about for an old chat a window left open, nor for this window's own", async () => {
    const context = await setup();
    const { controller, port, saved, sends, state, clock } = context;
    saved.list = [
      { chatId: 'b'.repeat(32), title: 'old', turns: 0, lastAt: clock.now - 3_600_000, open: true },
    ];
    saved.entries.set('b'.repeat(32), [
      { kind: 'user', text: 'old' },
      { kind: 'notice', notice: 'open' },
    ]);
    await controller.refreshSaved();
    expect(await controller.open(controller.chats()[0]?.key ?? -1)).toBe('opened');
    port.send(1, 'go on');
    expect(sends).toHaveLength(1);
    sends[0]?.end('end');
    await settle();

    // This window's own chat, reopened after the engine lost it, ends open too.
    await controller.newChat();
    saved.chatOf.set('c2', 'a'.repeat(32));
    saved.entries.set('a'.repeat(32), [
      { kind: 'user', text: 'mine' },
      { kind: 'notice', notice: 'open' },
    ]);
    await exchange(context, 2, 'mine');
    state.lost.add('c2');
    port.send(3, 'again');
    await settle();
    expect(await controller.open(port.key ?? -1)).toBe('opened');
    port.send(4, 'and now');
    expect(sends.at(-1)?.text).toBe('and now');
  });

  it('is said to have taken over a chat of this window', async () => {
    const context = await setup();
    const { controller, saved } = context;
    saved.notSaved.set('c1', 'taken');
    await exchange(context, 1, 'topic A');

    expect(controller.chats()[0]?.elsewhere).toBe('taken');
  });
});
