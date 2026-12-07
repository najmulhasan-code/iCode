import { describe, expect, it } from 'vitest';
import { environmentKey } from './environmentKeys';

// Put together here, so that no line of this file looks like a real key.
const ANTHROPIC_KEY = ['sk', 'ant', 'api03', 'test'].join('-');
const OPENAI_KEY = 'sk-proj-test';

describe('a key in the environment', () => {
  it('goes to the provider the variable names, or where its library is told to send it', () => {
    expect(environmentKey('OPENAI_API_KEY', { OPENAI_API_KEY: ` ${OPENAI_KEY} ` })).toEqual({
      provider: 'openai-compatible',
      address: 'https://api.openai.com/v1',
      key: OPENAI_KEY,
    });
    // A gateway set on purpose takes a key of the company too, as the library sends it there.
    expect(
      environmentKey('ANTHROPIC_API_KEY', {
        ANTHROPIC_API_KEY: ANTHROPIC_KEY,
        ANTHROPIC_BASE_URL: 'HTTPS://Gateway.example/',
      }),
    ).toEqual({ provider: 'anthropic', address: 'https://gateway.example', key: ANTHROPIC_KEY });
    expect(environmentKey('DEEPSEEK_API_KEY', { DEEPSEEK_API_KEY: 'sk-plain-test' })).toEqual({
      provider: 'openai-compatible',
      address: 'https://api.deepseek.com',
      key: 'sk-plain-test',
    });
  });

  it('is never sent to another company than its own, nor to a provider of the other kind', () => {
    const wrong = [
      environmentKey('OPENAI_API_KEY', { OPENAI_API_KEY: 'gsk_test' }),
      environmentKey('GROQ_API_KEY', { GROQ_API_KEY: OPENAI_KEY }),
      environmentKey('OPENAI_API_KEY', {
        OPENAI_API_KEY: ANTHROPIC_KEY,
        OPENAI_BASE_URL: 'https://gateway.example/v1',
      }),
    ];
    for (const one of wrong) {
      expect(one && 'problem' in one ? one.problem : '').toContain('another provider');
    }
  });

  it('is nothing for an empty or unknown variable, and its problem never repeats the value', () => {
    expect(environmentKey('GROQ_API_KEY', {})).toBeUndefined();
    expect(environmentKey('GROQ_API_KEY', { GROQ_API_KEY: '  ' })).toBeUndefined();
    expect(environmentKey('PATH', { PATH: OPENAI_KEY })).toBeUndefined();
    expect(environmentKey('toString', {})).toBeUndefined();

    const value = 'gsk_secret "quoted"';
    const said = environmentKey('GROQ_API_KEY', { GROQ_API_KEY: value });
    expect(said).toEqual({ problem: 'GROQ_API_KEY does not hold a key iCode can use.' });
    expect(JSON.stringify(said)).not.toContain('secret');
    expect(
      environmentKey('OPENAI_API_KEY', {
        OPENAI_API_KEY: OPENAI_KEY,
        OPENAI_BASE_URL: 'http://lab-server.example:8000/v1',
      }),
    ).toEqual({ problem: 'OPENAI_BASE_URL is not an address a key may be sent to.' });
  });
});
