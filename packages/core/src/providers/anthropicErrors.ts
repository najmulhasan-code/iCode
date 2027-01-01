// Failures of the Anthropic API, as failures of the kinds iCode tells apart.
import Anthropic from '@anthropic-ai/sdk';
import { ModelError, type ModelErrorKind } from './model.js';
import { kindForStatus } from './modelErrors.js';

/**
 * The API's wording when the input alone is longer than the model accepts. It
 * answers with status 400 and no code of its own for this case.
 */
const TOO_LONG = /prompt is too long/i;

/** Error types the API names in a response body or in an error event of a stream. */
const KIND_BY_ERROR_TYPE: ReadonlyMap<string, ModelErrorKind> = new Map([
  ['authentication_error', 'authentication'],
  ['permission_error', 'permission'],
  ['billing_error', 'permission'],
  ['not_found_error', 'not_found'],
  ['invalid_request_error', 'invalid_request'],
  ['request_too_large', 'invalid_request'],
  ['rate_limit_error', 'rate_limit'],
  ['overloaded_error', 'overloaded'],
  ['api_error', 'overloaded'],
  ['timeout_error', 'connection'],
]);

/** A value from outside, if it is text of the expected plain shape, else `unknown`. */
export function plain(value: unknown, shape: RegExp): string {
  return typeof value === 'string' && shape.test(value) ? value : 'unknown';
}

/**
 * Turns a failure into a ModelError. The kind comes from the error type the
 * API named when there is one, because an error inside an open stream has no
 * HTTP status, and from the status otherwise.
 *
 * The message is written here from the status, the error type and the request
 * id, and never from the provider's own text. A request carries replies with
 * private provider blocks, and a provider or the SDK may echo part of a
 * request or a reply in an error. The message is written to the log. The
 * request id finds the full error in the provider's console.
 */
export function toModelError(error: unknown): ModelError {
  if (error instanceof ModelError) {
    return error;
  }
  // The connection classes extend APIError, so they are checked before it.
  if (error instanceof Anthropic.APIConnectionError) {
    return new ModelError('connection', 'the API could not be reached');
  }
  if (error instanceof Anthropic.APIError) {
    const rawStatus: unknown = error.status;
    const status = typeof rawStatus === 'number' ? rawStatus : undefined;
    const rawType: unknown = error.type;
    const named = typeof rawType === 'string' ? KIND_BY_ERROR_TYPE.get(rawType) : undefined;
    const tooLong =
      status === 400 && rawType === 'invalid_request_error' && TOO_LONG.test(error.message);
    const kind = tooLong
      ? 'context_overflow'
      : (named ?? (status === undefined ? 'unexpected' : kindForStatus(status)));
    const type = plain(rawType, /^[a-z_]{1,60}$/);
    const requestId = plain(error.requestID, /^[A-Za-z0-9_-]{1,80}$/);
    return new ModelError(
      kind,
      `the API answered with status ${status === undefined ? 'unknown' : String(status)}, error type ${type}, request id ${requestId}`,
      status,
    );
  }
  return new ModelError('unexpected', 'the reply could not be read');
}
