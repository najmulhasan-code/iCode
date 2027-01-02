import type { DrawingKind } from '@icode/protocol';
import type { FileName, KeptReply, TurnChanges } from '../changes/turnChanges.js';
import type { TurnSides } from '../changes/turnReview.js';
import type { Conversation } from '../context/conversation.js';
import type { NestedRules, ProjectRules } from '../context/projectRules.js';
import type { Tool } from '../loop/agentLoop.js';
import type { ImageTaker } from './fileTools.js';

export interface ToolSet {
  /** Their names, in the order they are offered. */
  readonly names: readonly string[];
  /**
   * Standing instructions for a model that is offered these tools: where
   * it works, and how the tools are meant. The same for every conversation.
   */
  readonly system?: string;
  /** Reads the project rules of the workspace as they are now. */
  rules?(): Promise<ProjectRules>;
  /** The rules of the folders below the roots, for one turn of a conversation. */
  nested?(rules: ProjectRules, conversation: Conversation): NestedRules;
  /**
   * The tools for one conversation. Each conversation has its own, since a
   * tool can keep what that conversation was shown.
   *
   * @param images Where a tool puts the images it gives. Without it, it gives none.
   */
  forConversation(images?: ImageTaker): ConversationTools;
  /** Ends what the tools still run in any conversation, when the engine ends. */
  close?(): Promise<void>;
}

/** What of the tools a connection can use. */
export interface ToolOffer {
  /**
   * Whether tools that change files are offered: the client shows a change
   * to the person and answers for them. Without that no change is ever made.
   */
  readonly changes: boolean;
  /**
   * Whether the tool that runs a command is offered: the client shows a
   * command to the person as well. Counts only together with `changes`.
   */
  readonly commands?: boolean;
  /**
   * A folder of iCode's own for snapshots of the workspace, as a whole
   * path, when the client gave a storage that can be used.
   */
  readonly snapshots?: string;
  /** The kinds of drawings the client draws in a reply. */
  readonly drawings?: readonly DrawingKind[];
  /**
   * The folder where iCode keeps its own files, as the client gave it: no
   * tool reaches it. Also when the saved chats in it could not be opened.
   */
  readonly storage?: string;
}

/** The tools of one conversation, and what they keep of its turns. */
export interface ConversationTools {
  readonly tools: readonly Tool[];
  /**
   * Ends what the tools of the conversation still run, when it ends: commands
   * that keep running. Gives whether any did.
   */
  end?(): Promise<boolean>;
  /** The names of the commands that keep running now. */
  running?(): ReadonlySet<string>;
  /**
   * What the tools keep of the changes a turn makes to files, when they
   * change files: told when a turn begins and ends.
   */
  readonly changes?: Pick<TurnChanges, 'begin' | 'end'> & {
    /** The files a turn changed, once it has ended. */
    files(turn: string): KeptReply['files'] | Promise<KeptReply['files']>;
    /** What those files, or one of them, held before the turn and when it had ended. */
    sides?(turn: string, only?: FileName): Promise<TurnSides | undefined>;
  };
}
