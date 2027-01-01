import { describe, expect, it } from 'vitest';
import { effortLevels, effortPlan } from './anthropicEffort.js';

describe('the effort plan of a model', () => {
  const budgetOnly = (ceiling: unknown) => ({
    max_tokens: ceiling,
    capabilities: { thinking: { types: { enabled: { supported: true } } } },
  });

  it.each<[string, unknown, number, object]>([
    ['half of the smaller limit', 20_000, 64_000, { kind: 'budget', budget: 10_000 }],
    ['at most 16,000', 128_000, 64_000, { kind: 'budget', budget: 16_000 }],
    ['the request limit when it is smaller', 128_000, 4_000, { kind: 'budget', budget: 2_000 }],
    ['the least the API takes', 2_048, 64_000, { kind: 'budget', budget: 1_024 }],
    ['none below the least', 2_047, 64_000, { kind: 'none' }],
    ['none with no ceiling', null, 64_000, { kind: 'none' }],
    ['none with a ceiling that is not a whole number', 3_000.5, 64_000, { kind: 'none' }],
  ])('gives a budget of %s', (_name, ceiling, maxTokens, plan) => {
    expect(effortPlan(budgetOnly(ceiling), maxTokens)).toEqual(plan);
  });

  const yes = { supported: true };
  it.each<[string, unknown, readonly string[]]>([
    [
      'all five, in their order',
      { supported: true, max: yes, xhigh: yes, high: yes, medium: yes, low: yes },
      ['low', 'medium', 'high', 'xhigh', 'max'],
    ],
    [
      'only those that are said to be supported',
      { supported: true, low: yes, high: { supported: false }, xhigh: null, max: { supported: 1 } },
      ['low'],
    ],
    ['none of a name that is not known', { supported: true, highest: yes }, []],
    ['none when effort is not supported', { supported: false, high: yes }, []],
    ['none when that is not said', { high: yes }, []],
    ['none of a text', 'high', []],
    ['none of null', null, []],
  ])('reads %s', (_name, effort, levels) => {
    expect(effortLevels({ capabilities: { effort } })).toEqual(levels);
  });

  it('is none when nothing is said of what the model can do, and prefers levels to a budget', () => {
    expect(effortLevels({ capabilities: null })).toEqual([]);
    expect(effortLevels(null)).toEqual([]);
    const thinking = { types: { enabled: yes } };
    const effort = { supported: true, low: yes };
    expect(effortPlan({ max_tokens: 64_000, capabilities: { effort, thinking } }, 64_000)).toEqual({
      kind: 'levels',
      levels: ['low'],
    });
  });
});
