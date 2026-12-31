import { describe, expect, it } from 'vitest';
import {
  MAX_LISTED_MODELS,
  MAX_MODEL_TEXT,
  isListModelsParams,
  isListModelsResult,
  isSetModelParams,
  isEffortLevelsResult,
} from './modelConfig.js';

describe('isSetModelParams', () => {
  it.each([
    ['a provider and a key', { provider: 'anthropic', apiKey: 'k' }],
    [
      'every field',
      {
        provider: 'openai-compatible',
        apiKey: 'k',
        model: 'm',
        baseUrl: 'http://localhost:1',
        accountSecret: 's',
      },
    ],
  ])('accepts %s', (_name, value) => {
    expect(isSetModelParams(value)).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['an array', []],
    ['a missing provider', { apiKey: 'k' }],
    ['an unknown provider', { provider: 'other', apiKey: 'k' }],
    ['a provider named after a built-in', { provider: 'constructor', apiKey: 'k' }],
    ['a missing key', { provider: 'anthropic' }],
    ['an empty key', { provider: 'anthropic', apiKey: '' }],
    ['a key that is not text', { provider: 'anthropic', apiKey: 5 }],
    ['an empty model', { provider: 'anthropic', apiKey: 'k', model: '' }],
    ['an address that is not text', { provider: 'anthropic', apiKey: 'k', baseUrl: 1 }],
    ['an empty secret', { provider: 'anthropic', apiKey: 'k', accountSecret: '' }],
  ])('rejects %s', (_name, value) => {
    expect(isSetModelParams(value)).toBe(false);
  });
});

describe('isListModelsParams', () => {
  it.each([
    ['a provider and a key', { provider: 'anthropic', apiKey: 'k' }],
    ['an address as well', { provider: 'openai-compatible', apiKey: 'k', baseUrl: 'http://h' }],
  ])('accepts %s', (_name, value) => {
    expect(isListModelsParams(value)).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['a model', { provider: 'anthropic', apiKey: 'k', model: 'm' }],
    ['a missing key', { provider: 'anthropic' }],
    ['an unknown provider', { provider: 'other', apiKey: 'k' }],
    ['an empty address', { provider: 'anthropic', apiKey: 'k', baseUrl: '' }],
  ])('rejects %s', (_name, value) => {
    expect(isListModelsParams(value)).toBe(false);
  });
});

describe('isListModelsResult', () => {
  const most = Array.from({ length: MAX_LISTED_MODELS }, (_, at) => ({ id: `m${String(at)}` }));

  it.each([
    ['no models', { models: [] }],
    ['ids, a name and more', { models: [{ id: 'a', name: 'A' }, { id: 'b' }], more: true }],
    ['the most models', { models: most }],
    ['the longest id', { models: [{ id: 'x'.repeat(MAX_MODEL_TEXT) }] }],
  ])('accepts %s', (_name, value) => {
    expect(isListModelsResult(value)).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['an array', []],
    ['models that are no list', { models: {} }],
    ['one model too many', { models: [...most, { id: 'last' }] }],
    ['a model that is text', { models: ['a'] }],
    ['an empty id', { models: [{ id: '' }] }],
    ['an id that is too long', { models: [{ id: 'x'.repeat(MAX_MODEL_TEXT + 1) }] }],
    ['an empty name', { models: [{ id: 'a', name: '' }] }],
    ['a name that is too long', { models: [{ id: 'a', name: 'x'.repeat(MAX_MODEL_TEXT + 1) }] }],
    ['a level that is not known', { models: [{ id: 'a', levels: ['much'] }] }],
    ['more that is not true', { models: [], more: false }],
  ])('rejects %s', (_name, value) => {
    expect(isListModelsResult(value)).toBe(false);
  });
});

describe('isEffortLevelsResult', () => {
  it('takes known levels in their order, none, and that they are not known', () => {
    for (const levels of [[], ['high'], ['low', 'medium', 'high', 'xhigh', 'max'], undefined]) {
      expect(isEffortLevelsResult({ levels })).toBe(true);
    }
    for (const value of [
      { levels: 'high' },
      { levels: ['highest'] },
      { levels: ['high', 'low'] },
      { levels: ['high', 'high'] },
      { levels: [null] },
      null,
      [],
    ]) {
      expect(isEffortLevelsResult(value)).toBe(false);
    }
  });
});
