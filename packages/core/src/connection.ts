import { type Message, type RequestId, encodeMessage } from '@icode/protocol';

/** The requests and the output of one client, for as long as its connection holds. */
export interface Connection {
  /** Aborted when the connection can no longer be used. */
  readonly signal: AbortSignal;
  /** Resolves when it is aborted. */
  readonly connectionClosed: Promise<'aborted'>;
  /** The requests that can be stopped while they run, each by its id. */
  readonly running: Map<RequestId, AbortController>;
  /**
   * Sends a message after all that were sent before it. Resolves when it is
   * written, or the connection is closed, and never rejects.
   */
  readonly send: (message: Message) => Promise<unknown>;
  /** Answers a request with its result. */
  readonly reply: (id: RequestId, result: unknown) => Promise<unknown>;
  /** Answers a request with an error. */
  readonly fail: (id: RequestId, code: number, message: string) => Promise<unknown>;
  /** Ends the connection and every request that runs, with the error that ended it when there is one. */
  readonly closeConnection: (error?: unknown) => void;
  /** Resolves when all that was sent so far is written. */
  readonly written: () => Promise<void>;
  /** The first error that ended the connection. */
  readonly failure: () => { readonly error: unknown } | undefined;
}

/** Resolves when the signal aborts. */
export function whenAborted(signal: AbortSignal): Promise<'aborted'> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve('aborted');
    } else {
      signal.addEventListener(
        'abort',
        () => {
          resolve('aborted');
        },
        { once: true },
      );
    }
  });
}

/** Opens the connection to a client that is written to with `write`. */
export function openConnection(write: (text: string) => void | Promise<void>): Connection {
  const running = new Map<RequestId, AbortController>();
  /** Aborted when the connection can no longer be used. */
  const connection = new AbortController();
  const connectionClosed = whenAborted(connection.signal);
  let failure: { readonly error: unknown } | undefined;

  const closeConnection = (error?: unknown): void => {
    if (error !== undefined) {
      failure ??= { error };
    }
    connection.abort();
    for (const controller of running.values()) {
      controller.abort();
    }
  };

  /** Writes are queued so that messages never interleave and each waits for the one before. */
  let lastWrite: Promise<void> = Promise.resolve();
  const send = (message: Message): Promise<unknown> => {
    if (connection.signal.aborted) {
      return Promise.resolve();
    }
    const written = lastWrite.then(async () => {
      if (!connection.signal.aborted) {
        await write(encodeMessage(message));
      }
    });
    lastWrite = written.catch((error: unknown) => {
      closeConnection(error);
    });
    // A caller never waits on a connection that has been closed.
    return Promise.race([lastWrite, connectionClosed]);
  };
  const reply = (id: RequestId, result: unknown): Promise<unknown> =>
    send({ jsonrpc: '2.0', id, result });
  const fail = (id: RequestId, code: number, message: string): Promise<unknown> =>
    send({ jsonrpc: '2.0', id, error: { code, message } });

  return {
    signal: connection.signal,
    connectionClosed,
    running,
    send,
    reply,
    fail,
    closeConnection,
    written: () => lastWrite,
    failure: () => failure,
  };
}
