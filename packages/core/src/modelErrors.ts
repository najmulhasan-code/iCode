import type { ModelErrorKind } from './model.js';

/** The kind of failure an HTTP status from a model provider stands for. */
export function kindForStatus(status: number): ModelErrorKind {
  if (status === 401) {
    return 'authentication';
  }
  if (status === 402 || status === 403) {
    return 'permission';
  }
  if (status === 404) {
    return 'not_found';
  }
  if (status === 408) {
    return 'connection';
  }
  if (status === 429) {
    return 'rate_limit';
  }
  // A conflict is transient on these APIs, like a server-side failure.
  if (status === 409 || status >= 500) {
    return 'overloaded';
  }
  if (status >= 400) {
    return 'invalid_request';
  }
  return 'unexpected';
}

/**
 * Removes credentials from text that came from outside. A provider may echo
 * part of a request in an error message, and that text is written to the log.
 */
export function redact(text: string, apiKey: string): string {
  const withoutKey = apiKey === '' ? text : text.split(apiKey).join('[redacted]');
  return (
    withoutKey
      // The beginnings of the keys of other providers the extension knows,
      // first, since one of them holds sk-.
      .replace(/(?:gsk_|xai-|fw_|csk-|AIza)[A-Za-z0-9_-]{16,}/g, '[redacted]')
      .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
  );
}

/** The kinds of failure where only the provider's own words say what to change. */
const KINDS_WITH_REASON: ReadonlySet<string> = new Set([
  'invalid_request',
  'not_found',
  'permission',
]);
/** The most of a provider's wording that is passed on. */
const MAX_REASON = 300;

/**
 * What a provider said was wrong, as it may be shown to the person: one
 * line, nothing unseen, cut to a length, and only for a kind of failure
 * where it is needed. Credentials were taken out where the error was made.
 */
export function shownReason(kind: string, said: string | undefined): string | undefined {
  if (said === undefined || !KINDS_WITH_REASON.has(kind)) {
    return undefined;
  }
  const line = said
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/ +/g, ' ')
    .trim();
  if (line === '') {
    return undefined;
  }
  // Cut by whole characters, so that none is left in halves.
  const letters = Array.from(line);
  return letters.length > MAX_REASON ? `${letters.slice(0, MAX_REASON - 3).join('')}...` : line;
}
