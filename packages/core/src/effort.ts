import { EFFORT_LEVELS } from '@icode/protocol';
import type { Effort } from './model.js';

/** What an older model that takes a budget for its thinking is offered. */
export const ONLY_HIGH: readonly Effort[] = ['high'];

const LOW_TO_MAX = EFFORT_LEVELS;
const LOW_TO_XHIGH: readonly Effort[] = ['low', 'medium', 'high', 'xhigh'];
const MEDIUM_TO_XHIGH: readonly Effort[] = ['medium', 'high', 'xhigh'];
const LOW_TO_HIGH: readonly Effort[] = ['low', 'medium', 'high'];

/**
 * The levels of the models of OpenAI. Its list of models does not tell them,
 * so they are written down here, each from the page of the model at
 * https://developers.openai.com/api/docs/models/<id>, and those of
 * gpt-6.2-sol from https://developers.openai.com/api/docs/models. All were
 * read on 2026-12-29.
 *
 * Only models whose levels these pages name are here.
 * `none`, which some of them take too, turns thinking off and is no level.
 */
const OPENAI_LEVELS: ReadonlyMap<string, readonly Effort[]> = new Map([
  ['gpt-6.3-astra', LOW_TO_MAX],
  ['gpt-6.2-sol', LOW_TO_MAX],
  ['gpt-6.1-terra', LOW_TO_MAX],
  ['gpt-6.1-sol', LOW_TO_MAX],
  ['gpt-6-luna', LOW_TO_MAX],
  ['gpt-6-sol', LOW_TO_MAX],
  ['gpt-6-astra', LOW_TO_MAX],
  ['gpt-5.6-sol', LOW_TO_MAX],
  ['gpt-5.6-terra', LOW_TO_MAX],
  ['gpt-5.6-luna', LOW_TO_MAX],
  ['gpt-5.5', LOW_TO_XHIGH],
  ['gpt-5.5-pro', MEDIUM_TO_XHIGH],
  ['gpt-5.4', LOW_TO_XHIGH],
  ['gpt-5.4-pro', MEDIUM_TO_XHIGH],
  ['gpt-5.4-mini', LOW_TO_XHIGH],
  ['gpt-5.4-nano', LOW_TO_XHIGH],
  ['gpt-5.3-codex', LOW_TO_XHIGH],
  ['gpt-5.2', LOW_TO_XHIGH],
  ['gpt-5.2-pro', MEDIUM_TO_XHIGH],
  ['gpt-5.1', LOW_TO_HIGH],
]);

/**
 * What a model that is not written down is offered when its name says that it
 * reasons: one of the o series, or a GPT from this version on. These are the
 * levels that every model above has. A model that takes neither refuses them,
 * and they are no longer offered for it.
 */
const COMMON: readonly Effort[] = ['medium', 'high'];
const COMMON_FROM = 5;

/** The levels of a model of OpenAI. A dated copy of a model has those of the model. */
export function openaiLevels(model: string): readonly Effort[] {
  const known = OPENAI_LEVELS.get(model.replace(/-\d{4}-\d{2}-\d{2}$/, ''));
  const [, version] = /^gpt-(\d+)/.exec(model) ?? [];
  const reasons = Number(version) >= COMMON_FROM || /^o\d/.test(model);
  return known ?? (reasons ? COMMON : []);
}

/** What a service says of the levels of one of its models. */
export interface Told {
  readonly levels: readonly Effort[];
  /** Whether it takes a level as `reasoning.effort`, and not as `reasoning_effort`. */
  readonly nested: boolean;
}

/**
 * Reads the levels of a model from its entry in the list of a service of the
 * OpenAI format. The format has no field for them, and services add their
 * own: `reasoning.supported_efforts`, where null stands for every level, or
 * an entry of `reasoning_options`. A service that says nothing gives none,
 * and none is guessed: a server may ignore a level it does not know, and the
 * person would never learn of it.
 */
export function levelsTold(entry: unknown): Told | undefined {
  const {
    reasoning,
    reasoning_options: options,
    effort,
    reasoning_efforts: plain,
    capabilities,
  } = fieldsOf(entry);
  const { supported_efforts: efforts } = fieldsOf(reasoning);
  if (efforts === null) {
    return { levels: EFFORT_LEVELS, nested: true };
  }
  if (Array.isArray(efforts)) {
    return { levels: EFFORT_LEVELS.filter((level) => efforts.includes(level)), nested: true };
  }
  const { values } = fieldsOf(
    Array.isArray(options)
      ? options.find((option: unknown) => fieldsOf(option).type === 'effort')
      : undefined,
  );
  // Services that list the levels in any of these fields take the chosen one
  // as `reasoning_effort`. In them null stands for unknown, not for every level.
  const named = [
    values,
    fieldsOf(effort).supported_levels,
    plain,
    fieldsOf(capabilities).reasoning_effort,
  ].find((list) => Array.isArray(list));
  return named === undefined
    ? undefined
    : { levels: EFFORT_LEVELS.filter((level) => named.includes(level)), nested: false };
}

function fieldsOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * What services said of the levels of their models, by the address and the
 * key, since a service can list other models for another key. It is read from
 * each list of models and held in memory for as long as the core runs, so that
 * the model in use need not ask for a list the person has just seen.
 */
export class ToldLevels {
  readonly #lists = new Map<string, ReadonlyMap<string, Told>>();

  /** Keeps what the newest list for a key says, in place of an older one. */
  keep(address: string, apiKey: string, told: ReadonlyMap<string, Told>): void {
    this.#lists.set(`${address}\n${apiKey}`, told);
  }

  /** What the list for a key says, by the model. Nothing when none was read. */
  of(address: string, apiKey: string): ReadonlyMap<string, Told> | undefined {
    return this.#lists.get(`${address}\n${apiKey}`);
  }
}

/**
 * The levels that servers refused, by the address and the model. One is held
 * for as long as the core runs, so that a refused level is not offered again
 * after another model was in use, nor in a list of models.
 */
export class RefusedLevels {
  readonly #refused = new Map<string, Set<Effort>>();

  add(address: string, model: string, levels: readonly Effort[]): void {
    const key = `${address}\n${model}`;
    this.#refused.set(key, new Set([...(this.#refused.get(key) ?? []), ...levels]));
  }

  /** The levels of a model without the refused ones. */
  without(address: string, model: string, levels: readonly Effort[]): readonly Effort[] {
    const refused = this.#refused.get(`${address}\n${model}`);
    return refused === undefined ? levels : levels.filter((level) => !refused.has(level));
  }
}

/**
 * Makes the check each request passes: a chosen level goes along only when
 * the model has it. One it does not have is left out, so that it never fails
 * a message, and the log says so once.
 */
export function levelCheck(
  log: (text: string) => void,
): (chosen: Effort | undefined, levels: readonly Effort[]) => Effort | undefined {
  const told = new Set<Effort>();
  return (chosen, levels) => {
    if (chosen === undefined || levels.includes(chosen)) {
      return chosen;
    }
    if (!told.has(chosen)) {
      told.add(chosen);
      log(`the effort ${chosen} was left out: the model is not known to take it`);
    }
    return undefined;
  };
}
