import type { ChangeSettings } from '../chats/panelInterfaces';
import type { ToolStep } from '../chats/replyParts';
import type { ChangeMode } from '../panelProtocol';
import { type ChangeDecision, type ChangeQuestion, TurnChangeDecisions } from './changeDecisions';
import {
  type CommandDecision,
  type CommandQuestion,
  TurnCommandDecisions,
  partWords,
  partsToAllow,
} from './commandDecisions';

/** What the questions of one reply need of the chat they are asked in. */
export interface QuestionsHost {
  readonly mode: () => ChangeMode;
  readonly changes: ChangeSettings | undefined;
  /** Shows a step of a tool request in the reply. */
  readonly note: (step: ToolStep) => void;
  /** Told when a question begins to wait for the person, or ends. */
  readonly asksChanged: () => void;
}

export interface ReplyQuestions {
  /** Decides about a change, and asks the person when it is theirs to decide. */
  readonly onChange: (question: ChangeQuestion) => Promise<ChangeDecision>;
  /** Decides about a command, and asks the person when it is theirs to decide. */
  readonly onCommand: (question: CommandQuestion) => Promise<CommandDecision>;
  /** Whether a change or a command waits for the person. */
  readonly waiting: () => boolean;
  /**
   * Takes the person's message as the answer to one tool request, and to
   * every change that waits with it, and gives whether it waited.
   */
  readonly say: (call: number, said: string) => boolean;
  /** The tool request the person is asked about now, if any. */
  readonly asking: () => number | undefined;
  /** The person switched the mode in this chat. */
  readonly modeChanged: () => void;
  /** The reply has ended: nothing waits any longer. */
  readonly end: () => void;
}

/**
 * Begins the questions of one reply: which changes and commands wait for the
 * person, and how each is shown in the reply while it waits and after.
 */
export function replyQuestions({
  mode,
  changes,
  note,
  asksChanged,
}: QuestionsHost): ReplyQuestions {
  // The changes the person is asked about now, by tool request.
  const asked = new Map<
    number,
    { readonly question: ChangeQuestion; readonly give: (answer: unknown) => void }
  >();
  // The commands the person is asked about now, by tool request.
  const askedCommands = new Map<
    number,
    { readonly question: CommandQuestion; readonly give: (answer: unknown) => void }
  >();
  /** The tool requests whose change was shown as one that waits. */
  const shown = new Set<number>();
  let over = false;
  /** Says that a request is about to run: the engine reads first whether the person asked for it. */
  const noteSoon = ({ call, name }: ChangeQuestion | CommandQuestion): void => {
    const step: ToolStep = { call, step: 'soon', name };
    note(step);
  };
  const noteChange = (
    question: ChangeQuestion,
    waiting: boolean,
    said?: string,
    together = 1,
  ): void => {
    const step: ToolStep = {
      call: question.call,
      step: 'change',
      name: question.name,
      change: question.change,
      waiting,
      ...(said === undefined ? {} : { said, reading: true }),
      ...(together === 1 ? {} : { together }),
    };
    note(step);
    asksChanged();
  };
  const decisions = new TurnChangeDecisions({
    mode,
    unsaved: (root, path) => changes?.unsaved(root, path) ?? false,
    showPerson: (question, answer) => {
      // One tool request makes one change, and is asked about once.
      if (asked.has(question.call)) {
        throw new Error('a change of this tool request waits already');
      }
      asked.set(question.call, { question, give: answer });
      shown.add(question.call);
      noteChange(question, true);
      return () => {
        asked.delete(question.call);
        noteChange(question, false);
      };
    },
  });
  const onChange = async (question: ChangeQuestion): Promise<ChangeDecision> => {
    const decision = await decisions.decide(question);
    if (decision === 'read') {
      noteSoon(question);
    }
    // A change that was answered without the person is shown as well.
    if (decision !== 'read' && !shown.has(question.call) && !over) {
      noteChange(question, false);
    }
    return decision;
  };
  const noteCommand = (question: CommandQuestion, waiting: boolean, said?: string): void => {
    const allowing = partsToAllow(question) ?? [];
    const step: ToolStep = {
      call: question.call,
      step: 'command',
      name: question.name,
      command: question.command.command,
      waiting,
      always: allowing.length > 0,
      ...(question.command.question === undefined ? {} : { question: question.command.question }),
      // The engine has their words read before anything runs.
      ...(said === undefined ? {} : { reading: true }),
      ...(question.command.background === true ? { background: true } : {}),
      ...(allowing.length === 0 ? {} : { parts: allowing.map(partWords) }),
      ...(said === undefined ? {} : { said }),
    };
    note(step);
    asksChanged();
  };
  const commandDecisions = new TurnCommandDecisions({
    allowed: (root) => changes?.commands?.allowed(root) ?? [],
    allow: (root, allowed) => changes?.commands?.allow(root, allowed),
    unasked: () => mode() === 'auto',
    unsaved: (root, path) => changes?.unsaved(root, path) ?? false,
    showPerson: (question, answer) => {
      // One tool request runs one command, and is asked about once.
      if (askedCommands.has(question.call) || asked.has(question.call)) {
        throw new Error('this tool request waits already');
      }
      askedCommands.set(question.call, { question, give: answer });
      noteCommand(question, true);
      return () => {
        askedCommands.delete(question.call);
        noteCommand(question, false);
      };
    },
  });
  const onCommand = async (question: CommandQuestion): Promise<CommandDecision> => {
    const decision = await commandDecisions.decide(question);
    if (decision === 'read') {
      noteSoon(question);
    }
    return decision;
  };
  const end = (): void => {
    over = true;
    decisions.end();
    commandDecisions.end();
  };
  return {
    onChange,
    onCommand,
    waiting: () => asked.size > 0 || askedCommands.size > 0,
    say: (call, said) => {
      const command = askedCommands.get(call);
      const change = asked.get(call);
      if (said === '') {
        return false;
      }
      // Whether it is a yes is for the engine to have read. Their message
      // is shown as theirs, with what it answered.
      if (command !== undefined) {
        askedCommands.delete(call);
        command.give({ typed: said });
        noteCommand(command.question, false, said);
      } else if (change !== undefined) {
        // Changes that wait together are one question. Their message stands under the last of them.
        const all = [...asked.values()];
        asked.clear();
        for (const [at, { question, give }] of all.entries()) {
          give({ typed: said });
          noteChange(question, false, at === all.length - 1 ? said : undefined, all.length);
        }
      }
      return command !== undefined || change !== undefined;
    },
    asking: () => [...askedCommands.keys(), ...asked.keys()][0],
    modeChanged: () => {
      decisions.modeChanged();
    },
    end,
  };
}
