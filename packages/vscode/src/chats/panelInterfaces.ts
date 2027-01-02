import type {
  ChatTurnLinesResult,
  ChatTurnReviewResult,
  ChatsCursor,
  ChatsListResult,
  ChatsOpenResult,
} from '@icode/protocol';
import type { AllowedCommand } from '../approval/commandDecisions';
import type { SaveEnd } from '../drawing/pictureFile';
import type { KeyPlace } from '../keys/keyRules';
import type { KeyProvider, OldKeyPlace } from '../keys/shownKeys';
import type { ChangeMode } from '../panelProtocol';
import type { Level, PickedModel } from '../providers/pickList';
import type { PanelPort } from '../views/openPages';
import type { ChatLine, ConversationRef, TurnRef } from './chatSession';

// What the chat panel is given by the extension: the engine behind the
// chats, what it may do in the editor, and the settings about changes.

/** The part of a chat session the panel uses. */
export interface ChatBackend {
  /**
   * A chat of its own, which writes its replies beside those of the other
   * chats: in a conversation of the engine, or one its first message begins.
   */
  chat(conversation?: ConversationRef): ChatLine;
  /**
   * A page of the saved chats of the workspace, the latest first, or what
   * comes after the page before. Nothing when the engine saves none.
   */
  listSaved?(after?: ChatsCursor): Promise<ChatsListResult | undefined>;
  /** The levels of the model in use, or nothing when they are not known. Never rejects. */
  effortLevels?(): Promise<readonly Level[] | undefined>;
  deleteSaved?(chatId: string): Promise<void>;
  /** Opens a saved chat as a conversation of the engine, without making it the current one. */
  openSaved?(
    chatId: string,
  ): Promise<{ readonly conversation: ConversationRef; readonly opened: ChatsOpenResult }>;
  /** The bytes of an image of a conversation as base64, or nothing when they are not there. */
  image?(conversation: ConversationRef, image: string): Promise<string | undefined>;
  /** Lets the engine go of a conversation; its saved chat stays. */
  close?(conversation: ConversationRef): Promise<void>;
  /** Which files a turn changed, by how many lines, and what is there now. */
  review?(turn: TurnRef): Promise<ChatTurnReviewResult>;
  /** What one file of a turn held before it. */
  turnFile?(turn: TurnRef, root: string, path: string): Promise<Uint8Array>;
  /** Which lines a turn changed in one of its files. */
  turnLines?(turn: TurnRef, root: string, path: string): Promise<ChatTurnLinesResult>;
}

/** How many chats of the window are writing a reply, and how many of them wait for the person. */
export interface WorkingCount {
  readonly working: number;
  readonly waiting: number;
}

/** What the controller may do in the editor on the page's behalf. */
export interface PanelActions {
  /** Puts text on the clipboard. Rejects when it could not. */
  copy(text: string): Promise<void>;
  /** Saves a file made of a picture where the person says. It looks at what the page sent. */
  savePicture?(message: Record<string, unknown>): Promise<SaveEnd>;
  /** Opens a picture large. It looks at what the page sent. */
  openPicture?(message: Record<string, unknown>): void;
  /** Opens a web or mail address that has passed the link check. */
  openLink(url: string): void;
  /** Opens a file of the workspace in the editor: a folder as the engine was given it, and the path from it. */
  openFile?(root: string, path: string): void;
  /** Opens a file by its name in a chat, at a line when one is given: a path from the first folder of the workspace, or a whole one. */
  openNamed?(path: string, line?: number): void;
  /** Tells the person something they should know, beside the chat. */
  say?(message: string): void;
  /** Shows files side by side in the editor: each before a reply, and now. */
  showChanges?(shown: ShownChanges): Promise<void>;
  /** Lets go of the earlier files shown of a reply: none is read from then on. */
  endReviews?(owner: string): void;
  /** Brings forward the place of a page, or the side view when no page is named. */
  reveal?(port: PanelPort | undefined): void;
  /** Tells how many chats write a reply now, whenever that changes, so it can be shown outside the page. */
  working?(count: WorkingCount): void;
  /**
   * What the list of saved keys above the message box asks for. A page
   * names a saved key only by its id. A new key comes from the form of the
   * page as it was typed, and is passed on without being kept here.
   */
  keys?: {
    /**
     * The person saved a key they typed, with the place they chose for one
     * that is not recognised and the address of a server. All of it is
     * checked again by what saves it.
     */
    save(key: string, place?: KeyPlace, address?: string, name?: string): void;
    /** The person gave a saved key another name. It is checked by what keeps it. */
    rename(id: string, name: string): void;
    remove(id: string): void;
    /** The person said where a key of an earlier version belongs. */
    keepOld(provider: KeyProvider, place: OldKeyPlace, address?: string): void;
    /** The person asked to remove a key of an earlier version. */
    removeOld(provider: KeyProvider): void;
    /** The person asked to use a key found in the environment, by its variable. */
    useFound?(variable: string, place: string): void;
    /** The person asked to use a model server found on this computer, by its port. */
    useLocal?(port: number): void;
    /** The person opened the list of keys. */
    opened?(): void;
    /** The person took the models of a saved key into the list of models, or left them out. */
    show?(id: string, shown: boolean): void;
  };
  /** What the list of models above the message box asks for. */
  models?: {
    /** The person opened the list in the page, which already says that it is asked for. */
    open(): void;
    /** The person picked a model of the list, or typed a name. */
    pick(name: string, choice: PickedModel): void;
    close(): void;
  };
}

/** What is shown side by side in the editor of the files a reply changed. */
export interface ShownChanges {
  readonly title: string;
  /** The reply, as `reviewOwner` names it. */
  readonly owner: string;
  readonly files: readonly {
    readonly root: string;
    readonly path: string;
    readonly name: string;
    /** What it held before the reply, when it was there. */
    readonly before:
      { readonly size: number; readonly read: () => Promise<Uint8Array> } | undefined;
    /** Whether it is there now. */
    readonly now: boolean;
  }[];
  /** Told when a file could not be shown after all, with a line for the person. */
  readonly failed: (line: string) => void;
}

/** What the controller needs to decide about changes to the person's files. */
export interface ChangeSettings {
  /** The mode the person has chosen, read once when the controller is made. */
  readonly mode: () => ChangeMode;
  /** Keeps a mode the person chose in the panel. */
  readonly keepMode: (mode: ChangeMode) => void;
  /** Whether a file is open in the editor with changes that are not saved. */
  readonly unsaved: (root: string, path: string) => boolean;
  /**
   * The commands the person allowed to run without a question, for each
   * folder, and the way to add to them. Without it every command that does
   * more than look is asked about.
   */
  readonly commands?: {
    readonly allowed: (root: string) => readonly AllowedCommand[];
    readonly allow: (root: string, parts: readonly AllowedCommand[]) => void;
  };
}
