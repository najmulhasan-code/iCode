import type { Model, ModelEvent, ModelRequest } from '../providers/model.js';

/** A model for tests that replies with the same pieces of text every time. */
export function createFixedModel(pieces: readonly string[], delayMs = 0): Model {
  return {
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      for (const text of pieces) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (request.signal.aborted) {
          return;
        }
        yield { type: 'text', text };
      }
      yield { type: 'end', reason: 'end' };
    },
  };
}
