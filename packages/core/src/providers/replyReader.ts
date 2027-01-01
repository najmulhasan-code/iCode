import { type Model, ModelError, type ModelEvent, type ModelRequest } from './model.js';

/** The longest time a timer takes. A longer one would fire at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

const SILENT = 'The model sent nothing for longer than a request may be silent.';

/**
 * Waits for work or for the signal, whichever comes first. Nothing stays
 * behind on the signal afterwards, however often this is done in a turn.
 */
export async function orStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T | 'aborted'> {
  if (signal.aborted) {
    work.catch(() => undefined);
    return 'aborted';
  }
  let stop: () => void = () => undefined;
  const stopped = new Promise<'aborted'>((resolve) => {
    stop = (): void => {
      resolve('aborted');
    };
  });
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/**
 * Asks the model for one reply and tells each event of it, in order. Gives
 * the event that ended the reply, or nothing when the signal aborted first.
 * The request ends with the signal, and with its own silence: a model that
 * sends nothing for `silenceMs` is given up.
 *
 * @throws What the model throws, unless the signal aborted.
 */
export async function readReply(
  model: Model,
  asked: Omit<ModelRequest, 'signal'>,
  signal: AbortSignal,
  silenceMs: number,
  heard: (event: ModelEvent) => void | Promise<void>,
): Promise<Extract<ModelEvent, { type: 'end' }> | undefined> {
  // Read through a function: the signal can change at any time, and a plain
  // check would tell the compiler that it never does.
  const isStopped = (): boolean => signal.aborted;
  let events: AsyncIterator<ModelEvent> | undefined;
  const request = new AbortController();
  const forward = (): void => {
    request.abort();
  };
  signal.addEventListener('abort', forward, { once: true });
  try {
    events = model.stream({ ...asked, signal: request.signal })[Symbol.asyncIterator]();
    // Once the turn is stopped the provider is not asked for anything more.
    while (!isStopped()) {
      // A provider may never answer, so its progress is raced against
      // the stop, and against the time it may send nothing.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const silence = new Promise<'silent'>((resolve) => {
        timer = setTimeout(
          () => {
            resolve('silent');
          },
          Math.min(silenceMs, MAX_TIMER_MS),
        );
      });
      let got: IteratorResult<ModelEvent> | 'silent' | 'aborted';
      try {
        got = await orStopped(Promise.race([events.next(), silence]), signal);
      } finally {
        clearTimeout(timer);
      }
      if (got === 'aborted') {
        break;
      }
      if (got === 'silent') {
        // The request is given up. What tools did before it stays, and
        // nothing is asked again by itself.
        request.abort();
        throw new ModelError('connection', SILENT);
      }
      if (got.done === true) {
        throw new Error('the model reply ended without an end event');
      }
      await heard(got.value);
      if (got.value.type === 'end') {
        return got.value;
      }
    }
  } catch (error) {
    if (!isStopped()) {
      throw error;
    }
  } finally {
    signal.removeEventListener('abort', forward);
    // Not awaited: a provider that ignores the stop must not hold the turn open.
    void Promise.resolve(events?.return?.()).catch(() => undefined);
  }
  return undefined;
}
