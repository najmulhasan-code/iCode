import type { ChatOutcome, PageState, SubmitResult } from './openPages';

/** How long a submission waits for the page to report what it displayed. */
const DISPLAY_TIMEOUT_MS = 10_000;

/**
 * What pages displayed for the requests that ended. A page reports it for
 * each, and a submission of a test waits for that report.
 */
export class DisplayReports {
  readonly #displayTimeout: number;
  #nextToken = 1;

  constructor(displayTimeout: number = DISPLAY_TIMEOUT_MS) {
    this.#displayTimeout = displayTimeout;
  }

  /** Submits a message to a page, and resolves when the page reports what it showed for it. */
  submit(page: PageState, text: string): Promise<SubmitResult> {
    const { port } = page;
    const token = this.#nextToken;
    this.#nextToken += 1;
    return new Promise((resolve) => {
      page.waiting.set(token, resolve);
      port.post({ type: 'submit', text, token });
    });
  }

  /**
   * Keeps the outcome of a request until the page reports whether it displayed
   * it. A submission waits for that report only for a while: after that it is
   * settled with the outcome and no display text.
   */
  recordOutcome(page: PageState, id: number, outcome: ChatOutcome): void {
    page.outcomes.set(id, outcome);
    if (page.tokenByRequest.has(id)) {
      page.displayTimers.set(
        id,
        setTimeout(() => {
          this.#finishDisplay(page, id, undefined);
        }, this.#displayTimeout),
      );
    }
  }

  /** The page reports what it displayed for a request, or that it displayed nothing. */
  handleShown(page: PageState, message: Record<string, unknown>): void {
    const { id, text } = message;
    if (typeof id !== 'number') {
      return;
    }
    this.#finishDisplay(
      page,
      id,
      message.type === 'shown' && typeof text === 'string' ? text : undefined,
    );
  }

  /** Settles a submission with its outcome, and what the page displayed when it said. */
  #finishDisplay(page: PageState, id: number, shown: string | undefined): void {
    const outcome = page.outcomes.get(id);
    const token = page.tokenByRequest.get(id);
    page.outcomes.delete(id);
    page.tokenByRequest.delete(id);
    const timer = page.displayTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      page.displayTimers.delete(id);
    }
    if (outcome !== undefined && token !== undefined) {
      this.settle(page, token, shown === undefined ? outcome : { ...outcome, shown });
    }
  }

  /** Gives a submission its result. */
  settle(page: PageState, token: number, result: SubmitResult): void {
    const resolve = page.waiting.get(token);
    page.waiting.delete(token);
    resolve?.(result);
  }

  /** The page is gone: nothing more is waited for, and its submissions end. */
  close(page: PageState): void {
    for (const timer of page.displayTimers.values()) {
      clearTimeout(timer);
    }
    for (const resolve of page.waiting.values()) {
      resolve({ error: 'The chat panel was closed.' });
    }
  }
}
