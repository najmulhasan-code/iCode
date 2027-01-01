// Failures of a server with an OpenAI API, as failures of the kinds iCode tells apart.
import OpenAI from 'openai';
import { ModelError, type ModelErrorKind } from './model.js';
import { kindForStatus, redact } from './modelErrors.js';

/**
 * A request the server refused as it was asked: 400, or 422, which servers
 * that check every field use for one they do not know.
 */
export function isRefusal(error: unknown): boolean {
  const status: unknown = error instanceof OpenAI.APIError ? error.status : undefined;
  return status === 400 || status === 422;
}

/** Said in place of the server's words, which can quote the reasoning it was sent. */
export const REFUSED_WITH_REASONING = 'the server refused a request that carried reasoning back';

/** A refusal, as a failure that also tells a chat refused for the reasoning it lacks. */
export function refusalOf(
  error: unknown,
  apiKey: string,
  messages: readonly OpenAI.Chat.Completions.ChatCompletionMessageParam[],
): ModelError {
  const failure = toModelError(error, apiKey);
  // The field is the server's own name for what it wants back.
  return failure.kind !== 'context_overflow' &&
    failure.message.includes('reasoning_content') &&
    messages.some((sent) => sent.role === 'assistant' && !('reasoning_content' in sent))
    ? new ModelError('missing_reasoning', failure.message, failure.status)
    : failure;
}

/** Error codes that say more than the HTTP status they arrive with. */
export const KIND_BY_ERROR_CODE: ReadonlyMap<string, ModelErrorKind> = new Map([
  // Sent with status 429, and waiting does not help: the account has no credit.
  ['insufficient_quota', 'permission'],
  ['invalid_api_key', 'authentication'],
  ['context_length_exceeded', 'context_overflow'],
  // How a server on the person's own computer may name the same.
  ['exceed_context_size_error', 'context_overflow'],
  ['model_not_found', 'not_found'],
  ['rate_limit_exceeded', 'rate_limit'],
  ['server_error', 'overloaded'],
]);

export function toModelError(error: unknown, apiKey: string): ModelError {
  if (error instanceof ModelError) {
    return error;
  }
  const message = redact(error instanceof Error ? error.message : String(error), apiKey);
  // The connection classes extend APIError, so they are checked before it.
  if (error instanceof OpenAI.APIConnectionError) {
    return new ModelError('connection', message);
  }
  if (error instanceof OpenAI.APIError) {
    const rawStatus: unknown = error.status;
    const status = typeof rawStatus === 'number' ? rawStatus : undefined;
    // Some servers name a request that is too long by no code, only in words.
    const tooLong =
      status === 400 && /maximum context length|maximum model length of/.test(message);
    const named =
      KIND_BY_ERROR_CODE.get(error.code ?? '') ??
      KIND_BY_ERROR_CODE.get(error.type ?? '') ??
      (tooLong ? 'context_overflow' : undefined);
    const kind = named ?? (status === undefined ? 'unexpected' : kindForStatus(status));
    // What the server wrote, without the status the SDK puts before it.
    const body = (error.error as { message?: unknown } | null | undefined)?.message;
    const said = typeof body === 'string' ? redact(body, apiKey) : undefined;
    return new ModelError(kind, message, status, said);
  }
  return new ModelError('unexpected', message);
}
