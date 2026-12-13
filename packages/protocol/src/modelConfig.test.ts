import { describe, expect, it } from 'vitest';
import {
  MAX_LISTED_MODELS,
  MAX_MODEL_TEXT,
  isListModelsParams,
  isListModelsResult,
  isSetModelParams,
  isEffortChoicesResult,
} from './modelConfig.js';

describe('isSetModelParams', () => {
  it.each([
    ['a provider and a key', { provider: 'anthropic', apiKey: 'k' }],
    [
      'every field',
      { provider: 'openai-compatible', apiKey: 'k', model: 'm', baseUrl: 'http://localhost:1' },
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
    [
      'ids, a name, a default and more',
      { models: [{ id: 'a', name: 'A' }, { id: 'b' }], default: 'a', more: true },
    ],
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
    ['an empty default', { models: [], default: '' }],
    ['more that is not true', { models: [], more: false }],
  ])('rejects %s', (_name, value) => {
    expect(isListModelsResult(value)).toBe(false);
  });
});

describe('isEffortChoicesResult', () => {
  it('takes the three kinds of choice, and nothing else', () => {
    for (const choices of ['none', 'medium-high', 'default-high']) {
      expect(isEffortChoicesResult({ choices })).toBe(true);
    }
    for (const value of [{ choices: 'high' }, { choices: 1 }, {}, null, [], 'none']) {
      expect(isEffortChoicesResult(value)).toBe(false);
    }
  });
});
