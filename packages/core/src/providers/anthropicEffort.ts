// What the provider's answer about a model says of its thinking: the effort
// it takes, and whether it thinks adaptively.
import { EFFORT_LEVELS } from '@icode/protocol';
import { ONLY_HIGH } from './effort.js';
import type { Effort } from './model.js';

/** Streaming has no response timeout to fit under, so the reply gets room. */
export const DEFAULT_MAX_TOKENS = 64_000;

/**
 * What a person's choice of effort becomes for one model: one of its named
 * levels, a budget of thinking tokens for High on a model that has no
 * levels, or nothing at all.
 */
export type EffortPlan =
  | { readonly kind: 'levels'; readonly levels: readonly Effort[] }
  | { readonly kind: 'budget'; readonly budget: number }
  | { readonly kind: 'none' };

/** The most thinking a budget asks for, and the least the API accepts. */
const MOST_BUDGET = 16_000;
const LEAST_BUDGET = 1_024;

/** Reads one value along a path from an answer whose shape is not trusted. */
function readPath(info: unknown, keys: readonly string[]): unknown {
  let value: unknown = info;
  for (const key of keys) {
    if (typeof value !== 'object' || value === null) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/**
 * The effort plan of a model, from what the provider says about it. The
 * levels it says the model takes, when it takes any. Else a budget for High
 * when it says the model takes thinking with a budget, and its output
 * ceiling leaves room for one: half of what a reply may hold, at most
 * 16,000 and at least the 1,024 the API asks for. Else nothing.
 */
export function effortPlan(info: unknown, maxTokens: number): EffortPlan {
  const says = (...keys: string[]): boolean => readPath(info, ['capabilities', ...keys]) === true;
  const levels = says('effort', 'supported')
    ? EFFORT_LEVELS.filter((level) => says('effort', level, 'supported'))
    : [];
  if (levels.length > 0) {
    return { kind: 'levels', levels };
  }
  const ceiling = readPath(info, ['max_tokens']);
  if (
    says('thinking', 'types', 'enabled', 'supported') &&
    typeof ceiling === 'number' &&
    Number.isSafeInteger(ceiling) &&
    ceiling > 0
  ) {
    const budget = Math.min(MOST_BUDGET, Math.floor(Math.min(maxTokens, ceiling) / 2));
    if (budget >= LEAST_BUDGET) {
      return { kind: 'budget', budget };
    }
  }
  return { kind: 'none' };
}

/** The levels a person can choose for a model, from what the provider says about it. */
export function effortLevels(info: unknown, maxTokens = DEFAULT_MAX_TOKENS): readonly Effort[] {
  const plan = effortPlan(info, maxTokens);
  return plan.kind === 'levels' ? plan.levels : plan.kind === 'budget' ? ONLY_HIGH : [];
}

/** Reads one yes or no from an answer whose shape is not trusted. */
export function adaptiveSupport(info: unknown): boolean | undefined {
  const value = readPath(info, ['capabilities', 'thinking', 'types', 'adaptive', 'supported']);
  return typeof value === 'boolean' ? value : undefined;
}
