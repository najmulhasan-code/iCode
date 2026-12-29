import { type ChildProcess, spawn } from 'node:child_process';
import {
  ClientConnection,
  INITIALIZE_METHOD,
  type InitializeParams,
  type InitializeResult,
  type NotificationMessage,
  PROTOCOL_VERSION,
  type StorageConfig,
  type WorkspaceConfig,
} from '@icode/protocol';

/**
 * How long a core that is closed is given to end what it runs, before it is
 * ended by force: a little less than VS Code waits for an extension to end.
 */
const CLOSE_MS = 4000;

/** A running core and the connection to it. */
export interface CoreSession {
  readonly connection: ClientConnection;
  /** Changes every time the core is started again, so callers know to send their settings again. */
  readonly generation: number;
}

export interface CoreProcessOptions {
  /** Path of the core's entry file. */
  readonly corePath: string;
  readonly clientVersion: string;
  /** Receives what the core writes to standard error, and notes about its lifetime. */
  readonly log: (text: string) => void;
  readonly onNotification: (notification: NotificationMessage) => void;
  /**
   * What the person has open, read each time the core is started. With
   * nothing open, the model is offered no tools.
   */
  readonly workspace?: () => WorkspaceConfig | undefined;
  /**
   * Where the core may keep what it saves for what is open, asked each time
   * the core is started. With nothing, or when it cannot be said, the core
   * keeps nothing on disk: the changes of a turn are then kept in memory,
   * and what a command changed cannot be put back.
   */
  readonly storage?: () => Promise<StorageConfig | undefined>;
  /** Receives what the core says of itself, each time it has started. */
  readonly onReady?: (result: InitializeResult) => void;
}

/**
 * Owns the core process. The process is started the first time it is needed
 * and started again after it has exited.
 */
export class CoreProcess {
  readonly #options: CoreProcessOptions;
  #child: ChildProcess | undefined;
  #connection: ClientConnection | undefined;
  #session: Promise<CoreSession> | undefined;
  #generation = 0;
  #disposed = false;
  /** Whether the core was asked to end by itself, and is given the time for it. */
  #closing = false;

  constructor(options: CoreProcessOptions) {
    this.#options = options;
  }

  /** Returns the running core, starting it and completing the handshake when needed. */
  session(): Promise<CoreSession> {
    if (this.#disposed) {
      return Promise.reject(new Error('iCode is shutting down'));
    }
    this.#session ??= this.#start();
    return this.#session;
  }

  /**
   * Stops the running core, as when it crashes, and resolves once it has
   * exited. The next request starts a new one, which has lost every
   * conversation. Used by the end-to-end tests.
   */
  async stop(): Promise<void> {
    const child = this.#child;
    if (child?.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const exited = new Promise<void>((resolve) =>
      child.once('exit', () => {
        resolve();
      }),
    );
    child.kill();
    await exited;
  }

  /**
   * Stops the core for good, in order: its input is closed, so that it ends
   * what it still runs, such as commands that keep running, and it is
   * ended by force only if it has not exited within `waitMs`.
   */
  async close(waitMs: number = CLOSE_MS): Promise<void> {
    const child = this.#child;
    this.#disposed = true;
    if (child?.exitCode === null && child.signalCode === null) {
      this.#closing = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        new Promise<void>((resolve) => {
          child.once('exit', () => {
            resolve();
          });
          child.stdin?.end();
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
      clearTimeout(timer);
      this.#closing = false;
    }
    this.dispose();
  }

  /**
   * Stops the core for good. Requests that are waiting are rejected, and no
   * new core is started. A core that is being closed in order is left to
   * end by itself: VS Code disposes right after it asked to close, without
   * waiting.
   */
  dispose(): void {
    this.#disposed = true;
    this.#connection?.close(new Error('iCode is shutting down'));
    this.#connection = undefined;
    if (!this.#closing) {
      this.#child?.kill();
      this.#child = undefined;
    }
    this.#session = undefined;
  }

  async #start(): Promise<CoreSession> {
    const { corePath, clientVersion, log, onNotification } = this.#options;
    // The extension host is Electron. This variable makes its binary behave as plain Node.
    const child = spawn(process.execPath, [corePath], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.#child = child;
    this.#generation += 1;
    const generation = this.#generation;

    const connection = new ClientConnection({
      write: (text) => {
        child.stdin.write(text);
      },
      onNotification,
      onProtocolError: (error) => {
        log(`the core sent text that is not a protocol message: ${error.message}`);
      },
      onCallbackError: () => {
        log('handling a message from the core failed');
      },
    });
    this.#connection = connection;
    const ended = (reason: string): void => {
      connection.close(new Error(reason));
      if (this.#child === child) {
        this.#child = undefined;
        this.#connection = undefined;
        this.#session = undefined;
      }
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      connection.receive(chunk);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      log(chunk.trimEnd());
    });
    // A failed write surfaces through the exit that follows it.
    child.stdin.on('error', () => undefined);
    child.on('error', (error) => {
      log(`the core could not be started: ${error.message}`);
      ended('the iCode core could not be started');
    });
    child.on('exit', (code) => {
      log(`the core exited with code ${String(code)}`);
      ended('the iCode core stopped');
    });

    const workspace = this.#options.workspace?.();
    let storage: StorageConfig | undefined;
    try {
      storage = await this.#options.storage?.();
    } catch {
      // Nothing of the failure is written down: it could hold a path.
      log('the core is given no storage: the folder for it could not be made');
    }
    const params: InitializeParams = {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: 'icode-vscode', version: clientVersion },
      // This client answers the core about every change to a file.
      approvals: true,
      // And about every command, before it runs.
      commands: true,
      // Messages are sent while a reply is written, and those kept for later are started.
      adds: true,
      ...(workspace === undefined ? {} : { workspace }),
      ...(storage === undefined ? {} : { storage }),
    };
    try {
      const result = await connection.request(INITIALIZE_METHOD, params);
      this.#options.onReady?.(result as InitializeResult);
    } catch (error) {
      child.kill();
      ended('the iCode core did not complete the handshake');
      throw error;
    }
    return { connection, generation };
  }
}
