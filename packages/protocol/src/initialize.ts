import { type DrawingKind, isDrawingKind } from './drawings.js';

/**
 * Version of the message protocol spoken between the core and its clients.
 *
 * A client and a core exchange this number before any other message and
 * refuse to continue when they disagree.
 */
export const PROTOCOL_VERSION = 23;

/** Name of the first request a client sends. */
export const INITIALIZE_METHOD = 'initialize';

export interface PeerInfo {
  readonly name: string;
  readonly version: string;
}

/**
 * Where the core keeps its own files: the saved chats, and what it needs to
 * take changes back. This is privileged configuration: only the program that
 * starts the core gives it, once. It never comes from a page, a workspace
 * setting or a conversation.
 */
export interface StorageConfig {
  /** The folder, as a whole path of the machine the core runs on. */
  readonly root: string;
  /** The open folders the chats belong to, as the disk spells them. None when no folder is open. */
  readonly folders: readonly string[];
}

/**
 * Whether the core saves chats on this connection. `not-configured`: no
 * storage was given, or this core cannot save. `refused`: the storage that
 * was given cannot be used, with a reason that names no path, and the code
 * of the failure when the disk failed.
 */
export type SavedChats =
  | { readonly state: 'on' }
  | { readonly state: 'off'; readonly why: 'not-configured' }
  | {
      readonly state: 'off';
      readonly why: 'refused';
      readonly reason: string;
      readonly code?: string;
    };

/** The most folders a workspace is given with. */
const MAX_WORKSPACE_FOLDERS = 64;

/**
 * What the person has open, which the tools of the core work in. This is
 * privileged configuration, like the storage: only the program that starts
 * the core gives it, once. It never comes from a page, a workspace setting
 * or a conversation.
 */
export interface WorkspaceConfig {
  /** The folders, as whole paths of the machine the core runs on. The first is where a relative path starts. */
  readonly folders: readonly string[];
  /**
   * The search program (ripgrep) the client ships, as a whole path. Left
   * out, the tools that search are not offered.
   */
  readonly searchProgram?: string;
}

export interface InitializeParams {
  readonly protocolVersion: number;
  readonly client: PeerInfo;
  /** Left out, nothing is saved. */
  readonly storage?: StorageConfig;
  /** Left out, the model is offered no tools. */
  readonly workspace?: WorkspaceConfig;
  /**
   * Whether this client shows a change to the person and answers for them
   * (`chat/approval` and `chat/approve`). Without it nothing that needs the
   * approval of the person is ever done.
   */
  readonly approvals?: boolean;
  /**
   * Whether this client also shows a command to the person before it runs,
   * and answers for them. Counts only together with `approvals`. Without
   * it the model is offered no tool that runs a command.
   */
  readonly commands?: boolean;
  /**
   * Whether this client sends messages while a reply is written (`chat/add`)
   * and starts what the model keeps as next. Without it the model is
   * offered no tool that keeps a message for later.
   */
  readonly adds?: boolean;
  /**
   * The kinds of drawings this client draws in a reply. It then says of each
   * whether it could (`chat/drawings` and `chat/drawn`). Without it the model
   * is told that the chat draws none.
   */
  readonly drawings?: readonly DrawingKind[];
}

export interface InitializeResult {
  readonly protocolVersion: number;
  readonly core: PeerInfo;
  readonly savedChats: SavedChats;
  /** The names of the tools a model is offered on this connection, in their order. */
  readonly tools: readonly string[];
}

function isPeerInfo(value: unknown): value is PeerInfo {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const peer = value as Record<string, unknown>;
  return typeof peer.name === 'string' && typeof peer.version === 'string';
}

/** The folders of a workspace, each named. */
function areFolders(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_WORKSPACE_FOLDERS &&
    value.every((folder) => typeof folder === 'string' && folder !== '')
  );
}

/** Checks the shape of the params of an initialize request. */
export function isInitializeParams(value: unknown): value is InitializeParams {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const params = value as Record<string, unknown>;
  return (
    typeof params.protocolVersion === 'number' &&
    isPeerInfo(params.client) &&
    (params.storage === undefined || isStorageConfig(params.storage)) &&
    (params.workspace === undefined || isWorkspaceConfig(params.workspace)) &&
    (params.approvals === undefined || typeof params.approvals === 'boolean') &&
    (params.commands === undefined || typeof params.commands === 'boolean') &&
    (params.adds === undefined || typeof params.adds === 'boolean') &&
    (params.drawings === undefined ||
      (Array.isArray(params.drawings) && params.drawings.every(isDrawingKind)))
  );
}

function isWorkspaceConfig(value: unknown): value is WorkspaceConfig {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const workspace = value as Record<string, unknown>;
  return (
    areFolders(workspace.folders) &&
    workspace.folders.length > 0 &&
    (workspace.searchProgram === undefined ||
      (typeof workspace.searchProgram === 'string' && workspace.searchProgram !== ''))
  );
}

function isStorageConfig(value: unknown): value is StorageConfig {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const storage = value as Record<string, unknown>;
  return typeof storage.root === 'string' && areFolders(storage.folders);
}

/** True when this build can talk to a peer that speaks the given version. */
export function isSupportedVersion(version: number): boolean {
  return version === PROTOCOL_VERSION;
}
