/**
 * Version of the message protocol spoken between the core and its clients.
 *
 * A client and a core exchange this number before any other message and
 * refuse to continue when they disagree.
 */
export const PROTOCOL_VERSION = 3;

/** Name of the first request a client sends. */
export const INITIALIZE_METHOD = 'initialize';

export interface PeerInfo {
  readonly name: string;
  readonly version: string;
}

/**
 * Where the core keeps saved chats. This is privileged configuration: only
 * the program that starts the core gives it, once, from the storage folder
 * its host gives it. It never comes from a page, a workspace setting or a
 * conversation.
 */
export interface StorageConfig {
  /** The storage folder, as a whole path of the machine the core runs on. */
  readonly root: string;
  /** The hash of the identity of the workspace: 64 hexadecimal digits. */
  readonly workspace: string;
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

export interface InitializeParams {
  readonly protocolVersion: number;
  readonly client: PeerInfo;
  /** Left out, nothing is saved. */
  readonly storage?: StorageConfig;
}

export interface InitializeResult {
  readonly protocolVersion: number;
  readonly core: PeerInfo;
  readonly savedChats: SavedChats;
}

function isPeerInfo(value: unknown): value is PeerInfo {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const peer = value as Record<string, unknown>;
  return typeof peer.name === 'string' && typeof peer.version === 'string';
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
    (params.storage === undefined || isStorageConfig(params.storage))
  );
}

function isStorageConfig(value: unknown): value is StorageConfig {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const storage = value as Record<string, unknown>;
  return typeof storage.root === 'string' && typeof storage.workspace === 'string';
}

/** True when this build can talk to a peer that speaks the given version. */
export function isSupportedVersion(version: number): boolean {
  return version === PROTOCOL_VERSION;
}
