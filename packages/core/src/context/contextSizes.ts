import type { ContextSize, StopReason, TokenUsage } from '@icode/protocol';
import {
  type Model,
  ModelError,
  type ModelLimits,
  checkedLimits,
  isCount,
} from '../providers/model.js';

/** Failures of a provider that can be gone a little later. */
const PASSING_FAILURES: ReadonlySet<string> = new Set(['rate_limit', 'overloaded', 'connection']);

/** How long a question about a model's limits waits after such a failure. */
const LIMITS_RETRY_MS = 60_000;

/**
 * How much each model of a connection can read at once, as its provider states
 * it, and how much of that a conversation takes.
 */
export function contextSizes(now: () => number, log: (text: string) => void) {
  /** The limits each model's provider stated, once it has answered. */
  const limits = new WeakMap<Model, ModelLimits>();
  /** When a model may be asked again: never (`Infinity`), or from a time on. */
  const askAgain = new WeakMap<Model, number>();

  /**
   * Asks a model's provider for its limits, without making anything wait for
   * the answer. An answer is final. So is a failure that asking again cannot
   * change, such as an address without this question or a refused key: a
   * changed setting gives a new model, which is asked afresh. After any other
   * failure the question waits before it is asked again.
   */
  const askLimits = (model: Model): void => {
    if (model.limits === undefined || now() < (askAgain.get(model) ?? 0)) {
      return;
    }
    askAgain.set(model, Infinity);
    model.limits().then(
      (stated) => {
        limits.set(model, checkedLimits(stated));
      },
      (error: unknown) => {
        const passing = error instanceof ModelError && PASSING_FAILURES.has(error.kind);
        if (passing) {
          askAgain.set(model, now() + LIMITS_RETRY_MS);
        }
        log(
          `the limits of the model are unknown${passing ? '' : ' and will not be asked again'}: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  };

  /**
   * Where the conversation stands after a reply that was kept whole and that
   * the provider counted. After a reply another model wrote, the counts and
   * the limit of the model asked for no longer describe the same thing, so
   * nothing is told.
   */
  const contextAfter = (
    stopReason: StopReason,
    counts: TokenUsage | undefined,
    model: Model,
    rerouted: boolean,
  ): ContextSize | undefined => {
    if (counts === undefined || rerouted || (stopReason !== 'end' && stopReason !== 'max_tokens')) {
      return undefined;
    }
    const usedTokens = counts.inputTokens + counts.outputTokens;
    if (!isCount(usedTokens)) {
      return undefined;
    }
    const limitTokens = limits.get(model)?.contextTokens;
    return { usedTokens, ...(limitTokens === undefined ? {} : { limitTokens }) };
  };

  return { limits, askLimits, contextAfter };
}
