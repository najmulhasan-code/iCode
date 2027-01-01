import {
  CHAT_DRAWINGS_METHOD,
  type ChatDrawingsParams,
  type Drawing,
  type DrawingProblem,
  ErrorCode,
  type RequestMessage,
  isChatDrawnParams,
} from '@icode/protocol';
import { randomUUID } from 'node:crypto';
import type { Connection } from '../connection.js';

/**
 * How long a turn waits to learn whether its drawings came out. A client that
 * draws while the reply is written knows it at once: this is for one that has
 * the libraries to load first, or no longer answers.
 */
export const DRAWINGS_WAIT_MS = 30_000;

/** Asks a client whether it could draw what a reply holds, and takes its answers. */
export function drawingChecks(
  { send, reply, fail }: Connection,
  waitMs: number | undefined,
  log: (text: string) => void,
) {
  /** The questions about drawings that wait for the client, each by its name. */
  const checks = new Map<string, (problems: readonly DrawingProblem[]) => void>();

  /**
   * Asks the client which of these drawings it could not draw. One that
   * does not answer in time says nothing, and the turn ends as it is.
   */
  const checkDrawings = (
    request: RequestMessage,
    drawings: readonly Drawing[],
    signal: AbortSignal,
  ): Promise<readonly DrawingProblem[]> =>
    new Promise((resolve) => {
      const check = randomUUID();
      const done = (problems: readonly DrawingProblem[]): void => {
        checks.delete(check);
        clearTimeout(timer);
        signal.removeEventListener('abort', none);
        resolve(problems);
      };
      const none = (): void => {
        done([]);
      };
      const timer = setTimeout(() => {
        log('the client did not say in time whether the drawings of a reply came out');
        none();
      }, waitMs ?? DRAWINGS_WAIT_MS);
      signal.addEventListener('abort', none, { once: true });
      checks.set(check, done);
      const params: ChatDrawingsParams = { requestId: request.id, check, drawings };
      void send({ jsonrpc: '2.0', method: CHAT_DRAWINGS_METHOD, params });
    });

  /** Takes what the client says of the drawings of a reply. An answer that comes late changes nothing. */
  const takeDrawn = (request: RequestMessage): void => {
    if (!isChatDrawnParams(request.params)) {
      void fail(request.id, ErrorCode.InvalidParams, 'chat/drawn needs a check and its problems');
      return;
    }
    checks.get(request.params.check)?.(request.params.problems);
    void reply(request.id, {});
  };

  return { checkDrawings, takeDrawn };
}
