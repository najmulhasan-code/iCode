import { type ConversationImages, imagesIn } from './images.js';
import { type Model, ModelError, type ModelEvent, type ModelRequest } from '../providers/model.js';

// Not every model sees images, and no list of those that do stays true. So
// images are sent, and where the provider refuses the request it is asked again
// without them. The model reads in their place that there was an image.

const REFUSED =
  'cannot be shown to you: the provider refused it. Where it matters, say that you have not seen it.';
const MISSING = 'is no longer there to be shown to you. Where it matters, ask for it again.';

/** What a server says of images it cannot take, when it answers otherwise than to a wrong request. */
const SPEAKS_OF_IMAGES = /image|vision|multi-?modal|mmproj/i;
/** A server that has too much to do. It can speak of images then too. */
const BUSY: readonly (number | undefined)[] = [503, 529];

function mayBeTheImages(error: ModelError): boolean {
  return (
    error.kind === 'invalid_request' ||
    (['not_found', 'overloaded', 'unexpected'].includes(error.kind) &&
      !BUSY.includes(error.status) &&
      SPEAKS_OF_IMAGES.test(error.said ?? ''))
  );
}

/** Where a conversation remembers which images a model was refused. */
const memoryKey = (model: string): string => `images-refused ${model}`;

function refusedIn(memory: ReadonlyMap<string, string>, model: string): readonly string[] {
  return (memory.get(memoryKey(model)) ?? '').split(' ').filter((id) => id !== '');
}

/**
 * A model that is given the images of the messages it is sent.
 *
 * Images it was refused once in this conversation are not sent to it again, also
 * when the chat is opened again: each request then begins as the one before it
 * did, and the provider can read it from its cache. Another image is tried, and
 * so is another model.
 */
export function modelWithImages(
  model: Model,
  images: ConversationImages,
  {
    who,
    memory,
    onRefused,
  }: {
    /** Tells this model from another one. */
    readonly who: string;
    readonly memory: Map<string, string>;
    /** Told when a reply is written without images the provider refused just now. */
    readonly onRefused: () => void;
  },
): Model {
  async function* stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    const all = imagesIn(request.messages);
    if (all.length === 0) {
      yield* model.stream(request);
      return;
    }
    await images.load(all);
    // Read through a function: the signal can change at any time, and a plain
    // check would tell the compiler that it never does.
    const isStopped = (): boolean => request.signal.aborted;
    const ask = (without: ReadonlySet<string>): AsyncIterable<ModelEvent> =>
      model.stream({
        ...request,
        imageData: (id) => {
          const data = images.dataOf(id);
          return without.has(id) || data === undefined
            ? { instead: without.has(id) ? REFUSED : MISSING }
            : { data };
        },
      });
    const refused = new Set(refusedIn(memory, who));
    const accepted = images.acceptedBy(who);
    const shown = all
      .map(({ id }) => id)
      .filter((id) => !refused.has(id) && images.dataOf(id) !== undefined);
    let begun = false;
    let first: ModelError;
    try {
      for await (const event of ask(refused)) {
        begun = true;
        yield event;
      }
      shown.forEach((id) => accepted.add(id));
      return;
    } catch (error) {
      if (begun || isStopped() || shown.length === 0 || !(error instanceof ModelError)) {
        throw error;
      }
      if (error.status === 413) {
        // Together they are too large to be sent. A conversation made shorter holds fewer.
        throw new ModelError('context_overflow', error.message, error.status, error.said);
      }
      if (!mayBeTheImages(error)) {
        throw error;
      }
      first = error;
    }
    // Those it took before are not the reason, as long as there are others.
    const fresh = shown.filter((id) => !accepted.has(id));
    const suspects = fresh.length > 0 ? fresh : shown;
    // What it took before is not known in a chat that was opened again. So those
    // of the last message come first, and the others only when it still refuses.
    const last = imagesIn(request.messages.slice(-1))
      .map(({ id }) => id)
      .filter((id) => suspects.includes(id));
    const inTurn = last.length > 0 && last.length < suspects.length ? [last, suspects] : [suspects];
    for (const blamed of inTurn) {
      const without = [...new Set([...refused, ...blamed])];
      const remember = (): void => {
        memory.set(memoryKey(who), without.join(' '));
        onRefused();
      };
      try {
        for await (const event of ask(new Set(without))) {
          if (!begun) {
            begun = true;
            remember();
          }
          yield event;
        }
        return;
      } catch (error) {
        if (begun || isStopped() || !(error instanceof ModelError)) {
          throw error;
        }
        if (error.kind === 'context_overflow') {
          // It was read this time. Made shorter, the conversation is sent without them at once.
          remember();
        }
        if (!mayBeTheImages(error)) {
          throw error;
        }
      }
    }
    // The images were not the reason: what was said first is about the whole message.
    throw first;
  }
  return { stream };
}
