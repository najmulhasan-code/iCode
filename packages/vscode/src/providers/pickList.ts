import type { EffortLevel } from '@icode/protocol';
import { LONGEST_KEY_TEXT } from '../keys/shownKeys';

// The models and levels a person picks from, and the ones in use.
// This file has no dependency on Node or on VS Code: the page, which runs
// in a browser, uses it as the extension does.

/** How much a model can be asked to think, the least first. Each model has some of these or none. */
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly EffortLevel[];
export type Level = EffortLevel;

export function isLevel(value: unknown): value is Level {
  return (LEVELS as readonly unknown[]).includes(value);
}

/** Whether a value is the levels of a model. */
export function isLevels(value: unknown): value is readonly Level[] {
  return Array.isArray(value) && value.length <= LEVELS.length && value.every(isLevel);
}

/**
 * Whether iCode can reach a model: the name of the saved key in use in this
 * window, whether there is one, and the model. The key itself is never told
 * to a page.
 */
export interface ModelAccess {
  readonly provider: string;
  readonly hasKey: boolean;
  /** The model in use as the person reads it, or words for none being chosen. */
  readonly model?: string;
  /** Set when a model must be chosen before a message can be sent. */
  readonly modelNeeded?: true;
  /** The id of the model in use, as its provider names it. */
  readonly id?: string;
  /** The level the person chose for the model. Left out, its own default holds. */
  readonly level?: Level;
  /** The levels the model has, once they are known. */
  readonly levels?: readonly Level[];
}

/** One model of a provider's list, as the page shows it. */
export interface ModelLine {
  readonly id: string;
  /** The name the provider gives the model for people. */
  readonly name?: string;
  /** Set on the model iCode uses now. */
  readonly inUse?: true;
  /** Set on a model that stands apart from the ones usually chosen. */
  readonly shelf?: 'older' | 'other';
  /** The day the provider takes the model away, when it says. */
  readonly retires?: string;
  /** The saved key the model is of, when the list holds the models of several. */
  readonly key?: string;
  /** The levels the model has, when it has any. */
  readonly levels?: readonly Level[];
  /** The level the person chose for the model. */
  readonly level?: Level;
}

/** What a page says with the model the person picked. */
export interface PickedModel {
  /** The saved key a listed model is of. Left out, it is the key in use. */
  readonly key?: string;
  /** The level picked with it. Left out, the one kept for the model holds. */
  readonly level?: Level | 'default';
  /** Set when the list stays open. */
  readonly stay?: true;
}

/** One saved key whose models are in a list, by the name the person gave it. */
export interface ModelGroup {
  readonly id: string;
  readonly label: string;
  /** Set on the key in use in this window. A typed name goes to it. */
  readonly inUse?: true;
  /** Why its models could not be listed, when they could not. */
  readonly words?: string;
}

/**
 * The list of models above the message box: being asked for, there, or
 * the reason it did not come, in words for the person. A name can be typed
 * in every state.
 */
export type ModelsNote =
  | { readonly state: 'loading' }
  | {
      readonly state: 'ready';
      readonly items: readonly ModelLine[];
      /** Set when the provider has more models than are listed. */
      readonly more?: true;
      /** The saved keys the models are of, in order, when there are several. */
      readonly groups?: readonly ModelGroup[];
      /** Set while the models of some of these keys are still asked for. */
      readonly asking?: true;
    }
  | { readonly state: 'failed'; readonly words: string };

/** The most models of one list. The models of several saved keys are listed together. */
export const MOST_MODELS = 4000;
const LONGEST_MODEL_TEXT = 200;
const MOST_GROUPS = 200;

/** Whether a value from the extension is a list of models for the page. */
export function isModelsNote(value: unknown): value is ModelsNote {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const note = value as Record<string, unknown>;
  if (note.state === 'loading') {
    return true;
  }
  if (note.state === 'failed') {
    return typeof note.words === 'string';
  }
  // No more, and no longer, than the core lists.
  const text = (one: unknown): boolean =>
    typeof one === 'string' && one !== '' && one.length <= LONGEST_MODEL_TEXT;
  return (
    note.state === 'ready' &&
    Array.isArray(note.items) &&
    note.items.length <= MOST_MODELS &&
    [undefined, true].includes(note.asking as undefined) &&
    note.items.every(
      (item: unknown) =>
        typeof item === 'object' &&
        item !== null &&
        text((item as { id?: unknown }).id) &&
        ((item as { name?: unknown }).name === undefined ||
          text((item as { name?: unknown }).name)) &&
        [undefined, 'older', 'other'].includes((item as { shelf?: unknown }).shelf as undefined) &&
        ((item as { retires?: unknown }).retires === undefined ||
          (typeof (item as { retires?: unknown }).retires === 'string' &&
            /^\d{4}-\d{2}-\d{2}$/.test((item as { retires: string }).retires))) &&
        ((item as { key?: unknown }).key === undefined || text((item as { key?: unknown }).key)) &&
        ((item as { levels?: unknown }).levels === undefined ||
          isLevels((item as { levels?: unknown }).levels)) &&
        ((item as { level?: unknown }).level === undefined ||
          isLevel((item as { level?: unknown }).level)),
    ) &&
    (note.groups === undefined ||
      (Array.isArray(note.groups) &&
        note.groups.length <= MOST_GROUPS &&
        note.groups.every(
          (group: unknown) =>
            typeof group === 'object' &&
            group !== null &&
            text((group as { id?: unknown }).id) &&
            typeof (group as { label?: unknown }).label === 'string' &&
            (group as { label: string }).label.length <= LONGEST_KEY_TEXT &&
            [undefined, true].includes((group as { inUse?: unknown }).inUse as undefined) &&
            ((group as { words?: unknown }).words === undefined ||
              (typeof (group as { words?: unknown }).words === 'string' &&
                (group as { words: string }).words.length <= LONGEST_KEY_TEXT)),
        )))
  );
}
