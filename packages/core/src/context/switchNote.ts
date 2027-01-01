import type { SetModelParams } from '@icode/protocol';

/**
 * Who a model is: what tells two apart, and the name it goes by, when it has
 * one. A named model is told apart by its name alone: the same model reached
 * through another server or provider is still the same model.
 */
export interface Who {
  readonly key: string;
  readonly name?: string;
}

/** The most characters of a model name told in a note. */
const MAX_NOTED_NAME = 100;

/** Who a model chosen with `params` is. */
export function whoFor(params: SetModelParams): Who {
  if (params.model !== undefined) {
    return { key: params.model, name: params.model };
  }
  return { key: JSON.stringify([params.provider, params.baseUrl ?? '']) };
}

/**
 * What a model is told when it goes on from replies another model wrote.
 * Without it, it reads those replies, and what they say was done, as its own.
 * Only the replies since the model last changed are the other model's: those
 * before were told apart by an earlier note.
 */
export function switchNote(before: Who, now: Who): string {
  // Each name in quotes and cut short: a name is read as one name whatever it holds.
  const quoted = (name: string): string => JSON.stringify(name.slice(0, MAX_NOTED_NAME));
  const earlier =
    before.name === undefined ? 'another model' : `another model, ${quoted(before.name)}`;
  const you = now.name === undefined ? '' : ` You are ${quoted(now.name)}.`;
  return `[The model was changed. The assistant replies since the last change, or since the start when there was none, were written by ${earlier}, and so were the tool calls in them.${you}]`;
}
