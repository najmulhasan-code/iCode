import { describe, expect, it } from 'vitest';
import { isKeysNote } from './shownKeys';

describe('the list of keys the page is told', () => {
  it('takes found keys only as a key that can be used or a reason, never both', () => {
    const base = { items: [], old: [] };

    expect(isKeysNote(base)).toBe(true);
    expect(
      isKeysNote({
        ...base,
        found: [
          { variable: 'GROQ_API_KEY', label: 'Groq', place: 'api.groq.com' },
          { variable: 'XAI_API_KEY', problem: 'XAI_API_KEY does not hold a key iCode can use.' },
        ],
      }),
    ).toBe(true);
    for (const line of [
      { variable: 'GROQ_API_KEY', label: 'Groq' },
      { variable: 'GROQ_API_KEY', label: 'Groq', place: 'api.groq.com', problem: 'x' },
      { label: 'Groq', place: 'api.groq.com' },
      'GROQ_API_KEY',
    ]) {
      expect(isKeysNote({ ...base, found: [line] })).toBe(false);
    }
    expect(isKeysNote({ ...base, found: 'GROQ_API_KEY' })).toBe(false);
    // A server on this computer is told by a port that is a whole number.
    const local = { port: 11434, label: 'Ollama', place: '127.0.0.1:11434' };
    expect(isKeysNote({ ...base, local: [local, { ...local, needsKey: true }] })).toBe(true);
    for (const port of [0, 70000, 1.5, '11434']) {
      expect(isKeysNote({ ...base, local: [{ ...local, port }] })).toBe(false);
    }
  });
});
