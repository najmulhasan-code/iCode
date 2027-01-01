import { type Message, type RequestId, encodeMessage } from '@icode/protocol';

export interface Connection {
  /** Aborted when the connection can no longer be used. */
  readonly signal: AbortSignal;
  /** Resolves when it is aborted. */
  readonly connectionClosed: Promise<'aborted'>;
  readonly running: Map<RequestId, AbortController>;
  /**
   * Sends a message after all that were sent before it. Resolves when it is
   * written, or the connection is closed, and never rejects.
   */
  readonly send: (message: Message) => Promise<unknown>;
  readonly reply: (id: RequestId, result: unknown) => Promise<unknown>;
  readonly fail: (id: RequestId, code: number, message: string) => Promise<unknown>;
  /** Ends the connection and every request that runs, with the error that ended it when there is one. */
  readonly closeConnection: (error?: unknown) => void;
  /** Resolves when all that was sent so far is written. */
  readonly written: () => Promise<void>;
  /** The first error that ended the connection. */
  readonly failure: () => { readonly error: unknown } | undefined;
}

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

export function openConnection(write: (text: string) => void | Promise<void>): Connection {
  const running = new Map<RequestId, AbortController>();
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
